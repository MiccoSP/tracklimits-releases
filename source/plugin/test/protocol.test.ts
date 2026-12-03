import assert from "node:assert/strict";
import { test } from "node:test";
import { ACSP, BinaryWriter, commands, parseMessage } from "../src/protocol.ts";
import { ServerState, formatLapTime } from "../src/state.ts";

test("wstring round-trips unicode (UTF-32LE)", () => {
  const buf = new BinaryWriter().u8(ACSP.CHAT).u8(3).wstring("Jörg 🏁").build();
  const msg = parseMessage(buf);
  assert.deepEqual(msg, { type: "chat", carId: 3, message: "Jörg 🏁" });
});

test("parses LAP_COMPLETED with leaderboard and grip", () => {
  const buf = new BinaryWriter()
    .u8(ACSP.LAP_COMPLETED).u8(2).u32(421_337).u8(1)
    .u8(2)
    .u8(2).u32(421_337).u16(3).u8(0)
    .u8(0).u32(419_000).u16(4).u8(1)
    .f32(0.98)
    .build();
  const msg = parseMessage(buf);
  assert.equal(msg.type, "lap_completed");
  if (msg.type !== "lap_completed") return;
  assert.equal(msg.carId, 2);
  assert.equal(msg.lapTimeMs, 421_337);
  assert.equal(msg.cuts, 1);
  assert.equal(msg.leaderboard.length, 2);
  assert.deepEqual(msg.leaderboard[1], { carId: 0, bestLapMs: 419_000, laps: 4, hasCompleted: true });
  assert.ok(Math.abs(msg.gripLevel - 0.98) < 1e-6);
});

test("parses NEW_CONNECTION", () => {
  const buf = new BinaryWriter()
    .u8(ACSP.NEW_CONNECTION).wstring("Alex").wstring("76561198000000001").u8(0).string("bmw_m4_gt3").string("white")
    .build();
  assert.deepEqual(parseMessage(buf), {
    type: "connection",
    connected: true,
    driverName: "Alex",
    driverGuid: "76561198000000001",
    carId: 0,
    carModel: "bmw_m4_gt3",
    carSkin: "white",
  });
});

test("command encoding", () => {
  assert.deepEqual([...commands.getCarInfo(5)], [ACSP.GET_CAR_INFO, 5]);
  assert.deepEqual([...commands.getSessionInfo()], [ACSP.GET_SESSION_INFO, 0xff, 0xff]);
});

test("formatLapTime", () => {
  assert.equal(formatLapTime(421_337), "7:01.337");
  assert.equal(formatLapTime(59_005), "0:59.005");
});

test("ServerState attributes a lap to driver, car and track", () => {
  const s = new ServerState();
  s.apply(parseMessage(
    new BinaryWriter()
      .u8(ACSP.NEW_SESSION).u8(4).u8(0).u8(0).u8(1).wstring("Srv").string("ks_nordschleife").string("nordschleife")
      .string("Practice").u8(1).u16(60).u16(0).u16(60).u8(22).u8(30).string("3_clear").i32(0)
      .build(),
  ));
  s.apply(parseMessage(
    new BinaryWriter().u8(ACSP.NEW_CONNECTION).wstring("Alex").wstring("765").u8(0).string("bmw_m4_gt3").string("w").build(),
  ));
  const lap = s.apply(parseMessage(new BinaryWriter().u8(ACSP.LAP_COMPLETED).u8(0).u32(420_000).u8(0).u8(0).f32(1).build()));
  assert.ok(lap);
  assert.equal(lap.driverName, "Alex");
  assert.equal(lap.steamId, "765");
  assert.equal(lap.track, "ks_nordschleife");
  assert.equal(lap.trackConfig, "nordschleife");
  assert.equal(lap.sessionType, "practice");
  assert.equal(lap.valid, true);
});
