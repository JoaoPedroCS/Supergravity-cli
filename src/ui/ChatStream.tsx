import React from "react";
import { Box, Static, Text } from "ink";
import type {
  ToolCallRecord,
  ToolCallStatus,
  TranscriptEntry,
} from "../types/acp.js";

export interface ChatStreamProps {
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  hideTrailingChoices: boolean;
}

const BRACKETED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?\[\d+\]\s+\S/;
const NUMBERED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+\S/;

const TOOL_STATUS_COLORS: Record<ToolCallStatus, string> = {
  in_progress: "cyan",
  pending: "yellow",
  completed: "green",
  failed: "red",
  answered: "green",
};

const TOOL_STATUS_ICONS: Record<ToolCallStatus, string> = {
  in_progress: "●",
  pending: "◐",
  completed: "✓",
  failed: "✗",
  answered: "✓",
};

/**
 * Strip trailing plain-text numbered choices (e.g. `- [1] Red`, `1. Alpha`) emitted
 * by `agy acp` during `ask_question` turns while preserving the preceding question.
 */
export function stripTrailingNumberedChoices(text: string): string {
  const lines = text.split(/\r?\n/);
  let end = lines.length - 1;
  while (end >= 0 && lines[end]?.trim() === "") {
    end -= 1;
  }
  if (end < 0) {
    return text;
  }

  let idx = end;
  let choiceCount = 0;
  let hasBracketed = false;
  let firstChoiceIdx = -1;

  while (idx >= 0) {
    const line = lines[idx] ?? "";
    if (line.trim() === "") {
      // Allow blank separator lines only if another choice line precedes them.
      let lookback = idx - 1;
      while (lookback >= 0 && lines[lookback]?.trim() === "") {
        lookback -= 1;
      }
      if (lookback >= 0 && NUMBERED_CHOICE_LINE_RE.test(lines[lookback] ?? "")) {
        idx = lookback;
        continue;
      }
      break;
    }

    if (NUMBERED_CHOICE_LINE_RE.test(line)) {
      choiceCount += 1;
      if (BRACKETED_CHOICE_LINE_RE.test(line)) {
        hasBracketed = true;
      }
      firstChoiceIdx = idx;
      idx -= 1;
      continue;
    }

    break;
  }

  if (!(choiceCount >= 2 || (choiceCount >= 1 && hasBracketed))) {
    return text;
  }

  let cutEnd = firstChoiceIdx;
  while (cutEnd > 0 && lines[cutEnd - 1]?.trim() === "") {
    cutEnd -= 1;
  }

  return lines.slice(0, cutEnd).join("\n");
}

type TextSegment =
  | { kind: "plain"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "code"; value: string };

function parseInlineSegments(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;

  for (const match of line.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ kind: "plain", value: line.slice(lastIndex, idx) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      segments.push({ kind: "code", value: token.slice(1, -1) });
    } else if (token.startsWith("**") && token.endsWith("**")) {
      segments.push({ kind: "bold", value: token.slice(2, -2) });
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < line.length) {
    segments.push({ kind: "plain", value: line.slice(lastIndex) });
  }

  return segments;
}

function renderInlineLine(line: string, keyPrefix: string): React.JSX.Element {
  const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
  if (headingMatch) {
    return (
      <Text key={keyPrefix} bold color="cyan">
        {headingMatch[2]}
      </Text>
    );
  }

  const segments = parseInlineSegments(line);
  if (segments.length === 0) {
    return <Text key={keyPrefix}>{""}</Text>;
  }

  return (
    <Text key={keyPrefix}>
      {segments.map((seg, i) => {
        if (seg.kind === "code") {
          return (
            <Text key={i} color="cyan">
              {seg.value}
            </Text>
          );
        }
        if (seg.kind === "bold") {
          return (
            <Text key={i} bold>
              {seg.value}
            </Text>
          );
        }
        return <Text key={i}>{seg.value}</Text>;
      })}
    </Text>
  );
}

type MarkdownBlock =
  | { kind: "text"; lines: string[] }
  | { kind: "code"; lang: string; lines: string[] };

function splitMarkdownBlocks(text: string): MarkdownBlock[] {
  const rawLines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let inCode = false;
  let codeLang = "";
  let buffer: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      if (!inCode) {
        if (buffer.length > 0) {
          blocks.push({ kind: "text", lines: buffer });
          buffer = [];
        }
        inCode = true;
        codeLang = trimmed.slice(3).trim();
      } else {
        blocks.push({ kind: "code", lang: codeLang, lines: buffer });
        buffer = [];
        inCode = false;
        codeLang = "";
      }
    } else {
      buffer.push(line);
    }
  }

  if (buffer.length > 0) {
    blocks.push(
      inCode
        ? { kind: "code", lang: codeLang, lines: buffer }
        : { kind: "text", lines: buffer },
    );
  }

  return blocks;
}

