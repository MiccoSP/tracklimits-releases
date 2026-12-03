import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseServerCfg } from "../src/servercfg.ts";
import { nameFromUiJson, readSetupInfo } from "../src/setupinfo.ts";

test("server_cfg.ini cars and layout are read", () => {
  const cfg = parseServerCfg("[SERVER]\r\nCARS=bmw_m3_e30;ks_mazda_mx5_cup;bmw_m3_e30;\r\nCONFIG_TRACK=\r\nTRACK=magione\r\n");
  assert.deepEqual(cfg.cars, ["bmw_m3_e30", "ks_mazda_mx5_cup"]);
  assert.equal(cfg.trackConfig, "");
  assert.equal(cfg.track, "magione");
});

test("names come out of messy ui json (BOM, tabs, trailing commas)", () => {
  assert.equal(nameFromUiJson('﻿{"name": "BMW M3 E30", "brand": "BMW"}'), "BMW M3 E30");
  assert.equal(nameFromUiJson('{\n\t"name": "Magione",\n\t"tags": ["a",],\n}'), "Magione");
  assert.equal(nameFromUiJson("not json"), undefined);
});

test("readSetupInfo combines the live session, the cfg's cars and the game's ui names", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tracklimits-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = join(root, "server");
  await mkdir(join(server, "cfg"), { recursive: true });
  await writeFile(join(server, "cfg", "server_cfg.ini"), "[SERVER]\nCARS=bmw_m3_e30;mod_car\nTRACK=magione\n");
  // Names live in the game's content folder, one level up from the server.
  await mkdir(join(root, "content", "cars", "bmw_m3_e30", "ui"), { recursive: true });
  await writeFile(join(root, "content", "cars", "bmw_m3_e30", "ui", "ui_car.json"), '﻿{"name": "BMW M3 E30"}');
  await mkdir(join(root, "content", "tracks", "ks_nordschleife", "ui", "endurance"), { recursive: true });
  await writeFile(join(root, "content", "tracks", "ks_nordschleife", "ui", "endurance", "ui_track.json"), '{"name": "Nordschleife - Endurance"}');

  const info = await readSetupInfo({
    acServerPath: server,
    track: "ks_nordschleife",
    trackConfig: "endurance",
    sessionName: "Practice",
    carsSeen: ["bmw_m3_e30", "extra_car"],
  });
  assert.deepEqual(info, {
    track: "ks_nordschleife",
    trackConfig: "endurance",
    cars: ["bmw_m3_e30", "mod_car", "extra_car"],
    trackName: "Nordschleife - Endurance",
    carNames: { bmw_m3_e30: "BMW M3 E30" },
    sessionName: "Practice",
  });

  // No server folder at all: still reports the session, with no names.
  const bare = await readSetupInfo({ track: "imola", trackConfig: "", carsSeen: ["x"] });
  assert.deepEqual(bare, { track: "imola", trackConfig: "", cars: ["x"], carNames: {} });
});
