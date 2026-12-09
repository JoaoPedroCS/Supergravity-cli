export type ShimmerStrength = "none" | "high" | "xhigh";

/**
 * Map an effort level string to its shimmer intensity.
 */
export function shimmerStrengthForEffort(effort: string | undefined): ShimmerStrength {
  const normalized = effort?.trim().toLowerCase();
  if (normalized === "high") {
    return "high";
  }
  if (normalized === "xhigh" || normalized === "max") {
    return "xhigh";
  }
  return "none";
}

function pingPongIndex(step: number, length: number): number {
  if (length <= 1) {
    return 0;
  }
  const period = 2 * (length - 1);
  const raw = ((step % period) + period) % period;
  return raw < length ? raw : period - raw;
}

const gentlePaletteCache = new WeakMap<readonly string[], readonly string[]>();

function getGentlePalette(palette: readonly string[]): readonly string[] {
  let cached = gentlePaletteCache.get(palette);
  if (cached === undefined) {
    cached = palette.length >= 4 ? palette.slice(1, palette.length - 1) : palette.slice(1);
    gentlePaletteCache.set(palette, cached);
  }
  return cached;
}

/**
 * Pick a shimmer color from `palette` for the given animation tick, character/segment position, and strength.
 */
export function shimmerColorAt(
  palette: readonly string[],
  tick: number,
  position: number,
  strength: ShimmerStrength,
): string | undefined {
  if (palette.length === 0 || strength === "none") {
    return undefined;
  }
  if (palette.length === 1) {
    return palette[0];
  }

  if (palette.length === 2) {
    const step = strength === "xhigh" ? tick + position : Math.floor(tick / 2) + position;
    return palette[((step % 2) + 2) % 2];
  }

  if (strength === "high") {
    const gentle = getGentlePalette(palette);
    if (palette.length >= 4) {
      return gentle[pingPongIndex(tick + position, gentle.length)];
    }
    const step = Math.floor(tick / 2) + position;
    return gentle[((step % gentle.length) + gentle.length) % gentle.length];
  }

  // xhigh: faster wave across the full palette contrast range
  return palette[pingPongIndex(tick * 2 + position, palette.length)];
}
