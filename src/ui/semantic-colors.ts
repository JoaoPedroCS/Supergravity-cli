import type { ColorMode } from "./theme.js";

export type ThemeBackground = "dark" | "light";

export interface SemanticPaletteOptions {
  colorMode: ColorMode;
  background?: ThemeBackground;
  colorblind?: boolean;
}

export interface SemanticPalette {
  /** Reference background hex used for contrast checks (`undefined` in ansi16/none). */
  readonly background: string | undefined;
  readonly codeInline: string | undefined;
  readonly link: string | undefined;
  readonly filePath: string | undefined;
  readonly command: string | undefined;
  readonly toolEdit: string | undefined;
  readonly toolExecute: string | undefined;
  readonly toolRead: string | undefined;
  readonly toolSubagent: string | undefined;
  readonly toolOther: string | undefined;
  readonly diffAdd: string | undefined;
  readonly diffRemove: string | undefined;
  readonly diffAddBg: string | undefined;
  readonly diffRemoveBg: string | undefined;
  readonly statusSuccess: string | undefined;
  readonly statusWorking: string | undefined;
  readonly statusWarning: string | undefined;
  readonly statusInput: string | undefined;
  readonly statusError: string | undefined;
  readonly border: string | undefined;
  readonly borderSubtle: string | undefined;
  readonly borderStrong: string | undefined;
  readonly textMuted: string | undefined;
  readonly textFaint: string | undefined;
  readonly surfaceCode: string | undefined;
  readonly syntaxKeyword: string | undefined;
  readonly syntaxString: string | undefined;
  readonly syntaxNumber: string | undefined;
  readonly syntaxComment: string | undefined;
  readonly syntaxType: string | undefined;
  readonly syntaxFunction: string | undefined;
  readonly usageLow: string | undefined;
  readonly usageMid: string | undefined;
  readonly usageHigh: string | undefined;
}

const HEX_RE = /^#([0-9a-f]{6})$/i;

