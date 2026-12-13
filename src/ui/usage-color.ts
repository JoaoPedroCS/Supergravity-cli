import { parseHexRgb, resolveSemanticPalette, type SemanticPalette } from "./semantic-colors.js";
import type { ColorMode } from "./theme.js";

const DEFAULT_RGB: readonly [number, number, number] = [0x60, 0xa5, 0xfa];

function hex(n: number): string {
  return Math.round(n).toString(16).padStart(2, "0");
}

function stopRgb(color: string | undefined): readonly [number, number, number] {
  return (color ? parseHexRgb(color) : null) ?? DEFAULT_RGB;
}

/**
 * Gradient for quota usage percentages derived from the active semantic palette
 * (working → success → usageLow → usageHigh).
 */
export function usageColor(percent: number, colorMode: ColorMode, palette?: SemanticPalette): string | undefined {
  if (colorMode === "none") return undefined;
  const pct = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const semantic = palette ?? resolveSemanticPalette(colorMode);
  if (colorMode === "ansi16") {
    if (pct < 25) return semantic.statusWorking ?? "cyan";
    if (pct < 50) return semantic.statusSuccess ?? "green";
    if (pct < 75) return semantic.usageLow ?? "yellow";
    return semantic.usageHigh ?? "red";
  }
  const stops: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }> = [
    { at: 0, rgb: stopRgb(semantic.statusWorking) },
    { at: 33, rgb: stopRgb(semantic.statusSuccess) },
    { at: 66, rgb: stopRgb(semantic.usageLow) },
    { at: 100, rgb: stopRgb(semantic.usageHigh) },
  ];
  let i = 0;
  while (i < stops.length - 2 && pct > stops[i + 1]!.at) i++;
  const a = stops[i]!;
  const b = stops[i + 1]!;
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

/** Color for a context level; level 0 has no color so the text stays at normal brightness. */
export function contextLevelColor(
  level: ContextLevel,
  colorMode: ColorMode,
  palette?: SemanticPalette,
): string | undefined {
  if (colorMode === "none" || level === 0) return undefined;
  const semantic = palette ?? resolveSemanticPalette(colorMode);
  if (level === 1) return semantic.usageLow;
  if (level === 2) return semantic.usageMid;
  return semantic.usageHigh;
}
