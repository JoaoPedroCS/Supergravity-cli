import React, { memo } from "react";
import { Box, Text, type DOMElement } from "ink";
import { extractSteps } from "../store/task-steps.js";
import { isUnfinishedToolCall, toolCallOutcome } from "../store/tool-call-model.js";
import type { TaskStep, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { revealHiddenFormat } from "../util/terminal-text.js";
import type { AnimationClock } from "./animation-clock.js";
import {
  formatCodeLangHeader,
  formatInlineLineText,
  renderInlineLine,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  type LinkRenderOptions,
} from "./chat-markdown.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import { syntaxTokenColor, tokenizeCodeLines } from "./syntax-highlight.js";
import { formatChecklistSummary, TaskChecklist } from "./TaskChecklist.js";
import { useTheme } from "./theme.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import {
  CODE_RAIL_BORDER,
  TOOL_STATUS_ICONS,
  ToolCallPill,
  toolOutcomeColor,
  toolResultLines,
} from "./ToolCallRow.js";
import { buildBalancedRenderItems, finishedThoughtLabel } from "./transcript-groups.js";

/** The mark beside an assistant turn, or `!` beside a command sgy ran locally. */
export function entryGutter(entry: Pick<TranscriptEntry, "local">): string {
  return entry.local ? "!" : "◆";
}

/** The mark beside a system line: a failure mark for errors, a dot for notices. */
export function systemGutter(entry: Pick<TranscriptEntry, "tone">): string {
  return entry.tone === "error" ? "✗" : "·";
}

/**
 * Maximum column width for a right-aligned user message bubble: 80% of the
 * viewport, with a 12-column floor clamped to the viewport when narrower.
 */
/**
 * A user bubble's visible text. The store keeps what the user sent (for recall and resend);
 * hidden format characters are spelled out only here, where it is drawn and measured.
 */
export function userBubbleText(text: string, stripChoices: boolean | undefined): string {
  return revealHiddenFormat(stripChoices ? stripTrailingNumberedChoices(text) : text, "prose");
}

export function computeUserBubbleMaxWidth(viewportWidth: number): number {
  if (viewportWidth <= 0) {
    return 0;
  }
  return Math.min(viewportWidth, Math.max(12, Math.floor(viewportWidth * 0.8)));
}

/** Tool calls shown in the activity dock / frozen checklist instead of as pills. */
const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(["update_steps"]);
/** Hidden only when its steps parsed; a malformed payload stays a plain tool line. */
export const isHiddenToolCall = (tc: ToolCallRecord): boolean =>
  HIDDEN_TOOL_NAMES.has(tc.name) && (tc.hasValidSteps ?? extractSteps(tc, {}) !== null);
export const FROZEN_CHECKLIST_ROWS = 12;