/** Parse a `#RRGGBB` string into `[r, g, b]` bytes (0–255), or `null` if malformed. */
export function parseHexRgb(hex: string): readonly [number, number, number] | null {
  const match = HEX_RE.exec(hex);
  if (!match) return null;
  const value = parseInt(match[1]!, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** WCAG 2.1 relative luminance for a `#RRGGBB` color (0 = black, 1 = white). */
export function relativeLuminance(hex: string): number {
  const rgb = parseHexRgb(hex);
  if (!rgb) return 0;
  const linear = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** WCAG 2.1 contrast ratio between two `#RRGGBB` colors (1–21). */
export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const ANSI16_LIGHT_MAP: Readonly<Record<string, string>> = {
  white: "black",
  whiteBright: "black",
  redBright: "red",
  greenBright: "green",
  yellowBright: "yellow",
  blueBright: "blue",
  magentaBright: "magenta",
  cyanBright: "cyan",
};

/** Map an ANSI16 color name to its darker counterpart for light terminal backgrounds. */
export function ansi16ForLight(color: string): string {
  return ANSI16_LIGHT_MAP[color] ?? color;
}

const TRUECOLOR_DARK_PALETTE: SemanticPalette = {
  background: "#0B0F17",
  codeInline: "#E5C07B",
  link: "#60A5FA",
  filePath: "#5EEAD4",
  command: "#38BDF8",
  toolEdit: "#FBBF24",
  toolExecute: "#38BDF8",
  toolRead: "#818CF8",
  toolSubagent: "#C084FC",
  toolOther: "#94A3B8",
  diffAdd: "#4ADE80",
  diffRemove: "#F87171",
  diffAddBg: "#143322",
  diffRemoveBg: "#3F1D24",
  statusSuccess: "#4ADE80",
  statusWorking: "#60A5FA",
  statusWarning: "#FBBF24",
  statusInput: "#C084FC",
  statusError: "#F87171",
  border: "#6B7280",
  borderSubtle: "#5C677A",
  borderStrong: "#8B95A5",
  textMuted: "#94A3B8",
  textFaint: "#7B8BA3",
  surfaceCode: "#111622",
  syntaxKeyword: "#C084FC",
  syntaxString: "#86EFAC",
  syntaxNumber: "#FDBA74",
  syntaxComment: "#7B8BA3",
  syntaxType: "#67E8F9",
  syntaxFunction: "#60A5FA",
  usageLow: "#FDE047",
  usageMid: "#FB923C",
  usageHigh: "#F87171",
};

const TRUECOLOR_LIGHT_PALETTE: SemanticPalette = {
  background: "#FFFFFF",
  codeInline: "#8A5300",
  link: "#1D4ED8",
  filePath: "#0F766E",
  command: "#0369A1",
  toolEdit: "#9A5B00",
  toolExecute: "#0369A1",
  toolRead: "#4338CA",
  toolSubagent: "#7E22CE",
  toolOther: "#475569",
  diffAdd: "#157347",
  diffRemove: "#B91C1C",
  diffAddBg: "#E6F6EC",
  diffRemoveBg: "#FDE8E8",
  statusSuccess: "#157347",
  statusWorking: "#1D4ED8",
  statusWarning: "#9A5B00",
  statusInput: "#7E22CE",
  statusError: "#B91C1C",
  border: "#64748B",
  borderSubtle: "#8896A6",
  borderStrong: "#475569",
  textMuted: "#475569",
  textFaint: "#64748B",
  surfaceCode: "#F1F5F9",
  syntaxKeyword: "#7E22CE",
  syntaxString: "#157347",
  syntaxNumber: "#B45309",
  syntaxComment: "#64748B",
  syntaxType: "#0E7490",
  syntaxFunction: "#1D4ED8",
  usageLow: "#8A5A00",
  usageMid: "#B44D00",
  usageHigh: "#B91C1C",
};

// Okabe-Ito dichromat-safe overrides: additions/success blue, removals/errors vermillion, warnings yellow/amber.
const TRUECOLOR_DARK_COLORBLIND_PALETTE: SemanticPalette = {
  ...TRUECOLOR_DARK_PALETTE,
  diffAdd: "#56B4E9",
  diffRemove: "#F07142",
  diffAddBg: "#102B3F",
  diffRemoveBg: "#422016",
  statusSuccess: "#56B4E9",
  statusWarning: "#F0E442",
  statusError: "#F07142",
  usageLow: "#F0E442",
  usageMid: "#F59E0B",
  usageHigh: "#F07142",
};

const TRUECOLOR_LIGHT_COLORBLIND_PALETTE: SemanticPalette = {
  ...TRUECOLOR_LIGHT_PALETTE,
  diffAdd: "#00629B",
  diffRemove: "#6B2400",
  diffAddBg: "#E3F2FD",
  diffRemoveBg: "#FCECE4",
  statusSuccess: "#00629B",
  statusWarning: "#946200",
  statusError: "#6B2400",
  usageLow: "#946200",
  usageMid: "#8A4500",
  usageHigh: "#6B2400",
};

const ANSI16_DARK_PALETTE: SemanticPalette = {
  background: undefined,
  codeInline: "yellow",
  link: "blueBright",
  filePath: "cyan",
  command: "cyan",
  toolEdit: "yellow",
  toolExecute: "cyan",
  toolRead: "blueBright",
  toolSubagent: "magenta",
  toolOther: "gray",
  diffAdd: "green",
  diffRemove: "red",
  diffAddBg: undefined,
  diffRemoveBg: undefined,
  statusSuccess: "green",
  statusWorking: "blue",
  statusWarning: "yellow",
  statusInput: "magenta",
  statusError: "red",
  border: "gray",
  borderSubtle: "gray",
  borderStrong: "white",
  textMuted: "gray",
  textFaint: "gray",
  surfaceCode: undefined,
  syntaxKeyword: "magenta",
  syntaxString: "green",
  syntaxNumber: "yellow",
  syntaxComment: "gray",
  syntaxType: "cyan",
  syntaxFunction: "blueBright",
  usageLow: "yellow",
  usageMid: "redBright",
  usageHigh: "red",
};

const ANSI16_LIGHT_PALETTE: SemanticPalette = {
  background: undefined,
  codeInline: "yellow",
  link: "blue",
  filePath: "cyan",
  command: "cyan",
  toolEdit: "yellow",
  toolExecute: "cyan",
  toolRead: "blue",
  toolSubagent: "magenta",
  toolOther: "gray",
  diffAdd: "green",
  diffRemove: "red",
  diffAddBg: undefined,
  diffRemoveBg: undefined,
  statusSuccess: "green",
  statusWorking: "blue",
  statusWarning: "yellow",
  statusInput: "magenta",
  statusError: "red",
  border: "gray",
  borderSubtle: "gray",
  borderStrong: "black",
  textMuted: "gray",
  textFaint: "gray",
  surfaceCode: undefined,
  syntaxKeyword: "magenta",
  syntaxString: "green",
  syntaxNumber: "yellow",
  syntaxComment: "gray",
  syntaxType: "cyan",
  syntaxFunction: "blue",
  usageLow: "yellow",
  usageMid: "red",
  usageHigh: "red",
};

const ANSI16_DARK_COLORBLIND_PALETTE: SemanticPalette = {
  ...ANSI16_DARK_PALETTE,
  diffAdd: "cyan",
  statusSuccess: "cyan",
};

const ANSI16_LIGHT_COLORBLIND_PALETTE: SemanticPalette = {
  ...ANSI16_LIGHT_PALETTE,
  diffAdd: "blue",
  statusSuccess: "blue",
};

const NONE_PALETTE: SemanticPalette = {
  background: undefined,
  codeInline: undefined,
  link: undefined,
  filePath: undefined,
  command: undefined,
  toolEdit: undefined,
  toolExecute: undefined,
  toolRead: undefined,
  toolSubagent: undefined,
  toolOther: undefined,
  diffAdd: undefined,
  diffRemove: undefined,
  diffAddBg: undefined,
  diffRemoveBg: undefined,
  statusSuccess: undefined,
  statusWorking: undefined,
  statusWarning: undefined,
  statusInput: undefined,
  statusError: undefined,
  border: undefined,
  borderSubtle: undefined,
  borderStrong: undefined,
  textMuted: undefined,
  textFaint: undefined,
  surfaceCode: undefined,
  syntaxKeyword: undefined,
  syntaxString: undefined,
  syntaxNumber: undefined,
  syntaxComment: undefined,
  syntaxType: undefined,
  syntaxFunction: undefined,
  usageLow: undefined,
  usageMid: undefined,
  usageHigh: undefined,
};

/** Resolve the semantic color palette for the active color mode, background and colorblind flag. */
export function resolveSemanticPalette(input: ColorMode | SemanticPaletteOptions): SemanticPalette {
  const colorMode = typeof input === "string" ? input : input.colorMode;
  const background = typeof input === "string" ? "dark" : (input.background ?? "dark");
  const colorblind = typeof input === "string" ? false : (input.colorblind ?? false);

  if (colorMode === "none") return NONE_PALETTE;
  if (colorMode === "ansi16") {
    if (background === "light") {
      return colorblind ? ANSI16_LIGHT_COLORBLIND_PALETTE : ANSI16_LIGHT_PALETTE;
    }
    return colorblind ? ANSI16_DARK_COLORBLIND_PALETTE : ANSI16_DARK_PALETTE;
  }
  if (background === "light") {
    return colorblind ? TRUECOLOR_LIGHT_COLORBLIND_PALETTE : TRUECOLOR_LIGHT_PALETTE;
  }
  return colorblind ? TRUECOLOR_DARK_COLORBLIND_PALETTE : TRUECOLOR_DARK_PALETTE;
}
