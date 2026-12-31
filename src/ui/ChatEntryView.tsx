import React, { memo, useMemo, useRef } from "react";
import { Box, Text, type DOMElement } from "ink";
import type { TaskStep, TranscriptEntry } from "../types/acp.js";
import { revealHiddenFormat } from "../util/terminal-text.js";
import type { AnimationClock } from "./animation-clock.js";
import {
  formatCodeLangHeader,
  formatInlineLineText,
  renderInlineLine,
  stripTrailingNumberedChoices,
  updateIncrementalMarkdown,
  type IncrementalMarkdownState,
  type KeyedMarkdownBlock,
  type LinkRenderOptions,
} from "./chat-markdown.js";
import {
  buildEntryRenderPlan,
  formatToolActivitySummary,
  isHiddenToolCall,
  summarizeToolActivity,
  type EntryRenderItem,
  type ToolActivitySummary,
} from "./entry-render-plan.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import type { SemanticPalette } from "./semantic-colors.js";
import { type HighlightToken, syntaxTokenColor, tokenizeCodeLines } from "./syntax-highlight.js";
import { wrapTextInkCompat } from "./chat-selection-paint.js";
import { cellWidth, expandTabsInkCompat } from "./text-layout.js";
import { formatChecklistSummary, TaskChecklist } from "./TaskChecklist.js";
import { useTheme, type ColorMode } from "./theme.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import { CODE_RAIL_BORDER, TOOL_STATUS_ICONS, ToolCallPill, toolOutcomeColor } from "./ToolCallRow.js";

export { formatToolActivitySummary, isHiddenToolCall, summarizeToolActivity, type ToolActivitySummary };

export function entryGutter(entry: Pick<TranscriptEntry, "local">): string {
  return entry.local ? "!" : "◆";
}

export function systemGutter(entry: Pick<TranscriptEntry, "tone">): string {
  return entry.tone === "error" ? "✗" : "·";
}

export function userBubbleText(text: string, stripChoices: boolean | undefined): string {
  return revealHiddenFormat(stripChoices ? stripTrailingNumberedChoices(text) : text, "prose");
}

export function computeUserBubbleMaxWidth(viewportWidth: number): number {
  if (viewportWidth <= 0) {
    return 0;
  }
  return Math.min(viewportWidth, Math.max(12, Math.floor(viewportWidth * 0.8)));
}

export const FROZEN_CHECKLIST_ROWS = 12;

interface WrappedCodeRow {
  readonly tokens: readonly HighlightToken[];
  readonly pad: number;
}

function wrapTokenizedCodeLine(
  rawLine: string,
  tokens: readonly HighlightToken[],
  codeWidth: number,
): WrappedCodeRow[] {
  const wrappedRows = wrapTextInkCompat(rawLine, codeWidth);
  if (tokens.length === 0) {
    return wrappedRows.map((row) => ({ tokens: [], pad: Math.max(0, codeWidth - cellWidth(row)) }));
  }

  const expandedTokens = tokens.map((tok) => ({
    kind: tok.kind,
    text: expandTabsInkCompat(tok.text),
  }));
  const fullText = expandedTokens.map((tok) => tok.text).join("");

  let tokIdx = 0;
  let tokOffset = 0;
  let cursor = 0;

  const advanceTo = (target: number): void => {
    while (cursor < target && tokIdx < expandedTokens.length) {
      const tok = expandedTokens[tokIdx]!;
      const remaining = tok.text.length - tokOffset;
      const step = Math.min(target - cursor, remaining);
      cursor += step;
      tokOffset += step;
      if (tokOffset >= tok.text.length) {
        tokIdx += 1;
        tokOffset = 0;
      }
    }
  };

  const take = (length: number): HighlightToken[] => {
    const out: HighlightToken[] = [];
    let left = length;
    while (left > 0 && tokIdx < expandedTokens.length) {
      const tok = expandedTokens[tokIdx]!;
      const remaining = tok.text.length - tokOffset;
      const step = Math.min(left, remaining);
      const slice = tok.text.slice(tokOffset, tokOffset + step);
      if (slice.length > 0) {
        out.push({ kind: tok.kind, text: slice });
      }
      cursor += step;
      tokOffset += step;
      left -= step;
      if (tokOffset >= tok.text.length) {
        tokIdx += 1;
        tokOffset = 0;
      }
    }
    return out;
  };

  return wrappedRows.map((row) => {
    const pad = Math.max(0, codeWidth - cellWidth(row));
    if (row.length === 0) {
      return { tokens: [], pad };
    }
    const found = fullText.indexOf(row, cursor);
    if (found < 0) {
      return { tokens: [{ kind: "plain", text: row }], pad };
    }
    advanceTo(found);
    return { tokens: take(row.length), pad };
  });
}

