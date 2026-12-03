import { createHash } from "node:crypto";
import type { Logger } from "@tracklimits/log";
import type { PostApi } from "./api.ts";
import type { CarSlot } from "./state.ts";

// Private in-game messages, only to the driver concerned:
//  * a welcome when a driver is on track (track record, their best, the page link),
//  * replies to chat commands (!pb, !record, !top, !site, !help),
//  * notes from the lap upload reply ("Cara just took your record").
// The site words every line; the plugin only knows who's in which car and keeps it from getting spammy.

/** Drivers are addressed by this hash of their Steam id (the site sends the same hash, never the id). */
export const steamHash = (steamId: string) => createHash("sha256").update(`tracklimits:${steamId}`).digest("hex").slice(0, 32);

export interface InGameDeps {
  api: PostApi;
  log: Logger;
  /** Sends a chat line to one car. */
  tell: (carId: number, text: string) => void;
  /** The track the server runs now. */
  session: () => { track: string; trackConfig: string } | null;
  /** Everyone connected now. */
  cars: () => Iterable<CarSlot>;
  /** Wait before the welcome, so the driver's game is ready to show it. */
  welcomeDelayMs?: number;
  now?: () => number;
}

const WELCOME_AGAIN_AFTER_MS = 30 * 60_000;
const COMMAND_GAP_MS = 3_000;
const COMMANDS_PER_WINDOW = 10;
const COMMAND_WINDOW_MS = 5 * 60_000;
const PAUSE_AFTER_FAILURE_MS = 10 * 60_000;

export class InGameMessages {
  private readonly deps: InGameDeps;
  private readonly now: () => number;
  private readonly welcomed = new Map<string, number>();
  private readonly asked = new Map<string, number[]>();
  private pausedUntil = 0;
  readonly stats = { welcomes: 0, replies: 0, notes: 0, failures: 0 };

  constructor(deps: InGameDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** A driver is on track: welcome them (once per half hour, so reconnects don't repeat it). */
  onLoaded(car: CarSlot): Promise<void> {
    const t = this.now();
    const last = this.welcomed.get(car.driverGuid);
    if (last !== undefined && t - last < WELCOME_AGAIN_AFTER_MS) return Promise.resolve();
    this.welcomed.set(car.driverGuid, t);
    if (this.welcomed.size > 500) for (const [k, v] of this.welcomed) if (t - v > WELCOME_AGAIN_AFTER_MS) this.welcomed.delete(k);
    // Right after loading, the driver is on the pit/setup screen and doesn't see chat. Wait until they've
    // driven their first lap (onLap), or 90 seconds, whichever comes first.
    const delay = this.deps.welcomeDelayMs ?? 90_000;
    const welcome = () => this.ask(car, { event: "join" }).catch(() => false);
    if (delay <= 0) return welcome().then((sent) => void (sent && this.stats.welcomes++));
    return new Promise<void>((resolve) => {
      const fire = () => {
        const w = this.pendingWelcome.get(car.carId);
        if (!w || w.guid !== car.driverGuid) return resolve();
        clearTimeout(w.timer);
        this.pendingWelcome.delete(car.carId);
        void welcome().then((sent) => {
          if (sent) this.stats.welcomes++;
          resolve();
        });
      };
      const timer = setTimeout(fire, delay);
      timer.unref?.();
      this.pendingWelcome.set(car.carId, { guid: car.driverGuid, timer, fire });
    });
  }

  /** A lap was completed in this car: send a waiting welcome now (they're driving and can see chat). */
  onLap(carId: number): void {
    this.pendingWelcome.get(carId)?.fire();
  }

  private readonly pendingWelcome = new Map<number, { guid: string; timer: NodeJS.Timeout; fire: () => void }>();

  /** A driver typed in chat: answer "!" commands, at most one every 3 s and 10 per 5 minutes each. */
  async onChat(car: CarSlot, message: string): Promise<void> {
    const text = message.trim();
    if (!/^![a-z0-9]{1,20}\b/i.test(text)) return;
    const t = this.now();
    const times = (this.asked.get(car.driverGuid) ?? []).filter((x) => t - x < COMMAND_WINDOW_MS);
    if (times.length >= COMMANDS_PER_WINDOW || (times.length && t - times[times.length - 1] < COMMAND_GAP_MS)) {
      this.asked.set(car.driverGuid, times);
      return;
    }
    times.push(t);
    this.asked.set(car.driverGuid, times);
    if (await this.ask(car, { event: "command", command: text.slice(0, 100) })) this.stats.replies++;
  }

  /** Notes from a lap upload reply: [{ to: steamHash, text }]. Sent to whoever is connected now. */
  deliver(notes: unknown): void {
    if (!Array.isArray(notes)) return;
    const byHash = new Map<string, CarSlot>();
    for (const c of this.deps.cars()) if (c.connected && c.driverGuid) byHash.set(steamHash(c.driverGuid), c);
    for (const n of notes.slice(0, 10)) {
      if (!n || typeof n.to !== "string" || typeof n.text !== "string" || !n.text.trim()) continue;
      const car = byHash.get(n.to);
      if (!car) continue;
      this.send(car.carId, n.text);
      this.stats.notes++;
    }
  }

  private async ask(car: CarSlot, what: { event: "join" | "command"; command?: string }): Promise<boolean> {
    const session = this.deps.session();
    if (!session || this.now() < this.pausedUntil) return false;
    const r = await this.deps.api.post<{ lines?: unknown }>("/api/v1/ingame", {
      ...what,
      steamId: car.driverGuid,
      driverName: car.driverName,
      carModel: car.carModel,
      track: session.track,
      trackConfig: session.trackConfig,
    });
    if (r.status !== 200 || !r.body.ok) {
      this.stats.failures++;
      // An older site without this, a disconnected key, or an outage: don't keep asking for every driver.
      if (r.status === 404 || r.status === 401 || r.status === 0 || r.status >= 500) this.pausedUntil = this.now() + PAUSE_AFTER_FAILURE_MS;
      this.deps.log.debug("in-game message request failed", { status: r.status, error: r.body.error, requestId: r.requestId });
      return false;
    }
    const lines = Array.isArray(r.body.lines) ? r.body.lines.filter((l): l is string => typeof l === "string" && l.trim() !== "") : [];
    // Still the same driver in that car? (they may have left while we asked)
    const now = [...this.deps.cars()].find((c) => c.carId === car.carId);
    if (!now?.connected || now.driverGuid !== car.driverGuid) return false;
    for (const line of lines.slice(0, 6)) this.send(car.carId, line);
    if (lines.length) this.deps.log.info(`sent ${what.event === "join" ? "a welcome" : `a reply to ${what.command}`} privately`, { driver: car.driverName, carId: car.carId, lines: Math.min(lines.length, 6) });
    return lines.length > 0;
  }

  private send(carId: number, text: string): void {
    try {
      // Plain one-line text only, whatever the site sends.
      this.deps.tell(carId, text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200));
    } catch (err) {
      this.deps.log.warn("couldn't send a private chat message", { err });
    }
  }
}
