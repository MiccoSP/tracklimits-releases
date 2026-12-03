import { createSocket } from "node:dgram";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Logger } from "@tracklimits/log";
import { TrackLimitsApi } from "./api.ts";
import type { PluginConfig } from "./config.ts";
import { saveConfig } from "./config.ts";
import { findAcServers, readServer } from "./detect.ts";
import type { FoundServer } from "./detect.ts";
import { generateServerKey, openBrowser, pairingStatus, startPairing, waitForApproval } from "./pairing.ts";
import { applyServerCfgChanges, planServerCfg } from "./servercfg.ts";
import type { CfgChange } from "./servercfg.ts";
import { SETUP_COMMAND } from "./runtime.ts";
import { PLAIN, box, consoleHasColor, makeStyle } from "./ui.ts";
import type { Style } from "./ui.ts";
import { PLUGIN_VERSION } from "./version.ts";

// First-run setup. Goal: a host who has never seen a config file gets from "downloaded the plugin"
// to "laps on the leaderboard" by answering at most a few yes/no questions, and knows at every
// step what is happening and why.

export interface SetupIO {
  interactive: boolean;
  print: (line?: string) => void;
  ask: (question: string) => Promise<string>;
  openBrowser: (url: string) => boolean;
  /** Colours; plain text when left out (tests, pipes). */
  style?: Style;
}

export function consoleIO(): SetupIO & { close: () => void } {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  return {
    interactive,
    print: (line = "") => console.log(line),
    ask: async (q) => (rl ? (await rl.question(q)).trim() : ""),
    openBrowser,
    style: makeStyle(consoleHasColor()),
    close: () => rl?.close(),
  };
}

const yes = (a: string) => a === "" || /^y(es)?$/i.test(a);

/** True if nothing is bound to this UDP port on this PC. */
export function udpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createSocket("udp4");
    s.once("error", () => resolve(false));
    s.bind(port, () => s.close(() => resolve(true)));
  });
}

/** Small printing helpers so every screen looks the same. */
function ui(io: SetupIO) {
  const st = io.style ?? PLAIN;
  return {
    st,
    blank: () => io.print(),
    text: (s: string) => io.print(`    ${s}`),
    note: (s: string) => io.print(`    ${st.dim(s)}`),
    ok: (s: string) => io.print(`    ${st.green("✓")} ${s}`),
    fail: (s: string) => io.print(`    ${st.red("✗")} ${s}`),
    warn: (s: string) => io.print(`    ${st.yellow("!")} ${s}`),
    step: (n: number, total: number, title: string) => {
      io.print();
      io.print(`  ${st.cyan(st.bold(`[${n}/${total}]`))} ${st.bold(title)}`);
    },
    confirm: async (q: string) => (io.interactive ? yes(await io.ask(`    ${st.cyan("?")} ${q} ${st.dim("[Y/n]")} `)) : false),
    /** Like confirm, but only an explicit "y"/"yes" counts: Enter means no. */
    confirmNo: async (q: string) => (io.interactive ? /^\s*y(es)?\s*$/i.test(await io.ask(`    ${st.cyan("?")} ${q} ${st.dim("[y/N]")} `)) : false),
  };
}

/** Saves a timestamped backup, then changes only the given lines. Returns true if written. */
function writeCfg(cfgPath: string, changes: CfgChange[], io: SetupIO, log: Logger): boolean {
  const u = ui(io);
  const backup = `${cfgPath}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    copyFileSync(cfgPath, backup);
    writeFileSync(cfgPath, applyServerCfgChanges(readFileSync(cfgPath, "utf8"), changes), "utf8");
    log.info("server_cfg.ini updated", { path: cfgPath, backup, changes });
    u.ok(`Saved. The old file is kept as ${basename(backup)}`);
    return true;
  } catch (err) {
    log.error("could not update server_cfg.ini", { path: cfgPath, err });
    u.fail(`Couldn't save ${cfgPath}: ${(err as Error).message}`);
    u.note("Is the file read-only, or is it in Program Files? Make the change by hand, then restart the AC server.");
    return false;
  }
}

/** Optional last step: start with Windows / the user session. */
export interface AutostartStep {
  /** Offer it only if this is true (packaged build, not set up yet). */
  offer: boolean;
  /** Where the program lives; a Downloads folder gets a gentle warning. */
  exePath: string;
  enable: () => Promise<string>;
}

