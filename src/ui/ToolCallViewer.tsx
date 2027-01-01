import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { isPlainKey, useSafeInput } from "./input-adapter.js";
import type { ViewableSession } from "./tool-call-view.js";
import { Scrollbar } from "./Scrollbar.js";
import { truncateCells } from "./text-layout.js";
import { useTheme, type SemanticPalette } from "./theme.js";
import { oneLine, toolCallHeader, toolCallStatusWord } from "./ToolCallRow.js";
import {
  PAGER_START,
  buildToolCallDocument,
  clampTop,
  endPosition,
  isAtEnd,
  moveRows,
  pageRows,
  resolvePagerDocument,
  resolveViewTarget,
  type PagerPosition,
  type ToolViewTarget,
  type ViewTone,
} from "./tool-call-view.js";
import { PickerFrame, ScrollIndicators } from "./use-windowed-list.js";
import { shortcutHints, type ShortcutId } from "./shortcuts.js";

export interface ToolCallViewerProps {
  session: ViewableSession | null;
  target: ToolViewTarget;
  columns: number;
  maxHeightRows: number;
  workspaceRoot?: string;
  onClose: () => void;
  onNavigate: (target: ToolViewTarget) => void;
  onCopy?: (target: ToolViewTarget) => void;
  onQuote?: (target: ToolViewTarget) => boolean;
}

const CHROME_ROWS = 6;
const CHROME_COLUMNS = 4;

export function toneColor(tone: ViewTone, semantic: SemanticPalette): { color?: string; dim?: boolean } {
  switch (tone) {
    case "add":
      return { color: semantic.diffAdd };
    case "remove":
      return { color: semantic.diffRemove };
    case "context":
    case "faint":
      return { dim: true };
    case "path":
      return { color: semantic.filePath };
    case "command":
      return { color: semantic.command };
    case "error":
      return { color: semantic.statusError };
    default:
      return {};
  }
}

interface PagerState {
  top: PagerPosition;
  follow: boolean;
}

