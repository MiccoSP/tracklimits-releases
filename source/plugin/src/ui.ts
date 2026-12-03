// Console styling for the setup wizard. Colours only when the console can show them
// (Windows Terminal and the classic console both can; a log file or pipe can't), and never with NO_COLOR.

export interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
}

const wrap = (open: number, close: number) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;
const same = (s: string) => s;

export function makeStyle(color: boolean): Style {
  if (!color) return { bold: same, dim: same, green: same, red: same, yellow: same, cyan: same };
  return { bold: wrap(1, 22), dim: wrap(2, 22), green: wrap(32, 39), red: wrap(31, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };
}

export function consoleHasColor(): boolean {
  if (process.env.NO_COLOR) return false;
  return Boolean(process.stdout.isTTY && (process.stdout.hasColors?.() ?? true));
}

export const PLAIN = makeStyle(false);

/** Visible length, ignoring colour codes. */
export const visibleLength = (s: string) => s.replace(/\x1b\[\d+m/g, "").length;

/** A rounded box around some lines, indented two spaces. */
export function box(lines: string[], st: Style, minWidth = 0): string[] {
  const width = Math.max(minWidth, ...lines.map(visibleLength));
  return [
    `  ${st.dim(`╭${"─".repeat(width + 4)}╮`)}`,
    ...lines.map((l) => `  ${st.dim("│")}  ${l}${" ".repeat(width - visibleLength(l))}  ${st.dim("│")}`),
    `  ${st.dim(`╰${"─".repeat(width + 4)}╯`)}`,
  ];
}
