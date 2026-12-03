import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { serverCfgPath } from "./detect.ts";
import { parseServerCfg } from "./servercfg.ts";

// What the AC server is running right now (track, layout, allowed cars, with readable names),
// reported to the site so a challenge can be created in one click instead of typing folder names.

export interface ServerSetupInfo {
  track: string;
  trackConfig: string;
  cars: string[];
  /** "Magione" from ui_track.json, when the game's content files are on this PC. */
  trackName?: string;
  /** car folder -> "BMW M3 E30" from ui_car.json. */
  carNames: Record<string, string>;
  sessionName?: string;
}

/** Pulls "name" out of an AC ui_*.json. These files often have a BOM, comments or trailing commas. */
export function nameFromUiJson(text: string): string | undefined {
  const clean = text.replace(/^﻿/, "");
  let name: unknown;
  try {
    name = (JSON.parse(clean) as { name?: unknown }).name;
  } catch {
    name = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean)?.[1];
  }
  if (typeof name !== "string") return undefined;
  const trimmed = name.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, 80) : undefined;
}

async function firstName(paths: string[]): Promise<string | undefined> {
  for (const p of paths) {
    try {
      const n = nameFromUiJson(await readFile(p, "utf8"));
      if (n) return n;
    } catch {
      /* not there: try the next place */
    }
  }
  return undefined;
}

/**
 * Builds the setup report. `track`/`trackConfig` come from the live session (the source of truth);
 * the allowed cars come from server_cfg.ini, plus any car seen on track that isn't listed there.
 * Display names are looked up in the server's content folder and in the game's (one level up),
 * since the dedicated server install usually has no ui files.
 */
export async function readSetupInfo(opts: {
  acServerPath?: string;
  track: string;
  trackConfig: string;
  sessionName?: string;
  carsSeen?: string[];
}): Promise<ServerSetupInfo> {
  let cfgCars: string[] = [];
  if (opts.acServerPath) {
    try {
      cfgCars = parseServerCfg(await readFile(serverCfgPath(opts.acServerPath), "utf8")).cars ?? [];
    } catch {
      /* unreadable cfg: fall back to cars seen on track */
    }
  }
  const cars = [...new Set([...cfgCars, ...(opts.carsSeen ?? [])])].slice(0, 50);

  const roots = opts.acServerPath ? [join(opts.acServerPath, "content"), join(opts.acServerPath, "..", "content")] : [];
  const trackUi = roots.flatMap((r) =>
    opts.trackConfig
      ? [join(r, "tracks", opts.track, "ui", opts.trackConfig, "ui_track.json")]
      : [join(r, "tracks", opts.track, "ui", "ui_track.json")],
  );
  const trackName = roots.length ? await firstName(trackUi) : undefined;
  const carNames: Record<string, string> = {};
  for (const car of cars) {
    const n = roots.length ? await firstName(roots.map((r) => join(r, "cars", car, "ui", "ui_car.json"))) : undefined;
    if (n) carNames[car] = n;
  }
  return {
    track: opts.track,
    trackConfig: opts.trackConfig,
    cars,
    ...(trackName ? { trackName } : {}),
    carNames,
    ...(opts.sessionName ? { sessionName: opts.sessionName } : {}),
  };
}
