import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import type { Level } from "@tracklimits/log";

export interface RelayTarget {
  /** Name for logs, e.g. "stracker". */
  name: string;
  /** Port the downstream plugin listens on (its "plugin port"). We forward every server packet here. */
  forwardPort: number;
  /**
   * Optional. Port we listen on for the downstream plugin's commands.
   * Usually not needed: the AC server accepts commands from any local plugin directly,
   * so sTracker/KissMyRank can keep sending to UDP_PLUGIN_LOCAL_PORT unchanged.
   */
  commandPort?: number;
  host?: string;
}

export interface PluginConfig {
  /** Track Limits website. */
  siteUrl: string;
  /** This server's key, written by setup when you connect it to Track Limits. Keep it private. */
  apiKey?: string;
  /** The AC dedicated server folder (contains cfg/server_cfg.ini). Found by setup. */
  acServerPath?: string;
  /** Must equal UDP_PLUGIN_ADDRESS port in server_cfg.ini. The server sends events here. */
  listenPort: number;
  /** AC server host. */
  serverHost: string;
  /** Must equal UDP_PLUGIN_LOCAL_PORT in server_cfg.ini. We send commands here. 0 = don't send commands. */
  serverCommandPort: number;
  /** Only accept packets from these addresses (hosted servers in the cloud ingest). Empty/absent = any. */
  allowedSourceIps?: string[];
  /** Highest car slot to poll on startup (MAX_CLIENTS). */
  maxCars: number;
  /** Where captured laps are appended as JSON lines (also the upload queue). */
  lapLogPath: string;
  /** Optional AC server "content" folder, for mod checksums. */
  contentPath?: string;
  /** Downstream plugins (sTracker, KissMyRank...) to keep working. */
  relays: RelayTarget[];
  /** Announce laps in-game chat. */
  announceInChat: boolean;
  /** Folder for rotating log files. "" disables file logging. */
  logDir: string;
  /** debug | info | warn | error */
  logLevel: Level;
  /** How often to log a health summary (seconds). 0 disables. */
  healthIntervalSec: number;
  /** How often to tell the site we're alive and whether acServer is running (seconds). 0 disables. */
  heartbeatSec: number;
  /** How often to ask acServer for its session info, to know it's still running (seconds). 0 disables. */
  probeIntervalSec: number;
  /**
   * Let the server's owner start, stop and restart acServer, and switch its track and cars, from the
   * Track Limits website. OFF unless turned on here, on this PC (setup, or TrackLimits.exe --website-control on).
   * The website can't turn it on. Replaces the old "remoteControl" setting, which is ignored.
   */
  websiteControl: boolean;
  /** Check once a day whether a newer plugin is out, and say so in the log. Only reads a version number. */
  checkForUpdates: boolean;
  /**
   * Install new versions by itself (the downloadable build only), when nobody is driving.
   * acServer keeps running; the plugin restarts in a few seconds. false = only say an update is out.
   */
  autoUpdate: boolean;
}

// Release builds bake the public site address in (tools/build-exe.ts --site-url replaces this name).
// Run from source, it isn't defined and the default is a local dev server.
// Either way, the TRACKLIMITS_URL environment variable or "siteUrl" in config.json overrides it.
declare const __TRACKLIMITS_SITE_URL__: string | undefined;
export const BUILT_SITE_URL = typeof __TRACKLIMITS_SITE_URL__ === "string" ? __TRACKLIMITS_SITE_URL__ : undefined;
export const DEFAULT_SITE_URL = process.env.TRACKLIMITS_URL ?? BUILT_SITE_URL ?? "http://localhost:3000";

