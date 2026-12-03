import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, memorySink } from "@tracklimits/log";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.ts";
import { readServer } from "../src/detect.ts";
import { runSetup } from "../src/setup.ts";
import type { SetupIO } from "../src/setup.ts";
import { startStubSite } from "./stub-site.ts";

async function fakeAcServer(cfgText: string) {
  const root = await mkdtemp(join(tmpdir(), "tracklimits-setup-"));
  const server = join(root, "assettocorsa", "server");
  await mkdir(join(server, "cfg"), { recursive: true });
  await mkdir(join(server, "content"), { recursive: true });
  await writeFile(join(server, "cfg", "server_cfg.ini"), cfgText);
  return { root, server };
}

function scriptedIO(answers: string[], onOpen?: (url: string) => void): SetupIO & { out: string[]; opened: string[] } {
  const out: string[] = [];
  const opened: string[] = [];
  return {
    interactive: true,
    out,
    opened,
    print: (l = "") => void out.push(l),
    ask: async (q) => {
      out.push(q);
      return answers.shift() ?? "";
    },
    openBrowser: (url) => {
      opened.push(url);
      onOpen?.(url);
      return true;
    },
  };
}

test("first run: finds the server, fixes server_cfg.ini (with backup), pairs, and saves config", async (t) => {
  const cfg = "[SERVER]\r\nNAME=Friday Night Hotlaps\r\nMAX_CLIENTS=18\r\nUDP_PLUGIN_LOCAL_PORT=0\r\nUDP_PLUGIN_ADDRESS=\r\n";
  const { root, server } = await fakeAcServer(cfg);
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await startStubSite();
  t.after(() => site.close());
  // The owner "clicks Connect" shortly after the browser opens.
  const io = scriptedIO(["y"], () => setTimeout(() => site.approve(), 50));
  const configPath = join(root, "config.json");

  const result = await runSetup({
    configPath,
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
    pollIntervalMs: 20,
  });

  assert.equal(result.connected, true);
  assert.equal(result.restartServer, true);
  assert.deepEqual(io.opened, [`${site.url}/connect?code=ABCD-EFGH`]);
  assert.ok(io.out.some((l) => l.includes("ABCD-EFGH")), "code is shown in the console too");

  const newCfg = await readFile(join(server, "cfg", "server_cfg.ini"), "utf8");
  assert.match(newCfg, /UDP_PLUGIN_LOCAL_PORT=11000\r\n/);
  assert.match(newCfg, /UDP_PLUGIN_ADDRESS=127\.0\.0\.1:12000\r\n/);
  const backups = (await readdir(join(server, "cfg"))).filter((f) => f.includes(".backup-"));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(server, "cfg", backups[0]), "utf8"), cfg, "backup is the original");

  const saved = loadConfig(configPath).config;
  assert.match(saved.apiKey ?? "", /^tl_srv_/);
  assert.equal(saved.maxCars, 18);
  assert.equal(saved.contentPath, join(server, "content"));
  assert.equal(saved.listenPort, 12000);

  // The key itself never went over the wire during pairing, only its hash.
  const start = site.requests.find((r) => r.path === "/api/v1/pair/start")!;
  assert.equal(JSON.stringify(start.body).includes(saved.apiKey!), false);
  assert.equal(start.body.serverName, "Friday Night Hotlaps");

});

test("answering no leaves server_cfg.ini untouched and explains what to change", async (t) => {
  const cfg = "[SERVER]\nNAME=x\nUDP_PLUGIN_LOCAL_PORT=0\nUDP_PLUGIN_ADDRESS=\n";
  const { root, server } = await fakeAcServer(cfg);
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await startStubSite();
  t.after(() => site.close());
  const io = scriptedIO(["n"], () => setTimeout(() => site.approve(), 20));
  const result = await runSetup({
    configPath: join(root, "config.json"),
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
    pollIntervalMs: 20,
  });
  assert.equal(result.restartServer, false);
  assert.equal(await readFile(join(server, "cfg", "server_cfg.ini"), "utf8"), cfg);
  assert.ok(io.out.some((l) => l.includes("UDP_PLUGIN_ADDRESS=127.0.0.1:12000")));
});

