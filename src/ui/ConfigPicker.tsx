import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionState } from "../types/acp.js";
import type { PickerKind } from "./PromptInput.js";
import {
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
  type SessionAccentColor,
} from "./session-colors.js";

export interface ConfigPickerProps {
  kind: PickerKind;
  session: SessionState;
  /** Currently active session accent color override (used when `kind === "color"`). */
  currentColor?: string;
  onSelectModel: (modelId: string) => void;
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

function getPickerMeta(
  kind: PickerKind,
  session: SessionState,
  currentColor?: string,
): { title: string; currentValue: string; options: PickerOption[] } {
  switch (kind) {
    case "model":
      return {
        title: "Select Model",
        currentValue: session.modelId,
        options: session.availableModels.map((m) => ({
          id: m.modelId,
          label: m.name,
          description: m.description,
        })),
      };
    case "mode":
      return {
        title: "Select Mode",
        currentValue: session.modeId,
        options: session.availableModes.map((m) => ({
          id: m.id,
          label: m.name,
          description: m.description,
        })),
      };
    case "thought_level":
      return {
        title: "Select Thinking Level",
        currentValue: session.thoughtLevel,
        options: session.availableThoughtLevels.map((t) => ({
          id: t.value,
          label: t.name,
          description: t.description,
        })),
      };
    case "color":
      return {
        title: "Select session color",
        currentValue: resolveValidSessionColor(currentColor) ?? "default",
        options: [
          {
            id: "default",
            label: "default",
            description: "Reset to default",
          },
          ...SESSION_ACCENT_COLORS.map((color) => ({
            id: color,
            label: color,
            swatchColor: color,
          })),
        ],
      };
  }
}

/**
 * Render a keyboard-driven overlay picker for ACP model, mode, thinking level, or local session color.
 */
export function ConfigPicker({
  kind,
  session,
  currentColor,
  onSelectModel,
  onSelectConfig,
  onSelectColor,
  onClose,
}: ConfigPickerProps): React.JSX.Element {
  const { title, currentValue, options } = useMemo(
    () => getPickerMeta(kind, session, currentColor),
    [kind, session, currentColor],
  );

  const initialIndex = useMemo(() => {
    const idx = options.findIndex((opt) => opt.id === currentValue);
    return idx >= 0 ? idx : 0;
  }, [options, currentValue]);

  const [selectedIndex, setSelectedIndex] = useState<number>(initialIndex);

  useEffect(() => {
    setSelectedIndex(initialIndex);
  }, [kind, initialIndex]);

  const clampedIndex =
    options.length > 0
      ? ((selectedIndex % options.length) + options.length) % options.length
      : 0;

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
      return;
    }

    if (options.length === 0) {
      return;
    }

    if (key.upArrow) {
      setSelectedIndex((prev) => (prev - 1 + options.length) % options.length);
      return;
    }

    if (key.downArrow) {
      setSelectedIndex((prev) => (prev + 1) % options.length);
      return;
    }

    if (key.return) {
      const chosen = options[clampedIndex];
      if (!chosen) {
        return;
      }
      if (kind === "model") {
        onSelectModel(chosen.id);
      } else if (kind === "color") {
        onSelectColor?.(chosen.id as SessionAccentColor | "default");
      } else {
        onSelectConfig(kind, chosen.id);
      }
    }
  });

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
      paddingY={0}
    >
      <Box flexDirection="row" justifyContent="space-between" gap={2}>
        <Text bold color="cyan">
          {title}
        </Text>
        <Text dimColor>↑/↓ Navigate · Enter Select · Esc Close</Text>
      </Box>

      {options.length === 0 ? (
        <Text dimColor>No options available.</Text>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {options.map((opt, index) => {
            const isSelected = index === clampedIndex;
            const isCurrent = opt.id === currentValue;
            return (
              <Box key={opt.id} flexDirection="row" gap={1}>
                <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
                  {isSelected ? "❯" : " "} {opt.label}
                </Text>
                {opt.swatchColor ? (
                  <Text color={opt.swatchColor}>●</Text>
                ) : null}
                {isCurrent ? <Text color="green">(current)</Text> : null}
                {opt.description ? (
                  <Text dimColor>— {opt.description}</Text>
                ) : null}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
