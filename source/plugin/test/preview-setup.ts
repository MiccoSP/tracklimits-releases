// Not a test: `node test/preview-setup.ts` prints the setup wizard against a stub site, for eyeballing.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, memorySink } from "@tracklimits/log";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { readServer } from "../src/detect.ts";
import { runSetup } from "../src/setup.ts";
import { makeStyle } from "../src/ui.ts";
import { startStubSite } from "./stub-site.ts";

const root = await mkdtemp(join(tmpdir(), "tl-preview-"));
const server = join(root, "Downloads", "assettocorsa", "server");
await mkdir(join(server, "cfg"), { recursive: true });
await writeFile(join(server, "cfg", "server_cfg.ini"), "[SERVER]\nNAME=Friday Night Hotlaps\nREGISTER_TO_LOBBY=1\nUDP_PLUGIN_LOCAL_PORT=0\nUDP_PLUGIN_ADDRESS=\n");
const site = await startStubSite();
const answers = ["", "", ""];
await runSetup({
  configPath: join(root, "config.json"),
  existing: { ...DEFAULT_CONFIG, siteUrl: site.url },
  log: createLogger({ name: "p", sinks: [memorySink()] }),
  io: {
    interactive: true,
    style: makeStyle(process.argv.includes("--color")),
    print: (l = "") => console.log(l),
    ask: async (q) => {
      const a = answers.shift() ?? "";
      console.log(q + a);
      return a;
    },
    openBrowser: () => (setTimeout(() => site.approve(), 300), true),
  },
  findServers: async () => [readServer(server)!],
  pollIntervalMs: 50,
  autostart: { offer: true, exePath: "C:\\Users\\me\\Downloads\\TrackLimits.exe", enable: async () => 'Track Limits will start when you sign in to Windows. To turn it off: Task Manager → Startup apps → "Track Limits" → Disable.' },
});
await site.close();
await rm(root, { recursive: true, force: true });
