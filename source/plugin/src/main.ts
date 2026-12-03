import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import { basename, dirname, join } from "node:path";
import { LEVELS, createLogger, parseLevel, prettyConsoleSink } from "@tracklimits/log";
import type { Level, Sink } from "@tracklimits/log";
import { TrackLimitsApi } from "./api.ts";
import { ConfigError, loadConfig, saveConfig } from "./config.ts";
import type { PluginConfig } from "./config.ts";
import { fileSink } from "./logfile.ts";
import { LapCapturePlugin } from "./plugin.ts";
import { consoleLogPath, findAcServerPids, startAcServer, stopAcServer, tailLog } from "./acserver.ts";
import { CommandRunner } from "./commands.ts";
import type { ServerControl } from "./commands.ts";
import { consoleIO, runSetup } from "./setup.ts";
import { pairingStatus } from "./pairing.ts";
import { readSetupInfo } from "./setupinfo.ts";
import type { ServerSetupInfo } from "./setupinfo.ts";
import { LapUploader } from "./uploader.ts";
import { InGameMessages } from "./ingame.ts";
import { configureServer, gameContentDir, readCatalog, validateConfigure } from "./servercontent.ts";
import { PLUGIN_VERSION } from "./version.ts";
import { enableAutostart, isAutostartSet, refreshWindowsAutostart } from "./autostart.ts";
import { EXE_DIR, EXE_PATH, PACKAGED, SETUP_COMMAND } from "./runtime.ts";
import { UpdateChecker, isNewer, latestRelease, type ReleaseInfo } from "./updates.ts";
import { fileVersion, install, installDir, otherRunningPlugins, planInstall, samePath, stop as stopProcess } from "./install.ts";
import type { RunningPlugin } from "./install.ts";
import {
  BACKGROUND_FLAG,
  CRASH_WINDOW_MS,
  MAX_CRASH_RESTARTS,
  RESTART_EXIT_CODE,
  crashBudget,
  checkRuns,
  cleanupAfterUpdate,
  downloadRelease,
  detachFromConsole,
  launch,
  launchInBackground,
  swapIn,
} from "./selfupdate.ts";
import { ensureShortcuts, isLinkArg } from "./shortcuts.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createInterface } from "node:readline";

// Usage:
//   npm start              run (first run walks you through setup)
//   npm run setup          run setup again (reconnect, or a different AC server)
//   node src/main.ts [config.json] [--setup]
//   TrackLimits.exe [--setup] [--version] [--here] [--console]   (the downloadable build; --here: don't install, run
//     from this folder; --console: stay in this window instead of moving to the background)
// On Windows the downloadable build runs in the background (no window to close by accident): opened by hand it
// sets up if needed, starts a windowless copy of itself and says so; --background is that windowless copy.
const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--version")) {
  console.log(`Track Limits plugin ${PLUGIN_VERSION}`);
  process.exit(0);
}
// --remove-download <file>: passed by the installer to the installed copy, which deletes the downloaded file.
const removeAt = rawArgs.indexOf("--remove-download");
const downloadToRemove = removeAt >= 0 ? rawArgs[removeAt + 1] : undefined;
// --website-control on|off: the owner, on this PC, allows (or stops) start/stop/restart and track & car
// switching from the website. The only ways to turn it on are this and setup; the website can't.
const wcAt = rawArgs.indexOf("--website-control");
const websiteControlArg = wcAt >= 0 ? (rawArgs[wcAt + 1] ?? "").toLowerCase() : undefined;
// A tracklimits:// link (the website's "Start plugin" button) passes the link itself: not a config file.
const startedFromLink = rawArgs.some(isLinkArg);
const skip = new Set<number>();
for (const at of [removeAt, wcAt]) if (at >= 0) skip.add(at).add(at + 1);
const args = rawArgs.filter((_, i) => !skip.has(i)).filter((a) => !isLinkArg(a));
// The downloadable build keeps config.json and data/ next to itself, however it's started
// (double-click, a logon task, a service), so it always finds its settings and lap queue.
if (PACKAGED) process.chdir(EXE_DIR);
const forceSetup = args.includes("--setup");
const portable = args.includes("--here") || process.env.TRACKLIMITS_PORTABLE === "1";
const configPath = args.find((a) => !a.startsWith("--")) ?? "config.json";
const background = args.includes(BACKGROUND_FLAG);
const consoleMode = args.includes("--console");
/** Windows build: runs windowless in the background unless --console. */
const WINDOWS_BG = PACKAGED && process.platform === "win32" && !consoleMode;
/** Someone is looking at this window (and can answer questions). */
const interactive = Boolean(process.stdin.isTTY) && !background;
/** Arguments for a restarted copy: same config file, no one-off flags. */
const restartArgs = args.filter((a) => a !== "--setup" && a !== BACKGROUND_FLAG);

