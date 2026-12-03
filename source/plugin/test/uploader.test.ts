import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, memorySink } from "@tracklimits/log";
import { TrackLimitsApi } from "../src/api.ts";
import { LapUploader } from "../src/uploader.ts";
import { keyHash, startStubSite } from "./stub-site.ts";

const KEY = "tl_srv_uploadertestkey_abcdefghijklmnop";
const lap = (i: number) =>
  JSON.stringify({ capturedAt: `2026-12-03T20:00:${String(i).padStart(2, "0")}Z`, track: "imola", carModel: "x", steamId: "76561198000000001", lapTimeMs: 100_000 + i, cuts: 0 });

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "tracklimits-up-"));
  const site = await startStubSite();
  site.validKeyHashes.add(keyHash(KEY));
  const sink = memorySink();
  const log = createLogger({ name: "t", level: "debug", sinks: [sink] });
  const lapLogPath = join(dir, "laps.jsonl");
  const make = () =>
    new LapUploader(new TrackLimitsApi(site.url, KEY), log, {
      lapLogPath,
      stateDir: dir,
      batchSize: 2,
      backoffMs: 10,
      heartbeatMs: 0,
    });
  return { dir, site, sink, lapLogPath, make };
}

test("uploads pending laps in batches and remembers its place across restarts", async () => {
  const { dir, site, lapLogPath, make } = await setup();
  await appendFile(lapLogPath, [lap(1), lap(2), lap(3)].join("\n") + "\n");
  const up = make();
  await up.start();
  await up.flush();
  assert.equal(site.laps.length, 3);
  assert.equal(up.stats.uploaded, 3);
  await up.stop();

  // New uploader instance (plugin restart): only the new lap is sent.
  await appendFile(lapLogPath, lap(4) + "\n");
  const up2 = make();
  await up2.start();
  await up2.flush();
  assert.equal(site.laps.length, 4);
  assert.equal(up2.stats.duplicates, 0, "already-uploaded laps are not resent");
  await up2.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("chat lines in the site's reply are passed on; junk is ignored", async () => {
  const { dir, site, sink, lapLogPath } = await setup();
  const said: string[] = [];
  const up = new LapUploader(new TrackLimitsApi(site.url, KEY), createLogger({ name: "t", sinks: [sink] }), {
    lapLogPath,
    stateDir: dir,
    heartbeatMs: 0,
    onChat: (l) => said.push(l),
  });
  site.chatReply = ["[Track Limits] NEW TRACK RECORD: Sam 1:44.242", 42, "", "x".repeat(500)];
  await appendFile(lapLogPath, lap(1) + "\n");
  await up.start();
  await up.flush();
  assert.deepEqual(said, ["[Track Limits] NEW TRACK RECORD: Sam 1:44.242", "x".repeat(200)]);

  // A reply without chat says nothing.
  await appendFile(lapLogPath, lap(2) + "\n");
  await up.flush();
  assert.equal(said.length, 2);
  await up.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("a half-written last line waits for the next flush", async () => {
  const { dir, site, lapLogPath, make } = await setup();
  await appendFile(lapLogPath, lap(1) + "\n" + lap(2).slice(0, 20));
  const up = make();
  await up.start();
  await up.flush();
  assert.equal(site.laps.length, 1);
  await appendFile(lapLogPath, lap(2).slice(20) + "\n");
  await up.flush();
  assert.equal(site.laps.length, 2);
  await up.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("server errors keep laps queued and retry; nothing is lost", async () => {
  const { dir, site, sink, lapLogPath, make } = await setup();
  await appendFile(lapLogPath, lap(1) + "\n");
  site.failNext(503, 2);
  const up = make();
  await up.start();
  await up.flush();
  assert.equal(site.laps.length, 0);
  assert.equal(up.stats.failures, 1);
  assert.ok(sink.entries.some((e) => e.msg.startsWith("lap upload failed")));
  await up.flush();
  await up.flush();
  assert.equal(site.laps.length, 1, "uploaded after the outage");
  assert.ok(sink.entries.some((e) => e.msg === "uploads working again"));
  await up.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("a batch the site rejects is parked in rejected-laps.jsonl and the queue moves on", async () => {
  const { dir, site, lapLogPath, make } = await setup();
  await appendFile(lapLogPath, [lap(1), lap(2), lap(3)].join("\n") + "\n");
  site.failNext(400, 1);
  const up = make();
  await up.start();
  await up.flush();
  assert.equal(site.laps.length, 1, "the next batch still went through");
  assert.equal(up.stats.rejected, 2);
  const rejected = (await readFile(join(dir, "rejected-laps.jsonl"), "utf8")).trim().split("\n");
  assert.equal(rejected.length, 2);
  await up.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("a disconnected server stops uploading and says how to fix it", async () => {
  const { dir, site, sink, lapLogPath, make } = await setup();
  site.validKeyHashes.clear();
  await appendFile(lapLogPath, lap(1) + "\n");
  const up = make();
  await up.start();
  await up.flush();
  assert.equal(up.stats.disconnected, true);
  assert.ok(sink.entries.some((e) => e.level === "error" && e.msg.includes("npm run setup")));
  // Laps stay in the file, ready for when it's reconnected.
  assert.match(await readFile(lapLogPath, "utf8"), /100001/);
  await up.stop();
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

test("heartbeats go one at a time, so the newest acServer status always arrives last", async (t) => {
  const { dir, site } = await setup();
  t.after(async () => {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  });
  let up = false;
  const uploader = new LapUploader(new TrackLimitsApi(site.url, KEY), createLogger({ name: "t", sinks: [memorySink()] }), {
    lapLogPath: join(dir, "laps.jsonl"),
    stateDir: dir,
    heartbeatMs: 0,
    getAcStatus: () => ({ up }),
  });
  // Startup: one heartbeat says "stopped"; acServer answers a moment later and another is requested.
  const first = uploader.heartbeat();
  up = true;
  const second = uploader.heartbeat();
  await Promise.all([first, second]);
  const sent = site.requests.filter((r) => r.path === "/api/v1/heartbeat").map((r) => r.body.acServer.up);
  assert.deepEqual(sent, [false, true], "sent in order, latest last");
  await uploader.stop();
});