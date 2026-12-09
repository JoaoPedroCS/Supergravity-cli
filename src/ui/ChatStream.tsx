import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useBoxMetrics, useInput, useStdin, useStdout, type DOMElement } from "ink";
import { extractSteps } from "../store/task-steps.js";
import { TaskChecklist } from "./TaskChecklist.js";
import { iconForPath } from "./file-icons.js";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { extractSgrMouseWheelEvents, supportsHyperlinks } from "./terminal.js";
import {
  extractVisibleLinesFromViewport,
  getSelectionOverlaySlices,
  useChatMouseSelection,
} from "./chat-selection.js";
import { useTheme, type ColorMode } from "./theme.js";
import type { AnimationClock } from "./animation-clock.js";
import { ThinkingIndicator } from "./ThinkingIndicator.js";
import type {
  ToolCallRecord,
  ToolCallStatus,
  TranscriptEntry,
} from "../types/acp.js";

/** Lines scrolled per mouse wheel notch. */
const MOUSE_WHEEL_STEP = 3;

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

export interface ChatStreamProps {
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  hideTrailingChoices: boolean;
  /** Optional node rendered at the very top of the scrollable transcript (e.g. non-sticky header). */
  headerNode?: React.ReactNode;
  /** Whether PageUp/PageDown (and mouse wheel when enabled) scroll the transcript. */
  scrollKeysActive?: boolean;
  /** Whether SGR mouse-wheel scrolling is active (disabled with `--no-mouse`). */
  mouseScrollActive?: boolean;
  /** Workspace root used to display `file://` links as relative paths. */
  workspaceRoot?: string;
  /** Override OSC 8 hyperlink support detection (defaults to terminal env check). */
  hyperlinksEnabled?: boolean;
  /** File-type icon style for tool-call paths (default `unicode`). */
  fileIcons?: FileIconMode;
  /** `focused` collapses thoughts and tool details; `detailed` is the full view (default). */
  chatDetail?: ChatDetail;
  /** Optional animation clock override (primarily for tests). */
  clock?: AnimationClock;
  /** Called with extracted plain text when the user completes a mouse drag selection. */
  onCopySelection?: (text: string) => void;
}

const BRACKETED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?\[\d+\]\s+\S/;
const NUMBERED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+\S/;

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
  | { kind: "code"; value: string }
  | { kind: "link"; label: string; url: string };

interface LinkRenderOptions {
  workspaceRoot?: string;
  hyperlinksEnabled: boolean;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
}

function formatFileLinkDisplay(url: string, workspaceRoot?: string): string | null {
  if (!url.startsWith("file://")) {
    return null;
  }
  try {
    const parsed = new URL(url);
    const fsPath = fileURLToPath(parsed);
    const fragment = parsed.hash || "";
    if (workspaceRoot) {
      const rel = path.relative(workspaceRoot, fsPath);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return `${rel.split(path.sep).join("/")}${fragment}`;
      }
    }
    return `${fsPath}${fragment}`;
  } catch {
    return null;
  }
}

function formatMarkdownLink(
  label: string,
  url: string,
  options: LinkRenderOptions,
): string {
  const fileDisplay = formatFileLinkDisplay(url, options.workspaceRoot);
  const display = fileDisplay ?? label;
  if (options.hyperlinksEnabled) {
    const safeUrl = url.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
    return `\u001b]8;;${safeUrl}\u0007${display}\u001b]8;;\u0007`;
  }
  if (fileDisplay !== null) {
    return fileDisplay;
  }
  return `${display} (${url})`;
}

function parseInlineSegments(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[([^\]]+)\]\(([^)\s]+)\))/g;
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
    } else if (match[2] !== undefined && match[3] !== undefined) {
      segments.push({ kind: "link", label: match[2], url: match[3] });
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < line.length) {
    segments.push({ kind: "plain", value: line.slice(lastIndex) });
  }

  return segments;
}

