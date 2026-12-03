import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyServerCfgChanges, parseServerCfg, type CfgChange } from "./servercfg.ts";
import { nameFromUiJson } from "./setupinfo.ts";

// Changing the track and cars from the website (servers on the owner's own PC).
//  * The catalog: every track layout and car in the game's content folder (assettocorsa/content),
//    with readable names and pit box counts, sent to the site so the owner can pick from a list.
//  * Configure: "packs" what acServer needs into its own content folder (the same few files AC's
//    server manager copies: the car's data.acd, the track's models*.ini and surfaces/drs_zones),
//    then sets TRACK / CONFIG_TRACK / CARS / MAX_CLIENTS in server_cfg.ini and writes a matching
//    entry_list.ini. Both files are backed up first. acServer is restarted by the caller.

export interface CatalogLayout {
  id: string;
  name: string;
  pitboxes?: number;
}
export interface Catalog {
  tracks: { id: string; name: string; layouts: CatalogLayout[] }[];
  cars: { id: string; name: string }[];
}

export const MAX_CARS = 20;
const FOLDER = /^[A-Za-z0-9_.\- ]{1,80}$/;

/** The game's content folder, next to the dedicated server's folder. */
export const gameContentDir = (serverDir: string) => join(serverDir, "..", "content");

async function readText(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf8");
  } catch {
    return null;
  }
}
async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
async function dirs(p: string): Promise<string[]> {
  try {
    return (await readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

export function pitboxesFromUiJson(text: string): number | undefined {
  const m = /"pitboxes"\s*:\s*"?\s*(\d{1,3})/.exec(text);
  const n = m ? Number(m[1]) : NaN;
  return n > 0 ? n : undefined;
}

const pretty = (folder: string) => folder.replace(/^ks_/, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Layouts of one track in the game's content folder: [{ id: "" }] for a single-layout track. */
async function trackLayouts(trackDir: string): Promise<CatalogLayout[]> {
  const single = await readText(join(trackDir, "ui", "ui_track.json"));
  if (single !== null) return [{ id: "", name: nameFromUiJson(single) ?? "", pitboxes: pitboxesFromUiJson(single) }];
  const out: CatalogLayout[] = [];
  for (const layout of await dirs(join(trackDir, "ui"))) {
    const text = await readText(join(trackDir, "ui", layout, "ui_track.json"));
    if (text === null || !(await exists(join(trackDir, layout, "data", "surfaces.ini")))) continue;
    out.push({ id: layout, name: nameFromUiJson(text) ?? pretty(layout), pitboxes: pitboxesFromUiJson(text) });
  }
  return out;
}

/** Everything the server could run, from the game's content folder. */
export async function readCatalog(gameContent: string): Promise<Catalog> {
  const tracks: Catalog["tracks"] = [];
  for (const id of await dirs(join(gameContent, "tracks"))) {
    if (!FOLDER.test(id)) continue;
    const layouts = await trackLayouts(join(gameContent, "tracks", id));
    if (!layouts.length) continue;
    // A single-layout track is usable only if its surfaces file is there.
    if (layouts.length === 1 && layouts[0].id === "" && !(await exists(join(gameContent, "tracks", id, "data", "surfaces.ini")))) continue;
    const name = layouts.length === 1 && layouts[0].id === "" ? layouts[0].name || pretty(id) : commonName(layouts.map((l) => l.name)) || pretty(id);
    tracks.push({ id, name, layouts: layouts.map((l) => ({ ...l, name: l.name || name })) });
  }
  const cars: Catalog["cars"] = [];
  for (const id of await dirs(join(gameContent, "cars"))) {
    if (!FOLDER.test(id) || !(await exists(join(gameContent, "cars", id, "data.acd")))) continue;
    const ui = await readText(join(gameContent, "cars", id, "ui", "ui_car.json"));
    cars.push({ id, name: (ui && nameFromUiJson(ui)) || pretty(id) });
  }
  tracks.sort((a, b) => a.name.localeCompare(b.name));
  cars.sort((a, b) => a.name.localeCompare(b.name));
  return { tracks, cars };
}

/** "Nordschleife - Endurance", "Nordschleife - Tourist" → "Nordschleife". */
function commonName(names: string[]): string {
  if (!names.length) return "";
  let prefix = names[0];
  for (const n of names.slice(1)) while (prefix && !n.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return prefix.replace(/[\s\-–:(.]+$/, "").trim();
}

/** entry_list.ini with `slots` cars, the chosen models taking turns, skins cycling per model. */
export function entryList(cars: string[], skins: Record<string, string[]>, slots: number): string {
  const used: Record<string, number> = {};
  const out: string[] = [];
  for (let i = 0; i < slots; i++) {
    const model = cars[i % cars.length];
    const list = skins[model] ?? [];
    const n = used[model] ?? 0;
    used[model] = n + 1;
    out.push(`[CAR_${i}]`, `MODEL=${model}`, `SKIN=${list.length ? list[n % list.length] : ""}`, "SPECTATOR_MODE=0", "DRIVERNAME=", "TEAM=", "GUID=", "BALLAST=0", "RESTRICTOR=0", "");
  }
  return out.join("\r\n");
}

export interface ConfigureRequest {
  track: string;
  layout: string;
  cars: string[];
  /** Grid size; defaults to the current MAX_CLIENTS, capped at the track's pit boxes. */
  slots?: number;
}

/** Checks a request from the website: plain folder names only, nothing that could point elsewhere. */
export function validateConfigure(raw: unknown): ConfigureRequest {
  const r = (raw ?? {}) as Record<string, unknown>;
  const track = typeof r.track === "string" ? r.track : "";
  const layout = typeof r.layout === "string" ? r.layout : "";
  const cars = Array.isArray(r.cars) ? [...new Set(r.cars.filter((c): c is string => typeof c === "string"))] : [];
  if (!FOLDER.test(track) || track.includes("..")) throw new Error("That track name isn't valid.");
  if (layout && (!FOLDER.test(layout) || layout.includes(".."))) throw new Error("That layout name isn't valid.");
  if (!cars.length) throw new Error("Pick at least one car.");
  if (cars.length > MAX_CARS) throw new Error(`Pick at most ${MAX_CARS} cars.`);
  for (const c of cars) if (!FOLDER.test(c) || c.includes("..")) throw new Error(`"${c}" isn't a valid car name.`);
  const slots = typeof r.slots === "number" && Number.isInteger(r.slots) && r.slots >= 1 && r.slots <= 64 ? r.slots : undefined;
  return { track, layout, cars, ...(slots ? { slots } : {}) };
}

async function copyIfChanged(from: string, to: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(from), stat(to).catch(() => null)]);
  if (b && b.size === a.size && b.mtimeMs >= a.mtimeMs) return false;
  await mkdir(join(to, ".."), { recursive: true });
  await copyFile(from, to);
  return true;
}

/**
 * Packs the content and rewrites the config. Returns a short summary for the website.
 * Throws with a readable message when something is missing; nothing is changed in that case.
 */
export async function configureServer(serverDir: string, req: ConfigureRequest, opts: { gameContent?: string; now?: Date } = {}): Promise<string> {
  const game = opts.gameContent ?? gameContentDir(serverDir);
  const serverContent = join(serverDir, "content");
  const cfgPath = join(serverDir, "cfg", "server_cfg.ini");
  const entryPath = join(serverDir, "cfg", "entry_list.ini");

  // 1. Check everything first.
  const trackDir = join(game, "tracks", req.track);
  const layouts = await trackLayouts(trackDir);
  const layout = layouts.find((l) => l.id === req.layout);
  if (!layout) throw new Error(`The track "${req.track}${req.layout ? ` / ${req.layout}` : ""}" isn't installed in the game on this PC.`);
  const trackFiles = req.layout
    ? [`models_${req.layout}.ini`, join(req.layout, "data", "surfaces.ini"), join(req.layout, "data", "drs_zones.ini")]
    : ["models.ini", join("data", "surfaces.ini"), join("data", "drs_zones.ini")];
  if (!(await exists(join(trackDir, trackFiles[1])))) throw new Error(`The track "${req.track}" is missing its surfaces.ini, so the server can't run it.`);
  const skins: Record<string, string[]> = {};
  for (const car of req.cars) {
    if (!(await exists(join(game, "cars", car, "data.acd")))) throw new Error(`The car "${car}" isn't installed in the game on this PC (or has no data.acd).`);
    skins[car] = (await dirs(join(game, "cars", car, "skins"))).sort();
  }
  const cfgText = await readFile(cfgPath, "utf8");
  const cfg = parseServerCfg(cfgText);
  const pits = layout.pitboxes ?? 24;
  const slots = Math.max(1, Math.min(req.slots ?? cfg.maxClients ?? 18, pits, 64));

  // 2. Pack what acServer needs.
  let copied = 0;
  for (const f of trackFiles) {
    const from = join(trackDir, f);
    if (await exists(from)) copied += Number(await copyIfChanged(from, join(serverContent, "tracks", req.track, f)));
  }
  for (const car of req.cars) copied += Number(await copyIfChanged(join(game, "cars", car, "data.acd"), join(serverContent, "cars", car, "data.acd")));

  // 3. Back up and rewrite the config.
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  await copyFile(cfgPath, `${cfgPath}.backup-${stamp}`);
  if (await exists(entryPath)) await copyFile(entryPath, `${entryPath}.backup-${stamp}`);
  const changes: CfgChange[] = [
    { key: "TRACK", from: cfg.track, to: req.track },
    { key: "CONFIG_TRACK", from: cfg.trackConfig, to: req.layout },
    { key: "CARS", from: cfg.cars?.join(";"), to: req.cars.join(";") },
    { key: "MAX_CLIENTS", from: cfg.maxClients === undefined ? undefined : String(cfg.maxClients), to: String(slots) },
  ];
  await writeFile(cfgPath, applyServerCfgChanges(cfgText, changes), "utf8");
  await writeFile(entryPath, entryList(req.cars, skins, slots), "utf8");

  const what = `${layout.name || req.track} with ${req.cars.length === 1 ? "1 car" : `${req.cars.length} cars`}, ${slots} slots`;
  return `Server set to ${what}.${copied ? ` Packed ${copied} content file${copied === 1 ? "" : "s"}.` : ""}`;
}
