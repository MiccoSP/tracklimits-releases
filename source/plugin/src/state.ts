import { SESSION_TYPES } from "./protocol.ts";
import type { AcMessage, LapCompletedMsg, SessionInfoMsg } from "./protocol.ts";

export interface CarSlot {
  carId: number;
  carModel: string;
  carSkin: string;
  driverName: string;
  driverGuid: string; // Steam ID 64
  connected: boolean;
}

export interface LapRecord {
  capturedAt: string;
  serverName: string;
  track: string;
  trackConfig: string;
  sessionType: string;
  sessionName: string;
  carId: number;
  carModel: string;
  carSkin: string;
  driverName: string;
  steamId: string;
  lapTimeMs: number;
  lapTime: string;
  cuts: number;
  valid: boolean;
  gripLevel: number | null;
  checksums?: Record<string, string>;
}

export function formatLapTime(ms: number): string {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rest = ms % 1000;
  return `${m}:${String(s).padStart(2, "0")}.${String(rest).padStart(3, "0")}`;
}

/** Tracks session + car slots so a LAP_COMPLETED (which only has a car id) can be resolved to a driver, car and track. */
export class ServerState {
  session: SessionInfoMsg | null = null;
  readonly cars = new Map<number, CarSlot>();

  /** Returns a LapRecord when the message is a completed lap we can attribute. */
  apply(msg: AcMessage): LapRecord | null {
    switch (msg.type) {
      case "session_info":
        // GET_SESSION_INFO can ask about non-current sessions; only track the live one.
        if (msg.isNew || msg.sessionIndex === msg.currentSessionIndex) this.session = msg;
        return null;
      case "connection":
        this.cars.set(msg.carId, {
          carId: msg.carId,
          carModel: msg.carModel,
          carSkin: msg.carSkin,
          driverName: msg.driverName,
          driverGuid: msg.driverGuid,
          connected: msg.connected,
        });
        return null;
      case "car_info":
        this.cars.set(msg.carId, {
          carId: msg.carId,
          carModel: msg.carModel,
          carSkin: msg.carSkin,
          driverName: msg.driverName,
          driverGuid: msg.driverGuid,
          connected: msg.isConnected,
        });
        return null;
      case "lap_completed":
        return this.toLap(msg);
      default:
        return null;
    }
  }

  private toLap(msg: LapCompletedMsg): LapRecord | null {
    const car = this.cars.get(msg.carId);
    if (!car || !car.driverGuid || !this.session) return null;
    return {
      capturedAt: new Date().toISOString(),
      serverName: this.session.serverName,
      track: this.session.track,
      trackConfig: this.session.trackConfig,
      sessionType: SESSION_TYPES[this.session.sessionType] ?? `type_${this.session.sessionType}`,
      sessionName: this.session.name,
      carId: car.carId,
      carModel: car.carModel,
      carSkin: car.carSkin,
      driverName: car.driverName,
      steamId: car.driverGuid,
      lapTimeMs: msg.lapTimeMs,
      lapTime: formatLapTime(msg.lapTimeMs),
      cuts: msg.cuts,
      valid: msg.cuts === 0,
      gripLevel: Number.isFinite(msg.gripLevel) ? Math.round(msg.gripLevel * 1000) / 1000 : null,
    };
  }
}
