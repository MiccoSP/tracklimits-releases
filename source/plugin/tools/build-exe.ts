// Builds the downloadable plugin: one file people run, no Node install needed.
//   node tools/build-exe.ts                         -> dist/TrackLimits.exe (on Windows) or dist/tracklimits (Linux)
//   node tools/build-exe.ts --site-url <url>        -> the build connects to that site by default (release builds)
//   node tools/build-exe.ts --linux-node <path>     -> also dist/tracklimits for Linux, using that Linux node binary
//
// How: esbuild bundles src/main.ts (and @tracklimits/log) into one CommonJS file, then Node's
// "single executable application" feature embeds it into a copy of the node binary (postject).
// The Linux build needs a Linux x64 node binary of the same major version (v22) to embed into;
// it is never downloaded by this script.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DIST = join(root, "dist");
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"; // Node's fixed SEA sentinel

export interface BuildOptions {
  /** Site the build connects to by default. Omitted: http://localhost:3000 (dev builds). */
  siteUrl?: string;
  /** A Linux x64 node v22 binary, to also build dist/tracklimits from Windows. */
  linuxNode?: string;
  log?: (line: string) => void;
}

export interface BuiltFile {
  path: string;
  name: string;
  platform: "win32" | "linux";
}

export async function buildExe(opts: BuildOptions = {}): Promise<BuiltFile[]> {
  const log = opts.log ?? console.log;
  mkdirSync(DIST, { recursive: true });

  log(`1/3 Bundling src/main.ts${opts.siteUrl ? ` (connects to ${opts.siteUrl})` : ""} …`);
  const bundle = join(DIST, "tracklimits.cjs");
  await build({
    entryPoints: [join(root, "src", "main.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    outfile: bundle,
    legalComments: "none",
    logLevel: "warning",
    define: opts.siteUrl ? { __TRACKLIMITS_SITE_URL__: JSON.stringify(opts.siteUrl) } : {},
  });
  log(`    ${bundle} (${Math.round(statSync(bundle).size / 1024)} KB)`);

  log("2/3 Making the single-executable blob …");
  const seaConfig = join(DIST, "sea-config.json");
  const blob = join(DIST, "sea-prep.blob");
  // Relative paths, run from dist/: the main script's path is stored inside the exe, and it must not carry
  // the folder it was built in.
  writeFileSync(
    seaConfig,
    JSON.stringify({ main: basename(bundle), output: basename(blob), disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }, null, 2),
  );
  execFileSync(process.execPath, ["--experimental-sea-config", basename(seaConfig)], { stdio: "inherit", cwd: DIST });
  const blobData = readFileSync(blob);

  const built: BuiltFile[] = [];
  async function make(nodeBinary: string, name: string, platform: "win32" | "linux") {
    const out = join(DIST, name);
    copyFileSync(nodeBinary, out);
    if (platform === "linux") chmodSync(out, 0o755);
    await inject(out, "NODE_SEA_BLOB", blobData, { sentinelFuse: FUSE, overwrite: true });
    log(`    ${out} (${Math.round(statSync(out).size / 1024 / 1024)} MB)`);
    built.push({ path: out, name, platform });
  }

  log("3/3 Embedding into Node …");
  if (process.platform === "win32") await make(process.execPath, "TrackLimits.exe", "win32");
  else if (process.platform === "linux") await make(process.execPath, "tracklimits", "linux");
  if (opts.linuxNode && process.platform !== "linux") await make(opts.linuxNode, "tracklimits", "linux");
  if (!opts.linuxNode && process.platform !== "linux") log("    (Linux build skipped: pass --linux-node <path to a Linux x64 node v22 binary>.)");
  return built;
}

export function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildExe({ siteUrl: argValue(process.argv, "--site-url"), linuxNode: argValue(process.argv, "--linux-node") });
  console.log(`
Done. Notes:
  - The Windows exe isn't code-signed yet, so Windows SmartScreen will warn people who download it.
  - Ship the exe on its own: it creates config.json and data/ next to itself on first run.
  - To publish a version, use npm run release (makes a GitHub draft release you publish yourself).`);
}
