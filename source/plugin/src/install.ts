import { execFile } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isNewer } from "./updates.ts";

// The Windows download installs itself, so people never have to choose a folder or tidy up Downloads:
// whatever TrackLimits*.exe they open copies itself to %LOCALAPPDATA%\TrackLimits\TrackLimits.exe and
// starts from there. Opening a newer download also closes the old Track Limits window, takes over its
// settings and lap queue, and keeps "start with Windows" pointing at the right file. So updating by
// hand is just "download and open".
// `--here` (or TRACKLIMITS_PORTABLE=1) runs the file where it is instead.

const run = promisify(execFile);

export const INSTALLED_NAME = "TrackLimits.exe";

/** %LOCALAPPDATA%\TrackLimits on Windows; null elsewhere (Linux runs where it's put). */
export function installDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  if (platform !== "win32" || !env.LOCALAPPDATA) return null;
  return join(env.LOCALAPPDATA, "TrackLimits");
}

export const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

export interface RunningPlugin {
  pid: number;
  path: string;
  commandLine: string;
}

/** Parses "pid|path|command line" lines. */
export function parseRunning(stdout: string, selfPid: number): RunningPlugin[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [pid, path, ...rest] = l.split("|");
      return { pid: Number(pid), path: path ?? "", commandLine: rest.join("|") };
    })
    .filter((p) => Number.isInteger(p.pid) && p.pid !== selfPid && p.path);
}

/** Other Track Limits plugins running on this PC (any TrackLimits*.exe), not counting this process. */
export async function otherRunningPlugins(selfPid = process.pid): Promise<RunningPlugin[]> {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'TrackLimits%.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)|$($_.CommandLine)\" }";
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 20_000 });
    return parseRunning(stdout, selfPid);
  } catch {
    return [];
  }
}

export interface InstallPlan {
  /** Where the installed copy goes. */
  target: string;
  /** Folder with an existing config.json (and data/) to take over, if the install folder has none yet. */
  settingsFrom: string | null;
  /** Delete the downloaded file once the installed copy runs: true when it was a lone download. */
  removeDownload: boolean;
}

/**
 * What to do when the downloadable build starts from `exePath`. null = run right here
 * (it's already the installed copy, or there's nowhere to install to).
 */
export function planInstall(o: {
  exePath: string;
  installDir: string | null;
  /** Folders of other running Track Limits plugins (an older version still open). */
  otherDirs: string[];
  exists: (path: string) => boolean;
}): InstallPlan | null {
  if (!o.installDir) return null;
  const here = dirname(o.exePath);
  if (samePath(here, o.installDir)) return null;
  const target = join(o.installDir, INSTALLED_NAME);
  let settingsFrom: string | null = null;
  if (!o.exists(join(o.installDir, "config.json"))) {
    settingsFrom = [here, ...o.otherDirs].find((d) => !samePath(d, o.installDir!) && o.exists(join(d, "config.json"))) ?? null;
  }
  const removeDownload = !o.exists(join(here, "config.json")) && /^TrackLimits.*\.exe$/i.test(basename(o.exePath));
  return { target, settingsFrom, removeDownload };
}

/** The version a Track Limits file says it is, or null. */
export async function fileVersion(file: string): Promise<string | null> {
  try {
    const { stdout } = await run(file, ["--version"], { windowsHide: true, timeout: 30_000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function stop(pid: number): Promise<void> {
  try {
    await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
  } catch {
    /* already gone */
  }
}

export interface InstallOutcome {
  /** Installed (or kept) copy to start. */
  target: string;
  /** What happened, for the window before it closes. */
  lines: string[];
}

/**
 * Carries out the plan: closes older Track Limits windows, copies this file into place (unless the installed
 * one is newer), takes over settings, and re-points "start with Windows". Throws with a plain message.
 */
export async function install(plan: InstallPlan, o: { exePath: string; version: string; others: RunningPlugin[]; repointAutostart: (target: string) => Promise<void> }): Promise<InstallOutcome> {
  const lines: string[] = [];
  const dir = dirname(plan.target);
  mkdirSync(dir, { recursive: true });

  const installedVersion = existsSync(plan.target) ? await fileVersion(plan.target) : null;
  const keepInstalled = installedVersion !== null && isNewer(installedVersion, o.version);

  for (const p of o.others) await stop(p.pid);
  if (o.others.length) lines.push(`Closed the Track Limits that was already running.`);

  if (keepInstalled) {
    lines.push(`Track Limits ${installedVersion} is already installed (newer than this download), so that one is used.`);
  } else {
    if (existsSync(plan.target)) {
      // A running copy can't be overwritten but can be renamed out of the way.
      const old = join(dir, "TrackLimits.old.exe");
      rmSync(old, { force: true });
      renameSync(plan.target, old);
    }
    copyFileSync(o.exePath, plan.target);
    lines.push(installedVersion ? `Updated Track Limits ${installedVersion} → ${o.version}.` : `Installed Track Limits ${o.version}.`);
  }

  if (plan.settingsFrom) {
    copyFileSync(join(plan.settingsFrom, "config.json"), join(dir, "config.json"));
    const data = join(plan.settingsFrom, "data");
    if (existsSync(data)) cpSync(data, join(dir, "data"), { recursive: true, force: false, errorOnExist: false });
    lines.push(`Kept your settings and lap queue from ${plan.settingsFrom}.`);
  }

  try {
    await o.repointAutostart(plan.target);
  } catch {
    /* not set up, or couldn't: the installed copy offers it again */
  }
  return { target: plan.target, lines };
}
