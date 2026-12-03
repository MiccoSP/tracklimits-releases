import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Logger } from "@tracklimits/log";

// Start the plugin automatically, so laps keep being recorded after a reboot without anyone opening it.
//   Windows: the current user's "Run" registry entry, which starts it when you sign in. Needs no admin
//            rights (a log-on Scheduled Task does) and shows up in Task Manager → Startup apps.
//   Linux:   a systemd user service (and, if you want it without logging in, `loginctl enable-linger`).

const run = promisify(execFile);
export const TASK_NAME = "Track Limits";
export const UNIT_NAME = "tracklimits.service";
export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** The sign-in command: runs in the background, so no window opens at sign-in. Quoted for folders with spaces. */
export const windowsRunCommand = (exePath: string) => `"${exePath}" --background`;

/** reg.exe arguments that add the sign-in entry. */
export function windowsRunArgs(exePath: string): string[] {
  return ["add", RUN_KEY, "/v", TASK_NAME, "/t", "REG_SZ", "/d", windowsRunCommand(exePath), "/f"];
}

/** The sign-in entry's current command, or null if there is none (Windows). */
export async function windowsRunValue(): Promise<string | null> {
  try {
    const { stdout } = await run("reg.exe", ["query", RUN_KEY, "/v", TASK_NAME], { windowsHide: true });
    const m = /REG_\w+\s+(.+)$/m.exec(stdout);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Older versions started without --background (in a window people closed). If the sign-in entry exists
 * but isn't the current command for this file, rewrite it. Returns true when it changed something.
 */
export async function refreshWindowsAutostart(exePath: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const current = await windowsRunValue();
  if (current === null || current === windowsRunCommand(exePath)) return false;
  // Only fix our own entry: a copy run from somewhere else (--here) must not take it over.
  const path = /^"([^"]+)"|^(\S+)/.exec(current);
  const entryExe = path?.[1] ?? path?.[2] ?? "";
  if (resolve(entryExe).toLowerCase() !== resolve(exePath).toLowerCase()) return false;
  await run("reg.exe", windowsRunArgs(exePath), { windowsHide: true });
  return true;
}

/** The systemd user unit for the Linux build. */
export function linuxUnit(exePath: string, workDir: string): string {
  return [
    "[Unit]",
    "Description=Track Limits plugin (Assetto Corsa lap capture)",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${exePath}`,
    `WorkingDirectory=${workDir}`,
    "Restart=on-failure",
    "RestartSec=10",
    "Environment=TRACKLIMITS_NO_BROWSER=1",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export async function isAutostartSet(): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      try {
        await run("reg.exe", ["query", RUN_KEY, "/v", TASK_NAME], { windowsHide: true });
      } catch {
        // Set up by an older version (a Scheduled Task, when it was run as administrator).
        await run("schtasks.exe", ["/Query", "/TN", TASK_NAME], { windowsHide: true });
      }
      return true;
    }
    await run("systemctl", ["--user", "is-enabled", UNIT_NAME]);
    return true;
  } catch {
    return false;
  }
}

/** Sets it up. Returns what to tell the user. Throws with a plain message if it couldn't. */
export async function enableAutostart(exePath: string, workDir: string, log: Logger): Promise<string> {
  if (process.platform === "win32") {
    await run("reg.exe", windowsRunArgs(exePath), { windowsHide: true });
    log.info("autostart set: Windows sign-in (Run key)", { name: TASK_NAME, exePath });
    return `Track Limits will start when you sign in to Windows.\n      To turn it off: Task Manager → Startup apps → "${TASK_NAME}" → Disable.`;
  }
  if (process.platform === "linux") {
    const dir = join(homedir(), ".config", "systemd", "user");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, UNIT_NAME), linuxUnit(exePath, workDir));
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", UNIT_NAME]);
    log.info("autostart set: systemd user service", { unit: UNIT_NAME, exePath });
    return [
      `Track Limits will start with your user session (systemd: ${UNIT_NAME}).`,
      "To keep it running after you log out, or on a server nobody logs in to, run once:",
      "  sudo loginctl enable-linger $USER",
      `Logs: journalctl --user -u ${UNIT_NAME} -f`,
    ].join("\n      ");
  }
  throw new Error(`Starting automatically isn't supported on ${process.platform} yet.`);
}
