// Reading and (carefully) editing the AC dedicated server's cfg/server_cfg.ini.
// Pure functions where possible so they're easy to test.

export interface ServerCfg {
  name?: string;
  maxClients?: number;
  udpLocalPort?: number;
  udpPluginAddress?: string;
  track?: string;
  /** CONFIG_TRACK (the layout); "" when the track has only one. */
  trackConfig?: string;
  /** CARS: the car folders the server allows. */
  cars?: string[];
  /** REGISTER_TO_LOBBY: list on the public server list. Without port forwarding, AC shuts the server down. */
  registerToLobby?: boolean;
}

/** Reads the [SERVER] section. Keys are case-insensitive, values trimmed. */
export function parseServerCfg(text: string): ServerCfg {
  const values = new Map<string, string>();
  let inServer = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      inServer = section[1].trim().toUpperCase() === "SERVER";
      continue;
    }
    if (!inServer) continue;
    const eq = line.indexOf("=");
    if (eq > 0) values.set(line.slice(0, eq).trim().toUpperCase(), line.slice(eq + 1).trim());
  }
  const num = (k: string) => {
    const n = Number(values.get(k));
    return Number.isFinite(n) && values.get(k) !== "" ? n : undefined;
  };
  return {
    name: values.get("NAME") || undefined,
    maxClients: num("MAX_CLIENTS"),
    udpLocalPort: num("UDP_PLUGIN_LOCAL_PORT"),
    udpPluginAddress: values.get("UDP_PLUGIN_ADDRESS") || undefined,
    track: values.get("TRACK") || undefined,
    ...(values.has("CONFIG_TRACK") ? { trackConfig: values.get("CONFIG_TRACK")! } : {}),
    ...(values.has("REGISTER_TO_LOBBY") ? { registerToLobby: values.get("REGISTER_TO_LOBBY") === "1" } : {}),
    ...(values.has("CARS") ? { cars: [...new Set(values.get("CARS")!.split(";").map((c) => c.trim()).filter(Boolean))] } : {}),
  };
}

export interface CfgChange {
  key: "UDP_PLUGIN_LOCAL_PORT" | "UDP_PLUGIN_ADDRESS" | "REGISTER_TO_LOBBY" | "TRACK" | "CONFIG_TRACK" | "CARS" | "MAX_CLIENTS";
  from: string | undefined;
  to: string;
}

export interface CfgPlan {
  /** Port we listen on (= UDP_PLUGIN_ADDRESS port after changes). */
  listenPort: number;
  /** Port the AC server listens on for commands (UDP_PLUGIN_LOCAL_PORT). */
  commandPort: number;
  /** Lines to change in server_cfg.ini; empty when it's already right. */
  changes: CfgChange[];
  /** Another plugin (sTracker, KissMyRank...) was already receiving events: keep it working. */
  relay?: { name: string; host: string; forwardPort: number };
}

function parseAddress(addr: string | undefined): { host: string; port: number } | null {
  if (!addr) return null;
  const m = /^\s*([^:\s]+)?:?(\d{1,5})\s*$/.exec(addr);
  if (!m) return null;
  const port = Number(m[2]);
  if (!(port > 0 && port < 65536)) return null;
  return { host: m[1] || "127.0.0.1", port };
}

/**
 * Works out the ports and the server_cfg.ini changes needed so the AC server sends events to us.
 * - If nothing is set: we take 11000 (commands) / 12000 (events).
 * - If UDP_PLUGIN_ADDRESS already points at us (ownListenPort), nothing changes.
 * - If it points at another plugin, we take its place and forward everything on to it.
 */
export function planServerCfg(cfg: ServerCfg, opts: { ownListenPort?: number } = {}): CfgPlan {
  const changes: CfgChange[] = [];

  let commandPort = cfg.udpLocalPort && cfg.udpLocalPort > 0 && cfg.udpLocalPort < 65536 ? cfg.udpLocalPort : 0;
  if (!commandPort) {
    commandPort = 11000;
    changes.push({ key: "UDP_PLUGIN_LOCAL_PORT", from: cfg.udpLocalPort === undefined ? undefined : String(cfg.udpLocalPort), to: String(commandPort) });
  }

  const existing = parseAddress(cfg.udpPluginAddress);
  const isLocal = (h: string) => ["127.0.0.1", "localhost", "0.0.0.0"].includes(h.toLowerCase());

  if (existing && opts.ownListenPort === existing.port && isLocal(existing.host)) {
    return { listenPort: existing.port, commandPort, changes };
  }

  const taken = new Set([commandPort, existing?.port]);
  let listenPort = opts.ownListenPort ?? 12000;
  while (taken.has(listenPort)) listenPort += 100;

  changes.push({ key: "UDP_PLUGIN_ADDRESS", from: cfg.udpPluginAddress, to: `127.0.0.1:${listenPort}` });
  const relay = existing ? { name: "existing plugin", host: isLocal(existing.host) ? "127.0.0.1" : existing.host, forwardPort: existing.port } : undefined;
  return { listenPort, commandPort, changes, ...(relay ? { relay } : {}) };
}

/**
 * Applies changes to the file text, touching only those lines. Keeps the file's line endings,
 * comments, order and everything else. Missing keys are added at the end of [SERVER].
 */
export function applyServerCfgChanges(text: string, changes: CfgChange[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const pending = new Map(changes.map((c) => [c.key, c.to]));
  let inServer = false;
  let lastServerLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const section = /^\[(.+)\]$/.exec(t);
    if (section) {
      inServer = section[1].trim().toUpperCase() === "SERVER";
      if (inServer) lastServerLine = i;
      continue;
    }
    if (!inServer) continue;
    if (t && !t.startsWith(";")) lastServerLine = i;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim().toUpperCase() as CfgChange["key"];
    if (pending.has(key)) {
      lines[i] = `${key}=${pending.get(key)}`;
      pending.delete(key);
    }
  }

  if (pending.size) {
    const add = [...pending].map(([k, v]) => `${k}=${v}`);
    if (lastServerLine === -1) {
      // No [SERVER] section at all: unusual, but add one rather than fail.
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push("[SERVER]", ...add);
    } else {
      lines.splice(lastServerLine + 1, 0, ...add);
    }
  }
  return lines.join(eol);
}

/** Steam's libraryfolders.vdf lists every Steam library on the PC. */
export function parseLibraryFolders(vdf: string): string[] {
  const out: string[] = [];
  for (const m of vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) out.push(m[1].replace(/\\\\/g, "\\"));
  return out;
}