let log = createLogger({ name: "plugin", level: parseLevel(process.env.LOG_LEVEL), sinks: [prettyConsoleSink] });
let plugin: LapCapturePlugin | null = null;
let uploader: LapUploader | null = null;
let commandRunner: CommandRunner | null = null;
let updates: UpdateChecker | null = null;
let shuttingDown = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const execFileP = promisify(execFile);

/** Starts and stops the real acServer for the website's buttons. */
function realControl(config: PluginConfig, p: LapCapturePlugin): ServerControl {
  const dir = config.acServerPath ?? "";
  const consoleLog = consoleLogPath(config.logDir);
  return {
    isRunning: async () => p.acStatus.up || (dir ? (await findAcServerPids(dir)).length > 0 : false),
    start: async () => {
      const { pid, exited } = startAcServer(dir, consoleLog);
      // Wait until acServer answers us, or exits (bad config, port in use...), or 30 s pass.
      let onStatus: ((s: { up: boolean }) => void) | null = null;
      const answered = new Promise<"up">((res) => {
        onStatus = (s) => s.up && res("up");
        p.on("acstatus", onStatus);
      });
      const poke = setInterval(() => p.probe(), 1000);
      try {
        const result = await Promise.race([answered, exited.then((code) => ({ code })), sleep(30_000).then(() => "timeout" as const)]);
        if (result === "up") return `acServer started (pid ${pid}).`;
        if (result === "timeout")
          return `acServer started (pid ${pid}) but hasn't answered yet. If it stays "stopped", check UDP_PLUGIN_ADDRESS / UDP_PLUGIN_LOCAL_PORT in server_cfg.ini.`;
        const tail = tailLog(consoleLog);
        throw new Error(`acServer exited right after starting (code ${result.code}).${tail ? ` Last lines:\n${tail}` : ""}`);
      } finally {
        clearInterval(poke);
        if (onStatus) p.off("acstatus", onStatus);
      }
    },
    stop: async () => {
      const n = await stopAcServer(dir);
      p.noteStopped();
      return n ? "acServer stopped." : "acServer wasn't running.";
    },
  };
}

/** Switching track and cars from the website: refuses while anyone is driving, then restarts acServer. */
function withConfigure(control: ServerControl, config: PluginConfig, p: LapCapturePlugin): ServerControl {
  const dir = config.acServerPath ?? "";
  return {
    ...control,
    configure: async (args) => {
      const req = validateConfigure(args);
      const driving = [...p.state.cars.values()].filter((c) => c.connected).length;
      if (driving) throw new Error(`${driving === 1 ? "1 driver is" : `${driving} drivers are`} on the server. Changing the track restarts it, so try again when it's empty.`);
      const wasRunning = await control.isRunning();
      if (wasRunning) await control.stop();
      const summary = await configureServer(dir, req);
      if (!wasRunning) return `${summary} Start the server to use it.`;
      const started = await control.start();
      return `${summary} ${started}`;
    },
  };
}

/** Stops everything; `then` runs once the ports are free (e.g. to start the updated file) and may change the exit code. */
async function shutdown(code: number, reason: string, then?: () => number | void | Promise<number | void>) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutting down", { reason });
  const force = setTimeout(() => process.exit(code), 8000);
  force.unref();
  try {
    updates?.stop();
    if (autoUpdateTimer) clearInterval(autoUpdateTimer);
    await commandRunner?.stop();
    await uploader?.stop();
    await plugin?.stop();
  } catch (err) {
    log.error("error while stopping", { err });
  }
  try {
    code = (await then?.()) ?? code;
  } catch (err) {
    log.error("couldn't start the new version", { err });
    code = 1;
  }
  if (code === 1) await holdWindow();
  process.exit(code);
}

