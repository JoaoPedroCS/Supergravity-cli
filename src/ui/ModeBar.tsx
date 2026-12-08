import React from "react";
import { Box, Text, useStdout } from "ink";
import type { AvailableMode } from "../types/acp.js";
import type { AnimationClock } from "./animation-clock.js";
import { ShimmerText, shimmerStrengthForEffort } from "./EffortShimmer.js";
import { AGY_DEFAULT_BLUE, type ColorMode, useTheme } from "./theme.js";

export interface ModeDisplay {
  prefix: string;
  label: string;
  color?: string;
  dim?: boolean;
}

interface BuiltinModeStyle {
  prefix: string;
  label: string;
  truecolor?: string;
  ansi16?: string;
  dim?: boolean;
}

const BUILTIN_MODES: ReadonlyMap<string, BuiltinModeStyle> = new Map([
  ["accept-edits", { prefix: "▸▸", label: "accept-edits", truecolor: "green", ansi16: "green" }],
  ["auto", { prefix: "▸▸", label: "auto", truecolor: "#f59e0b", ansi16: "yellow" }],
  ["plan", { prefix: "▸▸", label: "plan", truecolor: AGY_DEFAULT_BLUE, ansi16: "blue" }],
  ["default", { prefix: "▸", label: "default", dim: true }],
]);

export function formatModeDisplay(
  modeId: string,
  availableModes: readonly AvailableMode[],
  options?: { customColor?: string; colorMode?: ColorMode },
): ModeDisplay {
  const colorMode = options?.colorMode ?? "truecolor";
  const builtin = BUILTIN_MODES.get(modeId);
  if (builtin) {
    if (builtin.dim) {
      return { prefix: builtin.prefix, label: builtin.label, dim: true };
    }
    const color =
      colorMode === "none"
        ? undefined
        : colorMode === "ansi16"
          ? builtin.ansi16
          : builtin.truecolor;
    return { prefix: builtin.prefix, label: builtin.label, color };
  }
  const name = availableModes.find((m) => m.id === modeId)?.name ?? modeId;
  const color =
    colorMode === "none"
      ? undefined
      : options && "customColor" in options
        ? options.customColor
        : "cyan";
  return { prefix: "▸▸", label: name, color };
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
  const display = formatModeDisplay(modeId, availableModes, {
    customColor: theme.accent,
    colorMode: theme.colorMode,
  });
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