export interface SetupResult {
  config: PluginConfig;
  connected: boolean;
  /** Restart the AC server for server_cfg.ini changes to apply. */
  restartServer: boolean;
  serverName?: string;
  groupName?: string;
  autostart?: boolean;
}

export async function runSetup(opts: {
  configPath: string;
  existing: PluginConfig;
  log: Logger;
  io: SetupIO;
  /** Override AC server discovery (tests use this so they never see a real install). */
  findServers?: () => Promise<FoundServer[]>;
  pollIntervalMs?: number;
  autostart?: AutostartStep;
}): Promise<SetupResult> {
  const { io, log } = opts;
  const u = ui(io);
  const { st } = u;
  const config: PluginConfig = { ...opts.existing, relays: [...opts.existing.relays] };
  const result: SetupResult = { config, connected: false, restartServer: false };
  const offerAutostart = Boolean(opts.autostart?.offer && io.interactive);
  const total = offerAutostart ? 4 : 3;
  const site = config.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");

  io.print();
  for (const l of box([`${st.bold("TRACK LIMITS")}  ·  ${st.dim(`server plugin ${PLUGIN_VERSION}`)}`], st, 40)) io.print(l);
  io.print();
  u.text(`This program sends the laps driven on your Assetto Corsa server to ${st.cyan(site)}.`);
  u.text(`Setup takes ${total} short steps. Nothing on your PC changes without asking you first.`);

  // ---- 1. Find the AC server -------------------------------------------------------------------
  u.step(1, total, "Find your Assetto Corsa server");
  let server: FoundServer | null = config.acServerPath ? readServer(config.acServerPath) : null;
  if (!server) {
    const found = await (opts.findServers ?? findAcServers)();
    if (found.length === 1) server = found[0];
    else if (found.length > 1) {
      u.text("There's more than one AC server on this PC:");
      found.forEach((s, i) => u.text(`  ${st.bold(`${i + 1})`)} ${s.cfg.name ?? "(no name)"}  ${st.dim(s.path)}`));
      const pick = io.interactive ? Number(await io.ask(`    ${st.cyan("?")} Which one should Track Limits watch? ${st.dim(`[1-${found.length}, Enter = 1]`)} `)) || 1 : 1;
      server = found[Math.min(Math.max(pick, 1), found.length) - 1];
    }
  }
  while (!server && io.interactive) {
    u.warn("Couldn't find your AC server automatically.");
    u.note("It's the folder that has cfg\\server_cfg.ini inside, usually ...\\steamapps\\common\\assettocorsa\\server");
    const p = await io.ask(`    ${st.cyan("?")} Paste that folder here ${st.dim("(or press Enter to skip)")}: `);
    if (!p) break;
    server = readServer(p.replace(/^"|"$/g, ""));
    if (!server) u.fail("There's no cfg\\server_cfg.ini in that folder. Try again.");
  }

  // ---- 2. Make the server send its events to us -----------------------------------------------
  if (server) {
    result.serverName = server.cfg.name ?? undefined;
    u.ok(`Found ${st.bold(server.cfg.name ?? "(unnamed server)")}`);
    u.note(server.path);
    config.acServerPath = server.path;
    config.contentPath = join(server.path, "content");
    if (server.cfg.maxClients) config.maxCars = Math.min(Math.max(server.cfg.maxClients, 1), 255);

    u.step(2, total, "Let the server send laps to Track Limits");
    // If server_cfg already points at our usual port, it's another plugin only if something is
    // actually listening there right now (e.g. sTracker running). Otherwise it's ours (an earlier setup).
    const addrPort = Number(/:(\d+)\s*$/.exec(server.cfg.udpPluginAddress ?? "")?.[1]);
    let ownListenPort: number | undefined = opts.existing.apiKey ? opts.existing.listenPort : undefined;
    if (addrPort && addrPort === opts.existing.listenPort && (await udpPortFree(addrPort))) ownListenPort = addrPort;
    const plan = planServerCfg(server.cfg, { ownListenPort });
    config.listenPort = plan.listenPort;
    config.serverCommandPort = plan.commandPort;
    if (plan.relay && !config.relays.some((r) => r.forwardPort === plan.relay!.forwardPort)) {
      config.relays.push({ name: plan.relay.name, host: plan.relay.host, forwardPort: plan.relay.forwardPort });
    }

    if (plan.changes.length === 0) {
      u.ok("server_cfg.ini is already set up. Nothing to change.");
    } else {
      const n = plan.changes.length;
      u.text(`AC only tells plugins about laps if server_cfg.ini says where to send them. ${n === 1 ? "One line needs" : `${n} lines need`} to change:`);
      io.print();
      const keyWidth = Math.max(...plan.changes.map((c) => c.key.length));
      for (const c of plan.changes) {
        const from = c.from === undefined ? "(not there)" : c.from || "(empty)";
        u.text(`  ${c.key.padEnd(keyWidth)}  ${st.dim(from)} → ${st.bold(c.to)}`);
      }
      io.print();
      if (plan.relay)
        u.note(`Port ${plan.relay.forwardPort} was used by another plugin (probably sTracker or KissMyRank). It keeps working: Track Limits passes everything on to it.`);
      if (await u.confirm("Make this change now? A backup of the file is saved first.")) {
        if (writeCfg(server.cfgPath, plan.changes, io, log)) result.restartServer = true;
      } else {
        u.warn("Skipped. Put these lines in the [SERVER] section of server_cfg.ini yourself, then restart the AC server:");
        for (const c of plan.changes) u.text(`    ${c.key}=${c.to}`);
      }
    }

    // Public server list. With REGISTER_TO_LOBBY=1 and no port forwarding, acServer fails to register
    // and shuts itself down after ~30 seconds. Drivers see "Connection Issue" and no laps get recorded.
    if (server.cfg.registerToLobby) {
      io.print();
      u.warn(`Your server is set to appear on the public AC server list ${st.dim("(REGISTER_TO_LOBBY=1)")}.`);
      u.note("That needs ports 9600 (TCP+UDP) and 8081 (TCP) forwarded on your router. Without them, AC shuts");
      u.note('the server down about 30 seconds after it starts and drivers see "Connection Issue".');
      u.note("Turning the list off keeps the server running. People on your network can still join; friends");
      u.note("joining over the internet need port forwarding either way.");
      if (await u.confirm("Turn off the public list (REGISTER_TO_LOBBY=0)? A backup is saved first.")) {
        if (writeCfg(server.cfgPath, [{ key: "REGISTER_TO_LOBBY", from: "1", to: "0" }], io, log)) result.restartServer = true;
      } else {
        u.note('Left on. If the server console says "LOBBY COULD NOT BE REACHED, SHUTTING SERVER DOWN",');
        u.note("set REGISTER_TO_LOBBY=0 or forward the ports.");
      }
    }
  } else {
    u.warn("Skipped. Track Limits will listen on the default ports.");
    u.step(2, total, "Let the server send laps to Track Limits");
    u.text("Make sure the [SERVER] section of server_cfg.ini has these lines, then restart the AC server:");
    u.text(`    UDP_PLUGIN_LOCAL_PORT=${config.serverCommandPort}`);
    u.text(`    UDP_PLUGIN_ADDRESS=127.0.0.1:${config.listenPort}`);
  }

  saveConfig(opts.configPath, config); // keep progress even if pairing is interrupted

  // ---- 3. Connect to Track Limits (pairing) ---------------------------------------------------
  u.step(3, total, "Connect to your Track Limits account");
  const api = new TrackLimitsApi(config.siteUrl);
  let alreadyConnected = false;
  if (config.apiKey) {
    const s = await pairingStatus(api.withKey(config.apiKey));
    if (s.kind === "approved") {
      u.ok(`Already connected as ${st.bold(`"${s.groupName}"`)}`);
      result.connected = true;
      result.groupName = s.groupName;
      alreadyConnected = true;
    }
  }

  if (!alreadyConnected) {
    const key = generateServerKey();
    const start = await startPairing(api, key, server?.cfg.name ?? "AC server");
    if (start.kind === "error") {
      log.error("could not start connecting to Track Limits", { message: start.message, requestId: start.requestId });
      u.fail(start.message);
      u.note(`Laps are still recorded and saved on this PC. Run ${SETUP_COMMAND} again to connect.`);
    } else {
      if (start.kind === "pending") {
        u.text("Your browser will open. Sign in with Discord, check the code matches, and click Connect.");
        io.print();
        for (const l of box([st.bold(st.cyan(start.code))], st)) io.print(`    ${l}`);
        io.print();
        const opened = io.openBrowser(start.connectUrl);
        if (!opened) u.text(`Open ${st.cyan(start.connectUrl)}`);
        u.note(`No browser on this PC? Go to ${site}/connect on your phone and type the code.`);
        u.text(st.dim("Waiting for you to click Connect… (the code works for 15 minutes)"));
      }

      const approval = await waitForApproval(api.withKey(key.key), {
        intervalMs: opts.pollIntervalMs,
        onError: (m) => log.warn("still waiting; couldn't check pairing status", { message: m }),
      });

      if (approval.kind === "approved") {
        config.apiKey = key.key;
        saveConfig(opts.configPath, config);
        log.info("connected to Track Limits", { server: approval.groupName });
        u.ok(`Connected as ${st.bold(`"${approval.groupName}"`)}`);
        result.connected = true;
        result.groupName = approval.groupName;
      } else {
        u.fail(approval.kind === "expired" ? `The code expired. Run ${SETUP_COMMAND} to get a new one.` : `Connecting didn't finish. Run ${SETUP_COMMAND} to try again.`);
        log.warn("pairing did not complete", { result: approval.kind });
      }
    }
  }

  // ---- Website control (off unless the owner says yes, here on the PC) ---------------------------
  if (result.connected && config.acServerPath && io.interactive) {
    io.print();
    u.text(st.bold("Control this AC server from the website?"));
    u.text("If you say yes, you (the server's owner, signed in) can start, stop and restart acServer and switch");
    u.text("its track and cars from your server page. Nothing else: the website can't run anything else on this PC.");
    u.note("It's off unless you turn it on. Change it any time:  TrackLimits.exe --website-control on  (or off)");
    config.websiteControl = await u.confirmNo("Turn on website control?");
    if (config.websiteControl) u.ok("Website control is on.");
    else u.note("Left off. Laps are still recorded and uploaded as usual.");
    saveConfig(opts.configPath, config);
  }

  // ---- 4. Start automatically -----------------------------------------------------------------
  if (offerAutostart && opts.autostart) {
    u.step(4, total, "Start automatically");
    u.text("Track Limits only records laps while it's running. It can start on its own when you sign in,");
    u.text("so you never have to remember to open it.");
    if (/[\\/]downloads[\\/]/i.test(opts.autostart.exePath)) {
      u.note(`It's in your Downloads folder right now. If you might clean that up, move ${basename(opts.autostart.exePath)}`);
      u.note(`to a folder you'll keep (with its config.json) and run it from there first.`);
    }
    if (await u.confirm(`Start Track Limits automatically${process.platform === "win32" ? " when you sign in to Windows" : " with this machine"}?`)) {
      try {
        u.ok(await opts.autostart.enable());
        result.autostart = true;
      } catch (err) {
        log.warn("could not set up starting automatically", { err });
        u.fail(`Couldn't set that up: ${(err as Error).message}`);
      }
    } else {
      u.note(`No problem. Run ${SETUP_COMMAND} later if you change your mind.`);
    }
  }

  // ---- Summary ---------------------------------------------------------------------------------
  io.print();
  const lines: string[] = [];
  if (result.connected) {
    lines.push(st.green(st.bold("You're all set!")));
    lines.push("");
    if (result.serverName) lines.push(`${st.green("✓")} Watching   ${result.serverName}`);
    lines.push(`${st.green("✓")} Connected  ${result.groupName ?? ""}`);
    if (result.autostart) lines.push(`${st.green("✓")} Starts automatically`);
  } else {
    lines.push(st.yellow(st.bold("Almost there")));
    lines.push("");
    lines.push(`Not connected yet. Laps are saved and uploaded once you run ${SETUP_COMMAND}.`);
  }
  if (result.restartServer) {
    lines.push("");
    lines.push(`${st.yellow("→")} ${st.bold("Restart your AC server now")} so the changes take effect.`);
  }
  for (const l of box(lines, st, 44)) io.print(l);
  return result;
}
