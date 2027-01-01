import { Text } from "ink";
import React, { useEffect } from "react";
import { useSafeInput } from "../input-adapter.js";
import { useShowHints } from "../hint-preference.js";
import { fitKeyHints, KeyHints } from "../KeyHints.js";
import { shortcutHints } from "../shortcuts.js";
import { cellWidth, truncateMiddleCells } from "../text-layout.js";
import type { useTranscriptSearch } from "./use-transcript-search.js";

export function TranscriptSearchHost({
  controller,
  active,
  columns,
}: {
  controller: ReturnType<typeof useTranscriptSearch>;
  active: boolean;
  columns: number;
}): React.JSX.Element | null {
  const { search, handleKey, clearConsumedKey, position, count, wrapped, match } = controller;
  useSafeInput(handleKey, { isActive: active, onPaste: "ignore", allowRepeat: true });
  useEffect(() => {
    if (!active || !search) {
      clearConsumedKey();
    }
    return () => {
      clearConsumedKey();
    };
  }, [active, search, clearConsumedKey]);
  const routineHints = useShowHints();
  if (!search || !active) return null;
  const summary = position + "/" + count + " · " + search.scope + (wrapped ? " · wrapped" : "");
  const query = truncateMiddleCells(search.query, Math.max(1, columns - summary.length - 10));
  const hints = match?.toolCallId
    ? shortcutHints("findView", "findMove", "findScope", "findBack")
    : shortcutHints("findMove", "findScope", "findBack");
  const prefixWidth = cellWidth(`Find: ${query} ${summary}`);
  const hintBudget = Math.max(0, columns - prefixWidth - 3);
  const showHints = routineHints && fitKeyHints(hints, hintBudget).length > 0;
  return (
    <Text wrap="truncate">
      <Text bold>Find: </Text>
      {query} {summary}
      {showHints ? (
        <>
          <Text dimColor>{" · "}</Text>
          <KeyHints hints={hints} maxWidth={hintBudget} />
        </>
      ) : null}
    </Text>
  );
}
