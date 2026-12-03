import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { PLUGIN_VERSION } from "./version.ts";

// Small HTTP client for the Track Limits site. Every call carries a request id (logged on both
// sides), a timeout, and the plugin version. Network failures come back as status 0, never throw.

export interface ApiResult<T = Record<string, unknown>> {
  status: number; // 0 = network error / timeout
  body: T & { ok?: boolean; error?: string; requestId?: string };
  requestId: string;
  networkError?: Error;
}

/** What the uploader and command runner need: the site API, or (in the cloud ingest) a direct database client. */
export interface PostApi {
  readonly siteUrl: string;
  post<T = Record<string, unknown>>(path: string, payload: unknown): Promise<ApiResult<T>>;
}

export class TrackLimitsApi implements PostApi {
  readonly siteUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;

  constructor(siteUrl: string, apiKey?: string, timeoutMs = 15_000) {
    this.siteUrl = siteUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  withKey(apiKey: string): TrackLimitsApi {
    return new TrackLimitsApi(this.siteUrl, apiKey, this.timeoutMs);
  }

  async post<T = Record<string, unknown>>(path: string, payload: unknown): Promise<ApiResult<T>> {
    const requestId = randomBytes(6).toString("hex");
    try {
      const res = await fetch(`${this.siteUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": requestId,
          "X-Plugin-Version": PLUGIN_VERSION,
          "User-Agent": `TrackLimits-ACPlugin/${PLUGIN_VERSION}`,
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      let body: ApiResult<T>["body"];
      try {
        body = (await res.json()) as ApiResult<T>["body"];
      } catch {
        body = { ok: false, error: `non_json_response_${res.status}` } as ApiResult<T>["body"];
      }
      return { status: res.status, body, requestId };
    } catch (err) {
      return { status: 0, body: { ok: false, error: "network_error" } as ApiResult<T>["body"], requestId, networkError: err as Error };
    }
  }
}

export const HOST_NAME = (() => {
  try {
    return hostname().slice(0, 80);
  } catch {
    return undefined;
  }
})();
