// Structured logging for Track Limits.
// - One JSON object per line in production (Vercel and log tools can search it).
// - Readable single lines for server hosts running the plugin in a console window.
// - Secrets are redacted before anything is written.

export type Level = "debug" | "info" | "warn" | "error" | "fatal";
export type Context = Record<string, unknown>;

export interface LogEntry {
  time: string;
  level: Level;
  logger: string;
  msg: string;
  [key: string]: unknown;
}

export type Sink = (entry: LogEntry) => void;

export interface Logger {
  debug(msg: string, ctx?: Context): void;
  info(msg: string, ctx?: Context): void;
  warn(msg: string, ctx?: Context): void;
  error(msg: string, ctx?: Context): void;
  fatal(msg: string, ctx?: Context): void;
  /** Logger that adds ctx to every entry, e.g. { requestId }. */
  child(ctx: Context): Logger;
}

export const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };

export function parseLevel(v: string | undefined, fallback: Level = "info"): Level {
  const l = v?.toLowerCase();
  return l && l in LEVELS ? (l as Level) : fallback;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /(pass(word)?|secret|token|api[-_]?key|apikey|authorization|cookie|service[-_]?role|private[-_]?key|^key$|key_hash)/i;
const SECRET_VALUE_RES: [RegExp, string][] = [
  [/tl_srv_[A-Za-z0-9_-]{6}[A-Za-z0-9_-]*/g, "tl_srv_[REDACTED]"], // our server API keys
  [/sb_secret_[A-Za-z0-9_-]+/g, "sb_secret_[REDACTED]"], // Supabase secret (service) keys, new format
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]"], // Supabase keys / session tokens
  [/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]"],
];

export function redactString(s: string): string {
  let out = s;
  for (const [re, rep] of SECRET_VALUE_RES) out = out.replace(re, rep);
  return out;
}