function renderInlineLine(
  line: string,
  keyPrefix: string,
  linkOptions: LinkRenderOptions,
  accent: string | undefined,
): React.JSX.Element {
  const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
  if (headingMatch) {
    return (
      <Text key={keyPrefix} bold color={accent}>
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
            <Text key={i} color={accent}>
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
        if (seg.kind === "link") {
          return (
            <Text key={i} color={accent} underline>
              {formatMarkdownLink(seg.label, seg.url, linkOptions)}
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

function FormattedMarkdown({
  text,
  linkOptions,
}: {
  text: string;
  linkOptions: LinkRenderOptions;
}): React.JSX.Element {
  const { accent } = useTheme();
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
                <Text key={`c-${lIdx}`} color={accent}>
                  {line}
                </Text>
              ))}
            </Box>
          );
        }
        return (
          <Box key={`b-${bIdx}`} flexDirection="column">
            {block.lines.map((line, lIdx) =>
              renderInlineLine(line, `l-${bIdx}-${lIdx}`, linkOptions, accent),
            )}
          </Box>
        );
      })}
    </Box>
  );
}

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

const TOOL_CATEGORY_COLORS: Record<ToolCallCategory, string> = {
  edit: "yellow",
  execute: "cyan",
  read: "blueBright",
  subagent: "magenta",
  other: "gray",
};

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
  accent: string | undefined,
  colorMode: ColorMode = "truecolor",
): ToolCallPillStyle {
  const noColor = colorMode === "none";
  const category = classifyToolCallCategory(toolCall);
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
      statusColor: noColor ? undefined : "green",
      statusDim: true,
      glyph,
      glyphColor: noColor ? undefined : TOOL_CATEGORY_COLORS[category],
      glyphDim: true,
      labelColor: undefined,
      labelDim: true,
      labelBold: false,
      badgeColor: undefined,
      badgeDim: true,
    };
  }

  const activeColor =
    toolCall.status === "in_progress"
      ? accent
      : toolCall.status === "pending"
        ? "yellow"
        : "red";
  const resolved = noColor ? undefined : activeColor;
  return {
    category,
    statusIcon,
    statusColor: resolved,
    statusDim: false,
    glyph,
    glyphColor: resolved,
    glyphDim: false,
    labelColor: resolved,
    labelDim: false,
    labelBold: false,
    badgeColor: resolved,
    badgeDim: false,
  };
}