// ---- Installing (Windows download) ----

/** Copies a downloaded TrackLimits*.exe into its fixed folder and starts it from there. true = this process should exit. */
async function installIfDownloaded(): Promise<boolean> {
  if (!PACKAGED || portable) return false;
  const dir = installDir();
  if (!dir || samePath(EXE_DIR, dir)) return false;
  const others = await otherRunningPlugins();
  const plan = planInstall({ exePath: EXE_PATH, installDir: dir, otherDirs: others.map((o) => dirname(o.path)), exists: existsSync });
  if (!plan) return false;
  console.log("\n  Setting up Track Limits…");
  try {
    const out = await install(plan, {
      exePath: EXE_PATH,
      version: PLUGIN_VERSION,
      others,
      repointAutostart: async (target) => {
        if (await isAutostartSet()) await enableAutostart(target, dirname(target), log);
      },
    });
    for (const line of out.lines) console.log(`  ${line}`);
    launch(out.target, [...restartArgs, ...(plan.removeDownload ? ["--remove-download", EXE_PATH] : [])]);
    console.log(`  Track Limits now lives in ${dirname(out.target)} and is opening in a new window.\n`);
    await sleep(2500);
    return true;
  } catch (err) {
    console.log(`  Couldn't install to ${dir} (${(err as Error).message}). Running from here instead.\n`);
    return false;
  }
}

/** The installed copy deletes the file it was installed from (only a TrackLimits*.exe, never the installed one). */
async function removeDownloaded(file: string): Promise<void> {
  if (!/^TrackLimits.*\.exe$/i.test(basename(file)) || samePath(file, EXE_PATH)) return;
  for (let i = 0; i < 20 && existsSync(file); i++) {
    try {
      rmSync(file, { force: true });
      log.info("removed the downloaded installer", { file });
    } catch {
      await sleep(500);
    }
  }
}

// ---- Updating itself ----

let updating = false;
let pendingRelease: ReleaseInfo | null = null;
let autoUpdateTimer: NodeJS.Timeout | null = null;

/** Downloads, checks and swaps in a release, then restarts into it a moment later. Returns a message for the website. */
async function applyUpdate(release: ReleaseInfo, reason: string): Promise<string> {
  if (!PACKAGED) throw new Error("This copy runs from source code; update it with git instead.");
  if (updating) return `Already installing ${release.version}.`;
  updating = true;
  try {
    log.info(`installing Track Limits ${release.version}`, { reason, from: PLUGIN_VERSION });
    const next = await downloadRelease(fetch, release, EXE_PATH);
    await checkRuns(next, release.version);
    swapIn(EXE_PATH, next);
  } catch (err) {
    updating = false;
    throw err;
  }
  // A moment's delay lets the website hear "done" before we go.
  setTimeout(() => {
    void shutdown(0, `update to ${release.version}`, async () => {
      if (WINDOWS_BG) {
        await launchInBackground(EXE_PATH, restartArgs);
        return 0;
      }
      const how = launch(EXE_PATH, restartArgs);
      return how === "systemd" ? RESTART_EXIT_CODE : 0;
    });
  }, 1500).unref();
  return `Installing ${release.version}. The plugin restarts in a few seconds; acServer keeps running.`;
}

/** Website "Update now". */
async function updateNow(): Promise<string> {
  const release = await latestRelease(fetch, undefined, PLUGIN_VERSION);
  if (!release || !isNewer(release.version, PLUGIN_VERSION)) return `Already up to date (${PLUGIN_VERSION}).`;
  return applyUpdate(release, "website");
}

/** Automatic update: only while nobody is on the server, so no lap in progress is lost. */
function tryAutoUpdate(): void {
  if (!pendingRelease || updating || shuttingDown) return;
  const driving = plugin ? [...plugin.state.cars.values()].filter((c) => c.connected).length : 0;
  if (driving) {
    log.debug("update waiting until nobody is driving", { driving, version: pendingRelease.version });
    return;
  }
  const release = pendingRelease;
  pendingRelease = null; // a failure waits for the next check instead of downloading again every few minutes
  applyUpdate(release, "automatic").catch((err) => log.warn(`couldn't install ${release.version} automatically: ${(err as Error).message}`));
}

