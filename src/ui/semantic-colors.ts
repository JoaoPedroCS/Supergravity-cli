import type { ColorMode } from "./theme.js";

export interface SemanticPalette {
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
  readonly heatMax: string | undefined;
  readonly heatHigh: string | undefined;
  readonly heatLow: string | undefined;
  readonly syntaxKeyword: string | undefined;
  readonly syntaxString: string | undefined;
  readonly syntaxNumber: string | undefined;
  readonly syntaxComment: string | undefined;
  readonly syntaxType: string | undefined;
  readonly syntaxFunction: string | undefined;
}

const TRUECOLOR_PALETTE: SemanticPalette = {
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
  statusSuccess: "#4ADE80",
  statusWorking: "#60A5FA",
  statusWarning: "#FBBF24",
  statusInput: "#C084FC",
  statusError: "#F87171",
  border: "#4B5563",
  borderSubtle: "#2E3440",
  borderStrong: "#4B5563",
  textMuted: "#94A3B8",
  textFaint: "#64748B",
  surfaceCode: "#111622",
  heatMax: "greenBright",
  heatHigh: "green",
  heatLow: "blue",
  syntaxKeyword: "#C084FC",
  syntaxString: "#86EFAC",
  syntaxNumber: "#FDBA74",
  syntaxComment: "#64748B",
  syntaxType: "#67E8F9",
  syntaxFunction: "#60A5FA",
};

const ANSI16_PALETTE: SemanticPalette = {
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
  heatMax: "greenBright",
  heatHigh: "green",
  heatLow: "blue",
  syntaxKeyword: "magenta",
  syntaxString: "green",
  syntaxNumber: "yellow",
  syntaxComment: "gray",
  syntaxType: "cyan",
  syntaxFunction: "blueBright",
};

const NONE_PALETTE: SemanticPalette = {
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
  heatMax: undefined,
  heatHigh: undefined,
  heatLow: undefined,
  syntaxKeyword: undefined,
  syntaxString: undefined,
  syntaxNumber: undefined,
  syntaxComment: undefined,
  syntaxType: undefined,
  syntaxFunction: undefined,
};

/** Resolve the semantic color palette for the active terminal color mode. */
export function resolveSemanticPalette(colorMode: ColorMode): SemanticPalette {
  if (colorMode === "none") return NONE_PALETTE;
  if (colorMode === "ansi16") return ANSI16_PALETTE;
  return TRUECOLOR_PALETTE;
}
