import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { PendingPermission } from "../types/acp.js";
import {
  buildPermissionDetailLines,
  type PermissionDetailLine,
} from "./permission-details.js";
import { useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface PermissionModalProps {
  permission: PendingPermission;
  onSelect: (optionId: string) => void;
  onCancel: () => void;
  detailLines?: readonly PermissionDetailLine[];
  /** Rows available for the scrollable detail area (defaults to half the terminal). */
  maxDetailRows?: number;
  columns?: number;
  rows?: number;
}

// Round border (2 columns) + paddingX={1} (2 columns) + detail left-rail (2 columns).
const MODAL_HORIZONTAL_CHROME = 6;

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
}: PermissionModalProps): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    setSelectedIndex(0);
  }, [permission.toolCallId]);

  const options = permission.options;
  const clampedIndex =
    options.length > 0
      ? ((selectedIndex % options.length) + options.length) % options.length
      : 0;

  const { columns, rows } = useTerminalSize(overrideColumns, overrideRows);
  const detailWidth = Math.max(10, columns - MODAL_HORIZONTAL_CHROME);
  const detailLines = useMemo(
    () =>
      preparedDetailLines ??
      buildPermissionDetailLines(permission, detailWidth, colorMode),
    [preparedDetailLines, permission, detailWidth, colorMode],
  );
  const viewportRows = Math.max(3, maxDetailRows ?? Math.floor(rows / 2));
  const overflows = detailLines.length > viewportRows;
  // Reserve two rows for the "above"/"below" indicators when scrolling.
  const visibleRows = overflows ? Math.max(1, viewportRows - 2) : detailLines.length;
  const maxScroll = Math.max(0, detailLines.length - visibleRows);

  const [scrollTop, setScrollTop] = useState(0);
  useEffect(() => {
    setScrollTop(0);
  }, [permission.toolCallId]);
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
      setSelectedIndex((prev) => (prev - 1 + options.length) % options.length);
      return;
    }

    if (key.downArrow) {
      setSelectedIndex((prev) => (prev + 1) % options.length);
      return;
    }

    if (key.return) {
      const chosen = options[clampedIndex];
      if (chosen) {
        onSelect(chosen.optionId);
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
            {`◆ ${permission.title ?? "Approval Required"}`}
          </Text>
        </Box>
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
          [↑/↓] Select · [Enter] Confirm · [Esc] Deny{overflows ? " · [PgUp/PgDn] Scroll" : ""}
        </Text>
      </Box>

      {permission.name ? (
        <Box marginTop={1}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>Tool: </Text>
          <Text bold>{permission.name}</Text>
        </Box>
      ) : null}

      {detailLines.length > 0 ? (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle={DETAIL_RAIL_BORDER}
          borderLeft={true}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderLeftColor={semantic.statusWarning}
          paddingLeft={1}
        >
          {overflows ? (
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
          {overflows ? (
            <Text color={semantic.statusWarning}>
              {clampedScroll < maxScroll
                ? `▼ ${maxScroll - clampedScroll} more lines (PgDn)`
                : "— end —"}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {options.length === 0 ? (
        <Box marginTop={1}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
            No permission options provided.
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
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
