import path from "node:path";
import React, { memo } from "react";
import { Box, Text } from "ink";
import { extractSteps } from "../store/task-steps.js";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type {
  ToolCallRecord,
  ToolCallStatus,
  TranscriptEntry,
} from "../types/acp.js";
import type { AnimationClock } from "./animation-clock.js";
import {
  formatInlineLineText,
  renderInlineLine,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  type LinkRenderOptions,
} from "./chat-markdown.js";
import { iconForPath } from "./file-icons.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import { buildCompactDiffPreview, type DetailLine } from "./permission-details.js";
import { syntaxTokenColor, tokenizeCodeLines } from "./syntax-highlight.js";
import { TaskChecklist } from "./TaskChecklist.js";
import { resolveSemanticPalette, useTheme, type ColorMode, type SemanticPalette } from "./theme.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import { buildBalancedRenderItems } from "./transcript-groups.js";

/**
 * Maximum column width for a right-aligned user message bubble: 80% of the
 * viewport, with a 12-column floor clamped to the viewport when narrower.
 */
export function computeUserBubbleMaxWidth(viewportWidth: number): number {
  if (viewportWidth <= 0) {
    return 0;
  }
  return Math.min(viewportWidth, Math.max(12, Math.floor(viewportWidth * 0.8)));
}

const TOOL_STATUS_ICONS: Record<ToolCallStatus, string> = {
  in_progress: "●",
  pending: "◐",
  completed: "✓",
  failed: "✗",
  answered: "✓",
};

const TOOL_KIND_GLYPHS: Readonly<Record<string, string>> = {
  execute: "$",
  edit: "✎",
  delete: "✎",
  move: "✎",
  search: "⌕",
  read: "⌕",
  fetch: "⌕",
};

export type ToolCallCategory = "edit" | "execute" | "read" | "subagent" | "other";

export interface ToolCallPillStyle {
  category: ToolCallCategory;
  statusIcon: string;
  statusColor: string | undefined;
  statusDim: boolean;
  glyph: string | undefined;
  glyphColor: string | undefined;
  glyphDim: boolean;
  labelColor: string | undefined;
  labelDim: boolean;
  labelBold: boolean;
  badgeColor: string | undefined;
  badgeDim: boolean;
}

function categoryGlyphColor(
  category: ToolCallCategory,
  semantic: SemanticPalette,
): string | undefined {
  switch (category) {
    case "edit":
      return semantic.toolEdit;
    case "execute":
      return semantic.toolExecute;
    case "read":
      return semantic.toolRead;
    case "subagent":
      return semantic.toolSubagent;
    case "other":
      return semantic.toolOther;
  }
}

/** Classify a tool call into a visual category for icon and tinting hierarchy. */
export function classifyToolCallCategory(
  toolCall: Pick<ToolCallRecord, "kind" | "subagent">,
): ToolCallCategory {
  if (toolCall.subagent !== undefined) return "subagent";
  switch (toolCall.kind) {
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "execute":
      return "execute";
    case "read":
    case "search":
    case "fetch":
      return "read";
    default:
      return "other";
  }
}

/** Resolve muted category-tinted styles for completed pills and crisp highlights for active/failed ones. */
export function resolveToolCallPillStyle(
  toolCall: Pick<ToolCallRecord, "status" | "kind" | "subagent">,
  _accent: string | undefined,
  colorMode: ColorMode = "truecolor",
): ToolCallPillStyle {
  const semantic = resolveSemanticPalette(colorMode);
  const category = classifyToolCallCategory(toolCall);
  const categoryColor = categoryGlyphColor(category, semantic);
  const statusIcon = TOOL_STATUS_ICONS[toolCall.status];
  const glyph =
    category === "subagent"
      ? "◇"
      : toolCall.kind
        ? (TOOL_KIND_GLYPHS[toolCall.kind] ?? "·")
        : undefined;

  if (toolCall.status === "completed" || toolCall.status === "answered") {
    return {
      category,
      statusIcon,
      statusColor: semantic.statusSuccess,
      statusDim: true,
      glyph,
      glyphColor: categoryColor,
      glyphDim: true,
      labelColor: undefined,
      labelDim: true,
      labelBold: false,
      badgeColor: undefined,
      badgeDim: true,
    };
  }

  if (toolCall.status === "in_progress") {
    return {
      category,
      statusIcon,
      statusColor: semantic.statusWorking,
      statusDim: false,
      glyph,
      glyphColor: categoryColor,
      glyphDim: false,
      labelColor: undefined,
      labelDim: false,
      labelBold: true,
      badgeColor: semantic.statusWorking,
      badgeDim: true,
    };
  }

  const stateColor =
    toolCall.status === "pending" ? semantic.statusWarning : semantic.statusError;
  return {
    category,
    statusIcon,
    statusColor: stateColor,
    statusDim: false,
    glyph,
    glyphColor: stateColor,
    glyphDim: false,
    labelColor: stateColor,
    labelDim: false,
    labelBold: false,
    badgeColor: stateColor,
    badgeDim: false,
  };
}

