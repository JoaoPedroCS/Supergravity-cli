import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { Text } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { SemanticPalette } from "./semantic-colors.js";
import {
  parseTableRowCells,
  parseTableSeparator,
  type TableAlign,
} from "./markdown-table.js";
import { supportsHyperlinks } from "./terminal.js";

export { supportsHyperlinks };

const BRACKETED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?\[\d+\]\s+\S/;
const NUMBERED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+\S/;
const INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[([^\]]+)\]\(([^)\s]+)\)|\*[^*\s](?:[^*\n]*[^*\s])?\*|(?<![A-Za-z0-9_])_[^_\s](?:[^_\n]*[^_\s])?_(?![A-Za-z0-9_]))/g;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)[-*]\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d+[.)])\s+(.*)$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;

export type TextSegment =
  | { kind: "plain"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "italic"; value: string }
  | { kind: "strike"; value: string }
  | { kind: "code"; value: string }
  | { kind: "link"; label: string; url: string };

export interface LinkRenderOptions {
  workspaceRoot?: string;
  hyperlinksEnabled: boolean;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
}

export type MarkdownBlock =
  | { kind: "text"; lines: string[] }
  | { kind: "code"; lang: string; lines: string[] }
  | { kind: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] };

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

function formatInlineSegmentsText(
  text: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string {
  const segments = parseInlineSegments(text);
  if (segments.length === 0) {
    return "";
  }
  if (segments.length === 1 && segments[0]!.kind === "plain") {
    return segments[0]!.value;
  }
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "link") {
      const fileDisplay = formatFileLinkDisplay(seg.url, options.workspaceRoot);
      const display = fileDisplay ?? seg.label;
      out += options.hyperlinksEnabled || fileDisplay !== null ? display : `${display} (${seg.url})`;
    } else {
      out += seg.value;
    }
  }
  return out;
}

/**
 * Return the visible terminal text of one inline markdown line (stripping delimiters
 * and OSC 8 escapes so terminal cell width matches Ink's layout).
 */
export function formatInlineLineText(
  line: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string {
  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    return formatInlineSegmentsText(headingMatch[2] ?? "", options);
  }
  const quoteMatch = BLOCKQUOTE_RE.exec(line);
  if (quoteMatch) {
    return `▎ ${formatInlineSegmentsText(quoteMatch[1] ?? "", options)}`;
  }
  const ulMatch = UNORDERED_LIST_RE.exec(line);
  if (ulMatch) {
    return `${ulMatch[1] ?? ""}• ${formatInlineSegmentsText(ulMatch[2] ?? "", options)}`;
  }
  const olMatch = ORDERED_LIST_RE.exec(line);
  if (olMatch) {
    return `${olMatch[1] ?? ""}${olMatch[2] ?? ""} ${formatInlineSegmentsText(olMatch[3] ?? "", options)}`;
  }
  return formatInlineSegmentsText(line, options);
}

/**
 * Parse a single markdown line into inline plain, bold, italic, strike, code, and link segments.
 */
