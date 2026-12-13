import React, { createContext, useContext, useMemo } from "react";
import { AGY_DEFAULT_BLUE, resolveModelSpec } from "../domain/models.js";
import type { MascotState, SessionStatus } from "../types/acp.js";
import { supportsTruecolor } from "./terminal.js";
import {
  ansi16ForLight,
  contrastRatio,
  relativeLuminance,
  resolveSemanticPalette,
  type SemanticPalette,
  type ThemeBackground,
} from "./semantic-colors.js";

export type ColorMode = "none" | "ansi16" | "truecolor";

export { AGY_DEFAULT_BLUE, resolveSemanticPalette, type SemanticPalette, type ThemeBackground };

export interface ModelTheme {
  modelId: string;
  effort: string | undefined;
  colorMode: ColorMode;
  background: ThemeBackground;
  colorblind: boolean;
  accent: string | undefined;
  baseAccent: string | undefined;
  dimAccent: string | undefined;
  userBar: string | undefined;
  shimmerPalette: readonly string[];
  supportsTint: boolean;
  semantic: SemanticPalette;
}

export interface ModelPaletteEntry {
  hex: string;
  ansi16: string;
}

const HEX_COLOR_RE = /^#([0-9a-f]{6})$/i;

/**
 * Determine the active terminal color capability, honoring `NO_COLOR`, `TERM=dumb` and
 * `FORCE_COLOR` (0 none, 1 ansi16, 2–3 hex palette that chalk downsamples at level 2).
 */
export function resolveColorMode(env: NodeJS.ProcessEnv = process.env): ColorMode {
  if (env.NO_COLOR || env.TERM === "dumb" || env.FORCE_COLOR === "0") {
    return "none";
  }
  if (env.FORCE_COLOR === "1") {
    return "ansi16";
  }
  if (env.FORCE_COLOR === "2" || env.FORCE_COLOR === "3" || supportsTruecolor(env)) {
    return "truecolor";
  }
  return "ansi16";
}

/**
 * Look up the base hex and ANSI16 fallback color for a model ID.
 */
