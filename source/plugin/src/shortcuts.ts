import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

// Easy ways to start the installed Windows plugin, the way other apps do it (per user, no admin):
//   - a Start menu entry, "Track Limits"
//   - a tracklimits:// link, so the "Start plugin" button on the website works on the server PC
//     (the browser asks "Open Track Limits?" first).

const run = promisify(execFile);
export const LINK_SCHEME = "tracklimits";
export const PROTOCOL_KEY = `HKCU\\Software\\Classes\\${LINK_SCHEME}`;

export function startMenuShortcutPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.APPDATA ? join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Track Limits.lnk") : null;
}

/** The command a tracklimits:// link runs: starts in the background (or does nothing if it's already running). */
export const linkCommand = (exePath: string) => `"${exePath}" --background "%1"`;

/** reg.exe calls that register the link (each one: arguments for reg.exe). */
export function protocolRegArgs(exePath: string): string[][] {
  return [
    ["add", PROTOCOL_KEY, "/ve", "/d", "URL:Track Limits", "/f"],
    ["add", PROTOCOL_KEY, "/v", "URL Protocol", "/d", "", "/f"],
    ["add", `${PROTOCOL_KEY}\\DefaultIcon`, "/ve", "/d", `"${exePath}",0`, "/f"],
    ["add", `${PROTOCOL_KEY}\\shell\\open\\command`, "/ve", "/d", linkCommand(exePath), "/f"],
  ];
}

/** True for an argument a tracklimits:// link added (it's not a config file). */
export const isLinkArg = (a: string) => a.toLowerCase().startsWith(`${LINK_SCHEME}:`);

async function currentLinkCommand(): Promise<string | null> {
  try {
    const { stdout } = await run("reg.exe", ["query", `${PROTOCOL_KEY}\\shell\\open\\command`, "/ve"], { windowsHide: true });
    return /REG_\w+\s+(.+)$/m.exec(stdout)?.[1].trim() ?? null;
  } catch {
    return null;
  }
}

/** Creates (or re-points) the Start menu entry and the link. Returns what changed, for the log. */
export async function ensureShortcuts(exePath: string): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const changed: string[] = [];

  if ((await currentLinkCommand()) !== linkCommand(exePath)) {
    for (const args of protocolRegArgs(exePath)) await run("reg.exe", args, { windowsHide: true });
    changed.push("tracklimits:// link");
  }

  const lnk = startMenuShortcutPath();
  if (lnk && !existsSync(lnk)) {
    const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const ps = [
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${sq(lnk)})`,
      `$s.TargetPath = ${sq(exePath)}`,
      `$s.WorkingDirectory = ${sq(dirname(exePath))}`,
      `$s.Description = 'Start Track Limits, or see whether it is running'`,
      `$s.Save()`,
    ].join("; ");
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 30_000 });
    changed.push("Start menu entry");
  }
  return changed;
}