export function parseInlineSegments(line: string): TextSegment[] {
  if (line.length === 0) {
    return [];
  }
  if (
    !line.includes("`") &&
    !line.includes("*") &&
    !line.includes("_") &&
    !line.includes("~") &&
    !line.includes("[")
  ) {
    return [{ kind: "plain", value: line }];
  }

  const segments: TextSegment[] = [];
  let lastIndex = 0;

  for (const match of line.matchAll(INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ kind: "plain", value: line.slice(lastIndex, idx) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      segments.push({ kind: "code", value: token.slice(1, -1) });
    } else if (token.startsWith("**") && token.endsWith("**")) {
      segments.push({ kind: "bold", value: token.slice(2, -2) });
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      segments.push({ kind: "strike", value: token.slice(2, -2) });
    } else if (match[2] !== undefined && match[3] !== undefined) {
      segments.push({ kind: "link", label: match[2], url: match[3] });
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      segments.push({ kind: "italic", value: token.slice(1, -1) });
    } else {
      segments.push({ kind: "plain", value: token });
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < line.length) {
    segments.push({ kind: "plain", value: line.slice(lastIndex) });
  }

  return segments;
}

function renderSegments(
  segments: readonly TextSegment[],
  linkOptions: LinkRenderOptions,
  semantic: SemanticPalette,
): React.ReactNode {
  return segments.map((seg, i) => {
    if (seg.kind === "code") {
      return (
        <Text key={i} color={semantic.codeInline}>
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
    if (seg.kind === "italic") {
      return (
        <Text key={i} italic>
          {seg.value}
        </Text>
      );
    }
    if (seg.kind === "strike") {
      return (
        <Text key={i} strikethrough>
          {seg.value}
        </Text>
      );
    }
    if (seg.kind === "link") {
      return (
        <Text key={i} color={semantic.link} underline>
          {formatMarkdownLink(seg.label, seg.url, linkOptions)}
        </Text>
      );
    }
    return seg.value;
  });
}

/**
 * Render one inline markdown line as an Ink `<Text>` element.
 */
export function renderInlineLine(
  line: string,
  keyPrefix: string,
  linkOptions: LinkRenderOptions,
  semantic: SemanticPalette,
  accent?: string,
): React.JSX.Element {
  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    const level = headingMatch[1]?.length ?? 1;
    const headingColor = level <= 2 ? accent : semantic.textMuted;
    const segments = parseInlineSegments(headingMatch[2] ?? "");
    return (
      <Text key={keyPrefix} bold color={headingColor}>
        {renderSegments(segments, linkOptions, semantic)}
      </Text>
    );
  }

  const quoteMatch = BLOCKQUOTE_RE.exec(line);
  if (quoteMatch) {
    const segments = parseInlineSegments(quoteMatch[1] ?? "");
    return (
      <Text key={keyPrefix}>
        <Text color={semantic.borderSubtle}>{"▎ "}</Text>
        <Text color={semantic.textMuted}>
          {renderSegments(segments, linkOptions, semantic)}
        </Text>
      </Text>
    );
  }

  const ulMatch = UNORDERED_LIST_RE.exec(line);
  if (ulMatch) {
    const indent = ulMatch[1] ?? "";
    const segments = parseInlineSegments(ulMatch[2] ?? "");
    return (
      <Text key={keyPrefix}>
        <Text color={semantic.textMuted}>{`${indent}• `}</Text>
        {renderSegments(segments, linkOptions, semantic)}
      </Text>
    );
  }

  const olMatch = ORDERED_LIST_RE.exec(line);
  if (olMatch) {
    const indent = olMatch[1] ?? "";
    const marker = olMatch[2] ?? "";
    const segments = parseInlineSegments(olMatch[3] ?? "");
    return (
      <Text key={keyPrefix}>
        <Text color={semantic.textMuted}>{`${indent}${marker} `}</Text>
        {renderSegments(segments, linkOptions, semantic)}
      </Text>
    );
  }

  const segments = parseInlineSegments(line);
  if (segments.length === 0) {
    return <Text key={keyPrefix}>{" "}</Text>;
  }
  if (segments.length === 1 && segments[0]!.kind === "plain") {
    return <Text key={keyPrefix}>{segments[0]!.value}</Text>;
  }

  return (
    <Text key={keyPrefix}>
      {renderSegments(segments, linkOptions, semantic)}
    </Text>
  );
}

function splitTextAndTableBlocks(lines: readonly string[]): MarkdownBlock[] {
  const out: MarkdownBlock[] = [];
  let textBuf: string[] = [];

  const flushText = () => {
    if (textBuf.length > 0) {
      out.push({ kind: "text", lines: textBuf });
      textBuf = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const headerLine = lines[i]!;
    const sepLine = lines[i + 1];
    const headerCells = sepLine !== undefined ? parseTableRowCells(headerLine) : null;
    const alignments =
      headerCells && sepLine !== undefined
        ? parseTableSeparator(sepLine, headerCells.length)
        : null;

    if (headerCells && alignments) {
      flushText();
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j]!;
        if (rowLine.trim().length === 0) {
          break;
        }
        const cells = parseTableRowCells(rowLine);
        if (!cells) {
          break;
        }
        const normalized = Array.from(
          { length: headerCells.length },
          (_, idx) => cells[idx] ?? "",
        );
        rows.push(normalized);
        j += 1;
      }
      out.push({ kind: "table", headers: headerCells, alignments, rows });
      i = j;
      continue;
    }

    textBuf.push(headerLine);
    i += 1;
  }

  flushText();
  return out;
}

export type FenceSegment =
  | { kind: "text"; lines: string[] }
  | { kind: "code"; lang: string; lines: string[] };

/**
 * Split markdown into prose and fenced code. Follows CommonMark fences: ``` or ~~~ runs
 * of three or more, closed only by the same character with a run at least as long. An
 * unclosed fence (still streaming) runs to the end of the text.
 */
export function scanFences(text: string): FenceSegment[] {
  const segments: FenceSegment[] = [];
  let prose: string[] = [];
  let fence: { marker: string; indent: number; lang: string; lines: string[] } | null = null;

  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const close = FENCE_RE.exec(line);
      if (close && close[3]!.trim() === "" && close[2]!.startsWith(fence.marker)) {
        segments.push({ kind: "code", lang: fence.lang, lines: fence.lines });
        fence = null;
      } else {
        fence.lines.push(line.replace(new RegExp(`^ {0,${fence.indent}}`), ""));
      }
      continue;
    }
    const open = FENCE_RE.exec(line);
    const info = open?.[3]?.trim() ?? "";
    if (open && !(open[2]!.startsWith("`") && info.includes("`"))) {
      if (prose.length > 0) {
        segments.push({ kind: "text", lines: prose });
        prose = [];
      }
      fence = { marker: open[2]!, indent: open[1]!.length, lang: info, lines: [] };
    } else {
      prose.push(line);
    }
  }

  if (fence) {
    segments.push({ kind: "code", lang: fence.lang, lines: fence.lines });
  } else if (prose.length > 0) {
    segments.push({ kind: "text", lines: prose });
  }
  return segments;
}

/**
 * Split markdown text into alternating prose text, GFM tables, and fenced code blocks.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks = scanFences(text).flatMap((segment) =>
    segment.kind === "code" ? [segment] : splitTextAndTableBlocks(segment.lines),
  );
  return normalizeBlankLines(blocks);
}

/**
 * Collapse every run of blank lines into one empty spacer line, keep exactly one spacer
 * around code blocks and tables, and drop blank lines at the start and end of the text.
 */
function normalizeBlankLines(blocks: readonly MarkdownBlock[]): MarkdownBlock[] {
  const out: MarkdownBlock[] = [];
  let lines: string[] = [];
  let spacerPending = false;

  for (const block of blocks) {
    if (block.kind === "text") {
      for (const line of block.lines) {
        if (line.trim().length === 0) {
          spacerPending = true;
          continue;
        }
        if (spacerPending && (lines.length > 0 || out.length > 0)) {
          lines.push("");
        }
        spacerPending = false;
        lines.push(line);
      }
      continue;
    }
    if (lines.length > 0 || out.length > 0) {
      lines.push("");
    }
    if (lines.length > 0) {
      out.push({ kind: "text", lines });
      lines = [];
    }
    out.push(block);
    spacerPending = true;
  }

  if (lines.length > 0) {
    out.push({ kind: "text", lines });
  }
  return out;
}