export const FormattedMarkdown = memo(function FormattedMarkdown({
  text,
  linkOptions,
  contentWidth = 78,
}: {
  text: string;
  linkOptions: LinkRenderOptions;
  contentWidth?: number;
}): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const blocks = splitMarkdownBlocks(text);
  const formatCell = (cell: string) => formatInlineLineText(cell, linkOptions);

  return (
    <Box flexDirection="column">
      {blocks.map((block, bIdx) => {
        if (block.kind === "code") {
          const tokenizedLines = tokenizeCodeLines(block.lines, block.lang, colorMode);
          // CODE_RAIL_BORDER: left rail (1) + paddingLeft (1) = 2 columns.
          const langHeader = formatCodeLangHeader(block.lang, Math.max(1, contentWidth - 2));
          return (
            <Box
              key={`b-${bIdx}`}
              flexDirection="column"
              borderStyle={CODE_RAIL_BORDER}
              borderLeft={true}
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderLeftColor={semantic.borderSubtle}
              paddingLeft={1}
              marginY={0}
            >
              {langHeader ? (
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint} wrap="truncate">
                  {langHeader}
                </Text>
              ) : null}
              {tokenizedLines.map((tokens, lIdx) =>
                tokens.length === 0 ? (
                  <Text key={`c-${lIdx}`}>{" "}</Text>
                ) : tokens.length === 1 && tokens[0]!.kind === "plain" ? (
                  <Text key={`c-${lIdx}`}>{tokens[0]!.text}</Text>
                ) : (
                  <Text key={`c-${lIdx}`}>
                    {tokens.map((tok, tIdx) => {
                      const color = syntaxTokenColor(tok.kind, semantic);
                      return color ? (
                        <Text key={tIdx} color={color}>
                          {tok.text}
                        </Text>
                      ) : (
                        tok.text
                      );
                    })}
                  </Text>
                ),
              )}
            </Box>
          );
        }

        if (block.kind === "table") {
          const layout = layoutMarkdownTable(
            block.headers,
            block.alignments,
            block.rows,
            contentWidth,
            formatCell,
          );
          if (layout.mode === "cards") {
            return (
              <Box key={`b-${bIdx}`} flexDirection="column">
                {layout.lines.map((line, lIdx) =>
                  line.isSpacer ? (
                    <Text key={`tc-${lIdx}`}>{" "}</Text>
                  ) : (
                    <Text key={`tc-${lIdx}`}>
                      <Text color={semantic.borderSubtle}>{"▎ "}</Text>
                      {line.header ? (
                        <>
                          <Text bold>{line.header}</Text>
                          <Text color={semantic.textMuted}>{": "}</Text>
                        </>
                      ) : null}
                      {line.value}
                    </Text>
                  ),
                )}
              </Box>
            );
          }
          return (
            <Box key={`b-${bIdx}`} flexDirection="column">
              {layout.lines.map((line, lIdx) => {
                if (line.kind === "border") {
                  return (
                    <Text key={`tb-${lIdx}`} color={semantic.borderSubtle}>
                      {line.text}
                    </Text>
                  );
                }
                const isHeader = line.kind === "header";
                return (
                  <Text key={`tr-${lIdx}`}>
                    <Text color={semantic.borderSubtle}>{"│"}</Text>
                    {line.cells.map((cell, cIdx) => (
                      <React.Fragment key={cIdx}>
                        <Text bold={isHeader}>{` ${cell} `}</Text>
                        <Text color={semantic.borderSubtle}>{"│"}</Text>
                      </React.Fragment>
                    ))}
                  </Text>
                );
              })}
            </Box>
          );
        }

        return (
          <Box key={`b-${bIdx}`} flexDirection="column">
            {block.lines.map((line, lIdx) =>
              renderInlineLine(line, `l-${bIdx}-${lIdx}`, linkOptions, semantic),
            )}
          </Box>
        );
      })}
    </Box>
  );
});

/**
 * Render model reasoning as a separate dimmed block, never mixed into the answer: a live
 * "Thinking…" indicator while it streams, else its settled `label`.
 */
export const ThoughtBlock = memo(function ThoughtBlock({
  thought,
  label,
  clock,
}: {
  thought: string;
  label?: string;
  clock?: AnimationClock;
}): React.JSX.Element {
  const { semantic } = useTheme();
  const lines = thought.trim().split(/\r?\n/);
  return (
    <Box flexDirection="column">
      {label === undefined ? (
        <ThinkingIndicator active={true} clock={clock} />
      ) : (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
          {label}
        </Text>
      )}
      <Box flexDirection="column" paddingLeft={2}>
        {lines.map((line, i) => (
          <Text key={i} dimColor italic>
            {line}
          </Text>
        ))}
      </Box>
    </Box>
  );
});

const TOOL_SUMMARY_BUCKETS = [
  { key: "read", noun: (n: number) => `read ${n} file${n === 1 ? "" : "s"}` },
  { key: "search", noun: (n: number) => `searched ${n} time${n === 1 ? "" : "s"}` },
  { key: "edit", noun: (n: number) => `edited ${n} file${n === 1 ? "" : "s"}` },
  { key: "execute", noun: (n: number) => `ran ${n} shell command${n === 1 ? "" : "s"}` },
  { key: "fetch", noun: (n: number) => `fetched ${n} resource${n === 1 ? "" : "s"}` },
  { key: "subagent", noun: (n: number) => `ran ${n} subagent${n === 1 ? "" : "s"}` },
  { key: "other", noun: (n: number) => `ran ${n} tool${n === 1 ? "" : "s"}` },
] as const;

type ToolSummaryBucket = (typeof TOOL_SUMMARY_BUCKETS)[number]["key"];

function classifySummaryBucket(tc: ToolCallRecord): ToolSummaryBucket {
  if (tc.subagent !== undefined) return "subagent";
  if (tc.kind === "read" || tc.kind === "search" || tc.kind === "execute" || tc.kind === "fetch") {
    return tc.kind;
  }
  if (tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move") {
    return "edit";
  }
  return "other";
}

