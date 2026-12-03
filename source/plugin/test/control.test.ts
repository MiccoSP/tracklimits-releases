import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, memorySink } from "@tracklimits/log";
import { findAcServerPids, startAcServer, stopAcServer, tailLog } from "../src/acserver.ts";
import { TrackLimitsApi } from "../src/api.ts";
import { CommandRunner } from "../src/commands.ts";
import type { ServerControl } from "../src/commands.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.ts";
import { LapCapturePlugin } from "../src/plugin.ts";
import type { AcStatus } from "../src/plugin.ts";
import { MockAcServer } from "../tools/mock-ac-server.ts";
import { startStubSite } from "./stub-site.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quietLog = () => createLogger({ name: "t", sinks: [memorySink()] });

test("the plugin notices when acServer starts answering and when it goes quiet", async (t) => {
  const ports = { server: 31100, plugin: 32100 };
  const plugin = new LapCapturePlugin(
    { ...DEFAULT_CONFIG, listenPort: ports.plugin, serverCommandPort: ports.server, maxCars: 1, healthIntervalSec: 0, probeIntervalSec: 1, lapLogPath: join(tmpdir(), "tl-ctl-laps.jsonl") },
    quietLog(),
  );
  const changes: AcStatus[] = [];
  plugin.on("acstatus", (s) => changes.push(s));
  await plugin.start();
  t.after(() => plugin.stop());
  assert.equal(plugin.acStatus.up, false, "nothing running yet");

  const server = new MockAcServer({ commandPort: ports.server, pluginPort: ports.plugin, session: { serverName: "S", track: "imola", trackConfig: "", name: "P", type: 1 } });
  await server.start();
  await sleep(1500); // the next probe gets an answer
  assert.equal(plugin.acStatus.up, true, "running once it answers a probe");

  await server.stop();
  await sleep(6500); // 2.5 probe intervals + margin with no answer
  assert.equal(plugin.acStatus.up, false, "stopped once it goes quiet");
  assert.deepEqual(changes.map((c) => c.up), [true, false]);
});

function fakeControl() {
  const calls: string[] = [];
  let running = false;
  const control: ServerControl = {
    isRunning: async () => running,
    start: async () => {
      calls.push("start");
      running = true;
      return "acServer started (pid 42).";
    },
    stop: async () => {
      calls.push("stop");
      running = false;
      return "acServer stopped.";
    },
  };
  return { control, calls, setRunning: (v: boolean) => (running = v) };
}

test("commands from the website run in order and their results are reported", async (t) => {
  const site = await startStubSite();
  t.after(() => site.close());
  const key = "tl_srv_commandtest_0123456789abcdef";
  site.approveKey(key);
  const { control, calls } = fakeControl();
  const runner = new CommandRunner(new TrackLimitsApi(site.url, key), control, quietLog(), { enabled: true, allowUpdate: true });

  site.queueCommands([{ id: "c1", command: "start" }, { id: "c2", command: "start" }, { id: "c3", command: "restart" }, { id: "c4", command: "stop" }]);
  await runner.poll();
  assert.deepEqual(calls, ["start", "stop", "start", "stop"], "second start is a no-op; restart = stop + start");
  assert.deepEqual(
    site.commandResults.map((r) => [r.id, r.ok, r.message]),
    [
      ["c1", true, "acServer started (pid 42)."],
      ["c2", true, "acServer is already running."],
      ["c3", true, "acServer started (pid 42)."],
      ["c4", true, "acServer stopped."],
    ],
  );
  await runner.poll();
  assert.equal(site.commandResults.length, 4, "nothing runs twice");
});

test("website control off (the default): commands are refused with an explanation", async (t) => {
  const site = await startStubSite();
  t.after(() => site.close());
  const key = "tl_srv_commandtest_off_0123456789abc";
  site.approveKey(key);
  const { control, calls } = fakeControl();
  const runner = new CommandRunner(new TrackLimitsApi(site.url, key), control, quietLog(), { enabled: false, allowUpdate: true });
  site.queueCommands([
    { id: "c1", command: "start" },
    { id: "c2", command: "stop" },
    { id: "c3", command: "restart" },
    { id: "c4", command: "configure", args: { track: "magione", layout: "", cars: ["bmw_m3_e30"] } },
  ] as never);
  await runner.poll();
  assert.deepEqual(calls, []);
  assert.equal(site.commandResults.length, 4);
  for (const r of site.commandResults) {
    assert.equal(r.ok, false);
    assert.match(r.message, /--website-control on/);
  }
});

test("the default config has website control off, and an old saved remoteControl: true doesn't turn it on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tl-cfg-"));
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ remoteControl: true }));
  const { config } = loadConfig(path);
  assert.equal(config.websiteControl, false);
  assert.equal("remoteControl" in config, false);
  assert.equal(DEFAULT_CONFIG.websiteControl, false);
  await rm(dir, { recursive: true, force: true });
});

