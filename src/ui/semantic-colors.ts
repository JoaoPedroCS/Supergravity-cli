import type { ColorMode } from "./theme.js";

export type ThemeBackground = "dark" | "light";

export interface SemanticPaletteOptions {
  colorMode: ColorMode;
  background?: ThemeBackground;
  colorblind?: boolean;
}

export interface SemanticPalette {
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
  readonly heat0: string | undefined;
  readonly heat1: string | undefined;
  readonly heat2: string | undefined;
  readonly heat3: string | undefined;
  readonly heat4: string | undefined;
}

const HEX_RE = /^#([0-9a-f]{6})$/i;

export function parseHexRgb(hex: string): readonly [number, number, number] | null {
  const match = HEX_RE.exec(hex);
  if (!match) return null;
  const value = parseInt(match[1]!, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHexRgb(hex);
  if (!rgb) return 0;
  const linear = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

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
  heat0: "#7B8BA3",
  heat1: "#229954",
  heat2: "#22C55E",
  heat3: "#4ADE80",
  heat4: "#BBF7D0",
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
  textFaint: "#5A6A82",
  surfaceCode: "#F1F5F9",
  syntaxKeyword: "#7E22CE",
  syntaxString: "#157347",
  syntaxNumber: "#B45309",
  syntaxComment: "#5A6A82",
  syntaxType: "#0E7490",
  syntaxFunction: "#1D4ED8",
  usageLow: "#8A5A00",
  usageMid: "#B44D00",
  usageHigh: "#B91C1C",
  heat0: "#64748B",
  heat1: "#238636",
  heat2: "#1A7F37",
  heat3: "#116329",
  heat4: "#0B4619",
};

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
  heat0: "#7B8BA3",
  heat1: "#3888C2",
  heat2: "#56B4E9",
  heat3: "#9AD5F5",
  heat4: "#F0E442",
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
  heat0: "#64748B",
  heat1: "#0275B8",
  heat2: "#00629B",
  heat3: "#004470",
  heat4: "#002B49",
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
  heat0: "gray",
  heat1: "blue",
  heat2: "cyan",
  heat3: "green",
  heat4: "greenBright",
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
  heat0: "gray",
  heat1: "blue",
  heat2: "cyan",
  heat3: "green",
  heat4: "green",
};

const ANSI16_DARK_COLORBLIND_PALETTE: SemanticPalette = {
  ...ANSI16_DARK_PALETTE,
  diffAdd: "cyan",
  statusSuccess: "cyan",
  heat1: "blue",
  heat2: "cyan",
  heat3: "cyanBright",
  heat4: "yellowBright",
};

const ANSI16_LIGHT_COLORBLIND_PALETTE: SemanticPalette = {
  ...ANSI16_LIGHT_PALETTE,
  diffAdd: "blue",
  statusSuccess: "blue",
  heat1: "cyan",
  heat2: "blue",
  heat3: "blue",
  heat4: "black",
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
  heat0: undefined,
  heat1: undefined,
  heat2: undefined,
  heat3: undefined,
  heat4: undefined,
};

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
