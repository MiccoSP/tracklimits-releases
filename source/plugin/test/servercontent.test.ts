import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configureServer, entryList, pitboxesFromUiJson, readCatalog, validateConfigure } from "../src/servercontent.ts";
import { parseServerCfg } from "../src/servercfg.ts";

const CFG = [
  "[SERVER]",
  "NAME=AC_Server",
  "CARS=bmw_m3_e30",
  "CONFIG_TRACK=",
  "TRACK=magione",
  "MAX_CLIENTS=18",
  "UDP_PLUGIN_LOCAL_PORT=11000",
  "UDP_PLUGIN_ADDRESS=127.0.0.1:12000",
  "",
  "[PRACTICE]",
  "NAME=Practice",
  "TIME=10",
  "",
].join("\r\n");

async function put(path: string, text = "x") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

/** assettocorsa/{content, server} with a single-layout track, a two-layout track and two cars. */
async function fakeInstall() {
  const root = await mkdtemp(join(tmpdir(), "tl-content-"));
  const game = join(root, "content");
  const server = join(root, "server");
  await put(join(game, "tracks", "magione", "ui", "ui_track.json"), '﻿{"name": "Magione", "pitboxes": "20"}');
  await put(join(game, "tracks", "magione", "data", "surfaces.ini"), "surf");
  await put(join(game, "tracks", "magione", "models.ini"), "models");
  for (const [layout, name, pits] of [["nordschleife", "Nordschleife", 50], ["touristenfahrten", "Nordschleife - Tourist", 8]] as const) {
    await put(join(game, "tracks", "ks_nordschleife", "ui", layout, "ui_track.json"), JSON.stringify({ name, pitboxes: pits }));
    await put(join(game, "tracks", "ks_nordschleife", layout, "data", "surfaces.ini"), "surf-" + layout);
    await put(join(game, "tracks", "ks_nordschleife", layout, "data", "drs_zones.ini"), "drs");
    await put(join(game, "tracks", "ks_nordschleife", `models_${layout}.ini`), "models");
  }
  await put(join(game, "tracks", "broken_mod", "ui", "ui_track.json"), '{"name": "No surfaces"}');
  for (const [car, name, skins] of [["bmw_m3_e30", "BMW M3 E30", ["red", "white"]], ["ks_mazda_miata", "Mazda MX-5 NA", ["blue"]]] as const) {
    await put(join(game, "cars", car, "data.acd"), "acd-" + car);
    await put(join(game, "cars", car, "ui", "ui_car.json"), `{"name": "${name}", "description": "trailing comma",}`);
    for (const s of skins) await mkdir(join(game, "cars", car, "skins", s), { recursive: true });
  }
  await put(join(game, "cars", "unpacked_mod", "data", "car.ini"), "no acd");
  await put(join(server, "cfg", "server_cfg.ini"), CFG);
  await put(join(server, "cfg", "entry_list.ini"), "[CAR_0]\r\nMODEL=bmw_m3_e30\r\n");
  return { root, game, server };
}

test("catalog: tracks with their layouts and pit boxes, cars with names; unusable ones are left out", async () => {
  const { game } = await fakeInstall();
  const c = await readCatalog(game);
  assert.deepEqual(c.tracks, [
    { id: "magione", name: "Magione", layouts: [{ id: "", name: "Magione", pitboxes: 20 }] },
    {
      id: "ks_nordschleife",
      name: "Nordschleife",
      layouts: [
        { id: "nordschleife", name: "Nordschleife", pitboxes: 50 },
        { id: "touristenfahrten", name: "Nordschleife - Tourist", pitboxes: 8 },
      ],
    },
  ]);
  assert.deepEqual(c.cars, [{ id: "bmw_m3_e30", name: "BMW M3 E30" }, { id: "ks_mazda_miata", name: "Mazda MX-5 NA" }]);
  assert.equal(pitboxesFromUiJson('{"pitboxes":"36"}'), 36);
});

