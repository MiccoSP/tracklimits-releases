// Assetto Corsa dedicated server UDP plugin protocol (ACSP).
// Reference: the plugin example shipped with the AC server SDK.
// All numbers are little-endian. "string" = u8 length + 1 byte per char,
// "wstring" = u8 length + 4 bytes per char (UTF-32LE).

export const ACSP = {
  // server -> plugin
  NEW_SESSION: 50,
  NEW_CONNECTION: 51,
  CONNECTION_CLOSED: 52,
  CAR_UPDATE: 53,
  CAR_INFO: 54,
  END_SESSION: 55,
  VERSION: 56,
  CHAT: 57,
  CLIENT_LOADED: 58,
  SESSION_INFO: 59,
  ERROR: 60,
  LAP_COMPLETED: 73,
  CLIENT_EVENT: 130,
  // client event subtypes
  CE_COLLISION_WITH_CAR: 10,
  CE_COLLISION_WITH_ENV: 11,
  // plugin -> server
  REALTIMEPOS_INTERVAL: 200,
  GET_CAR_INFO: 201,
  SEND_CHAT: 202,
  BROADCAST_CHAT: 203,
  GET_SESSION_INFO: 204,
  SET_SESSION_INFO: 205,
  KICK_USER: 206,
  NEXT_SESSION: 207,
  RESTART_SESSION: 208,
  ADMIN_COMMAND: 209,
} as const;

export const SESSION_TYPES: Record<number, string> = {
  0: "booking",
  1: "practice",
  2: "qualify",
  3: "race",
};

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface SessionInfoMsg {
  type: "session_info";
  isNew: boolean;
  protocolVersion: number;
  sessionIndex: number;
  currentSessionIndex: number;
  sessionCount: number;
  serverName: string;
  track: string;
  trackConfig: string;
  name: string;
  sessionType: number;
  timeMinutes: number;
  laps: number;
  waitTime: number;
  ambientTemp: number;
  roadTemp: number;
  weatherGraphics: string;
  elapsedMs: number;
}

export interface ConnectionMsg {
  type: "connection";
  connected: boolean;
  driverName: string;
  driverGuid: string;
  carId: number;
  carModel: string;
  carSkin: string;
}

export interface CarInfoMsg {
  type: "car_info";
  carId: number;
  isConnected: boolean;
  carModel: string;
  carSkin: string;
  driverName: string;
  driverTeam: string;
  driverGuid: string;
}

export interface LeaderboardEntry {
  carId: number;
  bestLapMs: number;
  laps: number;
  hasCompleted: boolean;
}

export interface LapCompletedMsg {
  type: "lap_completed";
  carId: number;
  lapTimeMs: number;
  cuts: number;
  leaderboard: LeaderboardEntry[];
  gripLevel: number;
}

export interface CarUpdateMsg {
  type: "car_update";
  carId: number;
  pos: Vec3;
  velocity: Vec3;
  gear: number;
  engineRpm: number;
  splinePos: number;
}

export interface ClientEventMsg {
  type: "client_event";
  eventType: number;
  carId: number;
  otherCarId: number | null;
  impactSpeed: number;
  worldPos: Vec3;
  relPos: Vec3;
}

export type AcMessage =
  | SessionInfoMsg
  | ConnectionMsg
  | CarInfoMsg
  | LapCompletedMsg
  | CarUpdateMsg
  | ClientEventMsg
  | { type: "end_session"; resultsFile: string }
  | { type: "version"; protocolVersion: number }
  | { type: "chat"; carId: number; message: string }
  | { type: "client_loaded"; carId: number }
  | { type: "error"; message: string }
  | { type: "unknown"; id: number };

export class BinaryReader {
  private offset = 0;
  private readonly buf: Buffer;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  u8(): number {
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }
  u16(): number {
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }
  i16(): number {
    const v = this.buf.readInt16LE(this.offset);
    this.offset += 2;
    return v;
  }
  u32(): number {
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }
  i32(): number {
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }
  f32(): number {
    const v = this.buf.readFloatLE(this.offset);
    this.offset += 4;
    return v;
  }
  vec3(): Vec3 {
    return { x: this.f32(), y: this.f32(), z: this.f32() };
  }
  string(): string {
    const len = this.u8();
    const s = this.buf.toString("latin1", this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
  wstring(): string {
    const len = this.u8();
    let s = "";
    for (let i = 0; i < len; i++) {
      const cp = this.u32();
      if (cp !== 0) s += String.fromCodePoint(cp);
    }
    return s;
  }
  get remaining(): number {
    return this.buf.length - this.offset;
  }
}

export class BinaryWriter {
  private readonly parts: Buffer[] = [];

  u8(v: number): this {
    const b = Buffer.alloc(1);
    b.writeUInt8(v);
    this.parts.push(b);
    return this;
  }
  u16(v: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v);
    this.parts.push(b);
    return this;
  }
  i16(v: number): this {
    const b = Buffer.alloc(2);
    b.writeInt16LE(v);
    this.parts.push(b);
    return this;
  }
  u32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    this.parts.push(b);
    return this;
  }
  i32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v);
    this.parts.push(b);
    return this;
  }
  f32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v);
    this.parts.push(b);
    return this;
  }
  vec3(v: Vec3): this {
    return this.f32(v.x).f32(v.y).f32(v.z);
  }
  string(s: string): this {
    const bytes = Buffer.from(s, "latin1").subarray(0, 255);
    this.u8(bytes.length);
    this.parts.push(bytes);
    return this;
  }
  wstring(s: string): this {
    const cps = Array.from(s).slice(0, 255);
    this.u8(cps.length);
    for (const ch of cps) this.u32(ch.codePointAt(0) ?? 0);
    return this;
  }
  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function readSessionInfo(r: BinaryReader, isNew: boolean): SessionInfoMsg {
  return {
    type: "session_info",
    isNew,
    protocolVersion: r.u8(),
    sessionIndex: r.u8(),
    currentSessionIndex: r.u8(),
    sessionCount: r.u8(),
    serverName: r.wstring(),
    track: r.string(),
    trackConfig: r.string(),
    name: r.string(),
    sessionType: r.u8(),
    timeMinutes: r.u16(),
    laps: r.u16(),
    waitTime: r.u16(),
    ambientTemp: r.u8(),
    roadTemp: r.u8(),
    weatherGraphics: r.string(),
    elapsedMs: r.i32(),
  };
}

