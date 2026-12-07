import React from "react";
import { Text } from "ink";
import {
  sharedAnimationClock,
  useAnimationTick,
  type AnimationClock,
} from "./animation-clock.js";

export type ShimmerStrength = "none" | "high" | "xhigh";

export interface ShimmerTextProps {
  text: string;
  strength: ShimmerStrength;
  palette: readonly string[];
  fallbackColor?: string;
  bold?: boolean;
  clock?: AnimationClock;
}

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
    if (palette.length >= 4) {
      const gentle = palette.slice(1, palette.length - 1);
      return gentle[pingPongIndex(tick + position, gentle.length)];
    }
    const gentle = palette.slice(1);
    const step = Math.floor(tick / 2) + position;
    return gentle[((step % gentle.length) + gentle.length) % gentle.length];
  }

  // xhigh: faster wave across the full palette contrast range
  return palette[pingPongIndex(tick * 2 + position, palette.length)];
}

/**
 * Render `text` with a per-character animated shimmer when `strength` is active and colors/clock are enabled.
 */
export function ShimmerText({
  text,
  strength,
  palette,
  fallbackColor,
  bold,
  clock = sharedAnimationClock,
}: ShimmerTextProps): React.JSX.Element {
  const active = strength !== "none" && palette.length > 1;
  const tick = useAnimationTick(active, clock);

  if (!active || !clock.isEnabled()) {
    return (
      <Text color={fallbackColor} bold={bold}>
        {text}
      </Text>
    );
  }

  const chars = Array.from(text);
  return (
    <Text>
      {chars.map((ch, idx) => (
        <Text
          key={idx}
          color={shimmerColorAt(palette, tick, idx, strength) ?? fallbackColor}
          bold={bold}
        >
          {ch}
        </Text>
      ))}
    </Text>
  );
}
