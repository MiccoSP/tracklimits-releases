import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Throttle, createLogger } from "@tracklimits/log";
import type { Logger } from "@tracklimits/log";
import { ContentChecksums } from "./checksum.ts";
import type { PluginConfig } from "./config.ts";
import { commands, parseMessage } from "./protocol.ts";
import type { AcMessage, LapCompletedMsg } from "./protocol.ts";
import { ServerState, formatLapTime } from "./state.ts";
import type { CarSlot, LapRecord } from "./state.ts";

interface Relay {
  name: string;
  host: string;
  forwardPort: number;
  commandPort?: number;
  socket: Socket;
  forwarded: number;
  commands: number;
}

export interface PluginStats {
  startedAt: string;
  packetsReceived: number;
  lastPacketAt: string | null;
  parseErrors: number;
  lapsCaptured: number;
  lapsWithCuts: number;
  lapsUnattributed: number;
  lapWriteErrors: number;
  checksumErrors: number;
  sendErrors: number;
  handlerErrors: number;
  /** Packets from addresses other than the server's (hosted servers only). */
  rejectedPackets: number;
}

const PENDING_LAP_TTL_MS = 30_000;
const MAX_PENDING_PER_CAR = 5;

/** Binds a UDP socket, turning "port in use" into a clear error instead of a silent hang. */
async function bindSocket(socket: Socket, port: number, what: string, address?: string): Promise<void> {
  // Windows lets 127.0.0.1:port be taken while another program has 0.0.0.0:port (e.g. sTracker), and then
  // packets go to one or the other. So when binding to one address, first make sure nobody has the port at all.
  if (address) {
    const probe = createSocket("udp4");
    await bindOnce(probe, port, what);
    await new Promise<void>((res) => probe.close(() => res()));
  }
  return bindOnce(socket, port, what, address);
}

function bindOnce(socket: Socket, port: number, what: string, address?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      socket.off("listening", onListening);
      const hint =
        err.code === "EADDRINUSE"
          ? `UDP port ${port} is already in use. Is another copy of the plugin (or sTracker) already listening there?`
          : err.code === "EACCES"
            ? `Not allowed to use UDP port ${port}.`
            : `Could not open UDP port ${port}.`;
      reject(new Error(`${what}: ${hint}`, { cause: err }));
    };
    const onListening = () => {
      socket.off("error", onError);
      resolve();
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(port, address);
  });
}

/** This PC. */
export const isLoopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "::1";

/**
 * Sits between the AC server and any other plugins:
 *   AC server --events--> [us] --forward--> sTracker / KissMyRank ...
 *   AC server <--commands-- [us] <--commands-- sTracker / KissMyRank ...
 * and turns LAP_COMPLETED events into LapRecords.
 *
 * Error policy: nothing that happens while handling a packet or saving a lap may stop the plugin.
 * Every failure is logged (repeats are throttled) and counted in stats.
 */
export interface SessionEvent {
  serverName: string;
  track: string;
  trackConfig: string;
  sessionName: string;
}

export interface AcStatus {
  /** acServer is running: it has answered us recently. */
  up: boolean;
  /** When it last went up or down (or when we started watching). */
  since: string;
}

/**
 * acServer counts as stopped when it hasn't sent anything for 2.5 probe intervals plus a margin
 * (40 s with the default 15 s probe): a running server answers every probe.
 */
const silenceLimitMs = (probeSec: number) => probeSec * 2500 + 2500;