/** Deep copy with secret-looking keys and values replaced. Handles cycles and Errors. */
export function redact(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return value.toString();
    return value;
  }
  if (value instanceof Error) return redact(serializeError(value), seen, depth);
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[Circular]";
  if (depth > 8) return "[Truncated]";
  seen.add(value);
  if (Array.isArray(value)) {
    const arr = value.slice(0, 50).map((v) => redact(v, seen, depth + 1));
    if (value.length > 50) arr.push(`[+${value.length - 50} more]`);
    return arr;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY_RE.test(k) && v != null && v !== "" ? "[REDACTED]" : redact(v, seen, depth + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface SerializedError {
  name: string;
  message: string;
  code?: unknown;
  stack?: string;
  cause?: SerializedError | unknown;
  [key: string]: unknown;
}

export function serializeError(err: unknown, depth = 0): SerializedError | unknown {
  if (!(err instanceof Error)) {
    if (err && typeof err === "object" && "message" in err) {
      // Supabase/PostgREST errors are plain objects: { message, code, details, hint }
      return { name: "Error", ...(err as Record<string, unknown>) } as SerializedError;
    }
    return { name: "NonError", message: String(err) };
  }
  const out: SerializedError = { name: err.name, message: err.message, stack: err.stack };
  for (const k of ["code", "errno", "syscall", "path", "address", "port", "digest", "details", "hint", "status"]) {
    const v = (err as unknown as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  if (err.cause !== undefined && depth < 3) out.cause = serializeError(err.cause, depth + 1);
  return out;
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

/** One JSON object per line. error/fatal go to stderr. */
export const jsonConsoleSink: Sink = (e) => {
  const line = safeStringify(e);
  if (LEVELS[e.level] >= LEVELS.error) console.error(line);
  else console.log(line);
};

/** "2026-12-02 20:01:02.123 INFO  [plugin] lap captured driver=Alex time=6:59.500" */
export function formatPretty(e: LogEntry): string {
  const { time, level, logger, msg, ...rest } = e;
  const t = time.replace("T", " ").replace("Z", "");
  const fields = Object.entries(rest)
    .map(([k, v]) => {
      if (k === "err" && v && typeof v === "object") {
        const describe = (se: SerializedError): string =>
          `"${se.message}"${se.code ? ` code=${String(se.code)}` : ""}${se.details ? ` details=${safeStringify(se.details)}` : ""}${se.hint ? ` hint=${safeStringify(se.hint)}` : ""}`;
        const se = v as SerializedError;
        let out = `err=${describe(se)}`;
        // Walk the cause chain: the cause is usually the part that explains the error.
        let cause = se.cause as SerializedError | undefined;
        for (let i = 0; cause && typeof cause === "object" && i < 3; i++) {
          out += ` cause=${describe(cause)}`;
          cause = cause.cause as SerializedError | undefined;
        }
        if (se.stack) out += `\n    ${String(se.stack).split("\n").slice(1, 6).join("\n    ")}`;
        return out;
      }
      const s = typeof v === "string" ? v : safeStringify(v);
      return `${k}=${/\s/.test(s) && typeof v === "string" ? JSON.stringify(s) : s}`;
    })
    .join(" ");
  return `${t} ${level.toUpperCase().padEnd(5)} [${logger}] ${msg}${fields ? " " + fields : ""}`;
}

export const prettyConsoleSink: Sink = (e) => {
  const line = formatPretty(e);
  if (LEVELS[e.level] >= LEVELS.error) console.error(line);
  else console.log(line);
};

/** Keeps entries in memory. For tests. */
export function memorySink(): Sink & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const sink = ((e: LogEntry) => void entries.push(e)) as Sink & { entries: LogEntry[] };
  sink.entries = entries;
  return sink;
}

export function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export interface LoggerOptions {
  name: string;
  level?: Level;
  sinks?: Sink[];
  context?: Context;
}

const RESERVED = ["time", "level", "logger", "msg"] as const;

export function createLogger(opts: LoggerOptions): Logger {
  const min = LEVELS[opts.level ?? "info"];
  const sinks = opts.sinks ?? [jsonConsoleSink];
  const base = opts.context ?? {};

  const write = (level: Level, msg: string, ctx?: Context) => {
    if (LEVELS[level] < min) return;
    const merged: Context = { ...base, ...ctx };
    // Accept { err } or { error } holding an Error / Supabase error.
    for (const k of ["err", "error"]) {
      if (merged[k] !== undefined && typeof merged[k] === "object") {
        merged.err = serializeError(merged[k]);
        if (k === "error") delete merged.error;
      }
    }
    // Context can't overwrite the entry's own fields: { time: "6:59.5" } becomes field_time.
    for (const k of RESERVED) {
      if (k in merged) {
        merged[`field_${k}`] = merged[k];
        delete merged[k];
      }
    }
    const entry = {
      time: new Date().toISOString(),
      level,
      logger: opts.name,
      msg: redactString(msg),
      ...(redact(merged) as Context),
    } as LogEntry;
    for (const sink of sinks) {
      try {
        sink(entry);
      } catch (sinkErr) {
        // A broken sink must never take the app down. Fall back to stderr once per entry.
        try {
          console.error(`[log] sink failed: ${(sinkErr as Error)?.message}; entry: ${safeStringify(entry)}`);
        } catch {
          /* nothing left to do */
        }
      }
    }
  };

  return {
    debug: (m, c) => write("debug", m, c),
    info: (m, c) => write("info", m, c),
    warn: (m, c) => write("warn", m, c),
    error: (m, c) => write("error", m, c),
    fatal: (m, c) => write("fatal", m, c),
    child: (ctx) => createLogger({ ...opts, context: { ...base, ...ctx } }),
  };
}

/** Logs the first occurrence of a repeating problem, then counts the rest until flush(). */
export class Throttle {
  private readonly counts = new Map<string, number>();

  /** Returns true if this occurrence should be logged. */
  hit(key: string): boolean {
    const n = this.counts.get(key) ?? 0;
    this.counts.set(key, n + 1);
    return n === 0;
  }

  /** Returns how many were suppressed per key since the last flush, and resets. */
  flush(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, n] of this.counts) if (n > 1) out[k] = n - 1;
    this.counts.clear();
    return out;
  }
}

/** Short random id for correlating a user-facing message with log lines. */
export function newRef(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
