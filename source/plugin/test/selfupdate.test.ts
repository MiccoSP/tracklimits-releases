import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetSha256, latestRelease } from "../src/updates.ts";
import { CRASH_WINDOW_MS, crashBudget, downloadRelease, sha256Hex, sidePaths, swapIn, wmiStartScript } from "../src/selfupdate.ts";
import { parseRunning } from "../src/install.ts";
import { isLinkArg, linkCommand, protocolRegArgs } from "../src/shortcuts.ts";

test("crash restarts: three in 15 minutes, then it stays stopped; old crashes are forgotten", () => {
  const t0 = 1_000_000_000;
  let times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = crashBudget(times, t0 + i * 60_000);
    assert.equal(r.allowed, true);
    times = r.times;
  }
  assert.equal(crashBudget(times, t0 + 4 * 60_000).allowed, false, "a fourth crash in the window isn't restarted");
  assert.equal(crashBudget(times, t0 + CRASH_WINDOW_MS + 3 * 60_000).allowed, true, "after the window it may restart again");
});

test("running-copy list keeps the command line (to tell background copies apart)", () => {
  const out = "12|C:\\x\\TrackLimits.exe|\"C:\\x\\TrackLimits.exe\" --background\r\n34|C:\\x\\TrackLimits.exe|\"C:\\x\\TrackLimits.exe\"\r\n99|C:\\x\\TrackLimits.exe|self\r\n";
  const r = parseRunning(out, 99);
  assert.deepEqual(r.map((p) => p.pid), [12, 34]);
  assert.ok(r[0].commandLine.includes("--background"));
  assert.ok(!r[1].commandLine.includes("--background"));
});

test("the website's Start link runs the installed exe in the background and isn't mistaken for a config file", () => {
  const exe = "C:\\Users\\me\\AppData\\Local\\TrackLimits\\TrackLimits.exe";
  assert.equal(linkCommand(exe), `"${exe}" --background "%1"`);
  const cmd = protocolRegArgs(exe).find((a) => a[1].endsWith("\\shell\\open\\command"));
  assert.ok(cmd?.includes(linkCommand(exe)));
  assert.ok(protocolRegArgs(exe).every((a) => a[1].startsWith("HKCU\\Software\\Classes\\tracklimits")), "per user, no admin");
  assert.equal(isLinkArg("tracklimits://start/"), true);
  assert.equal(isLinkArg("config.json"), false);
});

test("the background start goes through WMI, hidden, with paths safely quoted", () => {
  const s = wmiStartScript(`"C:\\Users\\O'Neil\\AppData\\Local\\TrackLimits\\TrackLimits.exe" --background`, "C:\\Users\\O'Neil\\AppData\\Local\\TrackLimits");
  assert.match(s, /ShowWindow = \[uint16\]0/);
  assert.match(s, /-ClassName Win32_Process -MethodName Create/);
  // A ' in a path is doubled inside PowerShell's single quotes, so it can't end the string early.
  assert.ok(s.includes(`CommandLine = '"C:\\Users\\O''Neil\\AppData\\Local\\TrackLimits\\TrackLimits.exe" --background'`));
  assert.ok(s.includes(`CurrentDirectory = 'C:\\Users\\O''Neil\\AppData\\Local\\TrackLimits'`));
});
import { installDir, planInstall } from "../src/install.ts";

const EXE = process.platform === "win32" ? "TrackLimits.exe" : "tracklimits";
const hash = (s: string) => sha256Hex(new TextEncoder().encode(s));

test("checksum comes from GitHub's digest, else from the release notes", () => {
  const h = "a".repeat(64);
  assert.equal(assetSha256("", "TrackLimits.exe", `sha256:${h}`), h);
  assert.equal(assetSha256(`notes\n\`\`\`\n${"b".repeat(64)}  TrackLimits.exe\n${"c".repeat(64)}  tracklimits\n\`\`\``, "tracklimits"), "c".repeat(64));
  assert.equal(assetSha256("nothing here", "TrackLimits.exe"), null);
});

test("latestRelease lists the files with their checksums", async () => {
  const fetch = async () =>
    new Response(JSON.stringify({ tag_name: "v0.5.1", body: "", assets: [{ name: "TrackLimits.exe", browser_download_url: "https://github.com/x/y/releases/download/v0.5.1/TrackLimits.exe", digest: `sha256:${"d".repeat(64)}` }] }), { status: 200 });
  const r = await latestRelease(fetch);
  assert.deepEqual(r, { version: "0.5.1", assets: [{ name: "TrackLimits.exe", url: "https://github.com/x/y/releases/download/v0.5.1/TrackLimits.exe", sha256: "d".repeat(64) }] });
});