// Last line of defence: whatever slips through gets written (synchronously) before we exit,
// so a host can send us the log. A supervisor (Windows service / pm2) should restart us.
process.on("uncaughtException", (err) => {
  log.fatal("uncaught exception, exiting", { err });
  void shutdown(1, "uncaughtException", restartAfterCrash);
});
process.on("unhandledRejection", (reason) => {
  log.fatal("unhandled promise rejection, exiting", { err: reason });
  void shutdown(1, "unhandledRejection", restartAfterCrash);
});

/** Set once the plugin is fully running: a crash before that (bad config, port taken) would only crash again. */
let runningSince: number | null = null;
const CRASH_FILE = "data/crash-restarts.json";

/**
 * Windows background copy only: after a crash, start again (Linux has systemd's Restart=on-failure).
 * Only crashes: stopping it on purpose (Task Manager, "stop") leaves it stopped.
 */
async function restartAfterCrash(): Promise<number | void> {
  if (!WINDOWS_BG || !background || runningSince === null) return;
  let earlier: number[] = [];
  try {
    earlier = (JSON.parse(readFileSync(CRASH_FILE, "utf8")) as number[]).filter((t) => typeof t === "number");
  } catch {
    /* first crash */
  }
  const { allowed, times } = crashBudget(earlier, Date.now());
  try {
    writeFileSync(CRASH_FILE, JSON.stringify(times));
  } catch {
    /* data/ missing: still restart */
  }
  if (!allowed) {
    log.error(`crashed ${MAX_CRASH_RESTARTS} times in ${CRASH_WINDOW_MS / 60_000} minutes; not restarting again. Open Track Limits to start it.`);
    return;
  }
  log.warn("restarting after the crash");
  await launchInBackground(EXE_PATH, restartArgs);
}
process.on("SIGINT", () => void shutdown(0, "SIGINT"));
process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") log.warn("node warning", { err: w });
});

function makeLogger(config: PluginConfig, consoleLevel?: Level) {
  const level = parseLevel(process.env.LOG_LEVEL, config.logLevel);
  const sinks: Sink[] = [];
  let logFile: string | null = null;
  if (config.logDir) {
    const fs = fileSink({ dir: config.logDir, format: "json" });
    sinks.push(fs);
    logFile = fs.path;
  }
  // During setup the console belongs to the wizard: only warnings and errors are printed there.
  const consoleMin = LEVELS[consoleLevel ?? level];
  sinks.push((e) => {
    if (LEVELS[e.level] >= consoleMin) prettyConsoleSink(e);
  });
  return { log: createLogger({ name: "plugin", level, sinks }), logFile };
}

