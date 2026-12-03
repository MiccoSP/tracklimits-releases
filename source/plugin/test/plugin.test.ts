import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, memorySink } from "@tracklimits/log";
import { DEFAULT_CONFIG, validateConfig } from "../src/config.ts";
import { fileSink } from "../src/logfile.ts";
import { LapCapturePlugin } from "../src/plugin.ts";
import type { LapRecord } from "../src/state.ts";
import { commands } from "../src/protocol.ts";
import { MockAcServer } from "../tools/mock-ac-server.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const testLogger = () => {
  const sink = memorySink();
  return { sink, log: createLogger({ name: "test", level: "debug", sinks: [sink] }) };
};

test("end to end: captures laps, resolves mid-session joins, relays both ways", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tracklimits-"));
  const ports = { server: 31000, plugin: 32000, relayForward: 32001, relayCommand: 31001 };

  const server = new MockAcServer({
    commandPort: ports.server,
    pluginPort: ports.plugin,
    session: { serverName: "Test", track: "imola", trackConfig: "", name: "Practice", type: 1 },
  });
  // Driver already on track before the plugin starts: must be picked up via GET_CAR_INFO.
  server.drivers.set(4, { carId: 4, name: "Early", guid: "111", carModel: "ks_mazda_mx5_cup", skin: "a" });
  await server.start();

  // Fake downstream plugin (e.g. sTracker).
  const downstream = createSocket("udp4");
  const downstreamGot: Buffer[] = [];
  downstream.on("message", (b) => downstreamGot.push(b));
  await new Promise<void>((res) => downstream.bind(ports.relayForward, res));

  const { sink, log } = testLogger();
  const plugin = new LapCapturePlugin(
    {
      ...DEFAULT_CONFIG,
      listenPort: ports.plugin,
      serverCommandPort: ports.server,
      maxCars: 8,
      lapLogPath: join(dir, "laps.jsonl"),
      healthIntervalSec: 0,
      relays: [{ name: "fake", forwardPort: ports.relayForward, commandPort: ports.relayCommand }],
    },
    log,
  );
  const laps: LapRecord[] = [];
  plugin.on("lap", (l) => laps.push(l));
  await plugin.start();
  await sleep(150);

  server.connect({ carId: 0, name: "Alex", guid: "222", carModel: "ks_mazda_mx5_cup", skin: "b" });
  await sleep(50);
  server.lap(0, 105_123);
  server.lap(4, 104_900, 2);
  await sleep(200);

  assert.equal(laps.length, 2);
  const alex = laps.find((l) => l.driverName === "Alex")!;
  assert.equal(alex.lapTimeMs, 105_123);
  assert.equal(alex.valid, true);
  assert.equal(alex.track, "imola");
  const early = laps.find((l) => l.driverName === "Early")!;
  assert.equal(early.valid, false);
  assert.equal(early.cuts, 2);

  const logged = (await readFile(join(dir, "laps.jsonl"), "utf8")).trim().split("\n");
  assert.equal(logged.length, 2);

  // Every server packet reached the downstream plugin.
  assert.ok(downstreamGot.length >= 5, `downstream got ${downstreamGot.length}`);

  // Downstream command reaches the server.
  const before = server.received.length;
  downstream.send(commands.broadcastChat("hello from stracker"), ports.relayCommand, "127.0.0.1");
  await sleep(100);
  assert.equal(server.received.length, before + 1);
  assert.deepEqual(server.chats, ["hello from stracker"]);

  assert.equal(plugin.stats.lapsCaptured, 2);
  assert.equal(plugin.stats.lapsWithCuts, 1);
  assert.ok(sink.entries.some((e) => e.msg === "lap" && e.driver === "Alex"));
  assert.ok(!sink.entries.some((e) => e.level === "error"), "no errors on the happy path");

  await plugin.stop();
  await server.stop();
  downstream.close();
  await rm(dir, { recursive: true, force: true });
});

