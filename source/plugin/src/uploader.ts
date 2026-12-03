import { existsSync } from "node:fs";
import { appendFile, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Throttle } from "@tracklimits/log";
import type { Logger } from "@tracklimits/log";
import type { PostApi } from "./api.ts";
import { HOST_NAME } from "./api.ts";
import { PLUGIN_VERSION } from "./version.ts";
import { SETUP_COMMAND } from "./runtime.ts";

// Sends captured laps to the site.
// The lap file (laps.jsonl) is the queue: we remember how far we've uploaded (a byte offset in
// upload-state.json), so laps survive restarts, crashes and internet outages, and nothing is sent twice
// (the site also ignores exact duplicates).

export interface UploaderOptions {
  lapLogPath: string;
  stateDir: string;
  batchSize?: number;
  /** First retry delay after a failure; doubles up to maxBackoffMs. */
  backoffMs?: number;
  maxBackoffMs?: number;
  heartbeatMs?: number;
  getStats?: () => Record<string, unknown>;
  /** What the AC server is running (track, cars), sent with each heartbeat. */
  getSetup?: () => unknown;
  /** Whether acServer is running: { up, since }. */
  getAcStatus?: () => unknown;
  /** Whether the owner turned on website control on this PC; the site hides its buttons when it's off. */
  websiteControl?: boolean;
  /** Lines the site wants said in the in-game chat (new records, if the owner turned that on). */
  onChat?: (line: string) => void;
  /** Private notes for single drivers ([{ to, text }], "to" is a hash of their Steam id). */
  onNotes?: (notes: unknown[]) => void;
}

export interface UploaderStats {
  uploaded: number;
  duplicates: number;
  rejected: number;
  failures: number;
  pendingBytes: number;
  lastUploadAt: string | null;
  lastError: string | null;
  disconnected: boolean;
}

export class LapUploader {
  readonly stats: UploaderStats = {
    uploaded: 0,
    duplicates: 0,
    rejected: 0,
    failures: 0,
    pendingBytes: 0,
    lastUploadAt: null,
    lastError: null,
    disconnected: false,
  };
  private readonly api: PostApi;
  private readonly log: Logger;
  private readonly opts: Required<Omit<UploaderOptions, "getStats" | "getSetup" | "getAcStatus" | "websiteControl" | "onChat" | "onNotes">> &
    Pick<UploaderOptions, "getStats" | "getSetup" | "getAcStatus" | "websiteControl" | "onChat" | "onNotes">;
  private readonly statePath: string;
  private readonly rejectedPath: string;
  private readonly throttle = new Throttle();
  private offset = 0;
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private backoff = 0;
  private flushing: Promise<void> | null = null;

  constructor(api: PostApi, log: Logger, opts: UploaderOptions) {
    this.api = api;
    this.log = log;
    this.opts = {
      batchSize: 200,
      backoffMs: 5_000,
      maxBackoffMs: 5 * 60_000,
      heartbeatMs: 5 * 60_000,
      ...opts,
    };
    this.statePath = join(opts.stateDir, "upload-state.json");
    this.rejectedPath = join(opts.stateDir, "rejected-laps.jsonl");
  }

