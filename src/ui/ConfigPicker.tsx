import React, { useMemo } from "react";
import { Box, Text } from "ink";
import type { SessionState } from "../types/acp.js";
import {
  resolveSessionColorInk,
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
  type SessionAccentColor,
} from "./session-colors.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { useTheme } from "./theme.js";

export const DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS = 8;

export type ConfigPickerSession = Pick<SessionState, "modeId" | "availableModes">;

export interface ConfigPickerProps {
  kind: "mode" | "color";
  session: ConfigPickerSession;
  currentColor?: string;
  maxVisibleOptions?: number;
  maxHeightRows?: number;
  onSelectConfig: (configId: string, value: string) => void;
  onSelectColor?: (color: SessionAccentColor | "default") => void;
  onClose: () => void;
}

interface PickerOption {
  id: string;
  label: string;
  description?: string | null;
  swatchColor?: SessionAccentColor;
}

const CONFIG_PICKER_HINTS: readonly KeyHint[] = [
  { keys: KEYS.upDown, action: "navigate" },
  { keys: KEYS.enter, action: "select" },
  { keys: KEYS.esc, action: "close" },
];

function getPickerMeta(
  kind: "mode" | "color",
  session: ConfigPickerSession,
  currentColor?: string,
): { title: string; currentValue: string; options: PickerOption[] } {
  if (kind === "mode") {
    return {
      title: "Select mode",
      currentValue: session.modeId,
      options: session.availableModes.map((mode) => ({
        id: mode.id,
        label: mode.name,
        description: mode.description,
      })),
    };
  }
  return {
    title: "Select session color",
    currentValue: resolveValidSessionColor(currentColor) ?? "default",
    options: [
      { id: "default", label: "default", description: "Reset to default" },
      ...SESSION_ACCENT_COLORS.map((color) => ({
        id: color,
        label: color,
        swatchColor: color,
      })),
    ],
  };
}

export function ConfigPicker({
  kind,
  session,
  currentColor,
  maxVisibleOptions = DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS,
  maxHeightRows,
  onSelectConfig,
  onSelectColor,
  onClose,
}: ConfigPickerProps): React.JSX.Element {
  const { title, currentValue, options } = useMemo(
    () => getPickerMeta(kind, session, currentColor),
    [kind, session, currentColor],
  );
  const fallbackVisible = Number.isFinite(maxVisibleOptions)
    ? Math.max(1, Math.floor(maxVisibleOptions))
    : DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS;
  const condensed = Number.isFinite(maxHeightRows) && maxHeightRows! <= 16;
  const budget = Number.isFinite(maxHeightRows) ? Math.max(1, Math.floor(maxHeightRows!)) : undefined;
  const chromeRows = condensed ? 2 : 6;
  const maxVisible = Math.min(
    fallbackVisible,
    budget === undefined ? fallbackVisible : Math.max(1, budget - chromeRows),
  );
  const initialIndex = Math.max(
    0,
    options.findIndex((option) => option.id === currentValue),
  );
  const { accent, colorMode, background, semantic } = useTheme();
  const nav = useWindowedList({
    itemCount: options.length,
    maxVisible,
    initialIndex,
    onSelect: (index) => {
      const chosen = options[index];
      if (!chosen) return;
      if (kind === "color") {
        onSelectColor?.(chosen.id as SessionAccentColor | "default");
      } else {
        onSelectConfig(kind, chosen.id);
      }
    },
    onCancel: onClose,
  });
  const visible = options.slice(nav.windowStart, nav.windowStart + maxVisible);

  return (
    <PickerFrame title={title} hint={CONFIG_PICKER_HINTS} condensed={condensed}>
      {options.length === 0 ? (
        <Text dimColor wrap="truncate">
          No options available.
        </Text>
      ) : (
        <Box flexDirection="column">
          {visible.map((option, offset) => {
            const index = nav.windowStart + offset;
            const selected = index === nav.selectedIndex;
            const current = option.id === currentValue;
            return (
              <Box key={option.id} flexDirection="row" gap={1}>
                <Text color={selected ? accent : undefined} bold={selected}>
                  {selected ? "❯" : " "} {option.label}
                </Text>
                {option.swatchColor ? (
                  <Text color={resolveSessionColorInk(option.swatchColor, colorMode, background)}>●</Text>
                ) : null}
                {current ? <Text color={semantic.statusSuccess}>(current)</Text> : null}
                {option.description ? (
                  <Text dimColor wrap="truncate">
                    — {option.description}
                  </Text>
                ) : null}
              </Box>
            );
          })}
          <ScrollIndicators above={nav.above} below={nav.below} />
        </Box>
      )}
    </PickerFrame>
  );
}
