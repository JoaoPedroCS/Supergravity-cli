import React from "react";
import { Box, Text, useStdout } from "ink";
import type { AvailableMode } from "../types/acp.js";
import type { AnimationClock } from "./animation-clock.js";
import { ShimmerText, shimmerStrengthForEffort } from "./EffortShimmer.js";
import { useTheme } from "./theme.js";

export interface ModeDisplay {
  prefix: string;
  label: string;
  color?: string;
  dim?: boolean;
}

export function formatModeDisplay(
  modeId: string,
  availableModes: readonly AvailableMode[],
  options?: { customColor?: string },
): ModeDisplay {
  switch (modeId) {
    case "auto":
      return { prefix: "▸▸", label: "bypass permissions on", color: "red" };
    case "accept-edits":
      return { prefix: "▸▸", label: "accept edits on", color: "magenta" };
    case "plan":
      return { prefix: "▸▸", label: "plan mode on", color: "green" };
    case "default":
      return { prefix: "▸", label: "default permissions", dim: true };
    default: {
      const name = availableModes.find((m) => m.id === modeId)?.name ?? modeId;
      const color = options ? options.customColor : "cyan";
      return { prefix: "▸▸", label: name, color };
    }
  }
}

export interface ModeBarProps {
  modeId: string;
  availableModes: readonly AvailableMode[];
  thoughtLevel?: string;
  clock?: AnimationClock;
  maxWidth?: number;
}

export function ModeBar({
  modeId,
  availableModes,
  thoughtLevel,
  clock,
  maxWidth,
}: ModeBarProps): React.JSX.Element {
  const theme = useTheme();
  const { stdout } = useStdout();
  const display = formatModeDisplay(modeId, availableModes, { customColor: theme.accent });
  const modeText = `${display.prefix} ${display.label}`;
  const effortLabel = thoughtLevel?.trim().toLowerCase() ?? "";
  const effortStrength = shimmerStrengthForEffort(effortLabel);
  const effortSegment = effortLabel ? ` · effort: ${effortLabel}` : "";
  const cycleHint = " (shift+tab to cycle)";
  const columns = maxWidth ?? (stdout as { columns?: number } | undefined)?.columns ?? 80;
  const innerWidth = Math.max(0, columns - 2);
  const showCycleHint =
    availableModes.length > 1 &&
    modeText.length + cycleHint.length + effortSegment.length <= innerWidth;

  return (
    <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
      <Text color={display.color} dimColor={display.dim} bold={!display.dim}>
        {modeText}
      </Text>
      {showCycleHint ? <Text dimColor>{cycleHint}</Text> : null}
      {effortLabel ? (
        <>
          <Text dimColor>{" · effort: "}</Text>
          <ShimmerText
            text={effortLabel}
            strength={effortStrength}
            palette={theme.shimmerPalette}
            fallbackColor={theme.accent}
            clock={clock}
          />
        </>
      ) : null}
    </Box>
  );
}
