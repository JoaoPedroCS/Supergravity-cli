import React from "react";
import { Box, Text } from "ink";
import type { QueuedPrompt } from "./app/use-prompt-queue.js";
import { useTheme } from "./theme.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { keyHints } from "./shortcuts.js";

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

/** The queue's title: as many of its hints as fit in `width` cells, dropped from the end. */
function queueTitle(count: number, paused: boolean, width: number): string {
  const [head, ...hints]: [string, ...string[]] = paused
    ? [`⏸ ${count} queued · paused`, keyHints("resumeQueue"), keyHints("recallQueued")]
    : [`⏳ ${count} queued`, keyHints("recallQueued"), keyHints("forceSend"), keyHints("cancelTurn")];
  let title = head;
  for (const hint of hints) {
    const longer = `${title} · ${hint}`;
    if (cellWidth(longer) > width) {
      break;
    }
    title = longer;
  }
  return title;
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
  if (prompts.length === 0 || maxRows < 1) return null;
  const title = queueTitle(prompts.length, paused, columns - 2 /* paddingX={1} */);
  const visible = Math.min(prompts.length, MAX_VISIBLE_QUEUED, maxRows - 1);
  const hidden = prompts.length - visible;
  const showOverflow = hidden > 0 && maxRows - 1 > visible;
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text color={paused ? semantic.statusWarning : undefined} dimColor={!paused} wrap="truncate-end">
        {title}
      </Text>
      {prompts.slice(0, visible).map((prompt, index) => (
        <Text key={index} dimColor wrap="truncate-end">
          {`  › ${firstLine(prompt)}`}
        </Text>
      ))}
      {showOverflow ? (
        <Text dimColor wrap="truncate-end">{`  +${hidden} more`}</Text>
      ) : null}
    </Box>
  );
});