export function relativeToolPath(p: string, workspaceRoot?: string): string {
  if (!workspaceRoot) return p;
  const rel = path.relative(workspaceRoot, p);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

/** Tool calls shown in the activity dock / frozen checklist instead of as pills. */
const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(["update_steps"]);
/** Hidden only when its steps parsed; a malformed payload stays a plain tool line. */
export const isHiddenToolCall = (tc: ToolCallRecord): boolean =>
  HIDDEN_TOOL_NAMES.has(tc.name) && (tc.hasValidSteps ?? extractSteps(tc, {}) !== null);
export const FROZEN_CHECKLIST_ROWS = 12;

const OUTPUT_PREVIEW_LINES = 3;
const OUTPUT_PREAMBLE_RE = /^\s*Command exited with code -?\d+\.\s*(?:Command output:\s*)?/;

/** First lines of `rawOutput.output`, defensively: anything but a string yields nothing. */
export function outputPreviewLines(rawOutput: unknown, maxLines = OUTPUT_PREVIEW_LINES): string[] {
  if (typeof rawOutput !== "object" || rawOutput === null) return [];
  const output = (rawOutput as { output?: unknown }).output;
  if (typeof output !== "string") return [];
  return output
    .replace(OUTPUT_PREAMBLE_RE, "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, maxLines);
}

function rawCommand(toolCall: ToolCallRecord): string {
  const input = toolCall.rawInput;
  if (typeof input === "object" && input !== null) {
    const cmd = (input as { CommandLine?: unknown }).CommandLine;
    if (typeof cmd === "string" && cmd.trim().length > 0) return cmd;
  }
  return toolCall.title || toolCall.name;
}

const CODE_RAIL_BORDER = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▎",
} as const;

export const FormattedMarkdown = memo(function FormattedMarkdown({
  text,
  linkOptions,
  contentWidth = 78,
}: {
  text: string;
  linkOptions: LinkRenderOptions;
  contentWidth?: number;
}): React.JSX.Element {
  const { accent, colorMode, semantic } = useTheme();
  const blocks = splitMarkdownBlocks(text);
  const formatCell = (cell: string) => formatInlineLineText(cell, linkOptions);

  return (
    <Box flexDirection="column">
      {blocks.map((block, bIdx) => {
        if (block.kind === "code") {
          const tokenizedLines = tokenizeCodeLines(block.lines, block.lang, colorMode);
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
              {block.lang ? (
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {block.lang}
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
              renderInlineLine(line, `l-${bIdx}-${lIdx}`, linkOptions, semantic, accent),
            )}
          </Box>
        );
      })}
    </Box>
  );
});

const INLINE_DIFF_DETAILED_MAX_LINES = 8;
const INLINE_DIFF_BALANCED_MAX_LINES = 4;
const INLINE_DIFF_EXPANDED_MAX_LINES = 200;

export function resolveInlineDiffMaxLines(
  chatDetail: ChatDetail,
  transcriptExpanded: boolean,
): number {
  if (transcriptExpanded) return INLINE_DIFF_EXPANDED_MAX_LINES;
  if (chatDetail === "detailed") return INLINE_DIFF_DETAILED_MAX_LINES;
  return INLINE_DIFF_BALANCED_MAX_LINES;
}

function renderDiffDetailLine(line: DetailLine, key: string): React.JSX.Element {
  return (
    <Text
      key={key}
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
  );
}

export const ToolCallPill = memo(function ToolCallPill({
  toolCall,
  workspaceRoot,
  fileIcons,
  chatDetail,
  transcriptExpanded = false,
}: {
  toolCall: ToolCallRecord;
  workspaceRoot?: string;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
  transcriptExpanded?: boolean;
}): React.JSX.Element {
  const { accent, colorMode, semantic } = useTheme();
  const detailed = chatDetail === "detailed" || transcriptExpanded;
  const style = resolveToolCallPillStyle(toolCall, accent, colorMode);
  const completed = toolCall.status === "completed" || toolCall.status === "answered";
  const baseLabel = toolCall.title || toolCall.name;
  const label = toolCall.subagent?.role ?? toolCall.summary ?? baseLabel;
  const failed = typeof toolCall.exitCode === "number" && toolCall.exitCode !== 0;
  const rawPaths = toolCall.diffPaths ?? toolCall.locations ?? [];
  const paths = rawPaths.map((p) => relativeToolPath(p, workspaceRoot));
  const pathLabel =
    paths.length > 0 ? `${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}` : undefined;
  const pathIcon = rawPaths.length > 0 ? iconForPath(rawPaths[0]!, fileIcons) : "";
  const showTitle = toolCall.summary !== undefined && baseLabel.length > 0;
  const outputLines = detailed
    ? outputPreviewLines(toolCall.rawOutput, transcriptExpanded ? 200 : undefined)
    : [];
  const diffPreview =
    toolCall.diffs && toolCall.diffs.length > 0
      ? buildCompactDiffPreview(toolCall.diffs, {
          maxLines: resolveInlineDiffMaxLines(chatDetail, transcriptExpanded),
          colorMode,
          workspaceRoot,
        })
      : null;

  return (
    <Box flexDirection="column">
      <Box flexDirection="row" gap={1}>
        <Text>
          <Text color={style.statusColor} dimColor={style.statusDim}>
            {style.statusIcon}
          </Text>
          {style.glyph ? (
            <>
              {" "}
              <Text color={style.glyphColor} dimColor={style.glyphDim}>
                {style.glyph}
              </Text>
            </>
          ) : null}
          {" "}
          <Text color={style.labelColor} dimColor={style.labelDim} bold={style.labelBold}>
            {label}
          </Text>
        </Text>
        {pathLabel && !(label.includes(pathLabel) || baseLabel.includes(pathLabel)) ? (
          <Text color={semantic.filePath} dimColor={completed}>
            {pathIcon ? `${pathIcon} ${pathLabel}` : pathLabel}
          </Text>
        ) : null}
        {diffPreview && (diffPreview.added > 0 || diffPreview.removed > 0) ? (
          <Text>
            {diffPreview.added > 0 ? (
              <Text color={semantic.diffAdd}>{`+${diffPreview.added}`}</Text>
            ) : null}
            {diffPreview.added > 0 && diffPreview.removed > 0 ? " " : null}
            {diffPreview.removed > 0 ? (
              <Text color={semantic.diffRemove}>{`−${diffPreview.removed}`}</Text>
            ) : null}
          </Text>
        ) : null}
        {failed ? (
          <Text color={semantic.statusError}>
            ✗ exit {toolCall.exitCode}
          </Text>
        ) : null}
        <Text color={style.badgeColor ?? semantic.textFaint} dimColor={style.badgeDim}>
          [{toolCall.status}]
        </Text>
      </Box>
      {detailed && showTitle ? (
        <Box paddingLeft={2}>
          <Text
            color={style.category === "execute" ? semantic.command : undefined}
            dimColor
            wrap="truncate-end"
          >
            {rawCommand(toolCall)}
          </Text>
        </Box>
      ) : null}
      {diffPreview && diffPreview.lines.length > 0 ? (
        <Box
          flexDirection="column"
          borderStyle={CODE_RAIL_BORDER}
          borderLeft={true}
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderLeftColor={semantic.borderSubtle}
          paddingLeft={1}
        >
          {diffPreview.lines.map((line, i) => renderDiffDetailLine(line, `d-${i}`))}
          {diffPreview.omittedLines > 0 ? (
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {`… +${diffPreview.omittedLines} more diff lines (ctrl+o to expand)`}
            </Text>
          ) : null}
        </Box>
      ) : null}
      {outputLines.map((line, i) => (
        <Box key={i} paddingLeft={2}>
          <Text dimColor wrap="truncate-end">
            {line}
          </Text>
        </Box>
      ))}
    </Box>
  );
});

/**
 * Render model reasoning as a separate dimmed "Thinking…" block, never mixed into the answer.
 */
export const ThoughtBlock = memo(function ThoughtBlock({
  thought,
  isStreaming = false,
  clock,
}: {
  thought: string;
  isStreaming?: boolean;
  clock?: AnimationClock;
}): React.JSX.Element {
  const lines = thought.trim().split(/\r?\n/);
  return (
    <Box flexDirection="column">
      <ThinkingIndicator active={isStreaming} clock={clock} />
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

function isToolCallFailed(tc: ToolCallRecord): boolean {
  return tc.status === "failed" || (typeof tc.exitCode === "number" && tc.exitCode !== 0);
}

/**
 * Format a compact one-line summary of completed/visible tool calls for
 * Claude Code-style `focused` mode.
 */
export function formatToolActivitySummary(toolCalls: readonly ToolCallRecord[]): string {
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

  for (const tc of toolCalls) {
    if (isHiddenToolCall(tc)) continue;
    counts[classifySummaryBucket(tc)] += 1;
    if (isToolCallFailed(tc)) failed += 1;
  }

  const phrases: string[] = [];
  for (const bucket of TOOL_SUMMARY_BUCKETS) {
    const count = counts[bucket.key];
    if (count > 0) {
      phrases.push(bucket.noun(count));
    }
  }
  if (phrases.length === 0) return "";

  const joined = phrases.join(", ");
  const capitalized = joined[0]!.toUpperCase() + joined.slice(1);
  return failed > 0 ? `${capitalized} (${failed} failed)` : capitalized;
}

type RenderedBlock =
  | { key: string; kind: "thought"; thought: string }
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
}: {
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
    const displayText = stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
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

  if (entry.role === "system") {
    const displayText = stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    return (
      <Box flexDirection="row" marginBottom={1} gap={1}>
        <Box flexShrink={0}>
          <Text bold color={semantic.statusWarning}>
            [system]
          </Text>
        </Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0}>
          <Text dimColor>{displayText}</Text>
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

  const isMinimal = !transcriptExpanded && linkOptions.chatDetail === "minimal";
  const isBalanced = !transcriptExpanded && linkOptions.chatDetail === "balanced";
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
              contentWidth={Math.max(1, contentWidth - 2)}
            />
          ),
        });
      } else if (item.kind === "steps") {
        renderedBlocks.push({
          key: item.key,
          kind: "steps",
          node: (
            <TaskChecklist
              steps={item.steps}
              maxRows={FROZEN_CHECKLIST_ROWS}
              running={isStreaming}
              clock={clock}
            />
          ),
        });
      }
    }
  } else if (isMinimal) {
    const visibleToolCalls = entry.toolCalls.filter((tc) => !isHiddenToolCall(tc));
    const hasThoughts = entry.blocks.some(
      (b) => b.kind === "thought" && b.text.trim().length > 0,
    );

    if (isStreaming) {
      if (hasThoughts || visibleToolCalls.length > 0 || entry.blocks.length === 0) {
        renderedBlocks.push({
          key: "blk-focused-thinking",
          kind: "focused-thought",
          node: <ThinkingIndicator active={true} clock={clock} />,
        });
      }
      const activeTool = [...visibleToolCalls]
        .reverse()
        .find((tc) => tc.status === "in_progress" || tc.status === "pending");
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
            />
          ),
        });
      }
    } else if (visibleToolCalls.length > 0) {
      const summary = formatToolActivitySummary(visibleToolCalls);
      if (summary.length > 0) {
        const hasFailure = visibleToolCalls.some(isToolCallFailed);
        const markerColor = hasFailure ? semantic.statusError : semantic.statusSuccess;
        renderedBlocks.push({
          key: "blk-tool-summary",
          kind: "tool-summary",
          node: (
            <Text dimColor={!hasFailure}>
              <Text color={markerColor}>{hasFailure ? "✗" : "✓"}</Text>
              {` ${summary}`}
            </Text>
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
                contentWidth={Math.max(1, contentWidth - 2)}
              />
            ),
          });
        }
      } else if (block.kind === "steps") {
        renderedBlocks.push({
          key: `blk-steps-${i}`,
          kind: "steps",
          node: (
            <TaskChecklist
              steps={block.steps}
              maxRows={FROZEN_CHECKLIST_ROWS}
              running={isStreaming}
              clock={clock}
            />
          ),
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
          ◆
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
            <Box key={item.key} flexDirection="column" marginTop={needsGap ? 1 : 0}>
              {item.kind === "thought" ? (
                <ThoughtBlock
                  thought={item.thought}
                  isStreaming={isStreaming && idx === renderedBlocks.length - 1}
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
