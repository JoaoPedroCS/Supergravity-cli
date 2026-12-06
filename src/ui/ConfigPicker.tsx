import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionState } from "../types/acp.js";
import type { PickerKind } from "./PromptInput.js";
import {
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
  type SessionAccentColor,
} from "./session-colors.js";
import {
  adjustScrollWindow,
  collapseWhitespace,
  resolvePickerChromeLayout,
} from "./slash-menu-layout.js";

export const DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS = 8;

export interface ConfigPickerProps {
  kind: PickerKind;
  session: SessionState;
  /** Currently active session accent color override (used when `kind === "color"`). */
  currentColor?: string;
  /** Maximum option rows visible at once before scrolling (defaults to 8). */
  maxVisibleOptions?: number;
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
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
  maxVisibleOptions = DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS,
  maxHeightRows,
  onSelectModel,
  onSelectConfig,
  onSelectColor,
  onClose,
}: ConfigPickerProps): React.JSX.Element {
  const { title, currentValue, options } = useMemo(
    () => getPickerMeta(kind, session, currentColor),
    [kind, session, currentColor],
  );

  const safeMaxVisibleOptions = Number.isFinite(maxVisibleOptions)
    ? Math.max(1, Math.floor(maxVisibleOptions))
    : DEFAULT_MAX_VISIBLE_CONFIG_OPTIONS;
  const layout = resolvePickerChromeLayout({
    itemCount: options.length,
    fallbackMaxVisible: safeMaxVisibleOptions,
    maxHeightRows,
    hasFooter: false,
  });
  const effectiveMaxVisible = layout.maxVisibleItems;

  const initialIndex = useMemo(() => {
    const idx = options.findIndex((opt) => opt.id === currentValue);
    return idx >= 0 ? idx : 0;
  }, [options, currentValue]);

  const [nav, setNav] = useState<{ selectedIndex: number; windowStart: number }>(() => ({
    selectedIndex: initialIndex,
    windowStart: adjustScrollWindow(0, initialIndex, options.length, effectiveMaxVisible),
  }));

  useEffect(() => {
    setNav({
      selectedIndex: initialIndex,
      windowStart: adjustScrollWindow(0, initialIndex, options.length, effectiveMaxVisible),
    });
  }, [kind, initialIndex]);

  const clampedIndex =
    options.length > 0
      ? ((nav.selectedIndex % options.length) + options.length) % options.length
      : 0;
  const effectiveWindowStart = adjustScrollWindow(
    nav.windowStart,
    clampedIndex,
    options.length,
    effectiveMaxVisible,
  );
  const visibleOptions = options.slice(
    effectiveWindowStart,
    effectiveWindowStart + effectiveMaxVisible,
  );
  const aboveCount = effectiveWindowStart;
  const belowCount = Math.max(
    0,
    options.length - (effectiveWindowStart + visibleOptions.length),
  );

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
      return;
    }

    if (options.length === 0) {
      return;
    }

    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      setNav((prev) => {
        const clampedPrev = ((prev.selectedIndex % options.length) + options.length) % options.length;
        const nextIndex = (clampedPrev + delta + options.length) % options.length;
        const currentStart = adjustScrollWindow(
          prev.windowStart,
          clampedPrev,
          options.length,
          effectiveMaxVisible,
        );
        return {
          selectedIndex: nextIndex,
          windowStart: adjustScrollWindow(
            currentStart,
            nextIndex,
            options.length,
            effectiveMaxVisible,
          ),
        };
      });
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

  const combinedIndicatorText = [
    aboveCount > 0 ? `↑ ${aboveCount} more` : null,
    belowCount > 0 ? `↓ ${belowCount} more` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder
        ? { borderStyle: "round" as const, borderColor: "cyan" }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {layout.showTitle ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexShrink={0}>
            <Text bold color="cyan">
              {title}
            </Text>
          </Box>
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate">
              ↑/↓ Navigate · Enter Select · Esc Close
            </Text>
          </Box>
        </Box>
      ) : null}

      {options.length === 0 ? (
        <Text dimColor wrap="truncate">
          No options available.
        </Text>
      ) : (
        <Box flexDirection="column" marginTop={layout.showListSpacer ? 1 : 0}>
          {layout.showIndicators && !layout.combineIndicators && aboveCount > 0 ? (
            <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text>
          ) : null}
          {visibleOptions.map((opt, index) => {
            const actualIndex = effectiveWindowStart + index;
            const isSelected = actualIndex === clampedIndex;
            const isCurrent = opt.id === currentValue;
            const label = collapseWhitespace(opt.label) || opt.id;
            const desc = opt.description ? collapseWhitespace(opt.description) : "";
            return (
              <Box key={opt.id} flexDirection="row" gap={1}>
                <Box flexShrink={0}>
                  <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
                    {isSelected ? "❯" : " "} {label}
                  </Text>
                </Box>
                {opt.swatchColor ? (
                  <Box flexShrink={0}>
                    <Text color={opt.swatchColor}>●</Text>
                  </Box>
                ) : null}
                {isCurrent ? (
                  <Box flexShrink={0}>
                    <Text color="green">(current)</Text>
                  </Box>
                ) : null}
                {desc ? (
                  <Box flexShrink={1} overflow="hidden">
                    <Text dimColor wrap="truncate">
                      — {desc}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          })}
          {layout.showIndicators && !layout.combineIndicators && belowCount > 0 ? (
            <Text dimColor wrap="truncate">{`↓ ${belowCount} more`}</Text>
          ) : null}
          {layout.showIndicators && layout.combineIndicators && combinedIndicatorText ? (
            <Text dimColor wrap="truncate">
              {combinedIndicatorText}
            </Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
}
