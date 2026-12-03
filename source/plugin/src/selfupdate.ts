import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Fetch, ReleaseInfo } from "./updates.ts";

// Replacing the running plugin with a newer release, without the owner doing anything.
//   1. download the new file next to this one (TrackLimits.new.exe) and check its SHA-256 against the release
//   2. check it really runs (`--version` prints the expected version)
//   3. rename the running file to TrackLimits.old.exe (Windows allows renaming a running exe) and put the new one in its place
//   4. stop listening, start the new file, exit. The new one deletes the .old file when it starts.
// acServer isn't touched: it runs on its own, and the new plugin picks it up again within seconds.

const run = promisify(execFile);

/** The release file for this platform. */
export const ASSET_NAME = process.platform === "win32" ? "TrackLimits.exe" : "tracklimits";

export function sidePaths(exePath: string): { next: string; old: string } {
  const dir = dirname(exePath);
  const win = process.platform === "win32";
  return { next: join(dir, win ? "TrackLimits.new.exe" : "tracklimits.new"), old: join(dir, win ? "TrackLimits.old.exe" : "tracklimits.old") };
}

export const sha256Hex = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Downloads the release file and checks it. Returns the path of the verified new file. Throws with a plain message. */
export async function downloadRelease(fetchFn: Fetch, release: ReleaseInfo, exePath: string, assetName = ASSET_NAME): Promise<string> {
  const asset = release.assets.find((a) => a.name === assetName);
  if (!asset) throw new Error(`Release ${release.version} has no ${assetName}.`);
  if (!asset.sha256) throw new Error(`Release ${release.version} doesn't say the checksum of ${assetName}, so it isn't installed automatically.`);
  if (!/^https:\/\/(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//.test(asset.url))
    throw new Error(`Unexpected download address for ${assetName}.`);
  const res = await fetchFn(asset.url, { redirect: "follow", signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok) throw new Error(`Downloading ${release.version} failed (${res.status}).`);
  const data = new Uint8Array(await res.arrayBuffer());
  const got = sha256Hex(data);
  if (got !== asset.sha256) throw new Error(`The download of ${release.version} didn't match its checksum, so it wasn't installed.`);
  const { next } = sidePaths(exePath);
  writeFileSync(next, data);
  if (process.platform !== "win32") chmodSync(next, 0o755);
  return next;
}

/** Runs `<file> --version` and checks it prints `version`. */
export async function checkRuns(file: string, version: string): Promise<void> {
  let out = "";
  try {
    out = (await run(file, ["--version"], { windowsHide: true, timeout: 30_000 })).stdout;
  } catch (err) {
    throw new Error(`The new version didn't start (${(err as Error).message.split("\n")[0]}), so it wasn't installed.`);
  }
  if (!out.includes(version)) throw new Error(`The new file says it is "${out.trim()}", not ${version}, so it wasn't installed.`);
}

/** Puts `next` where `exePath` is, keeping the running file as .old. Undoes itself if the second step fails. */
export function swapIn(exePath: string, next: string): void {
  const { old } = sidePaths(exePath);
  rmSync(old, { force: true });
  renameSync(exePath, old);
  try {
    renameSync(next, exePath);
  } catch (err) {
    renameSync(old, exePath);
    throw err;
  }
}

/** Removes the file a previous update left behind (retrying: the old process may still be exiting). */
export async function cleanupAfterUpdate(exePath: string, tries = 20): Promise<void> {
  const { old, next } = sidePaths(exePath);
  for (const f of [old, next]) {
    for (let i = 0; i < tries && existsSync(f); i++) {
      try {
        rmSync(f, { force: true });
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}

/** Quotes one argument for a Windows command line (paths can't contain quotes, so this is enough). */
const q = (s: string) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, "")}"` : s);

/**
 * Starts `exePath` in a new window (Windows) and returns right away. The caller exits afterwards.
 * Linux under systemd: nothing is started; the caller exits with RESTART_EXIT_CODE and systemd starts us again.
 */
export function launch(exePath: string, args: string[], cwd = dirname(exePath)): "started" | "systemd" {
  if (process.platform === "win32") {
    // `start` opens a new console window for it, like double-clicking; cmd itself stays hidden.
    const line = `/d /s /c "start "Track Limits" ${q(exePath)}${args.map((a) => " " + q(a)).join("")}"`;
    spawn("cmd.exe", [line], { cwd, detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true }).unref();
    return "started";
  }
  if (process.env.INVOCATION_ID) return "systemd";
  spawn(exePath, args, { cwd, detached: true, stdio: "inherit" }).unref();
  return "started";
}

/** The flag that makes the Windows build run without a window. */
export const BACKGROUND_FLAG = "--background";

/** The PowerShell that starts a command through Windows' process service (WMI), with its window hidden. */
export function wmiStartScript(commandLine: string, cwd: string): string {
  const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return [
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${sq(commandLine)}; CurrentDirectory = ${sq(cwd)}; ProcessStartupInformation = $si }`,
    "if ($r.ReturnValue -ne 0) { throw \"Win32_Process.Create returned $($r.ReturnValue)\" }",
    "$r.ProcessId",
  ].join("; ");
}

/**
 * Windows: starts `exePath` in the background with no window, so nothing on screen can be closed by
 * accident. It logs to data/logs and shows its status on the website.
 * It's started by Windows' process service rather than as our child: a child would belong to whatever
 * window or terminal opened us, and closing that can take every process it started down with it.
 * (Started hidden, the new copy still has a console; with --background it moves to a console-less copy.)
 */
export async function launchInBackground(exePath: string, args: string[], cwd = dirname(exePath)): Promise<void> {
  const withFlag = args.includes(BACKGROUND_FLAG) ? args : [...args, BACKGROUND_FLAG];
  const commandLine = [exePath, ...withFlag].map(q).join(" ");
  try {
    const script = Buffer.from(wmiStartScript(commandLine, cwd), "utf16le").toString("base64");
    await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], { windowsHide: true, timeout: 30_000 });
  } catch {
    // No WMI (locked-down PC): a detached child is the next best thing.
    spawn(exePath, withFlag, { cwd, detached: true, stdio: "ignore", windowsHide: true }).unref();
  }
}

/** For a copy that already runs with --background: continue as a console-less copy of itself. */
export function detachFromConsole(exePath: string, args: string[], cwd = dirname(exePath)): void {
  spawn(exePath, args, { cwd, detached: true, stdio: "ignore", windowsHide: true }).unref();
}

/** At most this many automatic restarts in CRASH_WINDOW_MS; after that it stays stopped (and the site shows it offline). */
export const MAX_CRASH_RESTARTS = 3;
export const CRASH_WINDOW_MS = 15 * 60_000;

/** Whether another crash restart is allowed now, given earlier ones; returns the list to save. */
export function crashBudget(earlier: number[], now: number): { allowed: boolean; times: number[] } {
  const recent = earlier.filter((t) => now - t < CRASH_WINDOW_MS);
  if (recent.length >= MAX_CRASH_RESTARTS) return { allowed: false, times: recent };
  return { allowed: true, times: [...recent, now] };
}

/** Exit code that makes the systemd unit (Restart=on-failure) start the updated file. */
export const RESTART_EXIT_CODE = 75;