export function getModelPaletteEntry(modelId: string): ModelPaletteEntry {
  const spec = resolveModelSpec(modelId);
  return { hex: spec.accentHex, ansi16: spec.ansi16 };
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
    const q = clampedL < 0.5 ? clampedL * (1 + clampedS) : clampedL + clampedS - clampedL * clampedS;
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
export function scaleEffortHex(baseHex: string, effort: string | undefined): string {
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
    if (l > 0.88) {
      return hslToHex(h, Math.min(1, s * 0.92), Math.max(0.68, l - 0.14));
    }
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
 * Adjust a `#RRGGBB` color's HSL lightness until its WCAG contrast ratio against
 * `backgroundHex` is at least `minRatio`. Preserves hue and saturation and returns
 * `hex` unchanged if it already meets the target.
 */
export function ensureContrast(hex: string, backgroundHex: string, minRatio = 4.5): string {
  if (contrastRatio(hex, backgroundHex) >= minRatio) {
    return hex;
  }
  const hsl = hexToHsl(hex);
  if (!hsl) {
    return hex;
  }
  const [h, s, l] = hsl;
  const lightBg = relativeLuminance(backgroundHex) >= 0.5;
  if (lightBg) {
    let low = 0;
    let high = l;
    let best = hslToHex(h, s, 0);
    for (let i = 0; i < 18; i += 1) {
      const mid = (low + high) / 2;
      const candidate = hslToHex(h, s, mid);
      if (contrastRatio(candidate, backgroundHex) >= minRatio) {
        best = candidate;
        low = mid;
      } else {
        high = mid;
      }
    }
    return best;
  }
  let low = l;
  let high = 1;
  let best = hslToHex(h, s, 1);
  for (let i = 0; i < 18; i += 1) {
    const mid = (low + high) / 2;
    const candidate = hslToHex(h, s, mid);
    if (contrastRatio(candidate, backgroundHex) >= minRatio) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

/**
 * Build the shimmer color sequence for the active color mode.
 */
export function buildShimmerPalette(
  baseHex: string,
  colorMode: ColorMode,
  ansi16: string,
  background: ThemeBackground = "dark",
): readonly string[] {
  if (colorMode === "none") {
    return [];
  }
  if (colorMode === "ansi16") {
    if (background === "light") {
      const secondary = ansi16 === "black" ? "gray" : "black";
      return [ansi16, secondary];
    }
    const secondary = ansi16 === "white" || ansi16 === "whiteBright" ? "gray" : "white";
    return [ansi16, secondary];
  }

  const hsl = hexToHsl(baseHex);
  if (!hsl) {
    return [baseHex, baseHex, baseHex, baseHex, baseHex];
  }
  const [h, s, l] = hsl;
  const brightStep1 = l > 0.88 ? (1 - l) * 0.4 : 0.07;
  const brightStep2 = l > 0.88 ? (1 - l) * 0.8 : 0.14;

  const stops = [
    hslToHex(h, s * 0.7, Math.max(0.08, l - 0.14)),
    hslToHex(h, s * 0.85, Math.max(0.12, l - 0.07)),
    baseHex,
    hslToHex(h, Math.min(1, s * 1.1 + 0.04), Math.min(0.98, l + brightStep1)),
    hslToHex(h, Math.min(1, s * 1.2 + 0.08), Math.min(0.99, l + brightStep2)),
  ];
  return background === "light" ? stops.map((stop) => ensureContrast(stop, "#FFFFFF", 4.5)) : stops;
}

/**
 * Resolve a complete `ModelTheme` for a given model, effort level, color mode, background and colorblind flag.
 */
export function resolveModelTheme(
  modelId: string,
  effort?: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    colorMode?: ColorMode;
    background?: ThemeBackground;
    colorblind?: boolean;
  },
): ModelTheme {
  const colorMode = options?.colorMode ?? resolveColorMode(options?.env);
  const background: ThemeBackground = options?.background ?? "dark";
  const colorblind = options?.colorblind ?? false;

  const semantic = resolveSemanticPalette({ colorMode, background, colorblind });

  if (colorMode === "none") {
    return {
      modelId,
      effort,
      colorMode,
      background,
      colorblind,
      accent: undefined,
      baseAccent: undefined,
      dimAccent: undefined,
      userBar: undefined,
      shimmerPalette: [],
      supportsTint: false,
      semantic,
    };
  }

  const entry = getModelPaletteEntry(modelId);

  if (colorMode === "ansi16") {
    const ansi16 = background === "light" ? ansi16ForLight(entry.ansi16) : entry.ansi16;
    return {
      modelId,
      effort,
      colorMode,
      background,
      colorblind,
      accent: ansi16,
      baseAccent: ansi16,
      dimAccent: "gray",
      userBar: ansi16,
      shimmerPalette: buildShimmerPalette(entry.hex, "ansi16", ansi16, background),
      supportsTint: false,
      semantic,
    };
  }

  const rawBase = entry.hex;
  const rawAccent = scaleEffortHex(rawBase, effort);
  const rawDim = scaleEffortHex(rawBase, "low");
  const bgHex = semantic.background ?? "#FFFFFF";
  const baseAccent = background === "light" ? ensureContrast(rawBase, bgHex, 4.5) : rawBase;
  const accent = background === "light" ? ensureContrast(rawAccent, bgHex, 4.5) : rawAccent;
  const dimAccent = background === "light" ? ensureContrast(rawDim, bgHex, 4.5) : rawDim;
  return {
    modelId,
    effort,
    colorMode,
    background,
    colorblind,
    accent,
    baseAccent,
    dimAccent,
    userBar: accent,
    shimmerPalette: buildShimmerPalette(accent, "truecolor", entry.ansi16, background),
    supportsTint: true,
    semantic,
  };
}

const ThemeContext = createContext<ModelTheme>(resolveModelTheme("", undefined));

/**
 * Provide the active `ModelTheme` to descendant UI components.
 * Unspecified `background` or `colorblind` props inherit from an outer `ThemeProvider`.
 */
export function ThemeProvider(props: {
  modelId: string;
  effort?: string;
  colorMode?: ColorMode;
  background?: ThemeBackground;
  colorblind?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const parent = useContext(ThemeContext);
  const background = props.background ?? parent.background;
  const colorblind = props.colorblind ?? parent.colorblind;
  const theme = useMemo(
    () =>
      resolveModelTheme(props.modelId, props.effort, {
        ...(props.colorMode ? { colorMode: props.colorMode } : {}),
        background,
        colorblind,
      }),
    [props.modelId, props.effort, props.colorMode, background, colorblind],
  );

  return React.createElement(ThemeContext.Provider, { value: theme }, props.children);
}

/**
 * Read the current `ModelTheme` from React context.
 */
export function useTheme(): ModelTheme {
  return useContext(ThemeContext);
}

/** Map a live ACP session status to the reactive `<Mascot />` sprite state. */
export function mapStatusToMascot(status: SessionStatus): MascotState {
  switch (status) {
    case "idle":
      return "idle";
    case "thinking":
      return "thinking";
    case "working":
      return "working";
    case "waiting_approval":
      return "waiting_approval";
    case "waiting_input":
      return "waiting_input";
    case "done":
      return "done";
    case "interrupted":
    case "error":
      return "error";
  }
}
