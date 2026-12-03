import { Throttle } from "@tracklimits/log";
import type { Logger } from "@tracklimits/log";
import type { PostApi } from "./api.ts";

// Start / stop / restart requests from the Track Limits website. The owner clicks a button, the site
// queues the command, and we pick it up here (polling), run it, and report how it went.
// Only these commands exist (start/stop/restart acServer, update the plugin itself to the newest
// published release, and configure: switch track and cars, chosen from what's installed on this PC).
// Nothing else can be sent to the server.

export type ServerCommand = "start" | "stop" | "restart" | "update" | "configure";

/** What actually starts and stops acServer (real processes in main.ts, fakes in tests). */
export interface ServerControl {
  isRunning(): Promise<boolean>;
  /** Starts it and waits until it answers (or fails). Returns a short message for the website. */
  start(): Promise<string>;
  /** Stops it. Returns a short message for the website. */
  stop(): Promise<string>;
  /** Installs the newest published plugin and restarts it. Returns a short message for the website. */
  update?(): Promise<string>;
  /** Switches track and cars (args checked by the implementation), restarting acServer if it was running. */
  configure?(args: unknown): Promise<string>;
}

export interface CommandRunnerOptions {
  pollMs?: number;
  /** false (the default in config.json): refuse start/stop/restart/configure. Only the owner can turn it on, on this PC. */
  enabled: boolean;
  /** false: refuse "update" too (autoUpdate off in config.json). */
  allowUpdate: boolean;
  /** Why commands can't run, if they can't (e.g. no server folder configured). */
  unavailableReason?: string;
}

export class CommandRunner {
  private readonly api: PostApi;
  private readonly control: ServerControl;
  private readonly log: Logger;
  private readonly opts: Required<Omit<CommandRunnerOptions, "unavailableReason">> & Pick<CommandRunnerOptions, "unavailableReason">;
  private readonly throttle = new Throttle();
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> | null = null;
  private stopped = false;
  /** Called after a command ran, e.g. to send a heartbeat right away. */
  onDone: (() => void) | null = null;

  constructor(api: PostApi, control: ServerControl, log: Logger, opts: CommandRunnerOptions) {
    this.api = api;
    this.control = control;
    this.log = log;
    this.opts = { pollMs: 5_000, ...opts };
  }

  start(): void {
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.busy;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.busy = this.poll().finally(() => {
        this.busy = null;
        this.schedule(this.opts.pollMs);
      });
    }, ms);
    this.timer.unref();
  }

  /** One round: fetch pending commands and run them in order. Exposed for tests. */
  async poll(): Promise<void> {
    const r = await this.api.post<{ commands?: { id: string; command: ServerCommand; args?: unknown }[] }>("/api/v1/commands/claim", {});
    if (r.status !== 200) {
      // 401 is reported by the uploader (server disconnected); other failures are retried next poll.
      if (r.status !== 401 && this.throttle.hit(`claim:${r.status}`))
        this.log.warn("couldn't check for start/stop requests from the website; will keep trying", {
          status: r.status,
          error: r.networkError?.message ?? r.body.error,
          requestId: r.requestId,
        });
      return;
    }
    for (const c of r.body.commands ?? []) await this.runOne(c.id, c.command, c.args);
  }

  private async runOne(id: string, command: ServerCommand, args?: unknown): Promise<void> {
    this.log.info("website asked to " + command + " the AC server", { commandId: id });
    let ok = false;
    let message: string;
    // Updating only installs the newest published release (checksum-checked), the same thing auto-update does,
    // so it follows the autoUpdate setting. Everything that touches acServer needs website control turned on.
    if (command === "update" && !this.opts.allowUpdate) message = 'Automatic updates are turned off on this server ("autoUpdate": false in the plugin\'s config.json).';
    else if (command !== "update" && !this.opts.enabled)
      message = 'Website control is off on the server PC. To allow it, run "TrackLimits.exe --website-control on" on that PC.';
    else if (command !== "update" && this.opts.unavailableReason) message = this.opts.unavailableReason;
    else {
      try {
        message = await this.execute(command, args);
        ok = true;
      } catch (err) {
        message = (err as Error).message || String(err);
      }
    }
    if (ok) this.log.info(`${command}: ${message}`, { commandId: id });
    else this.log.warn(`${command} failed: ${message}`, { commandId: id });

    const res = await this.api.post("/api/v1/commands/result", { id, ok, message: message.slice(0, 500) });
    if (res.status !== 200) this.log.warn("couldn't report the result to the website", { commandId: id, status: res.status, requestId: res.requestId });
    try {
      this.onDone?.();
    } catch {
      /* reporting only */
    }
  }

  private async execute(command: ServerCommand, args?: unknown): Promise<string> {
    if (command === "start") {
      if (await this.control.isRunning()) return "acServer is already running.";
      return this.control.start();
    }
    if (command === "stop") {
      if (!(await this.control.isRunning())) return "acServer wasn't running.";
      return this.control.stop();
    }
    if (command === "restart") {
      if (await this.control.isRunning()) await this.control.stop();
      return this.control.start();
    }
    if (command === "update") {
      if (!this.control.update) throw new Error("This copy of the plugin can't update itself. Download the new version and open it.");
      return this.control.update();
    }
    if (command === "configure") {
      if (!this.control.configure) throw new Error("This copy of the plugin can't change the track and cars.");
      return this.control.configure(args);
    }
    throw new Error(`Unknown command "${command as string}".`);
  }
}