  async start(): Promise<void> {
    await mkdir(this.opts.stateDir, { recursive: true });
    try {
      const s = JSON.parse(await readFile(this.statePath, "utf8")) as { offset?: number; lapLogPath?: string };
      // If someone pointed lapLogPath at a different file, start that file from the beginning.
      this.offset = s.lapLogPath === this.opts.lapLogPath && Number.isInteger(s.offset) ? s.offset! : 0;
    } catch {
      this.offset = 0;
    }
    this.running = true;
    this.log.info("uploader started", { site: this.api.siteUrl, resumeFromByte: this.offset });
    void this.heartbeat();
    if (this.opts.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => void this.heartbeat(), this.opts.heartbeatMs);
      this.heartbeatTimer.unref();
    }
    this.schedule(0);
  }

  /** Call when a new lap was written: uploads within about a second. */
  notify(): void {
    if (this.running && !this.stats.disconnected && this.backoff === 0) this.schedule(1000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    await this.flushing;
  }

  /** Uploads everything pending right now. Resolves when done or when an upload fails. */
  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().then(() => {
        // Re-check periodically even without new laps; retry sooner after failures.
        if (!this.stopped) this.schedule(this.backoff || 30_000);
      });
    }, ms);
    this.timer.unref();
  }

  private async readPending(): Promise<{ lines: string[]; endOffset: number; fileSize: number }> {
    if (!existsSync(this.opts.lapLogPath)) return { lines: [], endOffset: this.offset, fileSize: 0 };
    const fh = await open(this.opts.lapLogPath, "r");
    try {
      const { size } = await fh.stat();
      if (size < this.offset) {
        this.log.warn("lap file is smaller than the upload position (was it deleted or replaced?); starting over", {
          offset: this.offset,
          size,
        });
        this.offset = 0;
      }
      const len = Math.min(size - this.offset, 4 * 1024 * 1024);
      if (len <= 0) return { lines: [], endOffset: this.offset, fileSize: size };
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, this.offset);
      // Only complete lines: a lap being written right now is picked up next time.
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) return { lines: [], endOffset: this.offset, fileSize: size };
      const chunk = buf.subarray(0, lastNl + 1);
      const lines = chunk.toString("utf8").split("\n").filter((l) => l.trim());
      return { lines, endOffset: this.offset + chunk.length, fileSize: size };
    } finally {
      await fh.close();
    }
  }

  private async saveOffset(offset: number): Promise<void> {
    this.offset = offset;
    const tmp = `${this.statePath}.tmp`;
    await writeFile(tmp, JSON.stringify({ offset, lapLogPath: this.opts.lapLogPath, savedAt: new Date().toISOString() }));
    await rename(tmp, this.statePath);
  }

  private async doFlush(): Promise<void> {
    if (this.stats.disconnected) return;
    for (;;) {
      const { lines, endOffset, fileSize } = await this.readPending();
      this.stats.pendingBytes = Math.max(0, fileSize - this.offset);
      if (lines.length === 0) return;

      // Upload in batches; advance the saved position only after the site confirms each batch.
      let pos = this.offset;
      const encoded = lines.map((l) => ({ line: l, bytes: Buffer.byteLength(l) + 1 }));
      for (let i = 0; i < encoded.length; i += this.opts.batchSize) {
        const batch = encoded.slice(i, i + this.opts.batchSize);
        const laps: unknown[] = [];
        const bad: string[] = [];
        for (const { line } of batch) {
          try {
            laps.push(JSON.parse(line));
          } catch {
            bad.push(line);
          }
        }
        if (bad.length) await this.reject(bad, "unreadable line in lap file");
        const batchBytes = batch.reduce((n, b) => n + b.bytes, 0);
        if (laps.length && !(await this.send(laps))) return; // failed: keep position, retry later
        pos += batchBytes;
        await this.saveOffset(pos);
      }
      if (pos !== endOffset) await this.saveOffset(endOffset);
    }
  }

  /** Returns true when the batch is done with (accepted or permanently rejected). */
  private async send(laps: unknown[]): Promise<boolean> {
    const r = await this.api.post<{ inserted?: number; duplicates?: number; issues?: unknown[]; chat?: unknown; whisper?: unknown }>("/api/v1/laps", {
      laps,
    });

    if (r.status === 200 && r.body.ok) {
      if (this.opts.onChat && Array.isArray(r.body.chat)) {
        for (const line of r.body.chat.slice(0, 5)) {
          if (typeof line !== "string" || !line.trim()) continue;
          try {
            this.opts.onChat(line.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200));
          } catch (err) {
            this.log.warn("couldn't send a chat message", { err });
          }
        }
      }
      if (this.opts.onNotes && Array.isArray(r.body.whisper) && r.body.whisper.length) {
        try {
          this.opts.onNotes(r.body.whisper.slice(0, 10));
        } catch (err) {
          this.log.warn("couldn't send private chat notes", { err });
        }
      }
      this.stats.uploaded += r.body.inserted ?? 0;
      this.stats.duplicates += r.body.duplicates ?? 0;
      this.stats.lastUploadAt = new Date().toISOString();
      this.stats.lastError = null;
      if (this.backoff) this.log.info("uploads working again");
      this.backoff = 0;
      this.log.info("laps uploaded", { inserted: r.body.inserted, duplicates: r.body.duplicates, requestId: r.requestId });
      return true;
    }

    if (r.status === 401) {
      this.disconnect(r.requestId);
      return false;
    }

    if (r.status === 400 || r.status === 413) {
      // The site will never accept this batch as-is. Park it so the queue keeps moving.
      this.log.error("site rejected a batch of laps; saved them to rejected-laps.jsonl", {
        status: r.status,
        error: r.body.error,
        issues: (r.body.issues ?? []).slice(0, 3),
        requestId: r.requestId,
      });
      await this.reject(laps.map((l) => JSON.stringify(l)), r.body.error ?? `HTTP ${r.status}`);
      return true;
    }

    // Network problem or server error: retry with growing delays. Laps stay safely in the file.
    this.stats.failures++;
    const reason = r.status === 0 ? `network: ${r.networkError?.message ?? "unreachable"}` : `HTTP ${r.status} ${r.body.error ?? ""}`.trim();
    this.stats.lastError = reason;
    this.backoff = Math.min(this.backoff ? this.backoff * 2 : this.opts.backoffMs, this.opts.maxBackoffMs);
    if (this.throttle.hit(`upload:${reason}`))
      this.log.warn("lap upload failed; will retry (laps are kept safely on disk)", {
        reason,
        retryInSec: Math.round(this.backoff / 1000),
        requestId: r.requestId,
      });
    return false;
  }

  private async reject(lines: string[], reason: string): Promise<void> {
    this.stats.rejected += lines.length;
    try {
      await mkdir(dirname(this.rejectedPath), { recursive: true });
      const stamp = new Date().toISOString();
      await appendFile(this.rejectedPath, lines.map((l) => JSON.stringify({ rejectedAt: stamp, reason, line: l })).join("\n") + "\n");
    } catch (err) {
      this.log.error("could not save rejected laps", { err, lines });
    }
  }

  private disconnect(requestId: string): void {
    if (!this.stats.disconnected)
      this.log.error(
        "this server is no longer connected to Track Limits (it was disconnected on the website, or the key is wrong). " +
          `Laps are still saved locally. Run ${SETUP_COMMAND} to connect it again.`,
        { requestId },
      );
    this.stats.disconnected = true;
  }

  private hbInFlight: Promise<void> | null = null;
  private hbAgain = false;

  /**
   * Tells the site we're alive (and what acServer is doing). One at a time: if a status change
   * happens while one is in flight, another is sent right after, so an older status can never
   * arrive last and overwrite a newer one.
   */
  heartbeat(): Promise<void> {
    if (this.hbInFlight) {
      this.hbAgain = true;
      return this.hbInFlight;
    }
    this.hbInFlight = (async () => {
      try {
        do {
          this.hbAgain = false;
          await this.sendHeartbeat();
        } while (this.hbAgain && !this.stopped);
      } finally {
        this.hbInFlight = null;
      }
    })();
    return this.hbInFlight;
  }

  private async sendHeartbeat(): Promise<void> {
    if (this.stopped) return;
    let setup: unknown;
    let acServer: unknown;
    try {
      setup = this.opts.getSetup?.() ?? undefined;
      acServer = this.opts.getAcStatus?.() ?? undefined;
    } catch {
      /* never let reporting break the heartbeat */
    }
    const r = await this.api.post("/api/v1/heartbeat", {
      pluginVersion: PLUGIN_VERSION,
      hostName: HOST_NAME,
      ...(setup ? { setup } : {}),
      ...(acServer ? { acServer } : {}),
      websiteControl: this.opts.websiteControl === true,
      stats: { ...this.opts.getStats?.(), uploader: { ...this.stats } },
    });
    if (r.status === 200) {
      if (this.stats.disconnected) {
        // Reconnected (e.g. setup was re-run with the same key, or a site outage ended).
        this.log.info("server is connected again; resuming uploads");
        this.stats.disconnected = false;
        this.schedule(0);
      }
      return;
    }
    if (r.status === 401) return this.disconnect(r.requestId);
    if (this.throttle.hit(`heartbeat:${r.status}`))
      this.log.warn("heartbeat failed", { status: r.status, error: r.networkError?.message ?? r.body.error, requestId: r.requestId });
  }
}
