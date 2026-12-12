import React, { useEffect, useMemo, useRef, useState } from "react";
import { Text, useInput } from "ink";
import type { SessionState } from "../types/acp.js";
import { truncateCells } from "./text-layout.js";
import { useTheme, type SemanticPalette } from "./theme.js";
import { oneLine, toolCallHeader, toolCallStatusWord } from "./ToolCallRow.js";
import {
  PAGER_START,
  WrappedDocument,
  buildToolCallDocument,
  clampTop,
  endPosition,
  isAtEnd,
  moveRows,
  pageRows,
  resolveViewTarget,
  type PagerPosition,
  type ToolViewTarget,
  type ViewTone,
} from "./tool-call-view.js";
import { PickerFrame, ScrollIndicators } from "./use-windowed-list.js";
import { keyHints } from "./shortcuts.js";

export interface ToolCallViewerProps {
  /** The active session; the target is resolved against it on every render. */
  session: SessionState | null;
  target: ToolViewTarget;
  columns: number;
  maxHeightRows: number;
  workspaceRoot?: string;
  onClose: () => void;
  /** `[` / `]`: show another call. */
  onNavigate: (target: ToolViewTarget) => void;
}

/** Border, title, subtitle, spacer and the scroll line. */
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
  /** After End or reaching the bottom: stay on the last row as content grows. */
  follow: boolean;
}

/** Full content of one tool call, in the prompt slot: command, every diff, all output. */
export function ToolCallViewer({
  session,
  target,
  columns,
  maxHeightRows,
  workspaceRoot,
  onClose,
  onNavigate,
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
  const doc = useMemo(() => new WrappedDocument(lines, width), [lines, width]);
  const [state, setState] = useState<PagerState>(() => ({
    top: doc.position(target.initialLine ?? 0, target.initialOffset ?? 0),
    follow: false,
  }));
  // A second key in the same input chunk acts on the newly selected call.
  const indexRef = useRef(resolved?.index);
  indexRef.current = resolved?.index;

  // The call went away (reload, a closed session, another session became active).
  const gone = resolved === null;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  const top = state.follow ? endPosition(doc, height) : clampTop(doc, state.top, height);

  useInput((input, key) => {
    if (key.escape || input === "q") {
      onClose();
      return;
    }
    if (!resolved || indexRef.current === undefined) return;
    if (/^[\[\]]+$/.test(input)) {
      let index = indexRef.current;
      for (const key of input) {
        index = Math.max(0, Math.min(resolved.calls.length - 1, index + (key === "[" ? -1 : 1)));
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
    if (key.home || key.end) {
      setState({ top: PAGER_START, follow: key.end });
      return;
    }
    const h = height;
    const d = indexRef.current === resolved.index
      ? doc
      : new WrappedDocument(buildToolCallDocument(resolved.calls[indexRef.current]!.toolCall, workspaceRoot), width);
    setState((prev) => {
      const from = prev.follow ? endPosition(d, h) : clampTop(d, prev.top, h);
      const page = Math.max(1, h - 1);
      const step = key.pageUp ? -page : key.pageDown ? page : key.upArrow ? -1 : key.downArrow ? 1 : 0;
      if (step === 0) return prev;
      const next = clampTop(d, moveRows(d, from, step), h);
      return { top: next, follow: step > 0 && isAtEnd(d, next, h) };
    });
  });

  if (!toolCall || !resolved) return null;
  const header = toolCallHeader(toolCall, workspaceRoot);
  const status = toolCallStatusWord(toolCall);
  const title = [header.label, header.pathLabel].filter(Boolean).join(" ");
  const subtitle = [
    `call ${resolved.index + 1}/${resolved.calls.length}`,
    status ?? toolCall.status,
  ].join(" · ");
  const rows = pageRows(doc, top, height);
  // Count logical lines on both sides. End must not wrap the entire document.
  const rowsAbove = top.line + (top.offset > 0 ? 1 : 0);
  const last = rows.at(-1);
  const below =
    last === undefined
      ? 0
      : isAtEnd(doc, top, height)
        ? 0
        : Math.max(1, doc.lineCount - 1 - last.line);
  return (
    <PickerFrame
      title={truncateCells(title || oneLine(toolCall.name), Math.max(1, width))}
      subtitle={subtitle}
      hint={keyHints("viewScroll", "viewCalls", "viewClose")}
    >
      {rows.map((row, i) => {
        const line = lines[row.line]!;
        const tone = toneColor(line.tone, semantic);
        return (
          <Text key={i} wrap="truncate-end" color={tone.color} dimColor={tone.dim} bold={line.bold}>
            {row.text.length > 0 ? row.text : " "}
          </Text>
        );
      })}
      <ScrollIndicators above={rowsAbove} below={below} />
    </PickerFrame>
  );
}
