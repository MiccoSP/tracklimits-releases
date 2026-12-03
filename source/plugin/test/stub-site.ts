// A tiny stand-in for the Track Limits website, for plugin tests.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";

export interface StubSite {
  url: string;
  server: Server;
  /** Every request received: path + parsed body + auth header. */
  requests: { path: string; body: any; auth: string | null }[];
  /** Laps accepted by /api/v1/laps. */
  laps: any[];
  /** Force the next N /api/v1/laps calls to answer with this status. */
  failNext: (status: number, times?: number) => void;
  /** Approve the pending pairing (like the owner clicking Connect). */
  approve: () => void;
  validKeyHashes: Set<string>;
  /** Treat this raw key as a connected server. */
  approveKey: (key: string) => void;
  /** Commands the next /api/v1/commands/claim hands out (once). */
  queueCommands: (cmds: { id: string; command: string }[]) => void;
  /** Results reported to /api/v1/commands/result. */
  commandResults: { id: string; ok: boolean; message: string }[];
  close: () => Promise<void>;
  /** Chat lines the next accepted /api/v1/laps reply carries (once). */
  chatReply?: unknown;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function startStubSite(): Promise<StubSite> {
  const requests: StubSite["requests"] = [];
  const laps: any[] = [];
  const seen = new Set<string>();
  const validKeyHashes = new Set<string>();
  let pending: { hash: string; code: string } | null = null;
  let fail: { status: number; times: number } | null = null;
  let queued: { id: string; command: string }[] = [];
  const commandResults: StubSite["commandResults"] = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: any = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    } catch {
      /* leave empty */
    }
    const auth = req.headers.authorization ?? null;
    const path = req.url ?? "";
    requests.push({ path, body, auth });
    const keyHash = auth?.startsWith("Bearer ") ? sha(auth.slice(7)) : null;
    const send = (status: number, obj: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...obj, requestId: "stub" }));
    };

    if (path === "/api/v1/pair/start") {
      if (validKeyHashes.has(body.keyHash)) return send(200, { ok: true, status: "approved" });
      pending = { hash: body.keyHash, code: "ABCD-EFGH" };
      return send(200, { ok: true, status: "pending", code: "ABCD-EFGH", connectUrl: `${stub.url}/connect?code=ABCD-EFGH`, expiresAt: "x" });
    }
    if (path === "/api/v1/pair/status") {
      if (keyHash && validKeyHashes.has(keyHash)) return send(200, { ok: true, status: "approved", serverName: "Garage", groupName: "Friday Crew" });
      if (keyHash && pending?.hash === keyHash) return send(200, { ok: true, status: "pending" });
      return send(200, { ok: true, status: "unknown" });
    }
    if (path === "/api/v1/heartbeat") {
      return keyHash && validKeyHashes.has(keyHash) ? send(200, { ok: true }) : send(401, { ok: false, error: "invalid_api_key" });
    }
    if (path === "/api/v1/commands/claim") {
      if (!keyHash || !validKeyHashes.has(keyHash)) return send(401, { ok: false, error: "invalid_api_key" });
      const commands = queued;
      queued = [];
      return send(200, { ok: true, commands });
    }
    if (path === "/api/v1/commands/result") {
      if (!keyHash || !validKeyHashes.has(keyHash)) return send(401, { ok: false, error: "invalid_api_key" });
      commandResults.push({ id: body.id, ok: body.ok, message: body.message });
      return send(200, { ok: true });
    }
    if (path === "/api/v1/laps") {
      if (fail && fail.times > 0) {
        fail.times--;
        return send(fail.status, { ok: false, error: fail.status === 400 ? "invalid_body" : "boom" });
      }
      if (!keyHash || !validKeyHashes.has(keyHash)) return send(401, { ok: false, error: "invalid_api_key" });
      let inserted = 0;
      let duplicates = 0;
      for (const l of body.laps ?? []) {
        const k = `${l.steamId}|${l.capturedAt}|${l.lapTimeMs}`;
        if (seen.has(k)) duplicates++;
        else {
          seen.add(k);
          laps.push(l);
          inserted++;
        }
      }
      const chat = stub.chatReply;
      stub.chatReply = undefined;
      return send(200, { ok: true, inserted, duplicates, ...(chat ? { chat } : {}) });
    }
    send(404, { ok: false, error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const stub: StubSite = {
    url: `http://127.0.0.1:${port}`,
    server,
    requests,
    laps,
    validKeyHashes,
    approveKey: (key) => validKeyHashes.add(sha(key)),
    queueCommands: (cmds) => {
      queued = [...queued, ...cmds];
    },
    commandResults,
    failNext: (status, times = 1) => {
      fail = { status, times };
    },
    approve: () => {
      if (pending) validKeyHashes.add(pending.hash);
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  return stub;
}

export const keyHash = sha;
