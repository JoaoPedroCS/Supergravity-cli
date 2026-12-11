import path from "node:path";
import React, { memo } from "react";
import { Box, Text } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { toolCallOutcome, type ToolCallOutcome } from "../store/tool-call-model.js";
import type { ToolCallRecord } from "../types/acp.js";
import { iconForPath } from "./file-icons.js";
import { buildCompactDiffPreview, type DetailLine } from "./permission-details.js";
import { resolveSemanticPalette, useTheme, type ColorMode, type SemanticPalette } from "./theme.js";

const TOOL_STATUS_ICONS: Record<ToolCallOutcome, string> = {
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
  toolCall: Pick<ToolCallRecord, "status" | "kind" | "subagent" | "interrupted" | "exitCode">,
  _accent: string | undefined,
  colorMode: ColorMode = "truecolor",
): ToolCallPillStyle {
  const semantic = resolveSemanticPalette(colorMode);
  const category = classifyToolCallCategory(toolCall);
  const categoryColor = categoryGlyphColor(category, semantic);
  const outcome = toolCallOutcome(toolCall);
  const statusIcon = TOOL_STATUS_ICONS[outcome];
  const glyph =
    category === "subagent"
      ? "◇"
      : toolCall.kind
        ? (TOOL_KIND_GLYPHS[toolCall.kind] ?? "·")
        : undefined;

  if (outcome === "succeeded" || outcome === "interrupted") {
    return {
      category,
      statusIcon,
      statusColor: outcome === "succeeded" ? semantic.statusSuccess : semantic.textMuted,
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

/** The bracketed status word after a tool call's header. */
export function toolCallBadge(
  toolCall: Pick<ToolCallRecord, "status" | "interrupted" | "exitCode">,
): string {
  const outcome = toolCallOutcome(toolCall);
  return outcome === "interrupted" || outcome === "failed" ? outcome : toolCall.status;
}

export function relativeToolPath(p: string, workspaceRoot?: string): string {
  if (!workspaceRoot) return p;
  const rel = path.relative(workspaceRoot, p);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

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
          <Text color={semantic.filePath} dimColor={style.labelDim}>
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
          <Text color={semantic.statusError}>{`exit ${toolCall.exitCode}`}</Text>
        ) : null}
        <Text color={style.badgeColor ?? semantic.textFaint} dimColor={style.badgeDim}>
          [{toolCallBadge(toolCall)}]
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
