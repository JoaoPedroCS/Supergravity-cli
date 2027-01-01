import React from "react";
import { Box, Text } from "ink";
import type { CopyTarget } from "./copy-targets.js";
import { useSafeInput } from "./input-adapter.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { parseHotkeyDigit } from "./windowed-list.js";
import { useTheme } from "./theme.js";

export const DEFAULT_MAX_VISIBLE_COPY_TARGETS = 8;

export interface CopyPickerProps {
  targets: readonly CopyTarget[];
  maxHeightRows?: number;
  instanceKey?: unknown;
  onSelect: (target: CopyTarget) => void;
  onClose: () => void;
}

const COPY_PICKER_HINTS: readonly KeyHint[] = [
  { keys: KEYS.upDown, action: "navigate" },
  { keys: KEYS.digits, action: "copy" },
  { keys: KEYS.enter, action: "copy" },
  { keys: KEYS.esc, action: "close" },
];

export function CopyPicker({
  targets,
  maxHeightRows,
  instanceKey,
  onSelect,
  onClose,
}: CopyPickerProps): React.JSX.Element {
  const condensed = maxHeightRows !== undefined && maxHeightRows <= 16;
  const budget = Number.isFinite(maxHeightRows) ? Math.max(1, Math.floor(maxHeightRows!)) : undefined;
  const chromeRows = condensed ? 2 : 6;
  const maxVisible = Math.min(
    DEFAULT_MAX_VISIBLE_COPY_TARGETS,
    budget === undefined ? DEFAULT_MAX_VISIBLE_COPY_TARGETS : Math.max(1, budget - chromeRows),
  );
  const { accent } = useTheme();

  const selectOnce = (target: CopyTarget): void => {
    if (inputControls.isConsumed()) return;
    inputControls.consume();
    onSelect(target);
  };

  const closeOnce = (): void => {
    if (inputControls.isConsumed()) return;
    inputControls.consume();
    onClose();
  };

  const nav = useWindowedList({
    itemCount: targets.length,
    maxVisible,
    initialIndex: 0,
    listen: false,
    onSelect: (index) => {
      const target = targets[index];
      if (target) selectOnce(target);
    },
    onCancel: closeOnce,
  });

  const inputControls = useSafeInput(
    (input, key) => {
      const digitOffset = parseHotkeyDigit(input, key);
      if (digitOffset !== null) {
        const windowStart = nav.currentWindowStart();
        const visibleCount = Math.min(maxVisible, targets.length - windowStart);
        if (digitOffset < visibleCount) {
          const targetIndex = windowStart + digitOffset;
          const target = targets[targetIndex];
          if (target) {
            nav.select(targetIndex);
            selectOnce(target);
          }
        }
        return;
      }
      if (key.return && key.eventType === "repeat") {
        return;
      }
      nav.handleKey(input, key);
    },
    {
      onPaste: "ignore",
      allowRepeat: true,
      singleShot: { instanceKey },
    },
  );

  const visible = targets.slice(nav.windowStart, nav.windowStart + maxVisible);

  return (
    <PickerFrame title="Copy to clipboard" hint={COPY_PICKER_HINTS} condensed={condensed}>
      {targets.length === 0 ? (
        <Text dimColor wrap="truncate">
          Nothing to copy yet.
        </Text>
      ) : (
        <Box flexDirection="column">
          {visible.map((target, offset) => {
            const selected = nav.windowStart + offset === nav.selectedIndex;
            const digitPrefix = offset < 9 ? `${offset + 1}. ` : "";
            return (
              <Box key={target.id} flexDirection="row" gap={1}>
                <Box flexShrink={0}>
                  <Text color={selected ? accent : undefined} bold={selected} wrap="truncate">
                    {selected ? "❯" : " "} {digitPrefix}
                    {target.label}
                  </Text>
                </Box>
                {target.preview ? (
                  <Text dimColor wrap="truncate">
                    — {target.preview}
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