async function run(): Promise<void> {
try {
  // A settings switch: never installs or starts anything new.
  if (websiteControlArg !== undefined) process.exit(await setWebsiteControl(websiteControlArg));
  if (await installIfDownloaded()) process.exit(0);
  // Started with --background, Windows still gave us a console (a window at sign-in, or a hidden one):
  // continue as a console-less copy, which has nothing that can be closed.
  if (WINDOWS_BG && background && process.stdout.isTTY) {
    detachFromConsole(EXE_PATH, [...restartArgs, BACKGROUND_FLAG]);
    process.exit(0);
  }
  // A background copy (from sign-in, the website's Start button, or a restart) when one is already running:
  // nothing to do. A copy that's just handing over to us is gone within a moment, so look twice.
  if (WINDOWS_BG && background) {
    const runningInBackground = async () =>
      (await otherRunningPlugins()).filter((o) => o.commandLine.includes(BACKGROUND_FLAG) && !/\.old\.exe$/i.test(o.path));
    if ((await runningInBackground()).length) {
      await sleep(3000);
      if ((await runningInBackground()).length) process.exit(0);
    }
  }
  if (PACKAGED) void cleanupAfterUpdate(EXE_PATH);
  if (downloadToRemove) void removeDownloaded(downloadToRemove);

  let { config, usedDefaults, siteUrlReplaced } = loadConfig(configPath);
  if (siteUrlReplaced) {
    // Left over from a development build; save so the file stops pointing at the old address.
    saveConfig(configPath, config);
    console.log(`  ${configPath} pointed at ${siteUrlReplaced} (a development address). Using ${config.siteUrl} instead.`);
  }

  // A server deleted on the website leaves a dead key behind. In a window someone is looking at,
  // go straight to setup instead of running disconnected (offline doesn't count: that's retried).
  let reconnect = false;
  if (!forceSetup && config.apiKey && interactive) {
    const s = await pairingStatus(new TrackLimitsApi(config.siteUrl).withKey(config.apiKey));
    reconnect = s.kind === "unknown" || s.kind === "expired";
  }

  // Opened by hand while a background copy is running: say so, instead of failing on a busy port.
  if (WINDOWS_BG && interactive) {
    // Not counting a copy that's on its way out: one that just updated itself to us (renamed to .old.exe), or
    // one that was still exiting a moment ago.
    const live = async () => (await otherRunningPlugins()).filter((o) => !/\.old\.exe$/i.test(o.path));
    let others = await live();
    if (others.length) {
      await sleep(3000);
      const still = new Set((await live()).map((o) => o.pid));
      others = others.filter((o) => still.has(o.pid));
    }
    if (others.length) {
      if (!forceSetup && !reconnect && config.apiKey) {
        await alreadyRunning(others);
        process.exit(0);
      }
      // Setting up again: the running copy makes way, and a fresh one starts after setup.
      for (const o of others) await stopProcess(o.pid);
    }
  }

  if (forceSetup || !config.apiKey || reconnect) {
    log = makeLogger(config, "warn").log;
    const io = consoleIO();
    if (reconnect) {
      io.print();
      io.print("  This server isn't connected to Track Limits any more (it was removed on the website).");
      io.print("  Let's connect it again: your laps are kept.");
    }
    try {
      const result = await runSetup({
        configPath,
        existing: config,
        log,
        io,
        autostart: {
          offer: PACKAGED && !(await isAutostartSet()),
          exePath: EXE_PATH,
          enable: () => enableAutostart(EXE_PATH, EXE_DIR, log),
        },
      });
      config = result.config;
      usedDefaults = false;
      const st = io.style!;
      if (!WINDOWS_BG) {
        io.print();
        io.print(`  ${st.green("●")} ${st.bold("Track Limits is running.")} Keep this window open (minimise it) while people drive.`);
        io.print(`    ${st.dim("Laps appear on the website a few seconds after each one. Close the window to stop.")}`);
        io.print(`    ${st.dim(`Run ${SETUP_COMMAND} any time to change these settings.`)}`);
        io.print();
      }
    } finally {
      io.close();
    }
  }

  // Windows, opened by hand: hand over to a windowless copy, so closing this window can't stop recording.
  if (WINDOWS_BG && interactive) {
    log = makeLogger(config, "warn").log;
    process.exit(await handOffToBackground(config));
  }

  const made = makeLogger(config);
  log = made.log;
  if (PACKAGED && process.platform === "win32") {
    refreshWindowsAutostart(EXE_PATH)
      .then((changed) => changed && log.info("updated the sign-in entry so Track Limits starts in the background"))
      .catch((err) => log.warn("couldn't update the sign-in entry", { err }));
    // The installed copy (not a --here one) gets a Start menu entry and the website's Start button.
    const dir = installDir();
    if (!portable && dir && samePath(EXE_DIR, dir)) {
      ensureShortcuts(EXE_PATH)
        .then((made) => made.length && log.info("added ways to start Track Limits", { made }))
        .catch((err) => log.warn("couldn't add the Start menu entry / link", { err }));
    }
  }
  if (startedFromLink) log.info("started from the website's Start button");
  log.info("Track Limits AC plugin starting", {
    version: PLUGIN_VERSION,
    node: process.version,
    config: usedDefaults ? `${configPath} not found, using defaults` : configPath,
    logFile: made.logFile,
    site: config.siteUrl,
    connected: Boolean(config.apiKey),
    acServer: config.acServerPath ?? "not set",
    ports: { listen: config.listenPort, serverCommands: config.serverCommandPort },
    relays: config.relays.map((r) => `${r.name}→${r.forwardPort}`),
  });

  plugin = new LapCapturePlugin(config, log);
  await plugin.start();

  if (config.checkForUpdates) {
    updates = new UpdateChecker({ fetch, current: PLUGIN_VERSION, downloadUrl: `${config.siteUrl.replace(/\/$/, "")}/download`, log });
    if (PACKAGED && config.autoUpdate) {
      updates.onAvailable = (r) => {
        pendingRelease = r;
        tryAutoUpdate();
      };
      autoUpdateTimer = setInterval(tryAutoUpdate, 5 * 60_000);
      autoUpdateTimer.unref();
    }
    updates.start();
  }

  if (config.apiKey) {
    let setup: ServerSetupInfo | null = null;
    const api = new TrackLimitsApi(config.siteUrl, config.apiKey);
    // Private messages to drivers (welcome, !commands, "your record was taken"); the site decides what, if anything, to say.
    const pl = plugin;
    const ingame = new InGameMessages({
      api,
      log: log.child({ component: "ingame" }),
      tell: (carId, text) => pl.tell(carId, text),
      session: () => (pl.state.session ? { track: pl.state.session.track, trackConfig: pl.state.session.trackConfig } : null),
      cars: () => pl.state.cars.values(),
    });
    pl.on("loaded", (car) => void ingame.onLoaded(car));
    pl.on("chat", (car, message) => void ingame.onChat(car, message));
    pl.on("lap", (lap) => ingame.onLap(lap.carId));
    uploader = new LapUploader(api, log, {
      lapLogPath: config.lapLogPath,
      stateDir: dirname(config.lapLogPath),
      heartbeatMs: config.heartbeatSec * 1000,
      getStats: () => ({ ...plugin!.stats }),
      getSetup: () => setup,
      getAcStatus: () => plugin!.acStatus,
      websiteControl: config.websiteControl,
      onChat: (line) => plugin!.say(line),
      onNotes: (notes) => ingame.deliver(notes),
    });
    plugin.on("lap", () => uploader!.notify());
    // The site shows whether acServer is running: tell it as soon as that changes.
    plugin.on("acstatus", () => void uploader?.heartbeat());

    // Requests from the website: start / stop / restart / switch track and cars (only with website control
    // turned on, on this PC), and "Update now" (only with automatic updates on).
    commandRunner = new CommandRunner(api, { ...withConfigure(realControl(config, plugin), config, plugin), ...(PACKAGED ? { update: updateNow } : {}) }, log, {
      enabled: config.websiteControl,
      allowUpdate: PACKAGED && config.checkForUpdates && config.autoUpdate,
      unavailableReason: config.acServerPath ? undefined : `The plugin doesn't know where acServer is installed. Run ${SETUP_COMMAND} on the server PC.`,
    });
    commandRunner.onDone = () => void uploader?.heartbeat();
    commandRunner.start();
    log.info(
      config.websiteControl
        ? "website control is ON: the server's owner can start, stop and restart acServer and switch its track and cars from the website"
        : "website control is off: the website can't start, stop or change the AC server (turn on: TrackLimits.exe --website-control on)",
    );
    // What the server could run (tracks and cars installed in the game), so the owner can switch from the website.
    if (config.websiteControl && config.acServerPath) {
      const dir = config.acServerPath;
      void readCatalog(gameContentDir(dir))
        .then(async (catalog) => {
          if (!catalog.tracks.length && !catalog.cars.length) return;
          const r = await api.post("/api/v1/catalog", { catalog });
          if (r.status === 200) log.info("sent the list of installed tracks and cars", { tracks: catalog.tracks.length, cars: catalog.cars.length });
          else log.debug("couldn't send the track and car list", { status: r.status, requestId: r.requestId });
        })
        .catch((err) => log.warn("couldn't read the installed tracks and cars", { err }));
    }
    // Tell the site what the server is running, so challenges can be set up in one click.
    const p = plugin;
    p.on("session", (s) => {
      const carsSeen = [...p.state.cars.values()].map((c) => c.carModel).filter(Boolean);
      void readSetupInfo({ acServerPath: config.acServerPath, track: s.track, trackConfig: s.trackConfig, sessionName: s.sessionName, carsSeen })
        .then((info) => {
          const changed = JSON.stringify({ ...info, sessionName: undefined }) !== JSON.stringify({ ...setup, sessionName: undefined });
          setup = info;
          if (changed) {
            log.info("server setup", { track: info.trackName ?? info.track, layout: info.trackConfig, cars: info.cars.map((c) => info.carNames[c] ?? c) });
            void uploader?.heartbeat();
          }
        })
        .catch((err) => log.warn("could not read the server's track and car names", { err }));
    });
    plugin.healthExtras = () => ({ upload: { ...uploader!.stats } });
    await uploader.start();
  } else {
    log.warn(`not connected to Track Limits: laps are saved locally but not uploaded. Run ${SETUP_COMMAND} to connect.`);
  }
  runningSince = Date.now();
} catch (err) {
  if (err instanceof ConfigError) log.fatal(err.message);
  else log.fatal("could not start", { err });
  if ((err as { cause?: { code?: string } })?.cause?.code === "EADDRINUSE") {
    const who = await portHolder(portFromError(err));
    if (who) console.log(`\n  That port is being used by: ${who}`);
  }
  await holdWindow();
  process.exit(1);
}
}

