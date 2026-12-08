import React from "react";
import { Text } from "ink";
import {
  sharedAnimationClock,
  useAnimationTick,
  type AnimationClock,
} from "./animation-clock.js";
import { shimmerColorAt } from "./EffortShimmer.js";
import { useTheme } from "./theme.js";

export const THINKING_GLYPHS: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ThinkingIndicatorProps {
  active: boolean;
  label?: string;
  clock?: AnimationClock;
}

/**
 * Render an animated, model-themed thinking indicator while `active` and animations are enabled,
 * or a static dimmed `· Thinking…` with zero clock subscriptions otherwise.
 */
export function ThinkingIndicator({
  active,
  label = "Thinking…",
  clock = sharedAnimationClock,
}: ThinkingIndicatorProps): React.JSX.Element {
  const theme = useTheme();
  const shouldAnimate = active && clock.isEnabled() && theme.colorMode !== "none";
  const tick = useAnimationTick(shouldAnimate, clock);

  if (!shouldAnimate) {
    return (
      <Text dimColor italic>
        {`· ${label}`}
      </Text>
    );
  }

  const glyph = THINKING_GLYPHS[tick % THINKING_GLYPHS.length]!;
  const chars = Array.from(label);

  return (
    <Text italic>
      <Text color={theme.accent}>{`${glyph} `}</Text>
      {chars.map((ch, idx) => (
        <Text
          key={idx}
          color={shimmerColorAt(theme.shimmerPalette, tick, idx, "high") ?? theme.accent}
        >
          {ch}
        </Text>
      ))}
    </Text>
  );
}
