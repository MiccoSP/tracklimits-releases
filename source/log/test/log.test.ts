import assert from "node:assert/strict";
import { test } from "node:test";
import { Throttle, createLogger, formatPretty, memorySink, redact, serializeError } from "../src/index.ts";

test("redacts secret-looking keys and values, deeply", () => {
  const out = redact({
    apiKey: "tl_srv_abcdefghijklmnopqrstuvwxyz",
    nested: { SUPABASE_SERVICE_ROLE_KEY: "eyJhbGciOi.eyJzdWIiOi.abc", password: "hunter2", fine: "ok" },
    headers: { Authorization: "Bearer abc.def" },
    note: "used key tl_srv_abcdefghijklmnopqrstuvwxyz and Bearer xyz123 and eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl",
    steamId: "76561198000000001",
    empty: { token: "" },
  });
  assert.deepEqual(out, {
    apiKey: "[REDACTED]",
    nested: { SUPABASE_SERVICE_ROLE_KEY: "[REDACTED]", password: "[REDACTED]", fine: "ok" },
    headers: { Authorization: "[REDACTED]" },
    note: "used key tl_srv_[REDACTED] and Bearer [REDACTED] and [REDACTED_JWT]",
    steamId: "76561198000000001",
    empty: { token: "" },
  });
});

test("redacts new-format Supabase secret keys in free text", () => {
  assert.equal(redact("key=sb_secret_AbC123_xyz-9 ok"), "key=sb_secret_[REDACTED] ok");
});

test("redact survives cycles, bigint and huge arrays", () => {
  const a: Record<string, unknown> = { n: 10n, list: Array.from({ length: 60 }, (_, i) => i) };
  a.self = a;
  const out = redact(a) as Record<string, unknown>;
  assert.equal(out.self, "[Circular]");
  assert.equal(out.n, "10");
  assert.equal((out.list as unknown[]).length, 51);
});

test("errors are serialized with code and cause", () => {
  const inner = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const outer = new Error("could not save lap", { cause: inner });
  const s = serializeError(outer) as Record<string, any>;
  assert.equal(s.message, "could not save lap");
  assert.equal(s.cause.code, "ENOSPC");
  // Supabase-style plain object
  const pg = serializeError({ message: "duplicate key", code: "23505", details: "x" }) as Record<string, unknown>;
  assert.equal(pg.code, "23505");
});

test("logger respects level, merges child context, moves error -> err", () => {
  const sink = memorySink();
  const log = createLogger({ name: "t", level: "info", sinks: [sink] }).child({ requestId: "r1" });
  log.debug("hidden");
  log.error("boom", { error: new Error("bad"), apiKey: "tl_srv_secretsecretsecret" });
  assert.equal(sink.entries.length, 1);
  const e = sink.entries[0];
  assert.equal(e.requestId, "r1");
  assert.equal((e.err as { message: string }).message, "bad");
  assert.equal(e.error, undefined);
  assert.equal(e.apiKey, "[REDACTED]");
});

test("context can't overwrite the timestamp or level", () => {
  const sink = memorySink();
  createLogger({ name: "t", sinks: [sink] }).info("lap", { time: "6:59.500", level: "x" });
  const e = sink.entries[0];
  assert.match(e.time, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(e.level, "info");
  assert.equal(e.field_time, "6:59.500");
});

test("a throwing sink never throws into the caller", () => {
  const log = createLogger({
    name: "t",
    sinks: [
      () => {
        throw new Error("sink broken");
      },
    ],
  });
  const orig = console.error;
  console.error = () => {};
  try {
    assert.doesNotThrow(() => log.error("still fine"));
  } finally {
    console.error = orig;
  }
});

test("pretty format is one readable line", () => {
  const line = formatPretty({ time: "2026-12-02T20:01:02.123Z", level: "info", logger: "plugin", msg: "lap captured", driver: "Alex Smith", ms: 419500 });
  assert.equal(line, '2026-12-02 20:01:02.123 INFO  [plugin] lap captured driver="Alex Smith" ms=419500');
});

test("throttle logs first, counts the rest", () => {
  const t = new Throttle();
  assert.equal(t.hit("send"), true);
  assert.equal(t.hit("send"), false);
  assert.equal(t.hit("send"), false);
  assert.deepEqual(t.flush(), { send: 2 });
  assert.equal(t.hit("send"), true);
});
