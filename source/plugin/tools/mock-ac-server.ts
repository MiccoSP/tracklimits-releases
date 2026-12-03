// A fake AC dedicated server that speaks the UDP plugin protocol.
// Lets us develop and test without running Assetto Corsa.
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { ACSP, BinaryReader, BinaryWriter } from "../src/protocol.ts";

export interface MockDriver {
  carId: number;
  name: string;
  guid: string;
  carModel: string;
  skin: string;
}

export interface MockSession {
  serverName: string;
  track: string;
  trackConfig: string;
  name: string;
  type: number;
}

export class MockAcServer {
  private socket: Socket | null = null;
  readonly drivers = new Map<number, MockDriver>();
  readonly received: Buffer[] = [];
  readonly chats: string[] = [];
  /** Private messages the plugin sent: [carId, text]. */
  readonly privateChats: [number, string][] = [];
  session: MockSession;
  private readonly commandPort: number;
  private readonly pluginPort: number;
  private readonly bestLaps = new Map<number, { best: number; laps: number }>();

  constructor(opts: { commandPort: number; pluginPort: number; session: MockSession }) {
    this.commandPort = opts.commandPort;
    this.pluginPort = opts.pluginPort;
    this.session = opts.session;
  }

  async start(): Promise<void> {
    this.socket = createSocket("udp4");
    this.socket.on("message", (buf) => this.onCommand(buf));
    await new Promise<void>((res) => this.socket!.bind(this.commandPort, res));
  }

  async stop(): Promise<void> {
    await new Promise<void>((res) => this.socket?.close(() => res()) ?? res());
  }

  private send(buf: Buffer): void {
    this.socket?.send(buf, this.pluginPort, "127.0.0.1");
  }

  private onCommand(buf: Buffer): void {
    this.received.push(buf);
    const r = new BinaryReader(buf);
    const id = r.u8();
    if (id === ACSP.GET_SESSION_INFO) this.send(this.sessionPacket(false));
    else if (id === ACSP.GET_CAR_INFO) this.send(this.carInfoPacket(r.u8()));
    else if (id === ACSP.BROADCAST_CHAT) this.chats.push(r.wstring());
    else if (id === ACSP.SEND_CHAT) {
      const carId = r.u8();
      this.privateChats.push([carId, r.wstring()]);
    }
  }

  /** The driver in this car finished loading and is on track. */
  clientLoaded(carId: number): void {
    this.send(new BinaryWriter().u8(ACSP.CLIENT_LOADED).u8(carId).build());
  }

  /** The driver in this car typed in the chat. */
  chat(carId: number, message: string): void {
    this.send(new BinaryWriter().u8(ACSP.CHAT).u8(carId).wstring(message).build());
  }

  sessionPacket(isNew: boolean): Buffer {
    const s = this.session;
    return new BinaryWriter()
      .u8(isNew ? ACSP.NEW_SESSION : ACSP.SESSION_INFO)
      .u8(4) // protocol version
      .u8(0)
      .u8(0)
      .u8(1)
      .wstring(s.serverName)
      .string(s.track)
      .string(s.trackConfig)
      .string(s.name)
      .u8(s.type)
      .u16(60)
      .u16(0)
      .u16(60)
      .u8(22)
      .u8(30)
      .string("3_clear")
      .i32(0)
      .build();
  }

  carInfoPacket(carId: number): Buffer {
    const d = this.drivers.get(carId);
    return new BinaryWriter()
      .u8(ACSP.CAR_INFO)
      .u8(carId)
      .u8(d ? 1 : 0)
      .wstring(d?.carModel ?? "")
      .wstring(d?.skin ?? "")
      .wstring(d?.name ?? "")
      .wstring("")
      .wstring(d?.guid ?? "")
      .build();
  }

  newSession(): void {
    this.bestLaps.clear();
    this.send(this.sessionPacket(true));
  }

  connect(d: MockDriver): void {
    this.drivers.set(d.carId, d);
    this.send(
      new BinaryWriter()
        .u8(ACSP.NEW_CONNECTION)
        .wstring(d.name)
        .wstring(d.guid)
        .u8(d.carId)
        .string(d.carModel)
        .string(d.skin)
        .build(),
    );
  }

  disconnect(carId: number): void {
    const d = this.drivers.get(carId);
    if (!d) return;
    this.drivers.delete(carId);
    this.send(
      new BinaryWriter()
        .u8(ACSP.CONNECTION_CLOSED)
        .wstring(d.name)
        .wstring(d.guid)
        .u8(d.carId)
        .string(d.carModel)
        .string(d.skin)
        .build(),
    );
  }

  lap(carId: number, lapTimeMs: number, cuts = 0): void {
    const prev = this.bestLaps.get(carId) ?? { best: 999_999_999, laps: 0 };
    this.bestLaps.set(carId, {
      best: cuts === 0 ? Math.min(prev.best, lapTimeMs) : prev.best,
      laps: prev.laps + 1,
    });
    const w = new BinaryWriter().u8(ACSP.LAP_COMPLETED).u8(carId).u32(lapTimeMs).u8(cuts).u8(this.bestLaps.size);
    for (const [id, b] of this.bestLaps) w.u8(id).u32(b.best).u16(b.laps).u8(0);
    w.f32(0.98);
    this.send(w.build());
  }
}