export const DEFAULT_CONFIG: PluginConfig = {
  siteUrl: DEFAULT_SITE_URL,
  listenPort: 12000,
  serverHost: "127.0.0.1",
  serverCommandPort: 11000,
  maxCars: 32,
  lapLogPath: "data/laps.jsonl",
  relays: [],
  announceInChat: false,
  logDir: "data/logs",
  logLevel: "info",
  healthIntervalSec: 300,
  heartbeatSec: 60,
  probeIntervalSec: 15,
  websiteControl: false,
  checkForUpdates: true,
  autoUpdate: true,
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const isPort = (v: unknown) => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;

/** Returns a list of human-readable problems, empty when the config is usable. */
export function validateConfig(c: PluginConfig): string[] {
  const problems: string[] = [];
  if (!isPort(c.listenPort)) problems.push(`listenPort must be a port number (1-65535), got ${JSON.stringify(c.listenPort)}`);
  if (!isPort(c.serverCommandPort) && c.serverCommandPort !== 0) problems.push(`serverCommandPort must be a port number (or 0 to send no commands), got ${JSON.stringify(c.serverCommandPort)}`);
  if (c.listenPort === c.serverCommandPort) problems.push("listenPort and serverCommandPort must differ (UDP_PLUGIN_ADDRESS vs UDP_PLUGIN_LOCAL_PORT)");
  if (!Number.isInteger(c.maxCars) || c.maxCars < 1 || c.maxCars > 255) problems.push("maxCars must be 1-255");
  if (typeof c.serverHost !== "string" || !c.serverHost) problems.push("serverHost must be a host name or IP");
  if (typeof c.lapLogPath !== "string" || !c.lapLogPath) problems.push("lapLogPath must be a file path");
  if (!["debug", "info", "warn", "error", "fatal"].includes(c.logLevel)) problems.push("logLevel must be debug, info, warn or error");
  if (typeof c.siteUrl !== "string" || !/^https?:\/\/[^\s/]+/.test(c.siteUrl)) problems.push(`siteUrl must look like https://example.com, got ${JSON.stringify(c.siteUrl)}`);
  if (c.apiKey !== undefined && !/^tl_srv_[A-Za-z0-9_-]{20,}$/.test(c.apiKey)) problems.push("apiKey doesn't look like a Track Limits server key (tl_srv_...). Run setup again to reconnect.");
  if (typeof c.websiteControl !== "boolean") problems.push("websiteControl must be true or false");
  if (typeof c.checkForUpdates !== "boolean") problems.push("checkForUpdates must be true or false");
  if (typeof c.autoUpdate !== "boolean") problems.push("autoUpdate must be true or false");
  for (const k of ["healthIntervalSec", "heartbeatSec", "probeIntervalSec"] as const)
    if (!Number.isFinite(c[k]) || c[k] < 0) problems.push(`${k} must be a number of seconds (0 to turn it off)`);
  if (!Array.isArray(c.relays)) problems.push("relays must be a list");
  else {
    const used = new Set([c.listenPort]);
    c.relays.forEach((r, i) => {
      const label = `relays[${i}] (${r?.name ?? "unnamed"})`;
      if (!r?.name) problems.push(`${label}: name is required`);
      if (!isPort(r?.forwardPort)) problems.push(`${label}: forwardPort must be a port number`);
      if (r?.forwardPort === c.listenPort) problems.push(`${label}: forwardPort can't equal listenPort (it would loop back to us)`);
      if (r?.commandPort !== undefined) {
        if (!isPort(r.commandPort)) problems.push(`${label}: commandPort must be a port number`);
        if (used.has(r.commandPort)) problems.push(`${label}: commandPort ${r.commandPort} is already used`);
        used.add(r.commandPort);
      }
    });
  }
  return problems;
}

/** True for addresses that only work on the computer they're typed on (a developer's local site). */
export function isLocalSite(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname) || new URL(url).hostname.endsWith(".localhost");
  } catch {
    return false;
  }
}

/**
 * A release build reading a config.json left behind by a development build (siteUrl = a local address)
 * would keep talking to a site that isn't there. Use the release's own address instead, unless the
 * TRACKLIMITS_URL environment variable deliberately points somewhere.
 */
export function releaseSiteUrl(saved: string, built = BUILT_SITE_URL, envUrl = process.env.TRACKLIMITS_URL): string | null {
  if (!built || envUrl || isLocalSite(built) || !isLocalSite(saved)) return null;
  return built;
}

export function loadConfig(path: string): { config: PluginConfig; usedDefaults: boolean; siteUrlReplaced?: string } {
  if (!existsSync(path)) return { config: { ...DEFAULT_CONFIG }, usedDefaults: true };
  let raw: Partial<PluginConfig>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")) as Partial<PluginConfig>;
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  const config = { ...DEFAULT_CONFIG, ...raw, relays: raw.relays ?? [] };
  // Before 0.9 website control was on by default ("remoteControl": true was saved for everyone). That
  // setting is dropped: website control is now only on when the owner chose it on this PC.
  delete (config as Partial<{ remoteControl: unknown }>).remoteControl;
  const problems = validateConfig(config);
  if (problems.length) throw new ConfigError(`${path} has problems:\n  - ${problems.join("\n  - ")}`);
  const replacement = releaseSiteUrl(config.siteUrl);
  if (replacement) {
    const old = config.siteUrl;
    config.siteUrl = replacement;
    return { config, usedDefaults: false, siteUrlReplaced: old };
  }
  return { config, usedDefaults: false };
}

/**
 * Writes config.json atomically (temp file + rename), so a crash never leaves half a file.
 * siteUrl is only written when it differs from the built-in address, so a future release that moves
 * the site isn't held back by an old config.json.
 */
export function saveConfig(path: string, config: PluginConfig): void {
  const { siteUrl, ...rest } = config;
  const out = siteUrl === DEFAULT_SITE_URL ? rest : { siteUrl, ...rest };
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}