export class LapCapturePlugin extends EventEmitter<{
  lap: [LapRecord];
  session: [SessionEvent];
  acstatus: [AcStatus];
  /** A driver finished loading and is on track. */
  loaded: [CarSlot];
  /** A driver typed in the chat. */
  chat: [CarSlot, string];
}> {
  readonly state = new ServerState();
  readonly stats: PluginStats = {
    startedAt: new Date().toISOString(),
    packetsReceived: 0,
    lastPacketAt: null,
    parseErrors: 0,
    lapsCaptured: 0,
    lapsWithCuts: 0,
    lapsUnattributed: 0,
    lapWriteErrors: 0,
    checksumErrors: 0,
    sendErrors: 0,
    handlerErrors: 0,
    rejectedPackets: 0,
  };
  private readonly cfg: PluginConfig;
  private readonly log: Logger;
  private readonly throttle = new Throttle();
  private readonly checksums: ContentChecksums | null;
  private socket: Socket | null = null;
  private readonly relays: Relay[] = [];
  /** Laps for car slots we haven't resolved yet (plugin started mid-session). */
  private readonly pending = new Map<number, { msg: LapCompletedMsg; at: number }[]>();
  private healthTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private lastPacketMs = 0;
  private lastSessionKey = "";
  private ac: AcStatus = { up: false, since: new Date().toISOString() };
  private readonly inflight = new Set<Promise<void>>();

  /** Whether acServer is running right now, as far as we can tell. */
  get acStatus(): AcStatus {
    return { ...this.ac };
  }

  private setAcUp(up: boolean): void {
    if (this.ac.up === up) return;
    this.ac = { up, since: new Date().toISOString() };
    if (up) this.log.info("acServer is running");
    else this.log.info("acServer stopped (it no longer answers)");
    try {
      this.emit("acstatus", this.acStatus);
    } catch (err) {
      this.handlerFailed("acstatus listener", err);
    }
  }

  constructor(cfg: PluginConfig, log?: Logger) {
    super();
    this.cfg = cfg;
    this.log = log ?? createLogger({ name: "plugin", level: cfg.logLevel });
    this.checksums = cfg.contentPath ? new ContentChecksums(cfg.contentPath) : null;
  }

  async start(): Promise<void> {
    this.socket = createSocket("udp4");
    // acServer on this PC: listen on this PC only, so nothing on the network can send us fake events.
    // (Hosted servers listen on every address and filter by allowedSourceIps below.)
    const localOnly = !this.cfg.allowedSourceIps?.length && isLoopback(this.cfg.serverHost);
    await bindSocket(this.socket, this.cfg.listenPort, "AC server listener", localOnly ? "127.0.0.1" : undefined);
    this.socket.on("message", (buf, from) => {
      // Hosted servers: anyone on the internet can send UDP to our port, so only the server's own address counts.
      const allowed = this.cfg.allowedSourceIps;
      if (allowed?.length && !allowed.includes(from.address)) {
        this.stats.rejectedPackets++;
        if (this.throttle.hit(`reject:${from.address}`))
          this.log.warn("ignored a packet from an address that isn't this server", { from: from.address, expected: allowed });
        return;
      }
      this.safely("server packet", () => this.onServerPacket(buf));
    });
    this.socket.on("error", (err) => this.log.error("server socket error", { err }));
    this.log.info("listening for AC server", {
      listenPort: this.cfg.listenPort,
      commandsTo: `${this.cfg.serverHost}:${this.cfg.serverCommandPort}`,
    });

    for (const r of this.cfg.relays) {
      const socket = createSocket("udp4");
      const relay: Relay = {
        name: r.name,
        host: r.host ?? "127.0.0.1",
        forwardPort: r.forwardPort,
        commandPort: r.commandPort,
        socket,
        forwarded: 0,
        commands: 0,
      };
      if (r.commandPort !== undefined) {
        // Commands from here go straight to acServer: with the other plugin on this PC, only this PC may send them.
        await bindSocket(socket, r.commandPort, `relay "${r.name}" command listener`, isLoopback(relay.host) ? "127.0.0.1" : undefined);
        socket.on("message", (buf) =>
          this.safely(`relay ${r.name} command`, () => {
            relay.commands++;
            this.sendToServer(buf, `relay:${r.name}`);
          }),
        );
      }
      socket.on("error", (err) => this.log.error("relay socket error", { relay: r.name, err }));
      this.relays.push(relay);
      this.log.info("relay ready", {
        relay: r.name,
        eventsTo: `${relay.host}:${r.forwardPort}`,
        commandsFrom: r.commandPort ?? "direct to AC server",
      });
    }

    if (this.cfg.contentPath) this.log.info("mod checksums enabled", { contentPath: this.cfg.contentPath });
    // Hosted servers (allowedSourceIps set) have no game files here to fingerprint: that's expected, so no warning.
    else if (!this.cfg.allowedSourceIps?.length)
      this.log.warn("contentPath not set: laps will have no mod checksums, so different mod versions can't be told apart");

    // Catch up if the server is already mid-session.
    this.sendToServer(commands.getSessionInfo(), "startup");
    for (let id = 0; id < this.cfg.maxCars; id++) this.sendToServer(commands.getCarInfo(id), "startup");

    // If the server never talks to us, say so: almost always a port mismatch in server_cfg.ini.
    setTimeout(() => {
      if (this.socket && this.stats.packetsReceived === 0) {
        this.log.warn("no packets from the AC server yet", {
          hint: `Check server_cfg.ini: UDP_PLUGIN_ADDRESS=127.0.0.1:${this.cfg.listenPort} and UDP_PLUGIN_LOCAL_PORT=${this.cfg.serverCommandPort}, and that acServer is running.`,
        });
      }
    }, 15_000).unref();

    if (this.cfg.healthIntervalSec > 0) {
      this.healthTimer = setInterval(() => this.logHealth(), this.cfg.healthIntervalSec * 1000);
      this.healthTimer.unref();
    }

    // Is acServer running? A running server answers GET_SESSION_INFO; a stopped one says nothing.
    if (this.cfg.probeIntervalSec > 0) {
      this.probeTimer = setInterval(() => this.sendToServer(commands.getSessionInfo(), "probe"), this.cfg.probeIntervalSec * 1000);
      this.probeTimer.unref();
      const limit = silenceLimitMs(this.cfg.probeIntervalSec);
      this.silenceTimer = setInterval(() => {
        if (this.ac.up && Date.now() - this.lastPacketMs > limit) this.setAcUp(false);
      }, Math.min(5_000, this.cfg.probeIntervalSec * 1000));
      this.silenceTimer.unref();
    }
  }

  /** We stopped acServer ourselves: say so now instead of waiting for the silence timeout. */
  noteStopped(): void {
    this.lastPacketMs = 0;
    this.setAcUp(false);
  }

  /** Ask acServer to answer now (e.g. right after starting it). */
  probe(): void {
    this.sendToServer(commands.getSessionInfo(), "probe");
  }

  /** Where the AC server listener is bound (for tests and the log). */
  listenAddress(): string | null {
    try {
      return this.socket?.address().address ?? null;
    } catch {
      return null;
    }
  }

  async stop(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.healthTimer = this.probeTimer = this.silenceTimer = null;
    await Promise.allSettled([...this.inflight]);
    const close = (s: Socket) =>
      new Promise<void>((res) => {
        try {
          s.close(() => res());
        } catch {
          res(); // already closed
        }
      });
    await Promise.all([...(this.socket ? [close(this.socket)] : []), ...this.relays.map((r) => close(r.socket))]);
    this.socket = null;
    this.relays.length = 0;
    this.logHealth("stopped");
  }

  /** Extra fields for the health line (e.g. uploader stats). */
  healthExtras: (() => Record<string, unknown>) | null = null;

  logHealth(reason = "health"): void {
    const suppressed = this.throttle.flush();
    let extras: Record<string, unknown> = {};
    try {
      extras = this.healthExtras?.() ?? {};
    } catch {
      /* never let reporting break */
    }
    this.log.info(reason, {
      ...this.stats,
      ...extras,
      session: this.state.session ? `${this.state.session.track}/${this.state.session.trackConfig}` : null,
      driversConnected: [...this.state.cars.values()].filter((c) => c.connected).length,
      pendingLaps: [...this.pending.values()].reduce((n, l) => n + l.length, 0),
      relays: this.relays.map((r) => ({ name: r.name, forwarded: r.forwarded, commands: r.commands })),
      ...(Object.keys(suppressed).length ? { suppressedRepeats: suppressed } : {}),
    });
  }

  /** Says something in the in-game chat, to everyone on the server. */
  say(text: string): void {
    this.sendToServer(commands.broadcastChat(text), "chat");
  }

  /** Says something in the in-game chat to one driver only. */
  tell(carId: number, text: string): void {
    this.sendToServer(commands.sendChat(carId, text), "chat");
  }

  sendToServer(buf: Buffer, from = "plugin"): void {
    if (!this.socket || this.cfg.serverCommandPort === 0) return; // 0: this server doesn't take our commands
    this.socket.send(buf, this.cfg.serverCommandPort, this.cfg.serverHost, (err) => {
      if (!err) return;
      this.stats.sendErrors++;
      if (this.throttle.hit(`send:${err.message}`))
        this.log.warn("could not send command to AC server", { from, commandId: buf[0], err });
    });
  }

  /** Runs fn, logging instead of throwing. Async rejections are caught too. */
  private safely(what: string, fn: () => unknown): void {
    try {
      const r = fn();
      if (r instanceof Promise) this.track(r.catch((err) => this.handlerFailed(what, err)));
    } catch (err) {
      this.handlerFailed(what, err);
    }
  }

  private handlerFailed(what: string, err: unknown): void {
    this.stats.handlerErrors++;
    if (this.throttle.hit(`handler:${what}:${(err as Error)?.message}`)) this.log.error(`error handling ${what}`, { err });
  }

  private track(p: Promise<void>): void {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  private onServerPacket(buf: Buffer): void {
    this.stats.packetsReceived++;
    this.stats.lastPacketAt = new Date().toISOString();
    this.lastPacketMs = Date.now();
    this.setAcUp(true);

    // Relay first and untouched, so downstream plugins see exactly what the server sent.
    for (const r of this.relays) {
      r.forwarded++;
      r.socket.send(buf, r.forwardPort, r.host, (err) => {
        if (!err) return;
        this.stats.sendErrors++;
        if (this.throttle.hit(`relay:${r.name}:${err.message}`)) this.log.warn("relay forward failed", { relay: r.name, err });
      });
    }

    let msg: AcMessage;
    try {
      msg = parseMessage(buf);
    } catch (err) {
      this.stats.parseErrors++;
      if (this.throttle.hit(`parse:${buf[0]}`))
        this.log.warn("could not parse packet from AC server", {
          packetId: buf[0],
          length: buf.length,
          head: buf.subarray(0, 32).toString("hex"),
          err,
        });
      return;
    }

    switch (msg.type) {
      case "session_info": {
        // Our probe asks for session info every few seconds: only log (and re-read names) when it changed.
        const key = `${msg.serverName}|${msg.track}|${msg.trackConfig}|${msg.name}`;
        const changed = (msg.isNew || msg.sessionIndex === msg.currentSessionIndex) && (msg.isNew || key !== this.lastSessionKey);
        if (msg.isNew || msg.sessionIndex === msg.currentSessionIndex) this.lastSessionKey = key;
        if (changed)
          this.log.info(msg.isNew ? "new session" : "session info", {
            server: msg.serverName,
            track: msg.track,
            layout: msg.trackConfig,
            session: msg.name,
            protocolVersion: msg.protocolVersion,
          });
        if (msg.protocolVersion !== 4 && this.throttle.hit(`proto:${msg.protocolVersion}`))
          this.log.warn("unexpected AC plugin protocol version; laps may parse wrong", { protocolVersion: msg.protocolVersion, expected: 4 });
        if (changed) {
          const ev: SessionEvent = { serverName: msg.serverName, track: msg.track, trackConfig: msg.trackConfig, sessionName: msg.name };
          try {
            this.emit("session", ev);
          } catch (err) {
            this.handlerFailed("session listener", err);
          }
        }
        break;
      }
      case "client_loaded": {
        const car = this.state.cars.get(msg.carId);
        this.log.info("driver is on track (the first crossing of the start/finish line starts the timer; laps count from the second)", {
          driver: car?.driverName,
          carId: msg.carId,
        });
        if (car?.connected && car.driverGuid) {
          try {
            this.emit("loaded", { ...car });
          } catch (err) {
            this.handlerFailed("loaded listener", err);
          }
        }
        break;
      }
      case "chat": {
        const car = this.state.cars.get(msg.carId);
        if (car?.connected && car.driverGuid) {
          try {
            this.emit("chat", { ...car }, msg.message);
          } catch (err) {
            this.handlerFailed("chat listener", err);
          }
        }
        break;
      }
      case "connection":
        this.log.info(msg.connected ? "driver joined" : "driver left", {
          driver: msg.driverName,
          steamId: msg.driverGuid,
          carId: msg.carId,
          car: msg.carModel,
        });
        break;
      case "error":
        this.log.warn("AC server reported an error", { message: msg.message });
        break;
      case "version":
        this.log.info("AC server protocol version", { protocolVersion: msg.protocolVersion });
        break;
      case "end_session":
        this.log.info("session ended", { resultsFile: msg.resultsFile });
        break;
      case "unknown":
        if (this.throttle.hit(`unknown:${msg.id}`)) this.log.debug("ignoring unknown packet type", { packetId: msg.id });
        break;
    }

    const lap = this.state.apply(msg);
    if (lap) this.track(this.recordLap(lap));
    else if (msg.type === "lap_completed") this.holdLap(msg);

    if (msg.type === "car_info" || msg.type === "connection" || msg.type === "session_info") this.flushPending();
  }

  private holdLap(msg: LapCompletedMsg): void {
    const list = this.pending.get(msg.carId) ?? [];
    list.push({ msg, at: Date.now() });
    if (list.length > MAX_PENDING_PER_CAR) {
      const dropped = list.shift()!;
      this.dropLap(dropped.msg, "too many unresolved laps for this car slot");
    }
    this.pending.set(msg.carId, list);
    this.log.info("lap from unknown car slot, asking server who it is", { carId: msg.carId, lapTimeMs: msg.lapTimeMs });
    this.sendToServer(commands.getCarInfo(msg.carId), "resolve");
    if (!this.state.session) this.sendToServer(commands.getSessionInfo(), "resolve");
    // Make sure the lap is either resolved or reported as dropped, even if the server goes quiet.
    setTimeout(() => this.safely("pending lap sweep", () => this.flushPending()), PENDING_LAP_TTL_MS + 1000).unref();
  }

  private dropLap(msg: LapCompletedMsg, reason: string): void {
    this.stats.lapsUnattributed++;
    // Log the raw lap so it can be recovered by hand if it mattered.
    this.log.error("lap dropped: could not tell who drove it", {
      reason,
      carId: msg.carId,
      lapTimeMs: msg.lapTimeMs,
      cuts: msg.cuts,
      hasSession: Boolean(this.state.session),
    });
  }

  private flushPending(): void {
    const now = Date.now();
    for (const [carId, laps] of this.pending) {
      const keep: typeof laps = [];
      for (const p of laps) {
        const lap = this.state.apply(p.msg);
        if (lap) this.track(this.recordLap(lap));
        else if (now - p.at > PENDING_LAP_TTL_MS) this.dropLap(p.msg, "server never told us who was in this car");
        else keep.push(p);
      }
      if (keep.length) this.pending.set(carId, keep);
      else this.pending.delete(carId);
    }
  }

  private async recordLap(lap: LapRecord): Promise<void> {
    if (this.checksums) {
      try {
        const [car, track] = await Promise.all([
          this.checksums.car(lap.carModel),
          this.checksums.track(lap.track, lap.trackConfig),
        ]);
        lap.checksums = {};
        if (car) lap.checksums.car = car;
        if (track) lap.checksums.track = track;
        if ((!car || !track) && this.throttle.hit(`checksum-missing:${lap.carModel}:${lap.track}`))
          this.log.warn("mod files not found for checksum; check contentPath", { car: lap.carModel, track: lap.track, carFound: !!car, trackFound: !!track });
      } catch (err) {
        this.stats.checksumErrors++;
        if (this.throttle.hit(`checksum:${(err as Error)?.message}`))
          this.log.warn("could not compute mod checksums; saving lap without them", { car: lap.carModel, track: lap.track, err });
      }
    }

    this.stats.lapsCaptured++;
    if (!lap.valid) this.stats.lapsWithCuts++;

    try {
      await mkdir(dirname(this.cfg.lapLogPath), { recursive: true });
      await appendFile(this.cfg.lapLogPath, JSON.stringify(lap) + "\n");
    } catch (err) {
      this.stats.lapWriteErrors++;
      // The full lap goes into the log so it isn't lost even if the lap file can't be written.
      this.log.error("could not save lap to file", { lapLogPath: this.cfg.lapLogPath, lap, err });
    }

    this.log.info("lap", {
      driver: lap.driverName,
      lapTime: lap.lapTime,
      cuts: lap.cuts,
      car: lap.carModel,
      track: lap.trackConfig ? `${lap.track}/${lap.trackConfig}` : lap.track,
      session: lap.sessionType,
      steamId: lap.steamId,
    });

    try {
      this.emit("lap", lap);
    } catch (err) {
      this.handlerFailed("lap listener", err);
    }

    if (this.cfg.announceInChat && lap.valid) {
      this.sendToServer(commands.broadcastChat(`[Track Limits] ${lap.driverName}: ${formatLapTime(lap.lapTimeMs)}`), "chat");
    }
  }
}