/** The port number in an EADDRINUSE error. */
function portFromError(err: unknown): number | null {
  const port = (err as { cause?: { port?: unknown } })?.cause?.port;
  return typeof port === "number" ? port : null;
}

/** Which program holds a UDP port (Windows), e.g. "node.exe (node src/main.ts), pid 123". */
async function portHolder(port: number | null): Promise<string | null> {
  if (!port || process.platform !== "win32") return null;
  const ps = `$e = Get-NetUDPEndpoint -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($e) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($e.OwningProcess)"; "$($p.Name) ($($p.CommandLine)), pid $($e.OwningProcess)" }`;
  try {
    const { stdout } = await execFileP("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 15_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * A double-clicked window closes the moment we exit, before anyone can read why.
 * Keep it open until Enter is pressed (only when someone is looking: a console with a keyboard).
 */
async function holdWindow(): Promise<void> {
  if (!PACKAGED || !process.stdin.isTTY) return;
  console.log("\n  Track Limits stopped because of the problem above. Press Enter to close this window.");
  await new Promise<void>((res) => {
    process.stdin.resume();
    process.stdin.once("data", () => res());
  });
}

// ---- Running in the background (Windows) ----

const green = (s: string) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);
const bold = (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

/** One line typed by the person at the window (lower-cased), or "" after `timeoutMs`. */
function readAnswer(timeoutMs: number): Promise<string> {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin });
    const t = setTimeout(() => {
      rl.close();
      res("");
    }, timeoutMs);
    rl.once("line", (l) => {
      clearTimeout(t);
      rl.close();
      res(l.trim().toLowerCase());
    });
  });
}

