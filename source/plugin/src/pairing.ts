import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { TrackLimitsApi } from "./api.ts";
import { HOST_NAME } from "./api.ts";
import { PLUGIN_VERSION } from "./version.ts";

// Connecting this server to Track Limits without copying keys around:
// we make the key here, send only its hash, and the owner approves by typing a short code.

export function generateServerKey(): { key: string; hash: string; prefix: string } {
  const key = "tl_srv_" + randomBytes(32).toString("base64url");
  return { key, hash: createHash("sha256").update(key).digest("hex"), prefix: key.slice(0, 13) };
}

export type PairStart =
  | { kind: "pending"; code: string; connectUrl: string; expiresAt: string }
  | { kind: "approved" }
  | { kind: "error"; message: string; requestId: string };

export async function startPairing(api: TrackLimitsApi, key: { hash: string; prefix: string }, serverName: string): Promise<PairStart> {
  const r = await api.post<{ status?: string; code?: string; connectUrl?: string; expiresAt?: string }>("/api/v1/pair/start", {
    keyHash: key.hash,
    keyPrefix: key.prefix,
    serverName: serverName.slice(0, 80) || "AC server",
    pluginVersion: PLUGIN_VERSION,
    hostName: HOST_NAME,
  });
  if (r.status === 200 && r.body.status === "approved") return { kind: "approved" };
  if (r.status === 200 && r.body.code && r.body.connectUrl)
    return { kind: "pending", code: r.body.code, connectUrl: r.body.connectUrl, expiresAt: r.body.expiresAt ?? "" };
  const message =
    r.status === 0
      ? `Couldn't reach ${api.siteUrl} (${r.networkError?.message ?? "network error"}). Check the internet connection.`
      : `The site answered ${r.status} ${r.body.error ?? ""}`.trim();
  return { kind: "error", message, requestId: r.requestId };
}

export type PairStatus =
  | { kind: "approved"; serverName: string; groupName: string }
  | { kind: "pending" }
  | { kind: "expired" }
  | { kind: "unknown" }
  | { kind: "error"; message: string };

export async function pairingStatus(apiWithKey: TrackLimitsApi): Promise<PairStatus> {
  const r = await apiWithKey.post<{ status?: string; serverName?: string; groupName?: string }>("/api/v1/pair/status", {});
  if (r.status !== 200) return { kind: "error", message: r.status === 0 ? "network error" : `HTTP ${r.status} ${r.body.error ?? ""}` };
  switch (r.body.status) {
    case "approved":
      return { kind: "approved", serverName: r.body.serverName ?? "", groupName: r.body.groupName ?? "" };
    case "pending":
      return { kind: "pending" };
    case "expired":
      return { kind: "expired" };
    default:
      return { kind: "unknown" };
  }
}

/** Polls until the owner approves, the code expires, or the deadline passes. */
export async function waitForApproval(
  apiWithKey: TrackLimitsApi,
  opts: { intervalMs?: number; timeoutMs?: number; onError?: (msg: string) => void } = {},
): Promise<PairStatus> {
  const interval = opts.intervalMs ?? 3000;
  const deadline = Date.now() + (opts.timeoutMs ?? 16 * 60_000);
  let lastError = "";
  while (Date.now() < deadline) {
    const s = await pairingStatus(apiWithKey);
    if (s.kind === "approved" || s.kind === "expired" || s.kind === "unknown") return s;
    if (s.kind === "error" && s.message !== lastError) {
      lastError = s.message;
      opts.onError?.(s.message);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  return { kind: "expired" };
}

/** Opens a URL in the default browser. Best effort: never throws. */
export function openBrowser(url: string): boolean {
  // Headless/remote servers can opt out; the code is printed either way.
  if (process.env.TRACKLIMITS_NO_BROWSER) return false;
  if (!/^https?:\/\//.test(url)) return false;
  try {
    const [cmd, args] =
      process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