test("a lap file that can't be written is logged, not fatal; garbage packets are survived", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tracklimits-"));
  const badPath = join(dir, "is-a-directory");
  await mkdir(badPath);
  t.after(() => rm(dir, { recursive: true, force: true })); // appendFile on a directory fails with EISDIR/EPERM
  const ports = { server: 31010, plugin: 32010 };
  const server = new MockAcServer({
    commandPort: ports.server,
    pluginPort: ports.plugin,
    session: { serverName: "T", track: "monza", trackConfig: "", name: "P", type: 1 },
  });
  await server.start();
  t.after(() => server.stop());
  const { sink, log } = testLogger();
  const plugin = new LapCapturePlugin(
    { ...DEFAULT_CONFIG, listenPort: ports.plugin, serverCommandPort: ports.server, maxCars: 2, lapLogPath: badPath, healthIntervalSec: 0 },
    log,
  );
  const laps: LapRecord[] = [];
  plugin.on("lap", (l) => laps.push(l));
  plugin.on("lap", () => {
    throw new Error("a buggy listener");
  });
  await plugin.start();
  t.after(() => plugin.stop());
  await sleep(100);

  // Truncated LAP_COMPLETED and an unknown packet id.
  const raw = createSocket("udp4");
  t.after(() => raw.close());
  raw.send(Buffer.from([73, 0, 1]), ports.plugin, "127.0.0.1");
  raw.send(Buffer.from([250, 1, 2, 3]), ports.plugin, "127.0.0.1");
  await sleep(50);

  server.newSession();
  server.connect({ carId: 0, name: "Alex", guid: "222", carModel: "ks_ferrari_488_gt3", skin: "a" });
  await sleep(50);
  server.lap(0, 108_000);
  server.lap(0, 107_500);
  await sleep(200);

  assert.equal(laps.length, 2, "laps still flow after write failures");
  assert.equal(plugin.stats.lapWriteErrors, 2);
  assert.equal(plugin.stats.parseErrors, 1);
  assert.equal(plugin.stats.handlerErrors, 2);
  // Both laps fail to save concurrently, so their log order isn't fixed: check the set.
  const writeErrs = sink.entries.filter((e) => e.msg === "could not save lap to file");
  assert.deepEqual(
    writeErrs.map((e) => (e.lap as LapRecord).lapTimeMs).sort(),
    [107_500, 108_000],
    "every unsaved lap's data is preserved in the log",
  );
  assert.ok(sink.entries.some((e) => e.msg === "could not parse packet from AC server"));
  assert.equal(
    sink.entries.filter((e) => e.msg === "error handling lap listener").length,
    1,
    "repeated identical errors are throttled",
  );

});

test("port already in use gives a clear startup error", async () => {
  const squatter = createSocket("udp4");
  await new Promise<void>((res) => squatter.bind(32020, res));
  const { log } = testLogger();
  const plugin = new LapCapturePlugin({ ...DEFAULT_CONFIG, listenPort: 32020, serverCommandPort: 31020, healthIntervalSec: 0 }, log);
  await assert.rejects(plugin.start(), /UDP port 32020 is already in use/);
  squatter.close();
});

test("with acServer on this PC, the listener only accepts packets from this PC; hosted mode listens everywhere", async () => {
  const { log } = testLogger();
  const local = new LapCapturePlugin({ ...DEFAULT_CONFIG, listenPort: 32030, serverCommandPort: 31030, healthIntervalSec: 0, probeIntervalSec: 0 }, log);
  await local.start();
  assert.equal(local.listenAddress(), "127.0.0.1");
  await local.stop();
  const hosted = new LapCapturePlugin(
    { ...DEFAULT_CONFIG, listenPort: 32031, serverCommandPort: 31031, serverHost: "203.0.113.5", allowedSourceIps: ["203.0.113.5"], healthIntervalSec: 0, probeIntervalSec: 0 },
    log,
  );
  await hosted.start();
  assert.equal(hosted.listenAddress(), "0.0.0.0");
  await hosted.stop();
});

test("config validation explains problems", () => {
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), []);
  const problems = validateConfig({
    ...DEFAULT_CONFIG,
    listenPort: 0,
    relays: [{ name: "st", forwardPort: 12000, commandPort: 11001 }],
  });
  assert.ok(problems.some((p) => p.startsWith("listenPort")));
  const loop = validateConfig({ ...DEFAULT_CONFIG, relays: [{ name: "st", forwardPort: 12000, commandPort: 11001 }] });
  assert.ok(loop.some((p) => p.includes("loop back")));
});

test("file sink writes JSON lines and rotates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tracklimits-log-"));
  const sink = fileSink({ dir, maxBytes: 400, keep: 2 });
  const log = createLogger({ name: "t", sinks: [sink] });
  for (let i = 0; i < 20; i++) log.info("line", { i, apiKey: "tl_srv_secretsecretsecret" });
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ["plugin.1.log", "plugin.2.log", "plugin.log"]);
  const last = (await readFile(join(dir, "plugin.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(last.at(-1).i, 19);
  assert.equal(last.at(-1).apiKey, "[REDACTED]");
  await rm(dir, { recursive: true, force: true });
});
