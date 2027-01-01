import React, { memo, useMemo, useRef } from "react";
import { Box, Text, type DOMElement } from "ink";
import type { TaskStep, TranscriptEntry } from "../types/acp.js";
import { revealHiddenFormat } from "../util/terminal-text.js";
import type { AnimationClock } from "./animation-clock.js";
import {
  formatCodeLangHeader,
  renderSegments,
  tableCellSegments,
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
    const codeBody = (
      <>
        {langHeader ? (
          <Text color={semantic.textFaint} dimColor={colorMode !== "none" && !semantic.textFaint} wrap="truncate">
            {langHeader}
          </Text>
        ) : null}
        {tokenizedLines.map((tokens, lIdx) =>
          tokens.length === 0 ? (
            <Text key={`c-${lIdx}`}> </Text>
          ) : tokens.length === 1 && tokens[0]!.kind === "plain" ? (
            <Text key={`c-${lIdx}`}>{tokens[0]!.text}</Text>
          ) : (
            <Text key={`c-${lIdx}`}>{tokens.map((tok, tIdx) => renderCodeToken(tok, tIdx, semantic))}</Text>
          ),
        )}
      </>
    );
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
        {surfaceBg ? (
          <Box flexDirection="column" backgroundColor={surfaceBg}>
            {codeBody}
          </Box>
        ) : (
          codeBody
        )}
      </Box>
    );
  }

  if (block.kind === "table") {
    const formatCell = (cell: string) => tableCellSegments(cell, inlineLinkOptions);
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
                {renderSegments(line.segments, inlineLinkOptions, semantic, true)}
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
              {line.segments.map((cell, cIdx) => (
                <React.Fragment key={cIdx}>
                  <Text bold={isHeader}> {renderSegments(cell, inlineLinkOptions, semantic, true)} </Text>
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
  startedAt,
  label,
  clock,
}: {
  thought: string;
  startedAt?: number | undefined;
  label?: string;
  clock?: AnimationClock;
}): React.JSX.Element {
  const { semantic } = useTheme();
  const lines = thought.trim().split(/\r?\n/);
  return (
    <Box flexDirection="column">
      {label === undefined ? (
        <ThinkingIndicator active={true} startedAt={startedAt} clock={clock} />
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

  const tail = entry.blocks.at(-1);
  const startedAt = tail?.kind === "thought" ? tail.startedAt : undefined;
  const renderPlanItem = (item: EntryRenderItem): React.JSX.Element => {
    switch (item.kind) {
      case "thought":
        return (
          <ThoughtBlock
            startedAt={startedAt}
            thought={item.thought}
            label={item.isLive ? undefined : item.label}
            clock={clock}
          />
        );
      case "thought_summary":
        return item.isLive ? (
          <ThinkingIndicator startedAt={startedAt} active={true} clock={clock} />
        ) : (
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
            {item.label}
          </Text>
        );
      case "focused_thinking":
        return <ThinkingIndicator active={true} startedAt={startedAt} label={item.label} clock={clock} />;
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
            clock={clock}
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
