import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatPretty, safeStringify } from "@tracklimits/log";
import type { LogEntry, Sink } from "@tracklimits/log";

export interface FileSinkOptions {
  dir: string;
  /** Base file name, e.g. "plugin" -> plugin.log, plugin.1.log ... */
  name?: string;
  maxBytes?: number;
  keep?: number;
  /** "json" for machine-readable lines, "pretty" for humans. */
  format?: "json" | "pretty";
}

/**
 * Appends log lines synchronously so the last lines before a crash are on disk.
 * Rotates plugin.log -> plugin.1.log -> ... when it passes maxBytes.
 * If the disk write fails it stops trying for 60s instead of failing every line.
 */
export function fileSink(opts: FileSinkOptions): Sink & { path: string } {
  const name = opts.name ?? "plugin";
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const keep = opts.keep ?? 5;
  const path = join(opts.dir, `${name}.log`);
  const fmt = opts.format === "pretty" ? formatPretty : (e: LogEntry) => safeStringify(e);
  let size = -1;
  let disabledUntil = 0;

  const rotate = () => {
    rmSync(join(opts.dir, `${name}.${keep}.log`), { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      const from = join(opts.dir, `${name}.${i}.log`);
      if (existsSync(from)) renameSync(from, join(opts.dir, `${name}.${i + 1}.log`));
    }
    renameSync(path, join(opts.dir, `${name}.1.log`));
    size = 0;
  };

  const sink = ((entry: LogEntry) => {
    if (Date.now() < disabledUntil) return;
    try {
      if (size < 0) {
        mkdirSync(opts.dir, { recursive: true });
        size = existsSync(path) ? statSync(path).size : 0;
      }
      const line = fmt(entry) + "\n";
      if (size + line.length > maxBytes && size > 0) rotate();
      appendFileSync(path, line);
      size += Buffer.byteLength(line);
    } catch (err) {
      disabledUntil = Date.now() + 60_000;
      size = -1;
      console.error(`[log] cannot write ${path}: ${(err as Error).message}. File logging paused for 60s.`);
    }
  }) as Sink & { path: string };
  sink.path = path;
  return sink;
}