/** Whether a UDP port can be listened on right now. */
function udpPortFree(port: number): Promise<true | Error> {
  return new Promise((res) => {
    const s = createSocket("udp4");
    s.once("error", (err) => {
      s.close();
      res(err);
    });
    s.bind(port, () => s.close(() => res(true)));
  });
}

/**
 * Starts the windowless copy, checks it stays up, and tells the person they can close this window.
 * Returns the exit code for this (foreground) process.
 */
async function handOffToBackground(config: PluginConfig): Promise<number> {
  const free = await udpPortFree(config.listenPort);
  if (free !== true) {
    console.log(`\n  Track Limits can't start: UDP port ${config.listenPort} is already in use (${(free as Error).message}).`);
    const who = await portHolder(config.listenPort);
    if (who) console.log(`  That port is being used by: ${who}`);
    await holdWindow();
    return 1;
  }
  const before = new Set((await otherRunningPlugins()).map((p) => p.pid));
  await launchInBackground(EXE_PATH, restartArgs);
  // Give it a few seconds: a copy that dies straight away (bad config, port taken) is reported here.
  await sleep(6000);
  const started = (await otherRunningPlugins()).filter((p) => !before.has(p.pid));
  if (!started.length) {
    console.log(`\n  Track Limits stopped right after starting in the background.`);
    console.log(`  The reason is in ${config.logDir ? `${config.logDir}\\plugin.log` : "its log"} (in ${EXE_DIR}).`);
    console.log(`  To watch it run in this window instead, run: ${basename(EXE_PATH)} --console`);
    await holdWindow();
    return 1;
  }
  const autostart = await isAutostartSet();
  console.log();
  console.log(`  ${green("●")} ${bold("Track Limits is running in the background.")} You can close this window.`);
  console.log(`    ${dim("There's no window to keep open: laps keep recording while this PC is on.")}`);
  console.log(
    `    ${dim(autostart ? "It starts by itself when you sign in to Windows." : `It won't start by itself after a restart: run ${SETUP_COMMAND} to turn that on.`)}`,
  );
  console.log(`    ${dim("Check on it (or stop it) any time by opening Track Limits again, or on your server page.")}`);
  console.log();
  console.log(dim("  This window closes in a minute, or press Enter."));
  await readAnswer(60_000);
  return 0;
}

