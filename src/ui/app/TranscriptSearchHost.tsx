import React from "react";
import { Text, useInput } from "ink";
import { keyHints } from "../shortcuts.js";
import { truncateMiddleCells } from "../text-layout.js";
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
  const { search, handleKey, position, count, wrapped, match } = controller;
  useInput(handleKey, { isActive: active });
  if (!search || !active) return null;
  const summary = position + "/" + count + " · " + search.scope + (wrapped ? " · wrapped" : "");
  const query = truncateMiddleCells(search.query, Math.max(1, columns - summary.length - 10));
  return (
    <Text wrap="truncate">
      <Text bold>Find: </Text>
      {query} {summary}
      <Text dimColor>
        {" "}
        · {match?.toolCallId ? keyHints("findView") + " · " : ""}
        {keyHints("findMove", "findScope", "findBack")}
      </Text>
    </Text>
  );
}