test("update is refused when automatic updates are off", async (t) => {
  const site = await startStubSite();
  t.after(() => site.close());
  const key = "tl_srv_commandtest_noupd_0123456789ab";
  site.approveKey(key);
  const { control } = fakeControl();
  let installed = false;
  const runner = new CommandRunner(new TrackLimitsApi(site.url, key), { ...control, update: async () => ((installed = true), "Installing.") }, quietLog(), {
    enabled: true,
    allowUpdate: false,
  });
  site.queueCommands([{ id: "u1", command: "update" }]);
  await runner.poll();
  assert.equal(installed, false);
  assert.match(site.commandResults[0].message, /autoUpdate/);
});

test("update runs even without a server folder or website control, and says so when it can't", async (t) => {
  const site = await startStubSite();
  t.after(() => site.close());
  const key = "tl_srv_commandtest_upd_0123456789abc";
  site.approveKey(key);
  const { control } = fakeControl();
  const updating = new CommandRunner(new TrackLimitsApi(site.url, key), { ...control, update: async () => "Installing 0.5.1." }, quietLog(), {
    enabled: false,
    allowUpdate: true,
    unavailableReason: "no folder",
  });
  site.queueCommands([{ id: "u1", command: "update" }]);
  await updating.poll();
  assert.deepEqual(site.commandResults.map((r) => [r.id, r.ok, r.message]), [["u1", true, "Installing 0.5.1."]]);

  const cant = new CommandRunner(new TrackLimitsApi(site.url, key), control, quietLog(), { enabled: true, allowUpdate: true });
  site.queueCommands([{ id: "u2", command: "update" }]);
  await cant.poll();
  assert.equal(site.commandResults[1].ok, false);
  assert.match(site.commandResults[1].message, /can't update itself/);
});

/**
 * A stand-in acServer: a copy of the node binary named acServer(.exe) in its own folder, so finding
 * processes by executable path is tested for real. With stdin ignored, node runs an empty script and
 * exits at once, unless NODE_OPTIONS preloads a script that keeps it alive.
 */
async function fakeServerDir(t: { after: (fn: () => unknown) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "tl-acserver-"));
  t.after(async () => {
    await stopAcServer(dir).catch(() => {}); // a running exe can't be deleted
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await copyFile(process.execPath, join(dir, process.platform === "win32" ? "acServer.exe" : "acServer"));
  const keepAlive = join(dir, "keepalive.cjs");
  await writeFile(keepAlive, 'console.log("fake acServer running"); setInterval(() => {}, 1000);\n');
  // NODE_OPTIONS treats backslashes as escapes, so pass the path with forward slashes.
  return { dir, keepAlive: keepAlive.replace(/\\/g, "/") };
}

async function withNodeOptions<T>(value: string | undefined, fn: () => T): Promise<T> {
  const before = process.env.NODE_OPTIONS;
  if (value === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
}

test("starting and stopping a real acServer process touches only that folder's server", { timeout: 60_000 }, async (t) => {
  const a = await fakeServerDir(t);
  const decoy = await fakeServerDir(t);
  const logA = join(a.dir, "logs", "console.log");

  // A server that exits straight away (think: bad config) is noticed, and its output is kept.
  const quick = await withNodeOptions(undefined, () => startAcServer(a.dir, logA));
  assert.notEqual(await Promise.race([quick.exited, sleep(15_000).then(() => "timeout")]), "timeout");
  assert.ok(existsSync(logA));
  assert.equal(await stopAcServer(a.dir), 0, "stopping when nothing runs is fine");

  // Two long-running servers in different folders.
  const started = await withNodeOptions(`--require "${a.keepAlive}"`, () => startAcServer(a.dir, logA));
  const other = await withNodeOptions(`--require "${decoy.keepAlive}"`, () => startAcServer(decoy.dir, join(decoy.dir, "console.log")));
  await sleep(1500);
  assert.deepEqual(await findAcServerPids(a.dir), [started.pid]);
  assert.deepEqual(await findAcServerPids(decoy.dir), [other.pid]);
  assert.match(await readFile(logA, "utf8"), /fake acServer running/);

  assert.equal(await stopAcServer(a.dir), 1);
  assert.deepEqual(await findAcServerPids(a.dir), []);
  assert.deepEqual(await findAcServerPids(decoy.dir), [other.pid], "the other folder's server keeps running");
  assert.match(tailLog(logA), /fake acServer running/);
});

test("a failing start is reported as failed with the reason", async (t) => {
  const site = await startStubSite();
  t.after(() => site.close());
  const key = "tl_srv_commandtest_fail_0123456789ab";
  site.approveKey(key);
  const control: ServerControl = {
    isRunning: async () => false,
    start: async () => {
      throw new Error("acServer exited right after starting (code 1). Last lines:\nport 9600 in use");
    },
    stop: async () => "",
  };
  const runner = new CommandRunner(new TrackLimitsApi(site.url, key), control, quietLog(), { enabled: true, allowUpdate: true });
  site.queueCommands([{ id: "c1", command: "start" }]);
  await runner.poll();
  assert.equal(site.commandResults[0].ok, false);
  assert.match(site.commandResults[0].message, /port 9600 in use/);
});

