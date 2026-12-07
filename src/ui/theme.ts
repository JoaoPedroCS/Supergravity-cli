import React, { createContext, useContext, useMemo } from "react";
import { baseModelId, isOrchestratorModel } from "../domain/models.js";
import { supportsTruecolor } from "./terminal.js";

export type ColorMode = "none" | "ansi16" | "truecolor";

export const AGY_DEFAULT_BLUE = "#4285F4";

export interface ModelTheme {
  modelId: string;
  effort: string | undefined;
  colorMode: ColorMode;
  accent: string | undefined;
  baseAccent: string | undefined;
  dimAccent: string | undefined;
  userBar: string | undefined;
  shimmerPalette: readonly string[];
  supportsTint: boolean;
}

export interface ModelPaletteEntry {
  hex: string;
  ansi16: string;
}

const HEX_COLOR_RE = /^#([0-9a-f]{6})$/i;

const MODEL_PALETTE_RULES: ReadonlyArray<{
  match: (base: string) => boolean;
  entry: ModelPaletteEntry;
}> = [
  {
    match: (base) => isOrchestratorModel(base),
    entry: { hex: "#F7BC1B", ansi16: "yellow" },
  },
  {
    match: (base) => base.includes("gemini-4-neon"),
    entry: { hex: "#FF2E4D", ansi16: "redBright" },
  },
  {
    match: (base) => base.includes("gemini-4-hydrogen"),
    entry: { hex: "#EEF3FF", ansi16: "whiteBright" },
  },
  {
    match: (base) => base.includes("gemini-4-argon"),
    entry: { hex: "#A970FF", ansi16: "magentaBright" },
  },
  {
    match: (base) => base.includes("gemini-4-carbon"),
    entry: { hex: "#7A8491", ansi16: "gray" },
  },
  {
    match: (base) => /opus/i.test(base),
    entry: { hex: "#D9622B", ansi16: "red" },
  },
  {
    match: (base) => /fable/i.test(base),
    entry: { hex: "#E8735A", ansi16: "redBright" },
  },
  {
    match: (base) => /sonnet/i.test(base),
    entry: { hex: "#F59E0B", ansi16: "yellow" },
  },
  {
    match: (base) => /haiku/i.test(base),
    entry: { hex: "#FDBA74", ansi16: "yellowBright" },
  },
];

const DEFAULT_PALETTE_ENTRY: ModelPaletteEntry = {
  hex: AGY_DEFAULT_BLUE,
  ansi16: "blueBright",
};

/**
 * Determine the active terminal color capability, honoring `NO_COLOR` and `TERM=dumb`.
 */
export function resolveColorMode(
  env: NodeJS.ProcessEnv = process.env,
): ColorMode {
  if (env.NO_COLOR || env.TERM === "dumb") {
    return "none";
  }
  if (supportsTruecolor(env)) {
    return "truecolor";
  }
  return "ansi16";
}

/**
 * Look up the base hex and ANSI16 fallback color for a model ID.
 */
export function getModelPaletteEntry(modelId: string): ModelPaletteEntry {
  const base = baseModelId(modelId);
  for (const rule of MODEL_PALETTE_RULES) {
    if (rule.match(base)) {
      return rule.entry;
    }
  }
  return DEFAULT_PALETTE_ENTRY;
}

function hexToHsl(hex: string): [number, number, number] | null {
  const match = HEX_COLOR_RE.exec(hex);
  if (!match) {
    return null;
  }
  const value = parseInt(match[1]!, 16);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;

  if (max === min) {
    return [0, 0, l];
  }

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) {
    h = (g - b) / d + (g < b ? 6 : 0);
  } else if (max === g) {
    h = (b - r) / d + 2;
  } else {
    h = (r - g) / d + 4;
  }
  return [h / 6, s, l];
}

function hueToRgb(p: number, q: number, t: number): number {
  let wrapped = t;
  if (wrapped < 0) wrapped += 1;
  if (wrapped > 1) wrapped -= 1;
  if (wrapped < 1 / 6) return p + (q - p) * 6 * wrapped;
  if (wrapped < 1 / 2) return q;
  if (wrapped < 2 / 3) return p + (q - p) * (2 / 3 - wrapped) * 6;
  return p;
}