function renderCodeToken(tok: HighlightToken, key: number, semantic: SemanticPalette): React.ReactNode {
  const color = syntaxTokenColor(tok.kind, semantic);
  const bold = tok.kind === "keyword";
  const italic = tok.kind === "comment";
  if (!color && !bold && !italic) {
    return tok.text;
  }
  return (
    <Text key={key} color={color} bold={bold || undefined} italic={italic || undefined}>
      {tok.text}
    </Text>
  );
}

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  contentWidth,
  workspaceRoot,
  hyperlinksEnabled,
  colorMode,
  semantic,
}: {
  block: KeyedMarkdownBlock;
  contentWidth: number;
  workspaceRoot: string | undefined;
  hyperlinksEnabled: boolean;
  colorMode: ColorMode;
  semantic: SemanticPalette;
}): React.JSX.Element {
  const inlineLinkOptions = useMemo(() => ({ workspaceRoot, hyperlinksEnabled }), [workspaceRoot, hyperlinksEnabled]);

  if (block.kind === "code") {
    const codeWidth = Math.max(1, contentWidth - 2);
    const tokenizedLines = tokenizeCodeLines(block.lines, block.lang, colorMode);
    const langHeader = formatCodeLangHeader(block.lang, codeWidth);
    const surfaceBg = colorMode === "truecolor" ? semantic.surfaceCode : undefined;
    const headerText =
      langHeader && surfaceBg
        ? `${langHeader}${" ".repeat(Math.max(0, codeWidth - cellWidth(langHeader)))}`
        : langHeader;
    return (
      <Box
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
        {headerText ? (
          <Text
            color={semantic.textFaint}
            dimColor={colorMode !== "none" && !semantic.textFaint}
            backgroundColor={surfaceBg}
            wrap="truncate"
          >
            {headerText}
          </Text>
        ) : null}
        {surfaceBg
          ? tokenizedLines.flatMap((tokens, lIdx) =>
              wrapTokenizedCodeLine(block.lines[lIdx] ?? "", tokens, codeWidth).map((row, rIdx) => (
                <Text key={`c-${lIdx}-${rIdx}`} backgroundColor={surfaceBg}>
                  {row.tokens.map((tok, tIdx) => renderCodeToken(tok, tIdx, semantic))}
                  {row.pad > 0 ? " ".repeat(row.pad) : null}
                </Text>
              )),
            )
          : tokenizedLines.map((tokens, lIdx) =>
              tokens.length === 0 ? (
                <Text key={`c-${lIdx}`}> </Text>
              ) : tokens.length === 1 && tokens[0]!.kind === "plain" ? (
                <Text key={`c-${lIdx}`}>{tokens[0]!.text}</Text>
              ) : (
                <Text key={`c-${lIdx}`}>{tokens.map((tok, tIdx) => renderCodeToken(tok, tIdx, semantic))}</Text>
              ),
            )}
      </Box>
    );
  }

  if (block.kind === "table") {
    const formatCell = (cell: string) => formatInlineLineText(cell, inlineLinkOptions);
    const layout = layoutMarkdownTable(block.headers, block.alignments, block.rows, contentWidth, formatCell);
    if (layout.mode === "cards") {
      return (
        <Box flexDirection="column">
          {layout.lines.map((line, lIdx) =>
            line.isSpacer ? (
              <Text key={`tc-${lIdx}`}> </Text>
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
      <Box flexDirection="column">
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

  if (block.lines.length === 1) {
    return renderInlineLine(block.lines[0]!, `l-${block.id}-0`, inlineLinkOptions, semantic);
  }

  return (
    <Box flexDirection="column">
      {block.lines.map((line, lIdx) => renderInlineLine(line, `l-${block.id}-${lIdx}`, inlineLinkOptions, semantic))}
    </Box>
  );
});

export const FormattedMarkdown = memo(function FormattedMarkdown({
  text,
  linkOptions,
  contentWidth = 78,
  entryKey,
}: {
  text: string;
  linkOptions: LinkRenderOptions;
  contentWidth?: number;
  entryKey?: string;
}): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const parserRef = useRef<{ key: string | undefined; state: IncrementalMarkdownState | null }>({
    key: entryKey,
    state: null,
  });
  const parsed = useMemo(() => {
    const prev = parserRef.current.key === entryKey ? parserRef.current.state : null;
    const next = updateIncrementalMarkdown(prev, text);
    parserRef.current = { key: entryKey, state: next };
    return next;
  }, [entryKey, text]);

  return (
    <Box flexDirection="column">
      {parsed.blocks.map((block) => (
        <MarkdownBlockView
          key={`${parsed.generation}-${block.id}`}
          block={block}
          contentWidth={contentWidth}
          workspaceRoot={linkOptions.workspaceRoot}
          hyperlinksEnabled={linkOptions.hyperlinksEnabled}
          colorMode={colorMode}
          semantic={semantic}
        />
      ))}
    </Box>
  );
});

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
        <Box borderStyle="round" borderColor={dimAccent ?? userBar ?? accent} paddingX={1} maxWidth={maxUserWidth}>
          <Text bold>{displayText}</Text>
        </Box>
        {timeLabel.length > 0 ? <Text dimColor>{timeLabel}</Text> : null}
      </Box>
    );
  }

  if (entry.role === "system" && !entry.local) {
    const displayText = stripChoices ? stripTrailingNumberedChoices(entry.text) : entry.text;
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

  const blockWidth = Math.max(1, contentWidth - 2);
  const renderSteps = (steps: TaskStep[]): React.JSX.Element =>
    !isStreaming && !transcriptExpanded && steps.length > 0 ? (
      <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
        {formatChecklistSummary(steps)}
      </Text>
    ) : (
      <TaskChecklist steps={steps} maxRows={FROZEN_CHECKLIST_ROWS} running={isStreaming} clock={clock} />
    );

  const plan = buildEntryRenderPlan(entry, {
    chatDetail: linkOptions.chatDetail,
    stripChoices,
    transcriptExpanded,
    isStreaming,
  });

  const renderPlanItem = (item: EntryRenderItem): React.JSX.Element => {
    switch (item.kind) {
      case "thought":
        return <ThoughtBlock thought={item.thought} label={item.isLive ? undefined : item.label} clock={clock} />;
      case "thought_summary":
        return item.isLive ? (
          <ThinkingIndicator active={true} clock={clock} />
        ) : (
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
            {item.label}
          </Text>
        );
      case "focused_thinking":
        return <ThinkingIndicator active={true} label={item.label} clock={clock} />;
      case "tool_summary": {
        const failed = item.summary.outcome === "failed";
        return (
          <Box flexDirection="column">
            <Text dimColor={!failed}>
              <Text color={toolOutcomeColor(item.summary.outcome, semantic)}>
                {TOOL_STATUS_ICONS[item.summary.outcome]}
              </Text>
              {` ${item.summary.text}`}
            </Text>
            {item.summary.failureLines.map((line, i) => (
              <Box key={i} paddingLeft={2}>
                <Text dimColor wrap="truncate-end">
                  {line}
                </Text>
              </Box>
            ))}
          </Box>
        );
      }
      case "action_group":
      case "collapsed_run":
        return (
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
            {item.summary}
          </Text>
        );
      case "tool_call":
        return (
          <ToolCallPill
            toolCall={item.toolCall}
            workspaceRoot={linkOptions.workspaceRoot}
            fileIcons={linkOptions.fileIcons}
            chatDetail={linkOptions.chatDetail}
            transcriptExpanded={transcriptExpanded}
            width={blockWidth}
          />
        );
      case "text":
        return (
          <FormattedMarkdown
            text={item.text}
            linkOptions={linkOptions}
            contentWidth={blockWidth}
            entryKey={`${entry.id}:${item.key}`}
          />
        );
      case "steps":
        return renderSteps(item.steps);
    }
  };

  const isEmptyStreaming = isStreaming && plan.length === 0 && entry.toolCalls.length === 0;
  const timeLabel = !isStreaming && entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";

  return (
    <Box flexDirection="row" marginBottom={1} gap={1}>
      <Box flexShrink={0}>
        <Text bold color={accent}>
          {entryGutter(entry)}
        </Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0}>
        {isEmptyStreaming ? <ThinkingIndicator active={true} clock={clock} /> : null}
        {plan.map((item) => (
          <Box
            key={item.key}
            ref={item.key.replace(/^bal-text-/, "blk-text-") === matchBlock ? matchRef : undefined}
            flexDirection="column"
            marginTop={item.needsGap ? 1 : 0}
          >
            {renderPlanItem(item)}
          </Box>
        ))}
        {timeLabel.length > 0 ? <Text dimColor>{timeLabel}</Text> : null}
      </Box>
    </Box>
  );
});
