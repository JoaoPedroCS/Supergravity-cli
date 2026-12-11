import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text, useInput } from "ink";
import type { PendingPermission, PermissionOption } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  buildPermissionDetailLines,
  permissionTitle,
  type PermissionDetailLine,
} from "./permission-details.js";
import { MIN_PERMISSION_DETAIL_ROWS } from "./app/use-layout-budget.js";
import { useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useScrollOffset, useWindowedList } from "./use-windowed-list.js";

export interface PermissionModalProps {
  permission: PendingPermission;
  /** Receives the request that was on screen, so a stale answer can be told apart. */
  onSelect: (optionId: string, shown: PendingPermission) => void;
  onCancel: () => void;
  detailLines?: readonly PermissionDetailLine[];
  /** Rows available for the scrollable detail area (defaults to half the terminal). */
  maxDetailRows?: number;
  /** Session cwd; paths under it render relative when the modal builds its own detail lines. */
  cwd?: string;
  columns?: number;
  rows?: number;
  /** Show the "Tool:" row (a short terminal drops it to keep every option visible). */
  showToolName?: boolean;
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
 * Enter confirms only after this long with no Enter since the request appeared, so
 * type-ahead or a held key never approves it.
 */
export const PERMISSION_ENTER_GUARD_MS = 250;

/** Focus a one-time allow, else a rejection, else any non-remembered option; never "always allow". */
function initialPermissionIndex(options: readonly PermissionOption[]): number {
  const preferences: Array<(kind: string) => boolean> = [
    (kind) => kind === "allow_once",
    (kind) => kind.startsWith("reject"),
    (kind) => !kind.endsWith("_always"),
  ];
  for (const prefers of preferences) {
    const index = options.findIndex((option) => prefers(option.kind));
    if (index >= 0) {
      return index;
    }
  }
  return 0;
}

/**
 * Render a dynamic permission prompt modal using the options provided by `agy`.
 */
export function PermissionModal({
  permission,
  onSelect,
  onCancel,
  detailLines: preparedDetailLines,
  maxDetailRows,
  cwd,
  columns: overrideColumns,
  rows: overrideRows,
  showToolName = true,
}: PermissionModalProps): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const options = permission.options;
  const nav = useWindowedList({
    itemCount: options.length,
    maxVisible: options.length,
    initialIndex: initialPermissionIndex(options),
    listen: false,
    resetKey: permission,
    onSelect: (index) => {
      const chosen = options[index];
      if (chosen) {
        onSelect(chosen.optionId, permission);
      }
    },
    onCancel,
  });

  const { columns, rows } = useTerminalSize(overrideColumns, overrideRows);
  const detailWidth = Math.max(10, columns - MODAL_HORIZONTAL_CHROME);
  const detailLines = useMemo(
    () =>
      preparedDetailLines ??
      buildPermissionDetailLines(permission, detailWidth, colorMode, cwd),
    [preparedDetailLines, permission, detailWidth, colorMode, cwd],
  );
  const viewportRows = Math.max(0, maxDetailRows ?? Math.max(3, Math.floor(rows / 2)));
  const overflows = detailLines.length > viewportRows;
  // Too few rows to scroll: one row says how much is hidden.
  const collapsed = overflows && viewportRows < MIN_PERMISSION_DETAIL_ROWS;
  // Reserve two rows for the "above"/"below" indicators when scrolling.
  const visibleRows = overflows ? Math.max(1, viewportRows - 2) : detailLines.length;
  const { top: clampedScroll, handleKey: scrollDetails } = useScrollOffset(
    detailLines.length,
    visibleRows,
    { resetKey: permission },
  );
  // At the top there is nothing above, so its indicator row shows one more detail line.
  const shownRows = overflows && clampedScroll === 0 ? visibleRows + 1 : visibleRows;
  const linesBelow = detailLines.length - clampedScroll - shownRows;
  const shownAtRef = useRef(performance.now());
  useEffect(() => {
    shownAtRef.current = performance.now();
  }, [permission]);

  useInput((input, key) => {
    if (scrollDetails(key)) {
      return;
    }
    if (key.return && performance.now() - shownAtRef.current < PERMISSION_ENTER_GUARD_MS) {
      shownAtRef.current = performance.now();
      return;
    }
    nav.handleKey(input, key);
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
      <Text bold color={semantic.statusWarning}>
        {`◆ ${permissionTitle(permission)}`}
      </Text>

      {permission.name && showToolName ? (
        <Box marginTop={1}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>Tool: </Text>
          <Text bold>{stripTerminalControls(permission.name)}</Text>
        </Box>
      ) : null}

      {detailLines.length > 0 && viewportRows > 0 ? (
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
          {collapsed ? (
            <Text color={semantic.statusWarning}>{`▼ ${detailLines.length} more lines`}</Text>
          ) : null}
          {!collapsed && overflows && clampedScroll > 0 ? (
            <Text color={semantic.statusWarning}>{`▲ ${clampedScroll} lines above (PgUp)`}</Text>
          ) : null}
          {(collapsed ? [] : detailLines.slice(clampedScroll, clampedScroll + shownRows))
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
          {!collapsed && overflows ? (
            <Text color={semantic.statusWarning}>
              {linesBelow > 0 ? `▼ ${linesBelow} more lines (PgDn)` : "— end —"}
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
            const isSelected = index === nav.selectedIndex;
            const isReject = opt.kind.startsWith("reject");
            return (
              <Box key={opt.optionId} flexDirection="row" gap={1}>
                <Text
                  color={isReject ? semantic.statusError : isSelected ? semantic.statusWarning : undefined}
                  bold={isSelected}
                >
                  {isSelected ? "❯" : " "} {stripTerminalControls(opt.name)}
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
      <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
        {`Enter confirm · Esc cancel turn · ↑/↓ select${overflows && !collapsed ? " · PgUp/PgDn scroll" : ""}`}
      </Text>
    </Box>
  );
}