function relativeToolPath(p: string, workspaceRoot?: string): string {
  if (!workspaceRoot) return p;
  const rel = path.relative(workspaceRoot, p);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

/** Tool calls shown in the activity dock / frozen checklist instead of as pills. */
const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(["update_steps"]);
/** Hidden only when its steps parsed; a malformed payload stays a plain tool line. */
const isHiddenToolCall = (tc: ToolCallRecord): boolean =>
  HIDDEN_TOOL_NAMES.has(tc.name) && (tc.hasValidSteps ?? extractSteps(tc, {}) !== null);
const FROZEN_CHECKLIST_ROWS = 12;

const OUTPUT_PREVIEW_LINES = 3;
const OUTPUT_PREAMBLE_RE = /^\s*Command exited with code -?\d+\.\s*(?:Command output:\s*)?/;

/** First lines of `rawOutput.output`, defensively: anything but a string yields nothing. */
export function outputPreviewLines(rawOutput: unknown): string[] {
  if (typeof rawOutput !== "object" || rawOutput === null) return [];
  const output = (rawOutput as { output?: unknown }).output;
  if (typeof output !== "string") return [];
  return output
    .replace(OUTPUT_PREAMBLE_RE, "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, OUTPUT_PREVIEW_LINES);
}

function rawCommand(toolCall: ToolCallRecord): string {
  const input = toolCall.rawInput;
  if (typeof input === "object" && input !== null) {
    const cmd = (input as { CommandLine?: unknown }).CommandLine;
    if (typeof cmd === "string" && cmd.trim().length > 0) return cmd;
  }
  return toolCall.title || toolCall.name;
}

function ToolCallPill({
  toolCall,
  workspaceRoot,
  fileIcons,
  chatDetail,
}: {
  toolCall: ToolCallRecord;
  workspaceRoot?: string;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
}): React.JSX.Element {
  const { accent, colorMode } = useTheme();
  const detailed = chatDetail === "detailed";
  const style = resolveToolCallPillStyle(toolCall, accent, colorMode);
  const baseLabel = toolCall.title || toolCall.name;
  const label = toolCall.subagent?.role ?? toolCall.summary ?? baseLabel;
  const failed = typeof toolCall.exitCode === "number" && toolCall.exitCode !== 0;
  const rawPaths = toolCall.diffPaths ?? toolCall.locations ?? [];
  const paths = rawPaths.map((p) => relativeToolPath(p, workspaceRoot));
  const pathLabel =
    paths.length > 0 ? `${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}` : undefined;
  const pathIcon = rawPaths.length > 0 ? iconForPath(rawPaths[0]!, fileIcons) : "";
  const showTitle = toolCall.summary !== undefined && baseLabel.length > 0;
  const outputLines = detailed ? outputPreviewLines(toolCall.rawOutput) : [];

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
        <Text dimColor>{pathIcon ? `${pathIcon} ${pathLabel}` : pathLabel}</Text>
      ) : null}
      {failed ? (
        <Text color={colorMode === "none" ? undefined : "red"}>
          ✗ exit {toolCall.exitCode}
        </Text>
      ) : null}
      <Text color={style.badgeColor} dimColor={style.badgeDim}>
        [{toolCall.status}]
      </Text>
    </Box>
    {detailed && showTitle ? (
      <Box paddingLeft={2}>
        <Text dimColor wrap="truncate-end">
          {rawCommand(toolCall)}
        </Text>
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
}

/**
 * Render model reasoning as a separate dimmed "Thinking…" block, never mixed into the answer.
 */
function ThoughtBlock({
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
}

const TranscriptEntryView = memo(function TranscriptEntryView({
  entry,
  stripChoices,
  isStreaming = false,
  linkOptions,
  clock,
  maxUserWidth,
}: {
  entry: TranscriptEntry;
  stripChoices: boolean;
  isStreaming?: boolean;
  linkOptions: LinkRenderOptions;
  clock?: AnimationClock;
  maxUserWidth?: number;
}): React.JSX.Element {
  const { userBar, accent, dimAccent } = useTheme();
  const displayText = stripChoices
    ? stripTrailingNumberedChoices(entry.text)
    : entry.text;

  if (entry.role === "user") {
    return (
      <Box width="100%" justifyContent="flex-end" marginBottom={1}>
        <Box
          borderStyle="round"
          borderColor={userBar ?? accent ?? dimAccent}
          paddingX={1}
          maxWidth={maxUserWidth}
        >
          <Text bold>{displayText}</Text>
        </Box>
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

  const hasThought = entry.blocks.some(
    (block) => block.kind === "thought" && block.text.trim().length > 0,
  );
  const isEmptyStreaming =
    isStreaming &&
    displayText.length === 0 &&
    !hasThought &&
    entry.toolCalls.length === 0;

  const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));
  let lastTextBlockIdx = -1;
  for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
    if (entry.blocks[i]?.kind === "text") {
      lastTextBlockIdx = i;
      break;
    }
  }

  const renderedBlocks: Array<{ key: string; kind: string; node: React.JSX.Element }> = [];
  let focusedThinkingShown = false;
  for (let i = 0; i < entry.blocks.length; i += 1) {
    const block = entry.blocks[i]!;
    if (block.kind === "thought") {
      const trimmedThought = block.text.trim();
      if (trimmedThought.length > 0 && linkOptions.chatDetail === "focused") {
        if (isStreaming && !focusedThinkingShown) {
          focusedThinkingShown = true;
          renderedBlocks.push({
            key: `blk-thought-${i}`,
            kind: "thought",
            node: <ThinkingIndicator active={isStreaming} clock={clock} />,
          });
        }
      } else if (trimmedThought.length > 0) {
        renderedBlocks.push({
          key: `blk-thought-${i}`,
          kind: "thought",
          node: (
            <ThoughtBlock
              thought={trimmedThought}
              isStreaming={isStreaming}
              clock={clock}
            />
          ),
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
          node: <FormattedMarkdown text={blockText} linkOptions={linkOptions} />,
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
    } else if (block.kind === "tool_call") {
      const tc = toolMap.get(block.toolCallId);
      if (tc && !isHiddenToolCall(tc)) {
        renderedBlocks.push({
          key: `blk-tool-${tc.toolCallId}`,
          kind: "tool_call",
          node: <ToolCallPill
              toolCall={tc}
              workspaceRoot={linkOptions.workspaceRoot}
              fileIcons={linkOptions.fileIcons}
              chatDetail={linkOptions.chatDetail}
            />,
        });
      }
    }
  }

  const placedToolCallIds = new Set(
    entry.blocks.flatMap((block) => (block.kind === "tool_call" ? [block.toolCallId] : [])),
  );
  for (const tc of entry.toolCalls) {
    if (!placedToolCallIds.has(tc.toolCallId) && !isHiddenToolCall(tc)) {
      renderedBlocks.push({
        key: `blk-tool-${tc.toolCallId}`,
        kind: "tool_call",
        node: <ToolCallPill
              toolCall={tc}
              workspaceRoot={linkOptions.workspaceRoot}
              fileIcons={linkOptions.fileIcons}
              chatDetail={linkOptions.chatDetail}
            />,
      });
    }
  }

  return (
    <Box flexDirection="row" marginBottom={1} gap={1}>
      <Text bold color={accent}>
        ◆
      </Text>
      <Box flexDirection="column" flexGrow={1}>
        {isEmptyStreaming ? <ThinkingIndicator active={true} clock={clock} /> : null}
        {renderedBlocks.map((item, idx) => {
          const prev = idx > 0 ? renderedBlocks[idx - 1] : undefined;
          const needsGap =
            prev !== undefined &&
            !(prev.kind === "tool_call" && item.kind === "tool_call");
          return (
            <Box key={item.key} flexDirection="column" marginTop={needsGap ? 1 : 0}>
              {item.node}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
});

/**
 * Render the whole transcript in a scrollable viewport that follows the tail while
 * streaming. PageUp/PageDown scroll; scrolling back to the bottom resumes following.
 * A pending `ask_question` turn has its trailing numbered choices hidden until the
 * picker is answered or dismissed (Esc restores them).
 */
export const ChatStream = memo(function ChatStream({
  entries,
  activeTurn,
  hideTrailingChoices,
  headerNode,
  scrollKeysActive = true,
  mouseScrollActive = true,
  workspaceRoot,
  hyperlinksEnabled,
  fileIcons = "unicode",
  chatDetail = "detailed",
  clock,
  onCopySelection,
}: ChatStreamProps): React.JSX.Element {
  const linkOptions = useMemo<LinkRenderOptions>(
    () => ({
      workspaceRoot,
      hyperlinksEnabled: hyperlinksEnabled ?? supportsHyperlinks(),
      fileIcons,
      chatDetail,
    }),
    [workspaceRoot, hyperlinksEnabled, fileIcons, chatDetail],
  );
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const viewport = useBoxMetrics(viewportRef);
  const content = useBoxMetrics(contentRef);

  // null = follow the tail; otherwise the pinned top row of the viewport.
  const [pinnedTop, setPinnedTop] = useState<number | null>(null);

  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const stdoutColumns = (stdout as { columns?: number } | undefined)?.columns ?? 80;
  const contentWidth =
    viewport.hasMeasured && viewport.width > 0 ? viewport.width : stdoutColumns;
  const maxUserWidth = computeUserBubbleMaxWidth(contentWidth);
  const maxScroll = Math.max(0, content.height - viewport.height);
  const maxScrollRef = useRef(maxScroll);
  maxScrollRef.current = maxScroll;
  const offsetTop = pinnedTop === null ? maxScroll : Math.min(pinnedTop, maxScroll);
  const rowsBelow = maxScroll - offsetTop;

  // Ink drops unrecognized CSI sequences (including SGR mouse reports) before `useInput`,
  // so observe mouse wheel events from `stdin` data events directly.
  useEffect(() => {
    if (!scrollKeysActive || !mouseScrollActive || !stdin) {
      return undefined;
    }
    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      const events = extractSgrMouseWheelEvents(chunk);
      if (events.length === 0) {
        return;
      }
      setPinnedTop((prev) => {
        const limit = maxScrollRef.current;
        let current = prev === null ? limit : Math.min(prev, limit);
        for (const dir of events) {
          current =
            dir === "up"
              ? Math.max(0, current - MOUSE_WHEEL_STEP)
              : Math.min(limit, current + MOUSE_WHEEL_STEP);
        }
        return current >= limit ? null : current;
      });
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [stdin, scrollKeysActive, mouseScrollActive]);

  const selection = useChatMouseSelection({
    enabled: scrollKeysActive && mouseScrollActive,
    stdin,
    viewportRef,
    getVisibleLines: () => extractVisibleLinesFromViewport(viewportRef.current),
    onSelectCopy: onCopySelection,
  });
  const selectionSlices = selection
    ? getSelectionOverlaySlices(extractVisibleLinesFromViewport(viewportRef.current), selection)
    : [];

  useInput(
    (_input, key) => {
      if (!key.pageUp && !key.pageDown) {
        return;
      }
      const page = Math.max(1, viewport.height - 1);
      if (key.pageUp) {
        setPinnedTop(Math.max(0, offsetTop - page));
        return;
      }
      const nextTop = offsetTop + page;
      setPinnedTop(nextTop >= maxScroll ? null : nextTop);
    },
    { isActive: scrollKeysActive },
  );

  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
  const holdLastEntry =
    hideTrailingChoices &&
    activeTurn === null &&
    lastEntry !== undefined &&
    lastEntry.role === "assistant";

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      overflow="hidden"
    >
      <Box
        ref={viewportRef}
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
        contentOffsetY={offsetTop}
      >
        <Box ref={contentRef} flexDirection="column" flexShrink={0}>
          {headerNode ?? null}
          {entries.map((entry, index) => (
            <TranscriptEntryView
              key={entry.id}
              entry={entry}
              stripChoices={
                entry.hideNumberedChoices === true ||
                (holdLastEntry && index === entries.length - 1)
              }
              linkOptions={linkOptions}
              clock={clock}
              maxUserWidth={entry.role === "user" ? maxUserWidth : undefined}
            />
          ))}
          {activeTurn ? (
            <TranscriptEntryView
              entry={activeTurn}
              stripChoices={
                hideTrailingChoices || activeTurn.hideNumberedChoices === true
              }
              isStreaming={true}
              linkOptions={linkOptions}
              clock={clock}
              maxUserWidth={activeTurn.role === "user" ? maxUserWidth : undefined}
            />
          ) : null}
        </Box>
      </Box>
      {selectionSlices.map((slice) => (
        <Box
          key={`sel-${slice.row}`}
          position="absolute"
          top={slice.row}
          left={slice.col}
        >
          <Text inverse>{slice.text}</Text>
        </Box>
      ))}
      {rowsBelow > 0 ? (
        <Text color="yellow" wrap="truncate">
          ↓ {rowsBelow} more lines · PgDn to scroll, PgUp for earlier
        </Text>
      ) : null}
    </Box>
  );
});
