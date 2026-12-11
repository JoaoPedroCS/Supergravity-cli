import type { ColorMode } from "./theme.js";

const STOPS: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }> = [
  { at: 0, rgb: [0x3b, 0x82, 0xf6] },
  { at: 33, rgb: [0x22, 0xc5, 0x5e] },
  { at: 66, rgb: [0xea, 0xb3, 0x08] },
  { at: 100, rgb: [0xef, 0x44, 0x44] },
];

function hex(n: number): string {
  return Math.round(n).toString(16).padStart(2, "0");
}

/** Fixed blue → green → yellow → red gradient for quota usage percentages (cyan for calm in ansi16). */
export function usageColor(percent: number, colorMode: ColorMode): string | undefined {
  if (colorMode === "none") return undefined;
  const pct = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  if (colorMode === "ansi16") {
    if (pct < 25) return "cyan";
    if (pct < 50) return "green";
    if (pct < 75) return "yellow";
    return "red";
  }
  let i = 0;
  while (i < STOPS.length - 2 && pct > STOPS[i + 1]!.at) i++;
  const a = STOPS[i]!;
  const b = STOPS[i + 1]!;
  const t = (pct - a.at) / (b.at - a.at);
  const [r, g, bl] = [0, 1, 2].map((k) => a.rgb[k]! + (b.rgb[k]! - a.rgb[k]!) * t);
  return `#${hex(r!)}${hex(g!)}${hex(bl!)}`;
}

export type ContextLevel = 0 | 1 | 2 | 3;

/** Context usage step as a percent of the auto-compact window: 0 calm (also NaN), 3 at or past 90%. */
export function contextLevel(percent: number): ContextLevel {
  if (!(percent > 25)) return 0;
  if (percent <= 50) return 1;
  if (percent < 90) return 2;
  return 3;
}

const CONTEXT_LEVEL_TRUECOLOR: Record<ContextLevel, string | undefined> = {
  0: undefined,
  1: "#fde047",
  2: "#fb923c",
  3: "#f87171",
};

const CONTEXT_LEVEL_ANSI16: Record<ContextLevel, string | undefined> = {
  0: undefined,
  1: "yellow",
  2: "redBright",
  3: "red",
};

/** Color for a context level; level 0 has no color so the text stays at normal brightness. */
export function contextLevelColor(level: ContextLevel, colorMode: ColorMode): string | undefined {
  if (colorMode === "none") return undefined;
  return colorMode === "ansi16" ? CONTEXT_LEVEL_ANSI16[level] : CONTEXT_LEVEL_TRUECOLOR[level];
}