function readConnection(r: BinaryReader, connected: boolean): ConnectionMsg {
  return {
    type: "connection",
    connected,
    driverName: r.wstring(),
    driverGuid: r.wstring(),
    carId: r.u8(),
    carModel: r.string(),
    carSkin: r.string(),
  };
}

export function parseMessage(buf: Buffer): AcMessage {
  const r = new BinaryReader(buf);
  const id = r.u8();
  switch (id) {
    case ACSP.NEW_SESSION:
      return readSessionInfo(r, true);
    case ACSP.SESSION_INFO:
      return readSessionInfo(r, false);
    case ACSP.NEW_CONNECTION:
      return readConnection(r, true);
    case ACSP.CONNECTION_CLOSED:
      return readConnection(r, false);
    case ACSP.CAR_INFO:
      return {
        type: "car_info",
        carId: r.u8(),
        isConnected: r.u8() !== 0,
        carModel: r.wstring(),
        carSkin: r.wstring(),
        driverName: r.wstring(),
        driverTeam: r.wstring(),
        driverGuid: r.wstring(),
      };
    case ACSP.LAP_COMPLETED: {
      const carId = r.u8();
      const lapTimeMs = r.u32();
      const cuts = r.u8();
      const count = r.u8();
      const leaderboard: LeaderboardEntry[] = [];
      for (let i = 0; i < count; i++) {
        leaderboard.push({
          carId: r.u8(),
          bestLapMs: r.u32(),
          laps: r.u16(),
          hasCompleted: r.u8() !== 0,
        });
      }
      const gripLevel = r.remaining >= 4 ? r.f32() : NaN;
      return { type: "lap_completed", carId, lapTimeMs, cuts, leaderboard, gripLevel };
    }
    case ACSP.CAR_UPDATE:
      return {
        type: "car_update",
        carId: r.u8(),
        pos: r.vec3(),
        velocity: r.vec3(),
        gear: r.u8(),
        engineRpm: r.u16(),
        splinePos: r.f32(),
      };
    case ACSP.CLIENT_EVENT: {
      const eventType = r.u8();
      const carId = r.u8();
      const otherCarId = eventType === ACSP.CE_COLLISION_WITH_CAR ? r.u8() : null;
      return {
        type: "client_event",
        eventType,
        carId,
        otherCarId,
        impactSpeed: r.f32(),
        worldPos: r.vec3(),
        relPos: r.vec3(),
      };
    }
    case ACSP.END_SESSION:
      return { type: "end_session", resultsFile: r.wstring() };
    case ACSP.VERSION:
      return { type: "version", protocolVersion: r.u8() };
    case ACSP.CHAT:
      return { type: "chat", carId: r.u8(), message: r.wstring() };
    case ACSP.CLIENT_LOADED:
      return { type: "client_loaded", carId: r.u8() };
    case ACSP.ERROR:
      return { type: "error", message: r.wstring() };
    default:
      return { type: "unknown", id };
  }
}

// ---- Commands (plugin -> server) ----

export const commands = {
  getCarInfo: (carId: number) => new BinaryWriter().u8(ACSP.GET_CAR_INFO).u8(carId).build(),
  /** index -1 = current session */
  getSessionInfo: (sessionIndex = -1) =>
    new BinaryWriter().u8(ACSP.GET_SESSION_INFO).i16(sessionIndex).build(),
  realtimePosInterval: (ms: number) =>
    new BinaryWriter().u8(ACSP.REALTIMEPOS_INTERVAL).u16(ms).build(),
  sendChat: (carId: number, message: string) =>
    new BinaryWriter().u8(ACSP.SEND_CHAT).u8(carId).wstring(message).build(),
  broadcastChat: (message: string) =>
    new BinaryWriter().u8(ACSP.BROADCAST_CHAT).wstring(message).build(),
};
