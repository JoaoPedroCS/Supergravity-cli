import React from "react";
import { Text } from "ink";
import { sharedAnimationClock, useAnimationTick, type AnimationClock } from "./animation-clock.js";
import { shimmerColorAt, shimmerStrengthForEffort } from "./EffortShimmer.js";
import { useTheme } from "./theme.js";

export function elapsedText(startedAt: number) {
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) + "s";
}
export const THINKING_GLYPHS: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ThinkingIndicatorProps {
  active: boolean;
  startedAt?: number | undefined;
  label?: string;
  clock?: AnimationClock;
}

export function ThinkingIndicator({
  active,
  label = "Thinking…",
  startedAt,
  clock = sharedAnimationClock,
}: ThinkingIndicatorProps): React.JSX.Element {
  const theme = useTheme();
  const shouldAnimate = active && clock.isEnabled() && theme.colorMode !== "none";
  const tick = useAnimationTick(shouldAnimate || (active && startedAt !== undefined), clock, startedAt !== undefined);
  if (active && startedAt !== undefined) label += " " + elapsedText(startedAt);

  if (!shouldAnimate) {
    return (
      <Text dimColor italic>
        {`· ${label}`}
      </Text>
    );
  }

  const glyph = THINKING_GLYPHS[tick % THINKING_GLYPHS.length]!;
  if (theme.colorMode !== "truecolor" || theme.shimmerPalette.length <= 1) {
    return (
      <Text italic color={theme.accent}>
        {`${glyph} ${label}`}
      </Text>
    );
  }

  const runs: Array<{ text: string; color: string | undefined }> = [{ text: `${glyph} `, color: theme.accent }];
  let idx = 0;
  for (const ch of label) {
    const color =
      shimmerColorAt(theme.shimmerPalette, tick, idx, shimmerStrengthForEffort(theme.effort)) ?? theme.accent;
    const last = runs[runs.length - 1]!;
    if (last.color === color) {
      last.text += ch;
    } else {
      runs.push({ text: ch, color });
    }
    idx += 1;
  }

  if (runs.length === 1) {
    return (
      <Text italic color={runs[0]!.color}>
        {runs[0]!.text}
      </Text>
    );
  }

  return (
    <Text italic>
      {runs.map((run, runIdx) => (
        <Text key={runIdx} color={run.color}>
          {run.text}
        </Text>
      ))}
    </Text>
  );
}