export function ToolCallViewer({
  session,
  target,
  columns,
  maxHeightRows,
  workspaceRoot,
  onClose,
  onNavigate,
  onCopy,
  onQuote,
}: ToolCallViewerProps): React.JSX.Element | null {
  const { semantic } = useTheme();
  const resolved = resolveViewTarget(session, target);
  const toolCall = resolved?.toolCall ?? null;
  const width = Math.max(1, columns - CHROME_COLUMNS);
  const height = Math.max(1, maxHeightRows - CHROME_ROWS);
  const lines = useMemo(
    () => (toolCall ? buildToolCallDocument(toolCall, workspaceRoot) : []),
    [toolCall, workspaceRoot],
  );
  const { doc, contentWidth, showScrollbar } = useMemo(
    () => resolvePagerDocument(lines, width, height),
    [lines, width, height],
  );
  const [state, setState] = useState<PagerState>(() => ({
    top: doc.position(target.initialLine ?? 0, target.initialOffset ?? 0),
    follow: false,
  }));
  const indexRef = useRef(resolved?.index);
  indexRef.current = resolved?.index;

  const gone = resolved === null;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  const top = state.follow ? endPosition(doc, height) : clampTop(doc, state.top, height);

  useSafeInput(
    (input, key, { consume }) => {
      const close = () => {
        consume();
        onClose();
      };
      const isUnmodifiedPress = isPlainKey(key);
      if (isUnmodifiedPress && (key.escape || input === "q")) {
        close();
        return;
      }
      if (!resolved || indexRef.current === undefined) return;
      if (isUnmodifiedPress && /^[\[\]]+$/.test(input)) {
        let index = indexRef.current;
        for (const ch of input) {
          index = Math.max(0, Math.min(resolved.calls.length - 1, index + (ch === "[" ? -1 : 1)));
        }
        if (index !== indexRef.current) {
          const next = resolved.calls[index]!;
          indexRef.current = index;
          setState({ top: PAGER_START, follow: false });
          onNavigate({
            sessionId: target.sessionId,
            entryId: next.entry.id,
            toolCallId: next.toolCall.toolCallId,
          });
        }
        return;
      }
      if (isUnmodifiedPress && input === "c") {
        const active = resolved.calls[indexRef.current];
        if (active && onCopy) {
          onCopy({
            sessionId: target.sessionId,
            entryId: active.entry.id,
            toolCallId: active.toolCall.toolCallId,
          });
        }
        return;
      }
      if (isUnmodifiedPress && input === "a") {
        const active = resolved.calls[indexRef.current];
        if (active && onQuote && !active.toolCall.local && !active.entry.local) {
          const quoted = onQuote({
            sessionId: target.sessionId,
            entryId: active.entry.id,
            toolCallId: active.toolCall.toolCallId,
          });
          if (quoted) {
            close();
          }
        }
        return;
      }
      if (key.home || key.end) {
        setState({ top: PAGER_START, follow: key.end });
        return;
      }
      const h = height;
      const d =
        indexRef.current === resolved.index
          ? doc
          : resolvePagerDocument(
              buildToolCallDocument(resolved.calls[indexRef.current]!.toolCall, workspaceRoot),
              width,
              h,
            ).doc;
      setState((prev) => {
        const from = prev.follow ? endPosition(d, h) : clampTop(d, prev.top, h);
        const page = Math.max(1, h - 1);
        const step = key.pageUp ? -page : key.pageDown ? page : key.upArrow ? -1 : key.downArrow ? 1 : 0;
        if (step === 0) return prev;
        const next = clampTop(d, moveRows(d, from, step), h);
        return { top: next, follow: step > 0 && isAtEnd(d, next, h) };
      });
    },
    {
      onPaste: "ignore",
      allowRepeat: true,
      singleShot: { instanceKey: target.sessionId },
    },
  );

  if (!toolCall || !resolved) return null;
  const header = toolCallHeader(toolCall, workspaceRoot);
  const status = toolCallStatusWord(toolCall);
  const title = [header.label, header.pathLabel].filter(Boolean).join(" ");
  const subtitle = [`call ${resolved.index + 1}/${resolved.calls.length}`, status ?? toolCall.status].join(" · ");
  const rows = pageRows(doc, top, height);
  const rowsAbove = top.line + (top.offset > 0 ? 1 : 0);
  const last = rows.at(-1);
  const below = last === undefined ? 0 : isAtEnd(doc, top, height) ? 0 : Math.max(1, doc.lineCount - 1 - last.line);
  const isLocal = Boolean(toolCall.local || resolved.calls[resolved.index]?.entry.local);
  const hintIds: ShortcutId[] = ["viewScroll", "viewCalls"];
  if (onCopy) hintIds.push("viewCopy");
  if (onQuote && !isLocal) hintIds.push("viewQuote");
  hintIds.push("viewClose");
  return (
    <PickerFrame
      title={truncateCells(title || oneLine(toolCall.name), Math.max(1, width))}
      subtitle={subtitle}
      hint={shortcutHints(...hintIds)}
      columns={columns}
    >
      <Box flexDirection="row">
        <Box flexDirection="column" width={contentWidth} flexShrink={0}>
          {rows.map((row, i) => {
            const line = lines[row.line]!;
            const tone = toneColor(line.tone, semantic);
            return (
              <Text key={i} wrap="truncate-end" color={tone.color} dimColor={tone.dim} bold={line.bold}>
                {row.text.length > 0 ? row.text : " "}
              </Text>
            );
          })}
        </Box>
        {showScrollbar ? (
          <Scrollbar total={doc.totalRows} viewport={height} offset={doc.rowIndex(top)} trackHeight={rows.length} />
        ) : null}
      </Box>
      <ScrollIndicators above={rowsAbove} below={below} />
    </PickerFrame>
  );
}
