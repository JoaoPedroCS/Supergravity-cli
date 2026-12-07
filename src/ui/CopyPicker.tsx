import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { CopyTarget } from "./copy-targets.js";
import {
  adjustScrollWindow,
  collapseWhitespace,
  resolvePickerChromeLayout,
} from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

export const DEFAULT_MAX_VISIBLE_COPY_TARGETS = 8;

export interface CopyPickerProps {
  targets: readonly CopyTarget[];
  maxHeightRows?: number;
  onSelect: (target: CopyTarget) => void;
  onClose: () => void;
}

/**
 * Render a keyboard-driven overlay picker to choose a response or code block to copy.
 */
export function CopyPicker({
  targets,
  maxHeightRows,
  onSelect,
  onClose,
}: CopyPickerProps): React.JSX.Element {
  const layout = resolvePickerChromeLayout({
    itemCount: targets.length,
    fallbackMaxVisible: DEFAULT_MAX_VISIBLE_COPY_TARGETS,
    maxHeightRows,
    hasFooter: false,
  });
  const effectiveMaxVisible = layout.maxVisibleItems;

  const [nav, setNav] = useState<{ selectedIndex: number; windowStart: number }>({
    selectedIndex: 0,
    windowStart: 0,
  });

  const clampedIndex =
    targets.length > 0
      ? ((nav.selectedIndex % targets.length) + targets.length) % targets.length
      : 0;
  const effectiveWindowStart = adjustScrollWindow(
    nav.windowStart,
    clampedIndex,
    targets.length,
    effectiveMaxVisible,
  );
  const visibleTargets = targets.slice(
    effectiveWindowStart,
    effectiveWindowStart + effectiveMaxVisible,
  );
  const aboveCount = effectiveWindowStart;
  const belowCount = Math.max(
    0,
    targets.length - (effectiveWindowStart + visibleTargets.length),
  );

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
      return;
    }

    if (targets.length === 0) {
      return;
    }

    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      setNav((prev) => {
        const clampedPrev =
          ((prev.selectedIndex % targets.length) + targets.length) % targets.length;
        const nextIndex = (clampedPrev + delta + targets.length) % targets.length;
        const currentStart = adjustScrollWindow(
          prev.windowStart,
          clampedPrev,
          targets.length,
          effectiveMaxVisible,
        );
        return {
          selectedIndex: nextIndex,
          windowStart: adjustScrollWindow(
            currentStart,
            nextIndex,
            targets.length,
            effectiveMaxVisible,
          ),
        };
      });
      return;
    }

    if (key.return) {
      const chosen = targets[clampedIndex];
      if (chosen) {
        onSelect(chosen);
      }
    }
  });

  const { accent } = useTheme();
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
        ? { borderStyle: "round" as const, borderColor: accent }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {layout.showTitle ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexShrink={0}>
            <Text bold color={accent} wrap="truncate">
              Copy to clipboard
            </Text>
          </Box>
          <Box flexShrink={1} minWidth={0} overflow="hidden">
            <Text dimColor wrap="truncate">
              ↑/↓ Navigate · Enter Copy · Esc Close
            </Text>
          </Box>
        </Box>
      ) : null}

      {targets.length === 0 ? (
        <Text dimColor wrap="truncate">
          Nothing to copy yet.
        </Text>
      ) : (
        <Box flexDirection="column" marginTop={layout.showListSpacer ? 1 : 0}>
          {layout.showIndicators && !layout.combineIndicators && aboveCount > 0 ? (
            <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text>
          ) : null}
          {visibleTargets.map((target, index) => {
            const actualIndex = effectiveWindowStart + index;
            const isSelected = actualIndex === clampedIndex;
            const preview = collapseWhitespace(target.preview);
            return (
              <Box key={target.id} flexDirection="row" gap={1}>
                <Box flexShrink={0}>
                  <Text color={isSelected ? accent : undefined} bold={isSelected} wrap="truncate">
                    {isSelected ? "❯" : " "} {target.label}
                  </Text>
                </Box>
                {preview ? (
                  <Box flexShrink={1} minWidth={0} overflow="hidden">
                    <Text dimColor wrap="truncate">
                      — {preview}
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