/** --website-control on|off: saves the choice and restarts a running background copy so it applies now. */
async function setWebsiteControl(value: string): Promise<number> {
  if (value !== "on" && value !== "off") {
    console.log("  Use: TrackLimits.exe --website-control on   (or off)");
    return 2;
  }
  // Run from a downloaded copy: change the installed Track Limits (the one that runs), not this file's folder.
  const inst = PACKAGED && !portable ? installDir() : null;
  const useInstalled = Boolean(inst && !samePath(EXE_DIR, inst) && existsSync(join(inst, "config.json")));
  const cfgPath = useInstalled ? join(inst!, "config.json") : configPath;
  const exe = useInstalled ? join(inst!, basename(EXE_PATH)) : EXE_PATH;
  if (!existsSync(cfgPath)) {
    console.log("  Track Limits isn't set up on this PC yet. Open it first; setup asks about website control.");
    return 1;
  }
  const { config } = loadConfig(cfgPath);
  config.websiteControl = value === "on";
  saveConfig(cfgPath, config);
  console.log();
  console.log(
    config.websiteControl
      ? `  ${green("●")} ${bold("Website control is ON.")} On your server page you can start, stop and restart acServer\n    and switch its track and cars. Turn it off any time: ${basename(EXE_PATH)} --website-control off`
      : `  ${bold("Website control is OFF.")} The website can't start, stop or change your AC server.`,
  );
  if (PACKAGED && process.platform === "win32") {
    // Only the copy whose settings changed (same folder), never some other Track Limits on this PC.
    const others = (await otherRunningPlugins()).filter((o) => !/\.old\.exe$/i.test(o.path) && samePath(dirname(o.path), dirname(exe)));
    if (others.length) {
      for (const o of others) await stopProcess(o.pid);
      await launchInBackground(exe, useInstalled ? [] : restartArgs.filter((a) => a !== "--console"));
      console.log(`    ${dim("Restarted Track Limits in the background so this applies now.")}`);
    }
  }
  console.log();
  return 0;
}

/** Opened by hand while it's already running in the background: show that, and offer to stop it. */
async function alreadyRunning(others: RunningPlugin[]): Promise<void> {
  const version = await fileVersion(others[0].path);
  console.log();
  console.log(`  ${green("●")} ${bold("Track Limits is already running in the background")}${version ? ` (version ${version})` : ""}.`);
  console.log(`    ${dim("Laps are being recorded. You can see them, and whether it's online, on your server page.")}`);
  console.log(`    ${dim(`To change its settings or connect a different server, run ${SETUP_COMMAND}.`)}`);
  const wc = loadConfig(configPath).config.websiteControl;
  console.log(
    `    ${dim(wc ? "Website control is ON: you can start, stop and change this AC server from your server page." : "Website control is off: the website can't start, stop or change this AC server.")}`,
  );
  console.log();
  console.log("  Press Enter to close this window. Or type and press Enter:");
  console.log(`    ${bold("stop")}      stop Track Limits`);
  console.log(`    ${bold("control")}   turn website control ${wc ? "off" : "on"}`);
  const answer = await readAnswer(5 * 60_000);
  if (answer === "control") {
    await setWebsiteControl(wc ? "off" : "on");
    await sleep(4000);
  } else if (answer === "stop") {
    for (const o of others) await stopProcess(o.pid);
    console.log(`\n  Stopped. Laps aren't being recorded now. Open Track Limits again to start it.`);
    await sleep(4000);
  }
}

void run();