export interface ToolActivitySummary {
  /** Counts of the visible calls that ran to an end, plus any that were interrupted. */
  text: string;
  /** The worst outcome: any failure, else any call that never settled, else success. */
  outcome: "succeeded" | "failed" | "interrupted";
  /** Why the first failed call failed. */
  failureLines: string[];
}

/** One pass over a turn's visible tool calls for the `minimal` summary row. */
export function summarizeToolActivity(
  toolCalls: readonly ToolCallRecord[],
): ToolActivitySummary | null {
  const counts: Record<ToolSummaryBucket, number> = {
    read: 0,
    search: 0,
    edit: 0,
    execute: 0,
    fetch: 0,
    subagent: 0,
    other: 0,
  };
  let failed = 0;
  let interrupted = 0;
  let unsettled = false;
  let firstFailed: ToolCallRecord | undefined;

  for (const tc of toolCalls) {
    if (isHiddenToolCall(tc)) continue;
    const outcome = toolCallOutcome(tc);
    if (outcome === "succeeded" || outcome === "failed") {
      counts[classifySummaryBucket(tc)] += 1;
      if (outcome === "failed") {
        failed += 1;
        firstFailed ??= tc;
      }
    } else {
      unsettled = true;
      if (outcome === "interrupted") interrupted += 1;
    }
  }

  const phrases = TOOL_SUMMARY_BUCKETS.flatMap((bucket) =>
    counts[bucket.key] > 0 ? [bucket.noun(counts[bucket.key])] : [],
  );
  if (interrupted > 0) phrases.push(`${interrupted} interrupted`);
  if (phrases.length === 0) return null;

  const joined = phrases.join(", ");
  const capitalized = joined[0]!.toUpperCase() + joined.slice(1);
  return {
    text: failed > 0 ? `${capitalized} (${failed} failed)` : capitalized,
    outcome: firstFailed ? "failed" : unsettled ? "interrupted" : "succeeded",
    failureLines: firstFailed ? toolResultLines(firstFailed, false, false) : [],
  };
}

/** A one-line summary of the visible tool calls, for `minimal` mode. */
export function formatToolActivitySummary(toolCalls: readonly ToolCallRecord[]): string {
  return summarizeToolActivity(toolCalls)?.text ?? "";
}

type RenderedBlock =
  | { key: string; kind: "thought"; thought: string; label: string }
  | {
      key: string;
      kind: "focused-thought" | "tool-summary" | "text" | "steps" | "tool_call";
      node: React.JSX.Element;
    };

/**
 * Format an epoch millisecond timestamp as local 24-hour `HH:MM`, or `""` when invalid.
 */
