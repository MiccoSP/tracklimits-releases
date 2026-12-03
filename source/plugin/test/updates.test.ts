import { test } from "node:test";
import assert from "node:assert/strict";
import type { Logger } from "@tracklimits/log";
import { UpdateChecker, isNewer, latestVersion, parseVersion, RELEASES_REPO } from "../src/updates.ts";

function capture() {
  const lines: { level: string; msg: string }[] = [];
  const at = (level: string) => (msg: string) => void lines.push({ level, msg });
  const log = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error"), fatal: at("fatal"), child: () => log } as unknown as Logger;
  return { log, lines };
}

/** A stand-in for GitHub's "latest release" endpoint. */
function github(answer: { status: number; tag?: string } | "offline") {
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    if (answer === "offline") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(answer.tag ? { tag_name: answer.tag } : { message: "Not Found" }), { status: answer.status });
  };
  return { fetch, urls };
}

test("versions compare as numbers", () => {
  assert.deepEqual(parseVersion("v1.2.3"), [1, 2, 3]);
  assert.deepEqual(parseVersion("1.2"), [1, 2, 0]);
  assert.equal(parseVersion("1.2.3-beta"), null);
  assert.equal(isNewer("0.10.0", "0.9.0"), true);
  assert.equal(isNewer("v0.4.1", "0.4.0"), true);
  assert.equal(isNewer("0.4.0", "0.4.0"), false);
  assert.equal(isNewer("0.3.9", "0.4.0"), false);
  assert.equal(isNewer("nonsense", "0.4.0"), false);
});

test("reads the newest published release from the downloads repository", async () => {
  const gh = github({ status: 200, tag: "v0.5.0" });
  assert.equal(await latestVersion(gh.fetch), "0.5.0");
  assert.equal(gh.urls[0], `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`);
  assert.equal(await latestVersion(github({ status: 404 }).fetch), null, "nothing published yet");
  await assert.rejects(latestVersion(github({ status: 500 }).fetch));
});

test("tells the owner once per new version, with where to get it", async () => {
  const { log, lines } = capture();
  const checker = new UpdateChecker({ fetch: github({ status: 200, tag: "v0.5.0" }).fetch, current: "0.4.0", downloadUrl: "https://t.example/download", log });
  assert.equal(await checker.check(), "0.5.0");
  await checker.check();
  const warns = lines.filter((l) => l.level === "warn");
  assert.equal(warns.length, 1, "not repeated every day for the same version");
  assert.match(warns[0].msg, /0\.5\.0 is out \(you have 0\.4\.0\).*https:\/\/t\.example\/download/);
});

test("stays quiet when up to date, when nothing is published, and when offline", async () => {
  for (const answer of [{ status: 200, tag: "v0.4.0" }, { status: 404 }, "offline" as const]) {
    const { log, lines } = capture();
    const checker = new UpdateChecker({ fetch: github(answer).fetch, current: "0.4.0", downloadUrl: "x", log });
    assert.equal(await checker.check(), null);
    assert.deepEqual(lines.filter((l) => l.level !== "debug"), [], JSON.stringify(answer));
  }
});
