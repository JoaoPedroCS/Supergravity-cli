import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text, useInput } from "ink";
import type { PendingPermission, PermissionOption } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  buildPermissionDetailLines,
  permissionTitle,
  withoutLeadingLabel,
  type PermissionDetailLine,
} from "./permission-details.js";
import { MIN_PERMISSION_DETAIL_ROWS, type PermissionForm } from "./app/use-layout-budget.js";
import { KeyHints, fitKeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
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
  /** Chrome to keep (a short terminal drops some to keep every option visible). */
  form?: PermissionForm;
  /** Start with no option selected, so an Enter meant for the prompt draft approves nothing. */
  hasPromptDraft?: boolean;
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
  form = "full",
  hasPromptDraft = false,
}: PermissionModalProps): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const options = permission.options;
  // Another request joining the queue re-renders this one; only a new request resets the modal.
  const requestKey = permission.requestId ?? permission;
  const [armed, isArmed, setArmed] = useChunkSafeState(!hasPromptDraft);
  useEffect(() => setArmed(!hasPromptDraft), [requestKey, hasPromptDraft]);
  const nav = useWindowedList({
    itemCount: options.length,
    maxVisible: options.length,
    initialIndex: initialPermissionIndex(options),
    listen: false,
    resetKey: requestKey,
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
  const compact = form === "compact";
  const detailLines = useMemo(() => {
    const lines = preparedDetailLines ?? buildPermissionDetailLines(permission, detailWidth, colorMode, cwd, semantic);
    // The first row may be the only one on screen: it must show the command, not its label.
    return compact ? withoutLeadingLabel(lines) : lines;
  }, [preparedDetailLines, permission, detailWidth, colorMode, cwd, semantic, compact]);
  const viewportRows = Math.max(0, maxDetailRows ?? Math.max(3, Math.floor(rows / 2)));
  const overflows = detailLines.length > viewportRows;
  // Reserve two rows for the "above"/"below" indicators when scrolling. Two rows share one
  // indicator, and a single row marks hidden lines on its rail.
  const splitIndicators = viewportRows >= MIN_PERMISSION_DETAIL_ROWS;
  const visibleRows = overflows ? Math.max(1, viewportRows - 2) : detailLines.length;
  const { top: clampedScroll, handleKey: scrollDetails } = useScrollOffset(detailLines.length, visibleRows, {
    resetKey: requestKey,
  });
  // At the top there is nothing above, so its indicator row shows one more detail line.
  const shownRows = overflows && splitIndicators && clampedScroll === 0 ? visibleRows + 1 : visibleRows;
  const linesBelow = detailLines.length - clampedScroll - shownRows;
  const shownAtRef = useRef(performance.now());
  useEffect(() => {
    shownAtRef.current = performance.now();
  }, [requestKey]);

  useInput((input, key) => {
    if (scrollDetails(key)) {
      return;
    }
    if (key.return && performance.now() - shownAtRef.current < PERMISSION_ENTER_GUARD_MS) {
      shownAtRef.current = performance.now();
      return;
    }
    if (!isArmed() && options.length > 0 && !key.escape) {
      if (key.upArrow || key.downArrow) {
        nav.select(key.upArrow ? options.length - 1 : 0);
        setArmed(true);
      }
      return;
    }
    nav.handleKey(input, key);
  });

  const gap = compact ? 0 : 1;
  const above = `▲ ${clampedScroll} lines above (PgUp)`;
  const oneRow = overflows && viewportRows <= 1;
  const rail = !oneRow ? "▎" : clampedScroll === 0 ? "▼" : linesBelow > 0 ? "↕" : "▲";
  const hints: readonly KeyHint[] = [
    { keys: KEYS.enter, action: "confirm" },
    { keys: KEYS.esc, action: "cancel turn" },
    { keys: KEYS.upDown, action: "select" },
    ...(overflows ? [{ keys: KEYS.pgUpDn, action: "scroll" }] : []),
  ];
  const compactHints: readonly KeyHint[] = [
    ...(overflows ? [{ keys: KEYS.pgUpDn, action: "scroll" }] : []),
    { keys: KEYS.enter, action: "confirm" },
    { keys: KEYS.esc, action: "cancel turn" },
    { keys: KEYS.upDown, action: "select" },
  ];
  const titleText = `◆ ${permissionTitle(permission)}`;
  const innerColumns = Math.max(0, columns - 4);
  const compactToolText = permission.name ? `Tool: ${stripTerminalControls(permission.name)}` : null;
  const compactHintBudget = Math.max(
    0,
    innerColumns - cellWidth(titleText) - 2 - (compactToolText ? cellWidth(compactToolText) + 3 : 0),
  );
  const showCompactHints = compact && fitKeyHints(compactHints, compactHintBudget).length > 0;

  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      borderStyle="round"
      borderColor={semantic.statusWarning}
      paddingX={1}
      paddingY={0}
    >
      <Box gap={2}>
        <Box flexShrink={0}>
          <Text bold color={semantic.statusWarning}>
            {titleText}
          </Text>
        </Box>
        {compact ? (
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
            {compactToolText ?? ""}
            {compactToolText && showCompactHints ? " · " : ""}
            {showCompactHints ? <KeyHints hints={compactHints} maxWidth={compactHintBudget} /> : null}
          </Text>
        ) : null}
      </Box>

      {permission.name && form === "full" ? (
        <Box marginTop={1}>
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
            Tool:{" "}
          </Text>
          <Text bold>{stripTerminalControls(permission.name)}</Text>
        </Box>
      ) : null}

      {detailLines.length > 0 && viewportRows > 0 ? (
        <Box
          flexDirection="column"
          marginTop={gap}
          borderStyle={{ ...DETAIL_RAIL_BORDER, left: rail }}
          borderLeft={true}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderLeftColor={semantic.statusWarning}
          paddingLeft={1}
        >
          {overflows && splitIndicators && clampedScroll > 0 ? (
            <Text color={semantic.statusWarning}>{above}</Text>
          ) : null}
          {detailLines.slice(clampedScroll, clampedScroll + shownRows).map((line, index) => (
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
          {overflows && viewportRows > 1 ? (
            <Text color={semantic.statusWarning} wrap="truncate-end">
              {!splitIndicators && clampedScroll > 0 ? `${above} · ` : ""}
              {linesBelow > 0 ? `▼ ${linesBelow} more lines (PgDn)` : "— end —"}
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
            const isSelected = armed && index === nav.selectedIndex;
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
      {compact ? null : <KeyHints hints={hints} maxWidth={innerColumns} />}
    </Box>
  );
}
