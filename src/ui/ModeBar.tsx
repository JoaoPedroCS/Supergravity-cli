import React from "react";
import { Box, Text } from "ink";
import type { AvailableMode } from "../types/acp.js";

export interface ModeDisplay {
  prefix: string;
  label: string;
  color?: string;
  dim?: boolean;
}

export function formatModeDisplay(
  modeId: string,
  availableModes: readonly AvailableMode[],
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
      return { prefix: "▸▸", label: name, color: "cyan" };
    }
  }
}

export interface ModeBarProps {
  modeId: string;
  availableModes: readonly AvailableMode[];
}

export function ModeBar({ modeId, availableModes }: ModeBarProps): React.JSX.Element {
  const display = formatModeDisplay(modeId, availableModes);
  return (
    <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
      <Text color={display.color} dimColor={display.dim} bold={!display.dim}>
        {`${display.prefix} ${display.label}`}
      </Text>
      {availableModes.length > 1 ? <Text dimColor>{" (shift+tab to cycle)"}</Text> : null}
    </Box>
  );
}
