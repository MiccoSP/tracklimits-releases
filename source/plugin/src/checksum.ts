import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";

// The same track/car often exists in several mod versions. We fingerprint a few small,
// physics-relevant files from the server's content folder so laps are only compared
// when the files match. Big model files (.kn5) are skipped on purpose: slow and cosmetic.

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function hashFiles(paths: string[]): Promise<string | null> {
  const present = paths.filter((p) => existsSync(p));
  if (present.length === 0) return null;
  const combined = createHash("sha256");
  for (const p of present) combined.update(await sha256File(p));
  return combined.digest("hex").slice(0, 16);
}

export class ContentChecksums {
  private readonly cache = new Map<string, Promise<string | null>>();
  private readonly contentPath: string;

  constructor(contentPath: string) {
    this.contentPath = contentPath;
  }

  car(model: string): Promise<string | null> {
    const key = `car:${model}`;
    if (!this.cache.has(key)) {
      const dir = join(this.contentPath, "cars", model);
      this.cache.set(key, hashFiles([join(dir, "data.acd")]));
    }
    return this.cache.get(key)!;
  }

  track(track: string, config: string): Promise<string | null> {
    const key = `track:${track}/${config}`;
    if (!this.cache.has(key)) {
      const dir = join(this.contentPath, "tracks", track);
      const layoutDir = config ? join(dir, config) : dir;
      this.cache.set(
        key,
        hashFiles([
          join(layoutDir, "data", "surfaces.ini"),
          join(layoutDir, "ai", "fast_lane.ai"),
          join(dir, config ? `models_${config}.ini` : "models.ini"),
        ]),
      );
    }
    return this.cache.get(key)!;
  }
}