function FormattedMarkdown({ text }: { text: string }): React.JSX.Element {
  const blocks = splitMarkdownBlocks(text);
  return (
    <Box flexDirection="column">
      {blocks.map((block, bIdx) => {
        if (block.kind === "code") {
          return (
            <Box
              key={`b-${bIdx}`}
              flexDirection="column"
              borderStyle="single"
              borderColor="gray"
              paddingX={1}
              marginY={0}
            >
              {block.lang ? <Text dimColor>{block.lang}</Text> : null}
              {block.lines.map((line, lIdx) => (
                <Text key={`c-${lIdx}`} color="cyan">
                  {line}
                </Text>
              ))}
            </Box>
          );
        }
        return (
          <Box key={`b-${bIdx}`} flexDirection="column">
            {block.lines.map((line, lIdx) =>
              renderInlineLine(line, `l-${bIdx}-${lIdx}`),
            )}
          </Box>
        );
      })}
    </Box>
  );
}

function ToolCallPill({
  toolCall,
}: {
  toolCall: ToolCallRecord;
}): React.JSX.Element {
  const color = TOOL_STATUS_COLORS[toolCall.status];
  const icon = TOOL_STATUS_ICONS[toolCall.status];
  const label = toolCall.title || toolCall.name;

  return (
    <Box flexDirection="row" gap={1}>
      <Text color={color}>
        {icon} {label}
      </Text>
      <Text color={color} dimColor={toolCall.status === "completed"}>
        [{toolCall.status}]
      </Text>
    </Box>
  );
}

/**
 * Render model reasoning as a separate dimmed "Thinking…" block, never mixed into the answer.
 */
function ThoughtBlock({ thought }: { thought: string }): React.JSX.Element {
  const lines = thought.trim().split(/\r?\n/);
  return (
    <Box flexDirection="column">
      <Text dimColor italic>
        ✻ Thinking…
      </Text>
      <Box flexDirection="column" paddingLeft={2}>
        {lines.map((line, i) => (
          <Text key={i} dimColor italic>
            {line}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

function TranscriptEntryView({
  entry,
  stripChoices,
  isStreaming = false,
}: {
  entry: TranscriptEntry;
  stripChoices: boolean;
  isStreaming?: boolean;
}): React.JSX.Element {
  const displayText = stripChoices
    ? stripTrailingNumberedChoices(entry.text)
    : entry.text;

  if (entry.role === "user") {
    return (
      <Box flexDirection="row" marginBottom={1} gap={1}>
        <Text bold color="green">
          &gt;
        </Text>
        <Text>{displayText}</Text>
      </Box>
    );
  }

  if (entry.role === "system") {
    return (
      <Box flexDirection="row" marginBottom={1} gap={1}>
        <Text bold color="yellow">
          [system]
        </Text>
        <Text dimColor>{displayText}</Text>
      </Box>
    );
  }

  const thought = entry.thought?.trim() ?? "";
  const isEmptyStreaming =
    isStreaming &&
    displayText.length === 0 &&
    thought.length === 0 &&
    entry.toolCalls.length === 0;

  return (
    <Box flexDirection="row" marginBottom={1} gap={1}>
      <Text bold color="cyan">
        ◆
      </Text>
      <Box flexDirection="column" flexGrow={1}>
        {isEmptyStreaming ? <Text dimColor>Thinking...</Text> : null}
        {thought.length > 0 ? <ThoughtBlock thought={thought} /> : null}
        {displayText.length > 0 ? (
          <Box marginTop={thought.length > 0 ? 1 : 0}>
            <FormattedMarkdown text={displayText} />
          </Box>
        ) : null}
        {entry.toolCalls.length > 0 ? (
          <Box
            flexDirection="column"
            marginTop={displayText.length > 0 ? 1 : 0}
          >
            {entry.toolCalls.map((tc) => (
              <ToolCallPill key={tc.toolCallId} toolCall={tc} />
            ))}
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

/**
 * Render settled transcript turns inside Ink `<Static>` and the active streaming turn below.
 * Holds a pending `ask_question` turn in the live region until the picker is dismissed or answered
 * so `<Static>` never freezes hidden numbered choices before `Esc` can restore them.
 */
export function ChatStream({
  entries,
  activeTurn,
  hideTrailingChoices,
}: ChatStreamProps): React.JSX.Element {
  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
  const holdLastEntryLive =
    hideTrailingChoices &&
    activeTurn === null &&
    lastEntry !== undefined &&
    lastEntry.role === "assistant";

  const staticEntries = holdLastEntryLive ? entries.slice(0, -1) : entries;
  const heldEntry = holdLastEntryLive ? lastEntry : null;

  return (
    <Box flexDirection="column">
      <Static items={staticEntries}>
        {(entry) => (
          <TranscriptEntryView
            key={entry.id}
            entry={entry}
            stripChoices={entry.hideNumberedChoices === true}
          />
        )}
      </Static>

      <Box flexDirection="column">
        {heldEntry ? (
          <TranscriptEntryView entry={heldEntry} stripChoices={true} />
        ) : null}
        {activeTurn ? (
          <TranscriptEntryView
            entry={activeTurn}
            stripChoices={
              hideTrailingChoices || activeTurn.hideNumberedChoices === true
            }
            isStreaming={true}
          />
        ) : null}
      </Box>
    </Box>
  );
}
