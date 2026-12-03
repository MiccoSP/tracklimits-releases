import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger, memorySink } from "@tracklimits/log";
import type { ApiResult, PostApi } from "../src/api.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { InGameMessages, steamHash } from "../src/ingame.ts";
import { LapCapturePlugin } from "../src/plugin.ts";
import { MockAcServer } from "../tools/mock-ac-server.ts";
import type { CarSlot } from "../src/state.ts";

const car = (carId: number, steamId: string, name = "Bob"): CarSlot => ({
  carId, carModel: "bmw_m3_e30", carSkin: "red", driverName: name, driverGuid: steamId, connected: true,
});
const BOB = car(3, "76561198000000002");
const CARA = car(5, "76561198000000003", "Cara");

function setup(reply: (path: string, body: any) => Partial<ApiResult> = () => ({ status: 200, body: { ok: true, lines: ["hello", "world"] } })) {
  let clock = 1_000_000;
  const posts: { path: string; body: any }[] = [];
  const told: [number, string][] = [];
  const cars = new Map<number, CarSlot>([[BOB.carId, BOB], [CARA.carId, CARA]]);
  const api: PostApi = {
    siteUrl: "http://site",
    async post(path, body) {
      posts.push({ path, body });
      return { status: 200, body: {}, requestId: "r", ...reply(path, body) } as ApiResult<any>;
    },
  };
  const m = new InGameMessages({
    api,
    log: createLogger({ name: "t", level: "debug", sinks: [memorySink()] }),
    tell: (id, text) => told.push([id, text]),
    session: () => ({ track: "magione", trackConfig: "" }),
    cars: () => cars.values(),
    welcomeDelayMs: 0,
    now: () => clock,
  });
  return { m, posts, told, cars, tick: (ms: number) => (clock += ms) };
}

test("welcome: asks the site with the driver, car and track, then tells only that car", async () => {
  const { m, posts, told } = setup();
  await m.onLoaded(BOB);
  assert.deepEqual(posts, [{ path: "/api/v1/ingame", body: { event: "join", steamId: BOB.driverGuid, driverName: "Bob", carModel: "bmw_m3_e30", track: "magione", trackConfig: "" } }]);
  assert.deepEqual(told, [[3, "hello"], [3, "world"]]);
  assert.equal(m.stats.welcomes, 1);
});

test("no second welcome for a quick reconnect; again after half an hour", async () => {
  const { m, posts, tick } = setup();
  await m.onLoaded(BOB);
  tick(10 * 60_000);
  await m.onLoaded(BOB);
  assert.equal(posts.length, 1);
  tick(25 * 60_000);
  await m.onLoaded(BOB);
  assert.equal(posts.length, 2);
});

test("commands: only ! lines, at most one per 3 seconds and 10 per 5 minutes", async () => {
  const { m, posts, tick } = setup();
  await m.onChat(BOB, "gg everyone");
  assert.equal(posts.length, 0);
  await m.onChat(BOB, "!pb");
  await m.onChat(BOB, "!pb");
  assert.equal(posts.length, 1, "too soon");
  assert.equal(posts[0].body.command, "!pb");
  await m.onChat(CARA, "!top");
  assert.equal(posts.length, 2, "limits are per driver");
  for (let i = 0; i < 20; i++) {
    tick(4_000);
    await m.onChat(BOB, "!record");
  }
  assert.equal(posts.filter((p) => p.body.steamId === BOB.driverGuid).length, 10);
});

test("a reply isn't sent if the driver left the car meanwhile", async () => {
  const s = setup();
  s.cars.set(3, { ...BOB, connected: false });
  await s.m.onChat(BOB, "!pb");
  assert.equal(s.posts.length, 1);
  assert.deepEqual(s.told, []);
});

test("an older site (404) pauses asking for a while instead of asking for every driver", async () => {
  const { m, posts, told, tick } = setup(() => ({ status: 404, body: { ok: false, error: "not_found" } }));
  await m.onLoaded(BOB);
  await m.onLoaded(CARA);
  assert.equal(posts.length, 1);
  assert.deepEqual(told, []);
  tick(11 * 60_000);
  await m.onChat(CARA, "!pb");
  assert.equal(posts.length, 2);
});