function releaseFor(content: string, sha = hash(content), url = `https://github.com/x/y/releases/download/v9.9.9/${EXE}`) {
  return { version: "9.9.9", assets: [{ name: EXE, url, sha256: sha }] };
}

test("a download that matches its checksum is saved next to the running file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tl-upd-"));
  const exe = join(dir, EXE);
  const fetch = async () => new Response("NEW BUILD", { status: 200 });
  const next = await downloadRelease(fetch, releaseFor("NEW BUILD"), exe);
  assert.equal(next, sidePaths(exe).next);
  assert.equal(readFileSync(next, "utf8"), "NEW BUILD");
});

test("a download that doesn't match, has no checksum, or comes from elsewhere is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tl-upd-"));
  const exe = join(dir, EXE);
  const fetch = async () => new Response("TAMPERED", { status: 200 });
  await assert.rejects(downloadRelease(fetch, releaseFor("NEW BUILD", hash("NEW BUILD")), exe), /didn't match its checksum/);
  await assert.rejects(downloadRelease(fetch, { version: "9.9.9", assets: [{ name: EXE, url: "https://github.com/a", sha256: null }] }, exe), /checksum/);
  await assert.rejects(downloadRelease(fetch, releaseFor("TAMPERED", undefined, "https://evil.example/TrackLimits.exe"), exe), /Unexpected download address/);
  assert.equal(existsSync(sidePaths(exe).next), false);
});

test("swapping keeps the old file aside and puts the new one in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "tl-upd-"));
  const exe = join(dir, EXE);
  writeFileSync(exe, "OLD");
  writeFileSync(sidePaths(exe).next, "NEW");
  swapIn(exe, sidePaths(exe).next);
  assert.equal(readFileSync(exe, "utf8"), "NEW");
  assert.equal(readFileSync(sidePaths(exe).old, "utf8"), "OLD");
});

test("install folder is %LOCALAPPDATA%\\TrackLimits on Windows only", () => {
  assert.equal(installDir({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32"), join("C:\\Users\\a\\AppData\\Local", "TrackLimits"));
  assert.equal(installDir({}, "linux"), null);
});

test("install plan: a lone download is installed and then deleted", () => {
  const files = new Set<string>();
  const exists = (p: string) => files.has(p);
  const inst = join("C:", "Local", "TrackLimits");
  const plan = planInstall({ exePath: join("C:", "Downloads", "TrackLimits (3).exe"), installDir: inst, otherDirs: [], exists });
  assert.deepEqual(plan, { target: join(inst, "TrackLimits.exe"), settingsFrom: null, removeDownload: true });
});

test("install plan: settings come from next to the download, or from the old copy that is running", () => {
  const inst = join("C:", "Local", "TrackLimits");
  const dl = join("C:", "Downloads");
  const old = join("C:", "Docs", "Track Limits");
  const next = planInstall({ exePath: join(dl, "TrackLimits.exe"), installDir: inst, otherDirs: [], exists: (p) => p === join(dl, "config.json") });
  assert.equal(next?.settingsFrom, dl);
  assert.equal(next?.removeDownload, false, "a folder with settings in it is left alone");
  const running = planInstall({ exePath: join(dl, "TrackLimits (1).exe"), installDir: inst, otherDirs: [old], exists: (p) => p === join(old, "config.json") });
  assert.equal(running?.settingsFrom, old);
  const already = planInstall({ exePath: join(dl, "TrackLimits.exe"), installDir: inst, otherDirs: [old], exists: (p) => p === join(inst, "config.json") || p === join(old, "config.json") });
  assert.equal(already?.settingsFrom, null, "an installed copy keeps its own settings");
});

test("install plan: the installed copy, or no install folder, runs where it is", () => {
  const inst = join("C:", "Local", "TrackLimits");
  assert.equal(planInstall({ exePath: join(inst, "TrackLimits.exe"), installDir: inst, otherDirs: [], exists: () => false }), null);
  assert.equal(planInstall({ exePath: join("C:", "x", "TrackLimits.exe"), installDir: null, otherDirs: [], exists: () => false }), null);
});
