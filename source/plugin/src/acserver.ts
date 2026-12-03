import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

// Starting and stopping the AC dedicated server process. Only ever touches the acServer executable in
// the configured server folder: processes are matched by their full executable path, never by name alone,
// so other AC servers on the same machine are left alone.

const run = promisify(execFile);

export function acServerExecutable(serverDir: string): string {
  return resolve(serverDir, process.platform === "win32" ? "acServer.exe" : "acServer");
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** PIDs of acServer processes started from this folder (whoever started them). */
export async function findAcServerPids(serverDir: string): Promise<number[]> {
  const exe = acServerExecutable(serverDir);
  if (process.platform === "win32") {
    // Win32_Process has the full executable path; tasklist doesn't.
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='acServer.exe'\" | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)\" }";
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 15_000 });
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf("|");
        return { pid: Number(l.slice(0, i)), path: l.slice(i + 1) };
      })
      .filter((p) => Number.isInteger(p.pid) && p.path && samePath(p.path, exe))
      .map((p) => p.pid);
  }
  // Linux: /proc/<pid>/exe points at the running binary.
  const pids: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (samePath(readlinkSync(`/proc/${d}/exe`), exe)) pids.push(Number(d));
    } catch {
      /* not ours to read, or gone */
    }
  }
  return pids;
}

export interface StartResult {
  pid: number;
  /** Resolves if the process exits (e.g. bad config), with its exit code. */
  exited: Promise<number | null>;
}

/**
 * Starts acServer in its own folder, detached: it keeps running if the plugin stops.
 * Its console output is appended to consoleLog, so startup problems can be read later.
 */
export function startAcServer(serverDir: string, consoleLog: string): StartResult {
  const exe = acServerExecutable(serverDir);
  if (!existsSync(exe)) throw new Error(`acServer not found at ${exe}`);
  mkdirSync(dirname(consoleLog), { recursive: true });
  const fd = openSync(consoleLog, "a");
  try {
    const child = spawn(exe, [], { cwd: serverDir, detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
    const exited = new Promise<number | null>((res) => {
      child.once("exit", (code) => res(code));
      child.once("error", () => res(-1));
    });
    child.unref();
    if (!child.pid) throw new Error("acServer did not start (no process id)");
    return { pid: child.pid, exited };
  } finally {
    closeSync(fd);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stops every acServer running from this folder. Returns how many were stopped. */
export async function stopAcServer(serverDir: string, timeoutMs = 10_000): Promise<number> {
  const pids = await findAcServerPids(serverDir);
  if (!pids.length) return 0;
  for (const pid of pids) {
    try {
      if (process.platform === "win32") await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
      else process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await findAcServerPids(serverDir)).length === 0) return pids.length;
    await sleep(300);
  }
  if (process.platform !== "win32") for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  if ((await findAcServerPids(serverDir)).length) throw new Error("acServer didn't stop in time");
  return pids.length;
}

/** The last few lines of the console log, for error messages ("why didn't it start?"). */
export function tailLog(path: string, lines = 6): string {
  try {
    const size = statSync(path).size;
    const text = readFileSync(path, "utf8").slice(Math.max(0, size - 8192));
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export const consoleLogPath = (logDir: string) => join(logDir || "data/logs", "acserver-console.log");
