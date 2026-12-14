import path from "node:path";
import React, { memo } from "react";
import { Box, Text } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { toolCallOutcome, type ToolCallOutcome } from "../store/tool-call-model.js";
import type { ToolCallRecord } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";
import { iconForPath } from "./file-icons.js";
import { buildCompactDiffPreview, type DetailLine } from "./permission-details.js";
import { cellWidth, truncateCells, truncateMiddleCells } from "./text-layout.js";
import { wrapTextInkCompat } from "./chat-selection-paint.js";
import wrapAnsi from "wrap-ansi";
import { commandLines, EXPANDED_MAX_LINES, toolCallCommand, toolOutputPreview } from "./tool-output.js";

export { EXPANDED_MAX_LINES, toolCallCommand } from "./tool-output.js";
import { resolveSemanticPalette, useTheme, type ColorMode, type SemanticPalette } from "./theme.js";

export const TOOL_STATUS_ICONS: Record<ToolCallOutcome, string> = {
  running: "●",
  pending: "◐",
  succeeded: "✓",
  failed: "✗",
  interrupted: "⊘",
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

function categoryGlyphColor(category: ToolCallCategory, semantic: SemanticPalette): string | undefined {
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
export function classifyToolCallCategory(toolCall: Pick<ToolCallRecord, "kind" | "subagent">): ToolCallCategory {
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

/** Color of a settled outcome's status mark. */
export function toolOutcomeColor(
  outcome: "succeeded" | "failed" | "interrupted",
  semantic: SemanticPalette,
): string | undefined {
  if (outcome === "failed") return semantic.statusError;
  return outcome === "succeeded" ? semantic.statusSuccess : semantic.textMuted;
}

/** Resolve muted category-tinted styles for completed pills and crisp highlights for active/failed ones. */
export function resolveToolCallPillStyle(
  toolCall: Pick<ToolCallRecord, "status" | "kind" | "subagent" | "interrupted" | "exitCode">,
  colorMode: ColorMode = "truecolor",
  palette?: SemanticPalette,
): ToolCallPillStyle {
  const semantic = palette ?? resolveSemanticPalette(colorMode);
  const category = classifyToolCallCategory(toolCall);
  const categoryColor = categoryGlyphColor(category, semantic);
  const outcome = toolCallOutcome(toolCall);
  const statusIcon = TOOL_STATUS_ICONS[outcome];
  const glyph = category === "subagent" ? "◇" : toolCall.kind ? (TOOL_KIND_GLYPHS[toolCall.kind] ?? "·") : undefined;

  if (outcome === "succeeded" || outcome === "interrupted") {
    return {
      category,
      statusIcon,
      statusColor: toolOutcomeColor(outcome, semantic),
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

  if (outcome === "running") {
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

  const stateColor = outcome === "pending" ? semantic.statusWarning : semantic.statusError;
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

/** The words that follow a tool header; the status icon alone covers running and success. */
export function toolCallStatusWord(
  toolCall: Pick<ToolCallRecord, "status" | "interrupted" | "exitCode">,
): string | undefined {
  switch (toolCallOutcome(toolCall)) {
    case "pending":
      return "awaiting approval";
    case "interrupted":
      return "interrupted";
    case "failed":
      return toolCall.status === "failed" ? "failed" : undefined;
    default:
      return undefined;
  }
}

const normalizeLabel = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function isNearDuplicate(a: string, b: string): boolean {
  const x = normalizeLabel(a);
  const y = normalizeLabel(b);
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
}

interface ToolCallHeader {
  label: string;
  /** First touched path, shown when the label doesn't already name it. */
  pathLabel?: string;
  /** The raw command under the header in detailed views, unless it repeats the label or file. */
  commandLine?: string;
  /** Raw first path, for its file icon, when `pathLabel` is shown. */
  iconPath?: string;
}

/** Untrusted text as one printable row: its first non-empty line, with ` …` if more follow. */
export function oneLine(text: string): string {
  const lines = cleanTranscriptText(text, { keepLayout: true })
    .replace(/\t/g, " ")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return lines.length > 1 ? `${lines[0]} …` : (lines[0] ?? "");
}

export function toolCallHeader(toolCall: ToolCallRecord, workspaceRoot?: string): ToolCallHeader {
  const baseLabel = oneLine(toolCall.title || toolCall.name);
  const label = oneLine(toolCall.subagent?.role ?? toolCall.summary ?? baseLabel);
  const rawPaths = toolCall.diffPaths ?? toolCall.diffs?.map((diff) => diff.path) ?? toolCall.locations ?? [];
  const paths = rawPaths.map((p) => oneLine(workspaceRelativePath(p, workspaceRoot)));
  const fullPath = paths.length > 0 ? `${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}` : undefined;
  const pathLabel =
    fullPath && !label.includes(fullPath) && (toolCall.diffs || !baseLabel.includes(fullPath)) ? fullPath : undefined;
  const command = toolCall.summary !== undefined && baseLabel.length > 0 ? oneLine(rawCommand(toolCall)) : undefined;
  const fileName = paths.length > 0 ? normalizeLabel(path.basename(paths[0]!)) : "";
  const commandLine =
    command && !isNearDuplicate(command, label) && !(fileName.length > 0 && normalizeLabel(command).includes(fileName))
      ? command
      : undefined;
  return { label, pathLabel, commandLine, iconPath: pathLabel ? rawPaths[0] : undefined };
}

/**
 * Lines shown under a tool row: command output in detailed views, and at every detail level
 * why a failed call failed (see `toolOutputPreview`).
 */
export function toolResultLines(toolCall: ToolCallRecord, detailed: boolean, expanded: boolean): string[] {
  return toolOutputPreview(toolCall, detailed, expanded).rows;
}

function rawCommand(toolCall: ToolCallRecord): string {
  return toolCallCommand(toolCall) ?? (toolCall.title || toolCall.name);
}

/** Hard-wrap rows to `width` cells, keeping their indentation. */
function wrapRows(lines: readonly string[], width: number): string[] {
  const w = Math.max(1, width);
  return lines.flatMap((line) =>
    line.length === 0 || cellWidth(line) <= w
      ? [line]
      : wrapAnsi(line, w, { trim: false, hard: true, wordWrap: false }).split("\n"),
  );
}

export const CODE_RAIL_BORDER = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▎",
} as const;

const INLINE_DIFF_DETAILED_MAX_LINES = 8;
const INLINE_DIFF_BALANCED_MAX_LINES = 4;

export function resolveInlineDiffMaxLines(chatDetail: ChatDetail, transcriptExpanded: boolean): number {
  if (transcriptExpanded) return EXPANDED_MAX_LINES;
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

const MIN_PATH_WIDTH = 6;

/**
 * Fit label and path into `width` cells: the label keeps at least half the room, the path is
 * cut in the middle, and a path with too little room left is dropped.
 */
function fitHeader(label: string, pathText: string | undefined, width: number): { label: string; pathText?: string } {
  const labelWidth = cellWidth(label);
  if (!pathText) return { label: truncateCells(label, width) };
  if (labelWidth + 1 + cellWidth(pathText) <= width) return { label, pathText };
  const fittedLabel = truncateCells(
    label,
    Math.min(labelWidth, Math.max(Math.ceil(width / 2), width - 1 - cellWidth(pathText))),
  );
  const pathWidth = width - 1 - cellWidth(fittedLabel);
  return pathWidth >= MIN_PATH_WIDTH
    ? { label: fittedLabel, pathText: truncateMiddleCells(pathText, pathWidth) }
    : { label: truncateCells(label, width) };
}

interface ToolRowOptions {
  workspaceRoot?: string;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
  transcriptExpanded?: boolean;
  colorMode: ColorMode;
  semantic?: SemanticPalette;
}

/** Fit the header without building or highlighting a diff when choosing a viewer target. */
export function fittedToolHeader(
  toolCall: ToolCallRecord,
  width: number,
  options: Pick<ToolRowOptions, "workspaceRoot" | "fileIcons" | "colorMode" | "semantic">,
  diffPreview?: { added: number; removed: number } | null,
) {
  const style = resolveToolCallPillStyle(toolCall, options.colorMode, options.semantic);
  const header = toolCallHeader(toolCall, options.workspaceRoot);
  const pathIcon = header.iconPath ? iconForPath(header.iconPath, options.fileIcons) : "";
  const added = diffPreview?.added ? `+${diffPreview.added}` : "";
  const removed = diffPreview?.removed ? `−${diffPreview.removed}` : "";
  const exitText = toolCall.exitCode || (toolCall.local && toolCall.exitCode === 0) ? `exit ${toolCall.exitCode}` : "";
  const statusWord = toolCall.local && toolCall.interrupted ? "stopped" : (toolCallStatusWord(toolCall) ?? "");
  const suffix = [added, removed, exitText, statusWord].filter((part) => part.length > 0);
  const prefixWidth = cellWidth(`${style.statusIcon} ${style.glyph ? `${style.glyph} ` : ""}`);
  const suffixWidth = suffix.length > 0 ? 1 + cellWidth(suffix.join(" ")) : 0;
  const labelWidth = width - prefixWidth - suffixWidth;
  const fitted = fitHeader(
    diffPreview && !header.pathLabel ? truncateMiddleCells(header.label, labelWidth) : header.label,
    header.pathLabel && (pathIcon ? `${pathIcon} ${header.pathLabel}` : header.pathLabel),
    labelWidth,
  );
  return {
    style,
    label: fitted.label,
    pathText: fitted.pathText,
    added,
    removed,
    exitText,
    statusWord,
    commandLine: header.commandLine,
  };
}

/** Everything a tool row shows, fitted to `width` columns; shared by the row and its plain text. */
function toolRowModel(toolCall: ToolCallRecord, width: number, options: ToolRowOptions) {
  const expanded = options.transcriptExpanded ?? false;
  const detailed = options.chatDetail === "detailed" || expanded;
  const diffPreview =
    toolCall.diffs && toolCall.diffs.length > 0
      ? buildCompactDiffPreview(toolCall.diffs, {
          width: width - 2,
          maxLines: resolveInlineDiffMaxLines(options.chatDetail, expanded),
          colorMode: options.colorMode,
          ...(options.semantic ? { semantic: options.semantic } : {}),
          workspaceRoot: options.workspaceRoot,
        })
      : null;
  const header = fittedToolHeader(toolCall, width, options, diffPreview);
  const command = expanded && header.style.category === "execute" ? toolCallCommand(toolCall) : null;
  return {
    ...header,
    commandRows:
      command !== null
        ? wrapRows(commandLines(command), width - 2)
        : detailed && header.commandLine
          ? [header.commandLine]
          : [],
    diffPreview: diffPreview && diffPreview.lines.length > 0 ? diffPreview : null,
    diffHint: diffPreview ? diffHintText(diffPreview, expanded) : null,
    outputLines: toolResultLines(toolCall, detailed, expanded),
  };
}

/**
 * What the row says about diff rows it does not show. It offers Ctrl+O only when expanding
 * shows more, `/view` when even the expanded row is capped, and never offers rows that were
 * not kept (a diff over the memory cap).
 */
export function diffHintText(
  preview: { lines: readonly unknown[]; omittedLines: number; discardedLines: number },
  expanded: boolean,
): string | null {
  if (preview.omittedLines > 0) {
    const total = preview.lines.length + preview.omittedLines;
    const how = expanded
      ? "/view to see them"
      : total <= EXPANDED_MAX_LINES
        ? "ctrl+o to expand"
        : "ctrl+o to expand · /view for all";
    const loss = preview.discardedLines > 0 ? ` · ${preview.discardedLines} lines not kept` : "";
    return `… +${preview.omittedLines} more diff lines (${how})${loss}`;
  }
  if (preview.discardedLines > 0) {
    return `… ${preview.discardedLines} more diff lines were not kept (too large)`;
  }
  return null;
}

/** The rows a tool call renders as, in plain text: used for its height and for copying it. */
export function toolCallPlainLines(
  toolCall: ToolCallRecord,
  width: number,
  options: Omit<ToolRowOptions, "colorMode">,
): string[] {
  const row = toolRowModel(toolCall, width, { ...options, colorMode: "none" });
  const header = [
    row.style.statusIcon,
    row.style.glyph,
    row.label,
    row.pathText,
    row.added,
    row.removed,
    row.exitText,
    row.statusWord,
  ].filter((part) => part !== undefined && part.length > 0);
  const indentWidth = Math.max(1, width - 2);
  const lines = [truncateCells(header.join(" "), width)];
  for (const command of row.commandRows) lines.push(`  ${truncateCells(command, indentWidth)}`);
  if (row.diffPreview) {
    const diffText = row.diffPreview.lines.map((line) => line.text);
    if (row.diffHint) diffText.push(row.diffHint);
    for (const text of diffText) {
      const wrapped = wrapTextInkCompat(text.length > 0 ? text : " ", indentWidth);
      lines.push(...wrapped.map((line) => `▎ ${line}`));
    }
  }
  lines.push(...row.outputLines.map((line) => `  ${truncateCells(line, indentWidth)}`));
  return lines;
}

export const ToolCallPill = memo(function ToolCallPill({
  toolCall,
  workspaceRoot,
  fileIcons,
  chatDetail,
  transcriptExpanded = false,
  width,
}: {
  toolCall: ToolCallRecord;
  workspaceRoot?: string;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
  transcriptExpanded?: boolean;
  /** Columns available to the row; the header is fitted to one line of this width. */
  width: number;
}): React.JSX.Element {
  const { colorMode, semantic } = useTheme();
  const row = toolRowModel(toolCall, width, {
    workspaceRoot,
    fileIcons,
    chatDetail,
    transcriptExpanded,
    colorMode,
    semantic,
  });
  const { style, label, pathText, added, removed, exitText, statusWord, commandRows } = row;
  const { diffPreview, diffHint, outputLines } = row;

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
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
        ) : null}{" "}
        <Text color={style.labelColor} dimColor={style.labelDim} bold={style.labelBold}>
          {label}
        </Text>
        {pathText ? (
          <Text color={semantic.filePath} dimColor={style.labelDim}>
            {` ${pathText}`}
          </Text>
        ) : null}
        {added ? <Text color={semantic.diffAdd}>{` ${added}`}</Text> : null}
        {removed ? <Text color={semantic.diffRemove}>{` ${removed}`}</Text> : null}
        {exitText ? <Text color={semantic.statusError}>{` ${exitText}`}</Text> : null}
        {statusWord ? (
          <Text color={style.badgeColor ?? semantic.textFaint} dimColor={style.badgeDim}>
            {` ${statusWord}`}
          </Text>
        ) : null}
      </Text>
      {commandRows.map((command, i) => (
        <Box key={`c-${i}`} paddingLeft={2}>
          <Text color={style.category === "execute" ? semantic.command : undefined} dimColor wrap="truncate-end">
            {command.length > 0 ? command : " "}
          </Text>
        </Box>
      ))}
      {diffPreview ? (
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
          {diffHint ? (
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {diffHint}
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
