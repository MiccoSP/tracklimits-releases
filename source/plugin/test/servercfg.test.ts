import assert from "node:assert/strict";
import { test } from "node:test";
import { applyServerCfgChanges, parseLibraryFolders, parseServerCfg, planServerCfg } from "../src/servercfg.ts";

const CFG = [
  "[SERVER]",
  "NAME=Friday Night Hotlaps",
  "CARS=bmw_m4_gt3",
  "TRACK=ks_nordschleife",
  "MAX_CLIENTS=18",
  "UDP_PLUGIN_LOCAL_PORT=0",
  "UDP_PLUGIN_ADDRESS=",
  "; a comment",
  "",
  "[DYNAMIC_TRACK]",
  "SESSION_START=95",
  "",
].join("\r\n");

test("parses the [SERVER] section", () => {
  assert.deepEqual(parseServerCfg(CFG), {
    name: "Friday Night Hotlaps",
    maxClients: 18,
    udpLocalPort: 0,
    udpPluginAddress: undefined,
    track: "ks_nordschleife",
    cars: parseServerCfg(CFG).cars,
  });
});

test("fresh server: take 11000/12000 and change both lines", () => {
  const plan = planServerCfg(parseServerCfg(CFG));
  assert.equal(plan.listenPort, 12000);
  assert.equal(plan.commandPort, 11000);
  assert.deepEqual(plan.changes.map((c) => `${c.key}=${c.to}`), ["UDP_PLUGIN_LOCAL_PORT=11000", "UDP_PLUGIN_ADDRESS=127.0.0.1:12000"]);
  assert.equal(plan.relay, undefined);
});

test("existing plugin (e.g. sTracker on 12000): take its place on another port and relay to it", () => {
  const plan = planServerCfg({ udpLocalPort: 11000, udpPluginAddress: "127.0.0.1:12000" });
  assert.equal(plan.commandPort, 11000);
  assert.equal(plan.listenPort, 12100);
  assert.deepEqual(plan.changes, [{ key: "UDP_PLUGIN_ADDRESS", from: "127.0.0.1:12000", to: "127.0.0.1:12100" }]);
  assert.deepEqual(plan.relay, { name: "existing plugin", host: "127.0.0.1", forwardPort: 12000 });
});

test("already pointing at us: no changes", () => {
  const plan = planServerCfg({ udpLocalPort: 11000, udpPluginAddress: "127.0.0.1:12000" }, { ownListenPort: 12000 });
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.relay, undefined);
});

test("applying changes edits only those lines and keeps CRLF, comments and other sections", () => {
  const out = applyServerCfgChanges(CFG, planServerCfg(parseServerCfg(CFG)).changes);
  assert.equal(
    out,
    CFG.replace("UDP_PLUGIN_LOCAL_PORT=0", "UDP_PLUGIN_LOCAL_PORT=11000").replace("UDP_PLUGIN_ADDRESS=\r\n", "UDP_PLUGIN_ADDRESS=127.0.0.1:12000\r\n"),
  );
});

test("missing keys are added at the end of [SERVER], not in another section", () => {
  const cfg = "[SERVER]\nNAME=x\nMAX_CLIENTS=4\n\n[WEATHER_0]\nGRAPHICS=3_clear\n";
  const out = applyServerCfgChanges(cfg, [
    { key: "UDP_PLUGIN_LOCAL_PORT", from: undefined, to: "11000" },
    { key: "UDP_PLUGIN_ADDRESS", from: undefined, to: "127.0.0.1:12000" },
  ]);
  assert.equal(out, "[SERVER]\nNAME=x\nMAX_CLIENTS=4\nUDP_PLUGIN_LOCAL_PORT=11000\nUDP_PLUGIN_ADDRESS=127.0.0.1:12000\n\n[WEATHER_0]\nGRAPHICS=3_clear\n");
  assert.equal(parseServerCfg(out).udpLocalPort, 11000);
});

test("reads Steam library folders", () => {
  const vdf = `"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t}\n}`;
  assert.deepEqual(parseLibraryFolders(vdf), ["C:\\Program Files (x86)\\Steam", "D:\\SteamLibrary"]);
});
