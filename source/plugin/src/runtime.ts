import { basename, dirname } from "node:path";
import { isSea } from "node:sea";

// Is this the downloadable single-file build (TrackLimits.exe / tracklimits) or `node src/main.ts`?
// Messages name the right command, and the packaged build keeps its files next to itself.

export const PACKAGED = (() => {
  try {
    return isSea();
  } catch {
    return false;
  }
})();

/** The packaged executable's full path (only meaningful when PACKAGED). */
export const EXE_PATH = process.execPath;
export const EXE_DIR = dirname(process.execPath);

/** How to re-run setup, as the user would type it. */
export const SETUP_COMMAND = PACKAGED
  ? process.platform === "win32"
    ? `${basename(EXE_PATH)} --setup`
    : `./${basename(EXE_PATH)} --setup`
  : "npm run setup";