export function formatMessageTime(ts: number): string {
  if (!Number.isFinite(ts)) {
    return "";
  }
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    return "";
  }
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export const TranscriptEntryView = memo(function TranscriptEntryView({
  entry,
  stripChoices,
  isStreaming = false,
  linkOptions,
  clock,
  maxUserWidth,
  contentWidth = 80,
  transcriptExpanded = false,
  matchBlock,
  matchRef,
}: {
  matchBlock?: string;
  matchRef?: React.Ref<DOMElement>;
  entry: TranscriptEntry;
  stripChoices: boolean;
  isStreaming?: boolean;
  linkOptions: LinkRenderOptions;
  clock?: AnimationClock;
  maxUserWidth?: number;
  contentWidth?: number;
  transcriptExpanded?: boolean;
}): React.JSX.Element {
  const { userBar, accent, dimAccent, semantic } = useTheme();

  if (entry.role === "user") {
    const displayText = userBubbleText(entry.text, stripChoices);
    const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
    return (
      <Box width="100%" flexDirection="column" alignItems="flex-end" marginBottom={1}>
        <Box
          borderStyle="round"
          borderColor={dimAccent ?? userBar ?? accent}
          paddingX={1}
          maxWidth={maxUserWidth}
        >
          <Text bold>{displayText}</Text>
        </Box>
        {timeLabel.length > 0 ? <Text dimColor>{timeLabel}</Text> : null}
      </Box>
    );
  }

  if (entry.role === "system" && !entry.local) {
    const displayText = stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    const isError = entry.tone === "error";
    return (
      <Box flexDirection="row" marginBottom={1} gap={1}>
        <Box flexShrink={0}>
          <Text color={isError ? semantic.statusError : semantic.textMuted} dimColor={!isError}>
            {systemGutter(entry)}
          </Text>
        </Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0}>
          {isError ? (
            <Text color={semantic.statusError}>{displayText}</Text>
          ) : (
            <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
              {displayText}
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));
  let lastTextBlockIdx = -1;
  for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
    if (entry.blocks[i]?.kind === "text") {
      lastTextBlockIdx = i;
      break;
    }
  }

  /** Width beside the assistant gutter (glyph and gap). */
  const blockWidth = Math.max(1, contentWidth - 2);
  const renderSteps = (steps: TaskStep[]): React.JSX.Element =>
    !isStreaming && !transcriptExpanded && steps.length > 0 ? (
      <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
        {formatChecklistSummary(steps)}
      </Text>
    ) : (
      <TaskChecklist
        steps={steps}
        maxRows={FROZEN_CHECKLIST_ROWS}
        running={isStreaming}
        clock={clock}
      />
    );
  const isMinimal = !entry.local && !transcriptExpanded && linkOptions.chatDetail === "minimal";
  const isBalanced = !entry.local && !transcriptExpanded && linkOptions.chatDetail === "balanced";
  const renderedBlocks: RenderedBlock[] = [];
  if (isBalanced) {
    const balancedItems = buildBalancedRenderItems(entry, { isStreaming, stripChoices });
    for (const item of balancedItems) {
      if (item.kind === "thought_summary") {
        renderedBlocks.push({
          key: item.key,
          kind: "focused-thought",
          node: item.isLive ? (
            <ThinkingIndicator active={true} clock={clock} />
          ) : (
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {item.label}
            </Text>
          ),
        });
      } else if (item.kind === "action_group" || item.kind === "collapsed_run") {
        renderedBlocks.push({
          key: item.key,
          kind: "tool_call",
          node: (
            <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
              {item.summary}
            </Text>
          ),
        });
      } else if (item.kind === "tool_call") {
        renderedBlocks.push({
          key: item.key,
          kind: "tool_call",
          node: (
            <ToolCallPill
              toolCall={item.toolCall}
              workspaceRoot={linkOptions.workspaceRoot}
              fileIcons={linkOptions.fileIcons}
              chatDetail={linkOptions.chatDetail}
              transcriptExpanded={transcriptExpanded}
              width={blockWidth}
            />
          ),
        });
      } else if (item.kind === "text") {
        renderedBlocks.push({
          key: item.key,
          kind: "text",
          node: (
            <FormattedMarkdown
              text={item.text}
              linkOptions={linkOptions}
              contentWidth={blockWidth}
            />
          ),
        });
      } else if (item.kind === "steps") {
        renderedBlocks.push({
          key: item.key,
          kind: "steps",
          node: renderSteps(item.steps),
        });
      }
    }
  } else if (isMinimal) {
    const visibleToolCalls = entry.toolCalls.filter((tc) => !isHiddenToolCall(tc));
    const hasThoughts = entry.blocks.some(
      (b) => b.kind === "thought" && b.text.trim().length > 0,
    );

    if (isStreaming) {
      const activeTool = visibleToolCalls.findLast(isUnfinishedToolCall);
      const textStreaming = entry.blocks.at(-1)?.kind === "text";
      if (
        !textStreaming &&
        (hasThoughts || visibleToolCalls.length > 0 || entry.blocks.length === 0)
      ) {
        renderedBlocks.push({
          key: "blk-focused-thinking",
          kind: "focused-thought",
          node: (
            <ThinkingIndicator
              active={true}
              label={activeTool?.status === "in_progress" ? "Working…" : undefined}
              clock={clock}
            />
          ),
        });
      }
      if (activeTool) {
        renderedBlocks.push({
          key: `blk-tool-${activeTool.toolCallId}`,
          kind: "tool_call",
          node: (
            <ToolCallPill
              toolCall={activeTool}
              workspaceRoot={linkOptions.workspaceRoot}
              fileIcons={linkOptions.fileIcons}
              chatDetail={linkOptions.chatDetail}
              transcriptExpanded={transcriptExpanded}
              width={blockWidth}
            />
          ),
        });
      }
    } else if (visibleToolCalls.length > 0) {
      const summary = summarizeToolActivity(visibleToolCalls);
      if (summary) {
        const failed = summary.outcome === "failed";
        renderedBlocks.push({
          key: "blk-tool-summary",
          kind: "tool-summary",
          node: (
            <Box flexDirection="column">
              <Text dimColor={!failed}>
                <Text color={toolOutcomeColor(summary.outcome, semantic)}>
                  {TOOL_STATUS_ICONS[summary.outcome]}
                </Text>
                {` ${summary.text}`}
              </Text>
              {summary.failureLines.map((line, i) => (
                <Box key={i} paddingLeft={2}>
                  <Text dimColor wrap="truncate-end">
                    {line}
                  </Text>
                </Box>
              ))}
            </Box>
          ),
        });
      }
    }
  }

  if (!isBalanced) {
    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmedThought = block.text.trim();
        if (trimmedThought.length > 0 && !isMinimal) {
          renderedBlocks.push({
            key: `blk-thought-${i}`,
            kind: "thought",
            thought: trimmedThought,
            label: finishedThoughtLabel(block),
          });
        }
      } else if (block.kind === "text") {
        const blockText =
          stripChoices && i === lastTextBlockIdx
            ? stripTrailingNumberedChoices(block.text)
            : block.text;
        if (blockText.length > 0) {
          renderedBlocks.push({
            key: `blk-text-${i}`,
            kind: "text",
            node: (
              <FormattedMarkdown
                text={blockText}
                linkOptions={linkOptions}
                contentWidth={blockWidth}
              />
            ),
          });
        }
      } else if (block.kind === "steps") {
        renderedBlocks.push({
          key: `blk-steps-${i}`,
          kind: "steps",
          node: renderSteps(block.steps),
        });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          renderedBlocks.push({
            key: `blk-tool-${tc.toolCallId}`,
            kind: "tool_call",
            node: (
              <ToolCallPill
                toolCall={tc}
                workspaceRoot={linkOptions.workspaceRoot}
                fileIcons={linkOptions.fileIcons}
                chatDetail={linkOptions.chatDetail}
                transcriptExpanded={transcriptExpanded}
                width={blockWidth}
              />
            ),
          });
        }
      }
    }

    if (!isMinimal) {
      const placedToolCallIds = new Set(
        entry.blocks.flatMap((block) => (block.kind === "tool_call" ? [block.toolCallId] : [])),
      );
      for (const tc of entry.toolCalls) {
        if (!placedToolCallIds.has(tc.toolCallId) && !isHiddenToolCall(tc)) {
          renderedBlocks.push({
            key: `blk-tool-${tc.toolCallId}`,
            kind: "tool_call",
            node: (
              <ToolCallPill
                toolCall={tc}
                workspaceRoot={linkOptions.workspaceRoot}
                fileIcons={linkOptions.fileIcons}
                chatDetail={linkOptions.chatDetail}
                transcriptExpanded={transcriptExpanded}
                width={blockWidth}
              />
            ),
          });
        }
      }
    }
  }

  const isEmptyStreaming =
    isStreaming && renderedBlocks.length === 0 && entry.toolCalls.length === 0;
  const timeLabel =
    !isStreaming && entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";

  return (
    <Box flexDirection="row" marginBottom={1} gap={1}>
      <Box flexShrink={0}>
        <Text bold color={accent}>
          {entryGutter(entry)}
        </Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0}>
        {isEmptyStreaming ? <ThinkingIndicator active={true} clock={clock} /> : null}
        {renderedBlocks.map((item, idx) => {
          const prev = idx > 0 ? renderedBlocks[idx - 1] : undefined;
          const needsGap =
            prev !== undefined &&
            !(prev.kind === "tool_call" && item.kind === "tool_call");
          return (
            <Box
              key={item.key}
              ref={item.key.replace(/^bal-text-/, "blk-text-") === matchBlock ? matchRef : undefined}
              flexDirection="column"
              marginTop={needsGap ? 1 : 0}
            >
              {item.kind === "thought" ? (
                <ThoughtBlock
                  thought={item.thought}
                  label={isStreaming && idx === renderedBlocks.length - 1 ? undefined : item.label}
                  clock={clock}
                />
              ) : (
                item.node
              )}
            </Box>
          );
        })}
        {timeLabel.length > 0 ? <Text dimColor>{timeLabel}</Text> : null}
      </Box>
    </Box>
  );
});
