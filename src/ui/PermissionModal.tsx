import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { PendingPermission } from "../types/acp.js";
import {
  buildPermissionDetailLines,
  type PermissionDetailLine,
} from "./permission-details.js";
import { useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";
import {
  MIN_COMPACT_PERMISSION_DETAIL_ROWS,
  MIN_PERMISSION_DETAIL_ROWS,
  permissionTitleText,
} from "./app/use-layout-budget.js";

export interface PermissionModalProps {
  permission: PendingPermission;
  /** Receives the id of the request on screen, so a stale answer can be told apart. */
  onSelect: (optionId: string, requestId?: string) => void;
  onCancel: () => void;
  detailLines?: readonly PermissionDetailLine[];
  /** Rows available for the scrollable detail area (defaults to half the terminal). */
  maxDetailRows?: number;
  columns?: number;
  rows?: number;
  /** Minimum delay after opening (or switching to the next queued request) before Enter is accepted. */
  confirmDelayMs?: number;
  /** When true, start with no option selected so stray Enter does not approve until ↑/↓ is pressed. */
  hasPromptDraft?: boolean;
  /** Drop the blank rows between sections so the modal fits a short terminal (see useLayoutBudget). */
  compact?: boolean;
}

// Round border (2 columns) + paddingX={1} (2 columns) + detail left-rail (2 columns).
const MODAL_HORIZONTAL_CHROME = 6;
const DEFAULT_CONFIRM_DELAY_MS = 500;

const DETAIL_RAIL_BORDER = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▎",
} as const;

/**
 * Render a dynamic permission prompt modal using the options provided by `agy`.
 */
