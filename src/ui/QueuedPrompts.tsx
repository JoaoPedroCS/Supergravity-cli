import { useShowHints } from "./hint-preference.js";
import React from "react";
import { Box, Text } from "ink";
import type { QueuedPrompt } from "./app/use-prompt-queue.js";
import { KeyHints, fitKeyHints } from "./KeyHints.js";
import { useTheme } from "./theme.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { shortcutHints } from "./shortcuts.js";

const MAX_VISIBLE_QUEUED = 3;

/** Rows the queued-prompt list wants: one title row plus up to three prompts and an overflow row. */
export function queuedPromptRows(count: number): number {
  if (count <= 0) return 0;
  return 1 + Math.min(count, MAX_VISIBLE_QUEUED) + (count > MAX_VISIBLE_QUEUED ? 1 : 0);
}

function firstLine(prompt: QueuedPrompt): string {
  const text = prompt.attachments?.displayText ?? prompt.text;
  const lines = text.split("\n");
  const head = lines[0] ?? "";
  return lines.length > 1 ? `${head} …` : head;
}

/** Prompts waiting for the active session's turn to end, pinned above the prompt. */
export const QueuedPrompts = React.memo(function QueuedPrompts({
  prompts,
  paused,
  maxRows,
}: {
  prompts: readonly QueuedPrompt[];
  paused: boolean;
  maxRows: number;
}): React.JSX.Element | null {
  const { semantic } = useTheme();
  const { columns } = useTerminalSize();
  const routineHints = useShowHints();
  if (prompts.length === 0 || maxRows < 1) return null;
  const head = paused ? `⏸ ${prompts.length} queued · paused` : `⏳ ${prompts.length} queued`;
  const hints = !routineHints
    ? paused
      ? []
      : shortcutHints("cancelTurn")
    : paused
      ? shortcutHints("resumeQueue", "recallQueued")
      : shortcutHints("recallQueued", "forceSend", "cancelTurn");
  const hintBudget = Math.max(0, columns - 2 - cellWidth(head) - 3);
  const showHints = fitKeyHints(hints, hintBudget).length > 0;
  const visible = Math.min(prompts.length, MAX_VISIBLE_QUEUED, maxRows - 1);
  const hidden = prompts.length - visible;
  const showOverflow = hidden > 0 && maxRows - 1 > visible;
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text wrap="truncate-end">
        <Text color={paused ? semantic.statusWarning : undefined} dimColor={!paused}>
          {head}
        </Text>
        {showHints ? (
          <>
            <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
              {" · "}
            </Text>
            <KeyHints hints={hints} maxWidth={hintBudget} />
          </>
        ) : null}
      </Text>
      {prompts.slice(0, visible).map((prompt, index) => (
        <Text key={index} dimColor wrap="truncate-end">
          {`  › ${firstLine(prompt)}`}
        </Text>
      ))}
      {showOverflow ? <Text dimColor wrap="truncate-end">{`  +${hidden} more`}</Text> : null}
    </Box>
  );
});