test("REGISTER_TO_LOBBY=1 is explained and turned off on request (it shuts unforwarded servers down)", async (t) => {
  const cfg = "[SERVER]\r\nNAME=x\r\nREGISTER_TO_LOBBY=1\r\nUDP_PLUGIN_LOCAL_PORT=0\r\nUDP_PLUGIN_ADDRESS=\r\n";
  const { root, server } = await fakeAcServer(cfg);
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await startStubSite();
  t.after(() => site.close());
  const io = scriptedIO(["y", "y"], () => setTimeout(() => site.approve(), 20));
  const result = await runSetup({
    configPath: join(root, "config.json"),
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
    pollIntervalMs: 20,
  });
  assert.equal(result.restartServer, true);
  const after = await readFile(join(server, "cfg", "server_cfg.ini"), "utf8");
  assert.match(after, /REGISTER_TO_LOBBY=0\r\n/);
  assert.match(after, /UDP_PLUGIN_ADDRESS=127\.0\.0\.1:12000\r\n/);
  assert.ok(io.out.some((l) => l.includes("Connection Issue")));
  const backups = (await readdir(join(server, "cfg"))).filter((f) => f.includes(".backup-"));
  assert.ok(backups.length >= 1);

  // Answering no leaves it alone and says what to look for.
  const { root: root2, server: server2 } = await fakeAcServer(cfg.replace("UDP_PLUGIN_LOCAL_PORT=0", "UDP_PLUGIN_LOCAL_PORT=11000"));
  t.after(() => rm(root2, { recursive: true, force: true }));
  const io2 = scriptedIO(["y", "n"], () => setTimeout(() => site.approve(), 20));
  await runSetup({
    configPath: join(root2, "config.json"),
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io: io2,
    findServers: async () => [readServer(server2)!],
    pollIntervalMs: 20,
  });
  assert.match(await readFile(join(server2, "cfg", "server_cfg.ini"), "utf8"), /REGISTER_TO_LOBBY=1/);
  assert.ok(io2.out.some((l) => l.includes("LOBBY COULD NOT BE REACHED")));
});

// These use port 12345 so they still pass while a real plugin is running on 12000.
test("server_cfg already pointing at our port, with nothing listening there: treated as ours, no relay", async (t) => {
  const { root, server } = await fakeAcServer("[SERVER]\nNAME=x\nUDP_PLUGIN_LOCAL_PORT=11000\nUDP_PLUGIN_ADDRESS=127.0.0.1:12345\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await startStubSite();
  t.after(() => site.close());
  const io = scriptedIO([], () => setTimeout(() => site.approve(), 20));
  const configPath = join(root, "config.json");
  const result = await runSetup({
    configPath,
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url, listenPort: 12345 },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
    pollIntervalMs: 20,
  });
  assert.equal(result.restartServer, false, "nothing to change");
  const saved = loadConfig(configPath).config;
  assert.equal(saved.listenPort, 12345);
  assert.deepEqual(saved.relays, []);
});

test("sTracker running on UDP_PLUGIN_ADDRESS keeps working via a relay", async (t) => {
  // Something (standing in for sTracker) is listening on 12345.
  const squatter = createSocket("udp4");
  await new Promise<void>((r) => squatter.bind(12345, r));
  t.after(() => squatter.close());
  const { root, server } = await fakeAcServer("[SERVER]\nNAME=x\nUDP_PLUGIN_LOCAL_PORT=11000\nUDP_PLUGIN_ADDRESS=127.0.0.1:12345\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = await startStubSite();
  t.after(() => site.close());
  const io = scriptedIO(["y"], () => setTimeout(() => site.approve(), 20));
  const configPath = join(root, "config.json");
  await runSetup({
    configPath,
    existing: { ...DEFAULT_CONFIG, siteUrl: site.url, listenPort: 12345 },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
    pollIntervalMs: 20,
  });
  const saved = loadConfig(configPath).config;
  assert.equal(saved.listenPort, 12000);
  assert.deepEqual(saved.relays, [{ name: "existing plugin", host: "127.0.0.1", forwardPort: 12345 }]);
  assert.match(await readFile(join(server, "cfg", "server_cfg.ini"), "utf8"), /UDP_PLUGIN_ADDRESS=127\.0\.0\.1:12000/);
});

test("site unreachable: setup finishes without a connection and says how to retry", async (t) => {
  const { root, server } = await fakeAcServer("[SERVER]\nNAME=x\nUDP_PLUGIN_LOCAL_PORT=11000\nUDP_PLUGIN_ADDRESS=127.0.0.1:12345\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const io = scriptedIO(["y"]);
  const result = await runSetup({
    configPath: join(root, "config.json"),
    existing: { ...DEFAULT_CONFIG, siteUrl: "http://127.0.0.1:9", listenPort: 12345 },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    io,
    findServers: async () => [readServer(server)!],
  });
  assert.equal(result.connected, false);
  assert.ok(io.out.some((l) => l.includes("npm run setup")));
});