export function PermissionModal({
  permission,
  onSelect,
  onCancel,
  detailLines: preparedDetailLines,
  maxDetailRows,
  columns: overrideColumns,
  rows: overrideRows,
  confirmDelayMs = DEFAULT_CONFIRM_DELAY_MS,
  hasPromptDraft = false,
  compact = false,
}: PermissionModalProps): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const requestKey = permission.requestId ?? permission.toolCallId;
  const initialSelectedIndex = hasPromptDraft ? -1 : 0;
  const [selectedIndex, setSelectedIndex] = useState(initialSelectedIndex);

  const openedAtRef = useRef(Date.now());
  const lastRequestKeyRef = useRef(requestKey);
  if (lastRequestKeyRef.current !== requestKey) {
    lastRequestKeyRef.current = requestKey;
    openedAtRef.current = Date.now();
  }

  useEffect(() => {
    setSelectedIndex(hasPromptDraft ? -1 : 0);
  }, [requestKey, hasPromptDraft]);

  const options = permission.options;
  const clampedIndex =
    selectedIndex >= 0 && options.length > 0
      ? ((selectedIndex % options.length) + options.length) % options.length
      : -1;

  const { columns, rows } = useTerminalSize(overrideColumns, overrideRows);
  const detailWidth = Math.max(10, columns - MODAL_HORIZONTAL_CHROME);
  const detailLines = useMemo(
    () =>
      preparedDetailLines ??
      buildPermissionDetailLines(permission, detailWidth, colorMode),
    [preparedDetailLines, permission, detailWidth, colorMode],
  );
  const viewportRows = Math.max(
    compact ? MIN_COMPACT_PERMISSION_DETAIL_ROWS : MIN_PERMISSION_DETAIL_ROWS,
    maxDetailRows ?? Math.floor(rows / 2),
  );
  const overflows = detailLines.length > viewportRows;
  // Reserve two rows for the "above"/"below" indicators when scrolling, one
  // combined row below when the viewport is too short for both, and none in a
  // one-row viewport (the title row's [PgUp/PgDn] hint says it scrolls).
  const splitIndicators = viewportRows >= MIN_PERMISSION_DETAIL_ROWS;
  const indicatorRows = !overflows ? 0 : splitIndicators ? 2 : viewportRows >= 2 ? 1 : 0;
  const visibleRows = overflows ? viewportRows - indicatorRows : detailLines.length;
  const gap = compact ? 0 : 1;
  const maxScroll = Math.max(0, detailLines.length - visibleRows);

  const [scrollTop, setScrollTop] = useState(0);
  useEffect(() => {
    setScrollTop(0);
  }, [requestKey]);
  const clampedScroll = Math.min(scrollTop, maxScroll);

  useInput((_input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }

    if (key.pageDown || key.pageUp) {
      const step = Math.max(1, visibleRows - 1);
      setScrollTop(
        Math.max(0, Math.min(maxScroll, clampedScroll + (key.pageDown ? step : -step))),
      );
      return;
    }
    if (key.home || key.end) {
      setScrollTop(key.home ? 0 : maxScroll);
      return;
    }

    if (options.length === 0) {
      return;
    }

    if (key.upArrow) {
      setSelectedIndex((prev) =>
        prev < 0 ? options.length - 1 : (prev - 1 + options.length) % options.length,
      );
      return;
    }

    if (key.downArrow) {
      setSelectedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % options.length));
      return;
    }

    if (key.return) {
      if (confirmDelayMs > 0 && Date.now() - openedAtRef.current < confirmDelayMs) {
        return;
      }
      if (clampedIndex < 0) {
        return;
      }
      const chosen = options[clampedIndex];
      if (chosen) {
        onSelect(chosen.optionId, permission.requestId);
      }
    }
  });

  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      borderStyle="round"
      borderColor={semantic.statusWarning}
      paddingX={1}
      paddingY={0}
    >
      <Box flexDirection="row" justifyContent="space-between" gap={2}>
        <Box flexShrink={0}>
          <Text bold color={semantic.statusWarning}>
            {permissionTitleText(permission)}
          </Text>
        </Box>
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
          {compact
            ? [
                permission.name ? `Tool: ${permission.name}` : null,
                overflows ? "[PgUp/PgDn] Scroll" : null,
                "[↑/↓] Select · [Enter] Confirm · [Esc] Deny",
              ]
                .filter(Boolean)
                .join(" · ")
            : `[↑/↓] Select · [Enter] Confirm · [Esc] Deny${overflows ? " · [PgUp/PgDn] Scroll" : ""}`}
        </Text>
      </Box>

      {permission.name && !compact ? (
        <Box marginTop={gap}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>Tool: </Text>
          <Text bold>{permission.name}</Text>
        </Box>
      ) : null}

      {detailLines.length > 0 ? (
        <Box
          flexDirection="column"
          marginTop={gap}
          borderStyle={DETAIL_RAIL_BORDER}
          borderLeft={true}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderLeftColor={semantic.statusWarning}
          paddingLeft={1}
        >
          {overflows && splitIndicators ? (
            <Text color={semantic.statusWarning}>
              {clampedScroll > 0 ? `▲ ${clampedScroll} lines above (PgUp)` : " "}
            </Text>
          ) : null}
          {detailLines
            .slice(clampedScroll, clampedScroll + visibleRows)
            .map((line, index) => (
              <Text
                key={clampedScroll + index}
                wrap="truncate"
                color={line.spans ? undefined : line.color}
                bold={line.spans ? undefined : line.bold}
                dimColor={line.spans ? undefined : line.dim}
              >
                {line.spans && line.spans.length > 0
                  ? line.spans.map((span, sIdx) => (
                      <Text
                        key={sIdx}
                        color={span.color}
                        backgroundColor={span.backgroundColor}
                        bold={span.bold}
                        dimColor={span.dim}
                      >
                        {span.text}
                      </Text>
                    ))
                  : line.text.length > 0
                    ? line.text
                    : " "}
              </Text>
            ))}
          {overflows && indicatorRows > 0 ? (
            <Text color={semantic.statusWarning} wrap="truncate-end">
              {[
                !splitIndicators && clampedScroll > 0
                  ? `▲ ${clampedScroll} lines above (PgUp)`
                  : null,
                clampedScroll < maxScroll
                  ? `▼ ${maxScroll - clampedScroll} more lines (PgDn)`
                  : "— end —",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {options.length === 0 ? (
        <Box marginTop={gap}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
            No permission options provided.
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={gap}>
          {options.map((opt, index) => {
            const isSelected = index === clampedIndex;
            return (
              <Box key={opt.optionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? semantic.statusWarning : undefined} bold={isSelected}>
                  {isSelected ? "▎" : " "} {opt.name}
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
