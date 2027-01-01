import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useStdin } from "ink";
import { useShowHints } from "./hint-preference.js";
import type { QueuedPrompt } from "./app/use-prompt-queue.js";
import { KeyHints, fitKeyHints } from "./KeyHints.js";
import { createBracketedPasteStripper, isCtrlEnterSequence, isEnterReleaseSequence } from "./prompt-keys.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { shortcutHints } from "./shortcuts.js";

const MAX_VISIBLE_QUEUED = 3;
export const MIN_FOCUSED_QUEUE_ROWS = 2;

export function queuedPromptRows(count: number, options?: { focused?: boolean }): number {
  if (count <= 0) return 0;
  const focused = typeof options === "object" && options !== null && options.focused === true;
  return 1 + Math.min(count, MAX_VISIBLE_QUEUED) + (count > MAX_VISIBLE_QUEUED ? 1 : 0) + (focused ? 1 : 0);
}

function firstLine(prompt: QueuedPrompt): string {
  const text = prompt.attachments?.displayText ?? prompt.text;
  const lines = text.split("\n");
  const head = lines[0] ?? "";
  return lines.length > 1 ? `${head} …` : head;
}

function findTrackedIndex(items: readonly QueuedPrompt[], trackedItem: QueuedPrompt | null): number {
  if (trackedItem === null || items.length === 0) return -1;
  const byRef = items.indexOf(trackedItem);
  if (byRef !== -1) return byRef;
  if (trackedItem.id !== undefined) {
    return items.findIndex((item) => item.id === trackedItem.id);
  }
  return -1;
}

function resolveSelectedIndex(
  items: readonly QueuedPrompt[],
  trackedItem: QueuedPrompt | null,
  fallbackIndex: number,
): number {
  if (items.length === 0) return 0;
  const tracked = findTrackedIndex(items, trackedItem);
  if (tracked !== -1) return tracked;
  return Math.max(0, Math.min(fallbackIndex, items.length - 1));
}

export interface QueuedPromptsProps {
  prompts: readonly QueuedPrompt[];
  paused: boolean;
  maxRows: number;
  focused?: boolean;
  readCanHandleInput?: () => boolean;
  readLiveQueue?: () => readonly QueuedPrompt[];
  onKeyConsumed?: () => void;
  onEdit?: (index: number, item: QueuedPrompt) => void;
  onRemove?: (index: number, item: QueuedPrompt) => void;
  onMove?: (from: number, to: number, item: QueuedPrompt) => void;
  onTogglePause?: () => void;
  onForceSend?: (index: number, item: QueuedPrompt) => void;
  onClear?: () => void;
  onBlur?: () => void;
}