test("configure: packs the files, backs up and rewrites server_cfg.ini and entry_list.ini", async () => {
  const { game, server } = await fakeInstall();
  const msg = await configureServer(server, { track: "ks_nordschleife", layout: "touristenfahrten", cars: ["bmw_m3_e30", "ks_mazda_miata"] }, { gameContent: game, now: new Date("2026-12-03T20:00:00Z") });
  assert.match(msg, /Nordschleife - Tourist with 2 cars, 8 slots/, "grid capped at the layout's pit boxes");

  const cfgText = await readFile(join(server, "cfg", "server_cfg.ini"), "utf8");
  const cfg = parseServerCfg(cfgText);
  assert.deepEqual([cfg.track, cfg.trackConfig, cfg.cars, cfg.maxClients], ["ks_nordschleife", "touristenfahrten", ["bmw_m3_e30", "ks_mazda_miata"], 8]);
  assert.match(cfgText, /\[PRACTICE\]\r\nNAME=Practice/, "other sections untouched");
  assert.equal(cfg.udpPluginAddress, "127.0.0.1:12000", "our plugin settings untouched");

  const entries = await readFile(join(server, "cfg", "entry_list.ini"), "utf8");
  assert.equal((entries.match(/\[CAR_\d+\]/g) ?? []).length, 8);
  assert.match(entries, /\[CAR_0\]\r\nMODEL=bmw_m3_e30\r\nSKIN=red/);
  assert.match(entries, /\[CAR_1\]\r\nMODEL=ks_mazda_miata\r\nSKIN=blue/);
  assert.match(entries, /\[CAR_2\]\r\nMODEL=bmw_m3_e30\r\nSKIN=white/);

  const cfgDir = await readdir(join(server, "cfg"));
  assert.ok(cfgDir.includes("server_cfg.ini.backup-2026-12-03T20-00-00-000Z"));
  assert.ok(cfgDir.includes("entry_list.ini.backup-2026-12-03T20-00-00-000Z"));

  const packed = join(server, "content");
  assert.equal(await readFile(join(packed, "cars", "ks_mazda_miata", "data.acd"), "utf8"), "acd-ks_mazda_miata");
  assert.equal(await readFile(join(packed, "tracks", "ks_nordschleife", "touristenfahrten", "data", "surfaces.ini"), "utf8"), "surf-touristenfahrten");
  assert.equal(await readFile(join(packed, "tracks", "ks_nordschleife", "models_touristenfahrten.ini"), "utf8"), "models");
});

test("configure: a single-layout track keeps the current grid size", async () => {
  const { game, server } = await fakeInstall();
  await configureServer(server, { track: "magione", layout: "", cars: ["ks_mazda_miata"] }, { gameContent: game });
  const cfg = parseServerCfg(await readFile(join(server, "cfg", "server_cfg.ini"), "utf8"));
  assert.deepEqual([cfg.track, cfg.trackConfig, cfg.cars, cfg.maxClients], ["magione", "", ["ks_mazda_miata"], 18]);
  assert.equal(await readFile(join(server, "content", "tracks", "magione", "data", "surfaces.ini"), "utf8"), "surf");
});

test("configure: nothing is changed when a car or track isn't installed", async () => {
  const { game, server } = await fakeInstall();
  await assert.rejects(configureServer(server, { track: "spa", layout: "", cars: ["bmw_m3_e30"] }, { gameContent: game }), /isn't installed/);
  await assert.rejects(configureServer(server, { track: "magione", layout: "", cars: ["unpacked_mod"] }, { gameContent: game }), /data\.acd/);
  assert.equal(await readFile(join(server, "cfg", "server_cfg.ini"), "utf8"), CFG);
  assert.deepEqual((await readdir(join(server, "cfg"))).sort(), ["entry_list.ini", "server_cfg.ini"], "no backups either");
});

test("requests from the website: plain folder names only", () => {
  assert.deepEqual(validateConfigure({ track: "magione", layout: "", cars: ["a", "a", "b"], slots: 12 }), { track: "magione", layout: "", cars: ["a", "b"], slots: 12 });
  assert.throws(() => validateConfigure({ track: "../../Windows", layout: "", cars: ["a"] }), /isn't valid/);
  assert.throws(() => validateConfigure({ track: "x", layout: "a\\b", cars: ["a"] }), /isn't valid/);
  assert.throws(() => validateConfigure({ track: "x", layout: "", cars: [] }), /at least one/);
  assert.throws(() => validateConfigure({ track: "x", layout: "", cars: Array.from({ length: 21 }, (_, i) => `c${i}`) }), /at most 20/);
  assert.throws(() => validateConfigure({ track: "x", cars: ["..\\..\\x"] }), /valid/);
});

test("entry list with no skins still has a SKIN line", () => {
  assert.match(entryList(["x"], {}, 1), /MODEL=x\r\nSKIN=\r\n/);
});
