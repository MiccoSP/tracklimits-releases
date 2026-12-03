// Keeps the plugin up to date. Asks GitHub for the newest *published* release of the downloads
// repository (drafts and pre-releases are never returned), at start and every few hours.
// When one is out, the downloadable build installs it itself (selfupdate.ts) once nobody is driving,
// or straight away when the owner clicks "Update now" on the website.
import type { Logger } from "@tracklimits/log";

export const RELEASES_REPO = "MiccoSP/tracklimits-releases";
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/** "v1.2.3" / "1.2" -> [1, 2, 3] / [1, 2, 0]; null if it isn't a plain version. */
export function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** True when `latest` is a newer version than `current`. Anything unparseable counts as not newer. */
export function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ReleaseAsset {
  name: string;
  url: string;
  /** Lowercase hex SHA-256, from GitHub's asset digest or the checksums in the release notes. */
  sha256: string | null;
}

export interface ReleaseInfo {
  version: string;
  assets: ReleaseAsset[];
}

interface ReleaseJson {
  tag_name?: unknown;
  body?: unknown;
  assets?: { name?: unknown; browser_download_url?: unknown; digest?: unknown }[];
}

/** The SHA-256 the release states for a file: GitHub's own digest first, else the "<hash>  <name>" lines in the notes. */
export function assetSha256(body: string, name: string, digest?: unknown): string | null {
  if (typeof digest === "string") {
    const m = /^sha256:([0-9a-f]{64})$/i.exec(digest);
    if (m) return m[1].toLowerCase();
  }
  for (const line of body.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

/** The newest published release, or null when there's none. Throws when GitHub can't be reached. */
export async function latestRelease(fetchFn: Fetch, repo = RELEASES_REPO, current = "0"): Promise<ReleaseInfo | null> {
  const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": `TrackLimits-ACPlugin/${current}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null; // nothing published yet
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const body = (await res.json()) as ReleaseJson;
  const tag = typeof body.tag_name === "string" ? body.tag_name.replace(/^v/, "") : null;
  if (!tag || !parseVersion(tag)) return null;
  const notes = typeof body.body === "string" ? body.body : "";
  const assets = (Array.isArray(body.assets) ? body.assets : [])
    .filter((a) => typeof a.name === "string" && typeof a.browser_download_url === "string")
    .map((a) => ({ name: a.name as string, url: a.browser_download_url as string, sha256: assetSha256(notes, a.name as string, a.digest) }));
  return { version: tag, assets };
}

/** The newest published version (without the "v"), or null when there's none. */
export async function latestVersion(fetchFn: Fetch, repo = RELEASES_REPO, current = "0"): Promise<string | null> {
  return (await latestRelease(fetchFn, repo, current))?.version ?? null;
}

export class UpdateChecker {
  private timer: NodeJS.Timeout | null = null;
  private announced: string | null = null;
  private fetchFn: Fetch;
  private current: string;
  private downloadUrl: string;
  private log: Logger;
  /** Newest version seen that is newer than ours, if any. */
  available: string | null = null;
  /** That release's files. */
  release: ReleaseInfo | null = null;
  /** Called when a newer release is found (each check), e.g. to install it. */
  onAvailable: ((r: ReleaseInfo) => void) | null = null;

  constructor(opts: { fetch: Fetch; current: string; downloadUrl: string; log: Logger }) {
    this.fetchFn = opts.fetch;
    this.current = opts.current;
    this.downloadUrl = opts.downloadUrl;
    this.log = opts.log;
  }

  async check(): Promise<string | null> {
    try {
      const latest = await latestRelease(this.fetchFn, RELEASES_REPO, this.current);
      const newer = latest && isNewer(latest.version, this.current) ? latest : null;
      this.available = newer?.version ?? null;
      this.release = newer;
      if (newer && newer.version !== this.announced) {
        this.announced = newer.version;
        this.log.warn(
          this.onAvailable
            ? `Track Limits ${newer.version} is out (you have ${this.current}). It installs itself when nobody is driving.`
            : `Track Limits ${newer.version} is out (you have ${this.current}). Download it from ${this.downloadUrl} and open it.`,
        );
      }
      if (newer) this.onAvailable?.(newer);
    } catch (err) {
      // Offline or GitHub busy: not worth bothering the owner; try again later.
      this.log.debug("update check failed", { err });
    }
    return this.available;
  }

  start(everyMs = CHECK_EVERY_MS): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
