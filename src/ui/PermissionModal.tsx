import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text } from "ink";
import type { PendingPermission, PermissionOption } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { useSafeInput } from "./input-adapter.js";
import {
  buildPermissionDetailLines,
  permissionTitle,
  withoutLeadingLabel,
  type PermissionDetailLine,
} from "./permission-details.js";
import { MIN_PERMISSION_DETAIL_ROWS, permissionOptionLines, type PermissionForm } from "./app/use-layout-budget.js";
import { KeyHints, fitKeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { useScrollOffset, useWindowedList } from "./use-windowed-list.js";
import { parseHotkeyDigit } from "./windowed-list.js";

export interface PermissionModalProps {
  permission: PendingPermission;
  onSelect: (optionId: string, shown: PendingPermission) => void;
  onCancel: (shown: PendingPermission) => void;
  detailLines?: readonly PermissionDetailLine[];
  maxDetailRows?: number;
  cwd?: string;
  columns?: number;
  rows?: number;
  form?: PermissionForm;
  hasPromptDraft?: boolean;
}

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

export const PERMISSION_ENTER_GUARD_MS = 250;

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
  const requestKey = permission.requestId ?? permission;
  const [armed, isArmed, setArmed] = useChunkSafeState(!hasPromptDraft);
  const shownAtRef = useRef(performance.now());
  const lastRequestKeyRef = useRef<unknown>(undefined);
  useEffect(() => {
    if (lastRequestKeyRef.current !== requestKey) {
      lastRequestKeyRef.current = requestKey;
      shownAtRef.current = performance.now();
    }
    setArmed(!hasPromptDraft);
  }, [requestKey, hasPromptDraft, setArmed]);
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
    onCancel: () => onCancel(permission),
  });

  const { columns, rows } = useTerminalSize(overrideColumns, overrideRows);
  const detailWidth = Math.max(10, columns - MODAL_HORIZONTAL_CHROME);
  const compact = form === "compact";
  const detailLines = useMemo(() => {
    const lines = preparedDetailLines ?? buildPermissionDetailLines(permission, detailWidth, colorMode, cwd, semantic);
    return compact ? withoutLeadingLabel(lines) : lines;
  }, [preparedDetailLines, permission, detailWidth, colorMode, cwd, semantic, compact]);
  const viewportRows = Math.max(0, maxDetailRows ?? Math.max(3, Math.floor(rows / 2)));
  const overflows = detailLines.length > viewportRows;
  const splitIndicators = viewportRows >= MIN_PERMISSION_DETAIL_ROWS;
  const visibleRows = overflows ? Math.max(1, viewportRows - 2) : detailLines.length;
  const { top: clampedScroll, handleKey: scrollDetails } = useScrollOffset(detailLines.length, visibleRows, {
    resetKey: requestKey,
  });
  const shownRows = overflows && splitIndicators && clampedScroll === 0 ? visibleRows + 1 : visibleRows;
  const linesBelow = detailLines.length - clampedScroll - shownRows;

  useSafeInput(
    (input, key) => {
      if (scrollDetails(key)) {
        return;
      }
      const digitOffset = parseHotkeyDigit(input, key);
      if ((key.return || digitOffset !== null) && performance.now() - shownAtRef.current < PERMISSION_ENTER_GUARD_MS) {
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
      if (digitOffset !== null) {
        const targetIndex = nav.currentWindowStart() + digitOffset;
        const chosen = options[targetIndex];
        if (chosen) {
          nav.select(targetIndex);
          onSelect(chosen.optionId, permission);
        }
        return;
      }
      nav.handleKey(input, key);
    },
    { onPaste: "ignore", allowRepeat: true },
  );

  const gap = compact ? 0 : 1;
  const above = `▲ ${clampedScroll} lines above (PgUp)`;
  const oneRow = overflows && viewportRows <= 1;
  const rail = !oneRow ? "▎" : clampedScroll === 0 ? "▼" : linesBelow > 0 ? "↕" : "▲";
  const digitHint: KeyHint[] = options.length > 0 ? [{ keys: KEYS.digits, action: "pick" }] : [];
  const hints: readonly KeyHint[] = [
    { keys: KEYS.enter, action: "confirm" },
    { keys: KEYS.esc, action: "cancel turn" },
    { keys: KEYS.upDown, action: "select" },
    ...digitHint,
    ...(overflows ? [{ keys: KEYS.pgUpDn, action: "scroll" }] : []),
  ];
  const compactHints: readonly KeyHint[] = [
    ...(overflows ? [{ keys: KEYS.pgUpDn, action: "scroll" }] : []),
    { keys: KEYS.enter, action: "confirm" },
    { keys: KEYS.esc, action: "cancel turn" },
    { keys: KEYS.upDown, action: "select" },
    ...digitHint,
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
            const lines = permissionOptionLines(opt.name, index, columns);
            return (
              <Box key={opt.optionId} flexDirection="row" gap={1}>
                <Text
                  color={isReject ? semantic.statusError : isSelected ? semantic.statusWarning : undefined}
                  bold={isSelected}
                >
                  {isSelected ? "❯" : " "} {lines.join("\n  ")}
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