test("lap-upload notes go to whoever is connected with that hashed Steam id", () => {
  const { m, told } = setup();
  m.deliver([
    { to: steamHash(BOB.driverGuid), text: "Cara just took your record" },
    { to: steamHash("76561198000000099"), text: "not here" },
    { to: 5, text: "junk" },
  ]);
  assert.deepEqual(told, [[3, "Cara just took your record"]]);
  assert.equal(steamHash(BOB.driverGuid).length, 32);
});

test("the welcome waits until the driver has driven a lap (they're on the setup screen before that)", async () => {
  const s = setup();
  const m = new InGameMessages({
    api: { siteUrl: "x", post: async (_p, b: any) => ({ status: 200, body: { ok: true, lines: [`hi ${b.event}`] }, requestId: "r" }) as ApiResult<any> },
    log: createLogger({ name: "t", sinks: [memorySink()] }),
    tell: (id, text) => s.told.push([id, text]),
    session: () => ({ track: "magione", trackConfig: "" }),
    cars: () => s.cars.values(),
    welcomeDelayMs: 60_000,
  });
  const done = m.onLoaded(BOB);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(s.told, [], "nothing while they're still in the pits");
  m.onLap(CARA.carId);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(s.told, [], "someone else's lap doesn't trigger it");
  m.onLap(BOB.carId);
  await done;
  assert.deepEqual(s.told, [[3, "hi join"]]);
  m.onLap(BOB.carId);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.told.length, 1, "only once");
});

test("end to end over UDP: a driver loads in and types !pb; only their car gets the replies", async (t) => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const ports = { server: 31500, plugin: 32500 };
  const log = createLogger({ name: "t", sinks: [memorySink()] });
  const plugin = new LapCapturePlugin(
    { ...DEFAULT_CONFIG, listenPort: ports.plugin, serverCommandPort: ports.server, maxCars: 2, healthIntervalSec: 0, probeIntervalSec: 0, lapLogPath: join(tmpdir(), "tl-ingame-laps.jsonl") },
    log,
  );
  const asked: any[] = [];
  const api: PostApi = {
    siteUrl: "http://site",
    async post(_path, body: any) {
      asked.push(body);
      return { status: 200, body: { ok: true, lines: [`reply to ${body.event} ${body.command ?? ""}`.trim()] }, requestId: "r" } as ApiResult<any>;
    },
  };
  const ingame = new InGameMessages({
    api, log, welcomeDelayMs: 0,
    tell: (id, text) => plugin.tell(id, text),
    session: () => (plugin.state.session ? { track: plugin.state.session.track, trackConfig: plugin.state.session.trackConfig } : null),
    cars: () => plugin.state.cars.values(),
  });
  plugin.on("loaded", (c) => void ingame.onLoaded(c));
  plugin.on("chat", (c, m) => void ingame.onChat(c, m));
  await plugin.start();
  t.after(() => plugin.stop());
  const ac = new MockAcServer({ commandPort: ports.server, pluginPort: ports.plugin, session: { serverName: "S", track: "magione", trackConfig: "", name: "P", type: 1 } });
  await ac.start();
  t.after(() => ac.stop());

  ac.newSession();
  await sleep(100);
  ac.connect({ carId: 1, name: "Bob", guid: "76561198000000002", carModel: "bmw_m3_e30", skin: "red" });
  ac.connect({ carId: 0, name: "Alex", guid: "76561198000000001", carModel: "bmw_m3_e30", skin: "white" });
  await sleep(100);
  ac.clientLoaded(1);
  await sleep(200);
  ac.chat(1, "!pb");
  ac.chat(0, "nice lap");
  await sleep(200);

  assert.deepEqual(asked.map((a) => [a.event, a.command, a.driverName, a.track]), [["join", undefined, "Bob", "magione"], ["command", "!pb", "Bob", "magione"]]);
  assert.deepEqual(ac.privateChats, [[1, "reply to join"], [1, "reply to command !pb"]]);
  assert.deepEqual(ac.chats, [], "nothing said to everyone");
});