function hslToHex(h: number, s: number, l: number): string {
  const clampedS = Math.max(0, Math.min(1, s));
  const clampedL = Math.max(0, Math.min(1, l));

  let r: number;
  let g: number;
  let b: number;

  if (clampedS === 0) {
    r = clampedL;
    g = clampedL;
    b = clampedL;
  } else {
    const q =
      clampedL < 0.5
        ? clampedL * (1 + clampedS)
        : clampedL + clampedS - clampedL * clampedS;
    const p = 2 * clampedL - q;
    r = hueToRgb(p, q, h + 1 / 3);
    g = hueToRgb(p, q, h);
    b = hueToRgb(p, q, h - 1 / 3);
  }

  const toByte = (n: number): string =>
    Math.round(n * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();

  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/**
 * Scale a `#RRGGBB` color's saturation and lightness according to effort level.
 */
export function scaleEffortHex(
  baseHex: string,
  effort: string | undefined,
): string {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized || normalized === "medium") {
    return baseHex;
  }

  const hsl = hexToHsl(baseHex);
  if (!hsl) {
    return baseHex;
  }
  const [h, s, l] = hsl;

  if (normalized === "low") {
    return hslToHex(h, s * 0.72, Math.max(0.08, l - 0.11));
  }

  if (normalized === "high") {
    const nextL = l > 0.88 ? l + (1 - l) * 0.45 : Math.min(0.92, l + 0.07);
    const nextS = Math.min(1, s * 1.15 + 0.06);
    return hslToHex(h, nextS, nextL);
  }

  if (normalized === "xhigh" || normalized === "max") {
    const nextL = l > 0.88 ? l + (1 - l) * 0.85 : Math.min(0.96, l + 0.14);
    const nextS = Math.min(1, s * 1.25 + 0.12);
    return hslToHex(h, nextS, nextL);
  }

  return baseHex;
}

/**
 * Build the shimmer color sequence for the active color mode.
 */
export function buildShimmerPalette(
  baseHex: string,
  colorMode: ColorMode,
  ansi16: string,
): readonly string[] {
  if (colorMode === "none") {
    return [];
  }
  if (colorMode === "ansi16") {
    const secondary =
      ansi16 === "white" || ansi16 === "whiteBright" ? "gray" : "white";
    return [ansi16, secondary];
  }

  const hsl = hexToHsl(baseHex);
  if (!hsl) {
    return [baseHex, baseHex, baseHex, baseHex, baseHex];
  }
  const [h, s, l] = hsl;
  const brightStep1 = l > 0.88 ? (1 - l) * 0.4 : 0.07;
  const brightStep2 = l > 0.88 ? (1 - l) * 0.8 : 0.14;

  return [
    hslToHex(h, s * 0.7, Math.max(0.08, l - 0.14)),
    hslToHex(h, s * 0.85, Math.max(0.12, l - 0.07)),
    baseHex,
    hslToHex(h, Math.min(1, s * 1.1 + 0.04), Math.min(0.98, l + brightStep1)),
    hslToHex(h, Math.min(1, s * 1.2 + 0.08), Math.min(0.99, l + brightStep2)),
  ];
}

/**
 * Resolve a complete `ModelTheme` for a given model, effort level, and color mode.
 */
export function resolveModelTheme(
  modelId: string,
  effort?: string,
  options?: { env?: NodeJS.ProcessEnv; colorMode?: ColorMode },
): ModelTheme {
  const colorMode = options?.colorMode ?? resolveColorMode(options?.env);

  if (colorMode === "none") {
    return {
      modelId,
      effort,
      colorMode,
      accent: undefined,
      baseAccent: undefined,
      dimAccent: undefined,
      userBar: undefined,
      shimmerPalette: [],
      supportsTint: false,
    };
  }

  const entry = getModelPaletteEntry(modelId);

  if (colorMode === "ansi16") {
    return {
      modelId,
      effort,
      colorMode,
      accent: entry.ansi16,
      baseAccent: entry.ansi16,
      dimAccent: "gray",
      userBar: entry.ansi16,
      shimmerPalette: buildShimmerPalette(entry.hex, "ansi16", entry.ansi16),
      supportsTint: false,
    };
  }

  const accent = scaleEffortHex(entry.hex, effort);
  return {
    modelId,
    effort,
    colorMode,
    accent,
    baseAccent: entry.hex,
    dimAccent: scaleEffortHex(entry.hex, "low"),
    userBar: accent,
    shimmerPalette: buildShimmerPalette(accent, "truecolor", entry.ansi16),
    supportsTint: true,
  };
}

const ThemeContext = createContext<ModelTheme>(
  resolveModelTheme("", undefined),
);

/**
 * Provide the active `ModelTheme` to descendant UI components.
 */
export function ThemeProvider(props: {
  modelId: string;
  effort?: string;
  colorMode?: ColorMode;
  children: React.ReactNode;
}): React.JSX.Element {
  const theme = useMemo(
    () =>
      resolveModelTheme(
        props.modelId,
        props.effort,
        props.colorMode ? { colorMode: props.colorMode } : undefined,
      ),
    [props.modelId, props.effort, props.colorMode],
  );

  return React.createElement(
    ThemeContext.Provider,
    { value: theme },
    props.children,
  );
}

/**
 * Read the current `ModelTheme` from React context.
 */
export function useTheme(): ModelTheme {
  return useContext(ThemeContext);
}