export const QueuedPrompts = React.memo(function QueuedPrompts({
  prompts,
  paused,
  maxRows,
  focused = false,
  readCanHandleInput,
  readLiveQueue,
  onKeyConsumed,
  onEdit,
  onRemove,
  onMove,
  onTogglePause,
  onForceSend,
  onClear,
  onBlur,
}: QueuedPromptsProps): React.JSX.Element | null {
  const { accent, semantic } = useTheme();
  const { columns } = useTerminalSize();
  const { stdin } = useStdin();
  const routineHints = useShowHints();

  const [selectedIndex, setSelectedIndex] = useState(() => Math.max(0, prompts.length - 1));
  const selectedIndexRef = useRef(selectedIndex);
  const selectedItemRef = useRef<QueuedPrompt | null>(prompts.at(-1) ?? null);
  const wasFocusedRef = useRef(false);
  const windowStartRef = useRef(0);

  const readLiveQueueRef = useRef(readLiveQueue);
  readLiveQueueRef.current = readLiveQueue;
  const readCanHandleRef = useRef(readCanHandleInput);
  readCanHandleRef.current = readCanHandleInput;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const maxRowsRef = useRef(maxRows);
  maxRowsRef.current = maxRows;
  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;

  const syncSelection = (live: readonly QueuedPrompt[]): { index: number; item: QueuedPrompt; matched: boolean } => {
    if (!wasFocusedRef.current) {
      wasFocusedRef.current = true;
      const newest = Math.max(0, live.length - 1);
      const item = live[newest]!;
      selectedIndexRef.current = newest;
      selectedItemRef.current = item;
      return { index: newest, item, matched: true };
    }
    const tracked = findTrackedIndex(live, selectedItemRef.current);
    if (tracked !== -1) {
      const item = live[tracked]!;
      selectedIndexRef.current = tracked;
      selectedItemRef.current = item;
      return { index: tracked, item, matched: true };
    }
    const fallback = Math.max(0, Math.min(selectedIndexRef.current, live.length - 1));
    const item = live[fallback]!;
    selectedIndexRef.current = fallback;
    selectedItemRef.current = item;
    setSelectedIndex(fallback);
    return { index: fallback, item, matched: false };
  };

  useLayoutEffect(() => {
    if (focused && !wasFocusedRef.current) {
      const live = readLiveQueueRef.current ? readLiveQueueRef.current() : prompts;
      const newest = Math.max(0, live.length - 1);
      selectedIndexRef.current = newest;
      selectedItemRef.current = live[newest] ?? null;
      setSelectedIndex(newest);
      wasFocusedRef.current = true;
    } else if (focused) {
      const resolved = resolveSelectedIndex(prompts, selectedItemRef.current, selectedIndexRef.current);
      selectedIndexRef.current = resolved;
      selectedItemRef.current = prompts[resolved] ?? null;
      if (resolved !== selectedIndex) {
        setSelectedIndex(resolved);
      }
    } else {
      wasFocusedRef.current = false;
    }
  }, [focused, prompts, selectedIndex]);

  const forceSendSelectedRef = useRef<() => void>(() => {});
  forceSendSelectedRef.current = () => {
    const live = readLiveQueueRef.current ? readLiveQueueRef.current() : promptsRef.current;
    if (live.length === 0) {
      wasFocusedRef.current = false;
      onBlur?.();
      return;
    }
    const { index: idx, item, matched } = syncSelection(live);
    if (!matched) {
      onKeyConsumed?.();
      return;
    }
    wasFocusedRef.current = false;
    onKeyConsumed?.();
    onForceSend?.(idx, item);
  };

  useEffect(() => {
    if (!stdin) return undefined;
    const stripPaste = createBracketedPasteStripper();
    const onData = (raw: Buffer | string) => {
      const chunk = stripPaste(typeof raw === "string" ? raw : raw.toString("utf8"));
      if (chunk.length === 0) {
        return;
      }
      if (maxRowsRef.current < MIN_FOCUSED_QUEUE_ROWS) {
        return;
      }
      if (readCanHandleRef.current ? !readCanHandleRef.current() : !focusedRef.current) {
        return;
      }
      if (chunk.includes("\u001b[27;5;13~")) {
        forceSendSelectedRef.current();
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [stdin]);

  usePaste(() => {}, { isActive: focused && maxRows >= MIN_FOCUSED_QUEUE_ROWS });

  useInput(
    (input, key) => {
      if (maxRowsRef.current < MIN_FOCUSED_QUEUE_ROWS) {
        return;
      }
      if (readCanHandleRef.current ? !readCanHandleRef.current() : !focused) {
        return;
      }
      if (key.eventType === "release" || isEnterReleaseSequence(input)) {
        return;
      }
      const live = readLiveQueueRef.current ? readLiveQueueRef.current() : promptsRef.current;
      if (live.length === 0) {
        wasFocusedRef.current = false;
        onKeyConsumed?.();
        onBlur?.();
        return;
      }
      const { index: currentIdx, item: currentItem, matched } = syncSelection(live);

      if (key.escape) {
        wasFocusedRef.current = false;
        onKeyConsumed?.();
        onBlur?.();
        return;
      }

      if ((key.return && key.ctrl && !key.shift && !key.meta) || isCtrlEnterSequence(input)) {
        onKeyConsumed?.();
        if (!matched) return;
        wasFocusedRef.current = false;
        onForceSend?.(currentIdx, currentItem);
        return;
      }

      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        const target = Math.max(0, Math.min(live.length - 1, currentIdx + delta));
        onKeyConsumed?.();
        if (key.shift) {
          if (matched && target !== currentIdx) {
            selectedIndexRef.current = target;
            selectedItemRef.current = currentItem;
            setSelectedIndex(target);
            onMove?.(currentIdx, target, currentItem);
          }
        } else {
          selectedIndexRef.current = target;
          selectedItemRef.current = live[target] ?? null;
          setSelectedIndex(target);
        }
        return;
      }

      if (
        (key.return && !key.ctrl && !key.shift && !key.meta) ||
        (!key.ctrl && !key.meta && !key.shift && input === "e")
      ) {
        onKeyConsumed?.();
        if (!matched) return;
        wasFocusedRef.current = false;
        onEdit?.(currentIdx, currentItem);
        return;
      }

      if ((!key.ctrl && !key.meta && !key.shift && input === "d") || key.delete) {
        onKeyConsumed?.();
        if (!matched) return;
        const nextIndex = Math.max(0, Math.min(currentIdx, live.length - 2));
        selectedIndexRef.current = nextIndex;
        selectedItemRef.current = live[currentIdx + 1] ?? live[currentIdx - 1] ?? null;
        setSelectedIndex(nextIndex);
        onRemove?.(currentIdx, currentItem);
        return;
      }

      if (!key.ctrl && !key.meta && !key.shift && input === "p") {
        onKeyConsumed?.();
        onTogglePause?.();
        return;
      }

      if (!key.ctrl && !key.meta && !key.shift && input === "c") {
        wasFocusedRef.current = false;
        onKeyConsumed?.();
        onClear?.();
        return;
      }
    },
    { isActive: readCanHandleInput !== undefined || focused },
  );

  if (prompts.length === 0 || maxRows < 1) return null;

  const activeSelected = focused ? resolveSelectedIndex(prompts, selectedItemRef.current, selectedIndex) : 0;
  const head = paused ? `⏸ ${prompts.length} queued · paused` : `⏳ ${prompts.length} queued`;
  const unfocusedHints = !routineHints
    ? paused
      ? []
      : shortcutHints("cancelTurn")
    : paused
      ? shortcutHints("resumeQueue", "recallQueued")
      : shortcutHints("recallQueued", "forceSend", "cancelTurn");
  const focusedHints = shortcutHints(
    "queueNavigate",
    "queueEdit",
    "queueDelete",
    "queueReorder",
    "queuePause",
    "queueForceSend",
    "queueClear",
    "queueExit",
  );
  const hintBudget = Math.max(0, columns - 2 - cellWidth(head) - 3);
  const showUnfocusedHints = !focused && fitKeyHints(unfocusedHints, hintBudget).length > 0;
  const showFocusedHintRow = focused && maxRows >= 3;
  const reservedRows = 1 + (showFocusedHintRow ? 1 : 0);
  const rowsForItemsAndOverflow = Math.max(0, maxRows - reservedRows);
  const needsOverflow = prompts.length > MAX_VISIBLE_QUEUED && rowsForItemsAndOverflow > MAX_VISIBLE_QUEUED;
  const visible = Math.min(
    prompts.length,
    MAX_VISIBLE_QUEUED,
    Math.max(0, rowsForItemsAndOverflow - (needsOverflow ? 1 : 0)),
  );
  const windowStart = focused
    ? adjustScrollWindow(windowStartRef.current, activeSelected, prompts.length, Math.max(1, visible))
    : 0;
  windowStartRef.current = windowStart;
  const visibleSlice = prompts.slice(windowStart, windowStart + visible);
  const above = windowStart;
  const below = Math.max(0, prompts.length - (windowStart + visible));
  const showOverflow = (above > 0 || below > 0) && rowsForItemsAndOverflow > visible;

  const overflowText = focused
    ? [above > 0 ? `↑ ${above} more` : "", below > 0 ? `↓ ${below} more` : ""].filter(Boolean).join(" · ")
    : `+${prompts.length - visible} more`;

  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text wrap="truncate-end">
        <Text
          color={focused ? accent : paused ? semantic.statusWarning : undefined}
          bold={focused}
          dimColor={!focused && !paused}
        >
          {head}
        </Text>
        {showUnfocusedHints ? (
          <>
            <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
              {" · "}
            </Text>
            <KeyHints hints={unfocusedHints} maxWidth={hintBudget} />
          </>
        ) : null}
      </Text>
      {visibleSlice.map((prompt, offset) => {
        const index = windowStart + offset;
        const isSelected = focused && index === activeSelected;
        return (
          <Text
            key={prompt.id ?? index}
            color={isSelected ? accent : undefined}
            bold={isSelected}
            dimColor={!isSelected}
            wrap="truncate-end"
          >
            {isSelected ? `▎ › ${firstLine(prompt)}` : `  › ${firstLine(prompt)}`}
          </Text>
        );
      })}
      {showOverflow ? <Text dimColor wrap="truncate-end">{`  ${overflowText}`}</Text> : null}
      {showFocusedHintRow ? (
        <Box flexShrink={0}>
          <KeyHints hints={focusedHints} maxWidth={Math.max(0, columns - 2)} />
        </Box>
      ) : null}
    </Box>
  );
});
