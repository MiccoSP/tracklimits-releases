import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseLibraryFolders, parseServerCfg } from "./servercfg.ts";
import type { ServerCfg } from "./servercfg.ts";

const run = promisify(execFile);

export interface FoundServer {
  /** The AC server folder (contains cfg/server_cfg.ini and content/). */
  path: string;
  cfgPath: string;
  cfg: ServerCfg;
}

export function serverCfgPath(serverDir: string): string {
  return join(serverDir, "cfg", "server_cfg.ini");
}

export function readServer(dir: string): FoundServer | null {
  const cfgPath = serverCfgPath(dir);
  if (!existsSync(cfgPath)) return null;
  try {
    return { path: resolve(dir), cfgPath, cfg: parseServerCfg(readFileSync(cfgPath, "utf8")) };
  } catch {
    return null;
  }
}

async function regValue(key: string, name: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await run("reg", ["query", key, "/v", name], { windowsHide: true, timeout: 5000 });
    const m = new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`).exec(stdout);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/** Steam install folders: registry first, then the usual places. */
async function steamRoots(): Promise<string[]> {
  const roots = [
    await regValue("HKCU\\Software\\Valve\\Steam", "SteamPath"),
    await regValue("HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam", "InstallPath"),
    "C:\\Program Files (x86)\\Steam",
    "C:\\Program Files\\Steam",
    join(homedir(), ".steam", "steam"),
    join(homedir(), ".local", "share", "Steam"),
  ];
  return [...new Set(roots.filter((r): r is string => !!r).map((r) => resolve(r.replace(/\//g, process.platform === "win32" ? "\\" : "/"))))];
}

/**
 * Finds AC dedicated server folders on this PC, most likely first:
 *  1. the folder the plugin runs in, or one of its parents (plugin dropped into the server folder)
 *  2. every Steam library: steamapps/common/assettocorsa/server
 */
export async function findAcServers(startDir = process.cwd()): Promise<FoundServer[]> {
  const candidates: string[] = [];
  let dir = resolve(startDir);
  for (let i = 0; i < 5; i++) {
    candidates.push(dir, join(dir, "server"));
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const root of await steamRoots()) {
    const libs = [root];
    const vdf = join(root, "steamapps", "libraryfolders.vdf");
    if (existsSync(vdf)) {
      try {
        libs.push(...parseLibraryFolders(readFileSync(vdf, "utf8")));
      } catch {
        /* unreadable: just use the root */
      }
    }
    for (const lib of libs) candidates.push(join(lib, "steamapps", "common", "assettocorsa", "server"));
  }

  const seen = new Set<string>();
  const found: FoundServer[] = [];
  for (const c of candidates) {
    const key = resolve(c).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const s = readServer(c);
    if (s) found.push(s);
  }
  return found;
}
