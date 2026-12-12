import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { Box, Text } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { SemanticPalette } from "./semantic-colors.js";
import {
  parseTableRowCells,
  parseTableSeparator,
  type TableAlign,
} from "./markdown-table.js";
import { supportsHyperlinks } from "./terminal.js";
import { cellWidth, truncateCells } from "./text-layout.js";
import { cleanTranscriptText, stripTerminalControls } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";

export { supportsHyperlinks };

const BRACKETED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?\[\d+\]\s+\S/;
const NUMBERED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+\S/;
const INLINE_SYNTAX_RE = /[`*_~[\\]|https?:\/\//;
const INNER_SPACE_RUN_RE = /\S[ \t]{2}/;
const ESCAPABLE_RE = /[!-/:-@[-`{-~]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const IDENTIFIER_RE = /^[\p{L}\p{N}_]+$/u;
const LINK_TARGET_RE = /^\]\(((?:[^()\s]|\([^()\s]*\))+)\)/;
const BARE_URL_RE = /https?:\/\/[^\s<>`]+/y;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)[-*+]\s+(.*)$/;
const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;
const HORIZONTAL_RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-{3,})[ \t]*$/;
const BULLETS = ["•", "◦", "▪"] as const;
const ORDERED_LIST_RE = /^(\s*)(\d+[.)])\s+(.*)$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** A run of inline text with the styles of every markdown span that encloses it. */
export interface TextSegment {
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
  /** Link target; `text` is the link label. */
  url?: string;
}

type InlineStyle = Omit<TextSegment, "text">;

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
    const rel = workspaceRelativePath(fsPath, workspaceRoot);
    // Decoding can turn `%E2%80%AE` or `%1B` into a real character, so clean what is shown.
    return cleanTranscriptText(rel === fsPath ? `${fsPath}${fragment}` : `${rel.split(path.sep).join("/")}${fragment}`);
  } catch {
    return null;
  }
}

function formatMarkdownLink(
  label: string,
  url: string,
  options: LinkRenderOptions,
): string {
  const parts = formatLinkParts(label, url, options);
  return options.hyperlinksEnabled && !parts.plain
    ? `\u001b]8;;${stripTerminalControls(url)}\u0007${parts.text}\u001b]8;;\u0007`
    : parts.text;
}

function formatInlineSegmentsText(
  text: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string {
  let out = "";
  for (const seg of parseInlineSegments(text)) {
    out += seg.url === undefined ? seg.text : formatLinkText(seg.text, seg.url, options);
  }
  return out;
}

// A label that names a host: `host.tld`, an IPv4 or bracketed IPv6 address, or localhost,
// with an optional port and path. Plain words ("the docs") never match.
const HOSTISH_LABEL_RE =
  /^(?:(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]*|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]|localhost)(?::\d+)?(?:[/?#]\S*)?$/iu;

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** The host a URL-looking label names, `""` when it looks like a URL but doesn't parse, else null. */
function labelHost(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed.includes("://")) return parseUrl(trimmed)?.host ?? "";
  if (!HOSTISH_LABEL_RE.test(trimmed)) return null;
  return parseUrl(`http://${trimmed}`)?.host ?? "";
}

interface LinkParts {
  /** The text inside the hyperlink. */
  text: string;
  /** The target's real host, shown after the link when the label names another host. */
  host?: string;
  /** Show the link as text only: the label looks like a URL but the target has no host. */
  plain?: boolean;
}

function formatLinkParts(
  label: string,
  url: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): LinkParts {
  const fileDisplay = formatFileLinkDisplay(url, options.workspaceRoot);
  if (fileDisplay !== null) return { text: fileDisplay };
  if (!options.hyperlinksEnabled) return { text: label === url ? label : `${label} (${url})` };
  const named = labelHost(label);
  if (named === null) return { text: label };
  const target = parseUrl(url);
  if (!target || target.host.length === 0) {
    return { text: `${label} (${cleanTranscriptText(url)})`, plain: true };
  }
  // `URL.host` is lowercased, punycoded and keeps a non-default port.
  return named === target.host ? { text: label } : { text: label, host: cleanTranscriptText(target.host) };
}

function formatLinkText(
  label: string,
  url: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string {
  const parts = formatLinkParts(label, url, options);
  return parts.host === undefined ? parts.text : `${parts.text} (${parts.host})`;
}

/**
 * Return the visible terminal text of one inline markdown line (stripping delimiters
 * and OSC 8 escapes so terminal cell width matches Ink's layout).
 */
export function formatInlineLineText(
  line: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string {
  if (HORIZONTAL_RULE_RE.test(line)) {
    return "";
  }
  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    return formatInlineSegmentsText(headingMatch[2] ?? "", options);
  }
  const quoteMatch = BLOCKQUOTE_RE.exec(line);
  if (quoteMatch) {
    return `│ ${formatInlineSegmentsText(quoteMatch[1] ?? "", options)}`;
  }
  const item = parseListItem(line);
  if (item) {
    return `${item.marker} ${formatInlineSegmentsText(item.text, options)}`;
  }
  return formatInlineSegmentsText(line, options);
}

interface ListItem {
  /** Indent plus bullet, number or checkbox, without the trailing space. */
  marker: string;
  text: string;
  done: boolean;
}

function parseListItem(line: string): ListItem | null {
  const ulMatch = UNORDERED_LIST_RE.exec(line);
  if (ulMatch) {
    const indent = ulMatch[1]!;
    const task = TASK_ITEM_RE.exec(ulMatch[2]!);
    if (task) {
      const done = task[1] !== " ";
      return { marker: `${indent}${done ? "☑" : "☐"}`, text: task[2]!, done };
    }
    const bullet = BULLETS[Math.floor(indent.length / 2) % BULLETS.length]!;
    return { marker: `${indent}${bullet}`, text: ulMatch[2]!, done: false };
  }
  const olMatch = ORDERED_LIST_RE.exec(line);
  if (olMatch) {
    return { marker: `${olMatch[1]!}${olMatch[2]!}`, text: olMatch[3]!, done: false };
  }
  return null;
}

/**
 * Parse one markdown line into styled runs. Spans nest (`**use `x`**`), backslash escapes
 * punctuation, code spans close on a backtick run of the same length, and `_`/`__` only
 * open and close at word boundaries so snake_case stays plain.
 */
export function parseInlineSegments(line: string): TextSegment[] {
  if (line.length === 0) return [];
  if (!INLINE_SYNTAX_RE.test(line) && !INNER_SPACE_RUN_RE.test(line)) return [{ text: line }];
  const segments: TextSegment[] = [];
  parseInlineInto(line, {}, segments);
  return segments;
}

function parseInlineInto(text: string, style: InlineStyle, out: TextSegment[]): void {
  // A failed search stays failed for every later opener up to where it stopped, so caching
  // the last scan per delimiter keeps lines full of unmatched openers linear.
  const scans = new Map<string, CloserScan>();
  const findCloser = (from: number, delimiter: string): number => {
    let scan = scans.get(delimiter);
    if (scan === undefined || from < scan.from || from >= scan.at) {
      scan = scanForCloser(text, from, delimiter);
      scans.set(delimiter, scan);
    }
    return scan.closes ? scan.at : -1;
  };
  const push = (value: string, spanStyle: InlineStyle = style) => {
    if (value.length === 0) return;
    const last = out.at(-1);
    if (last && last.url === undefined && sameStyle(last, spanStyle)) {
      last.text += value;
    } else {
      out.push({ text: value, ...spanStyle });
    }
  };

  let i = 0;
  let seenContent = false;
  while (i < text.length) {
    const ch = text[i]!;
    const isSpace = ch === " " || ch === "\t";
    // Ink keeps the extra spaces of a run as the indent of the next wrapped row.
    if (isSpace && seenContent && (text[i - 1] === " " || text[i - 1] === "\t")) {
      i += 1;
      continue;
    }
    seenContent ||= !isSpace;
    if (ch === "\\" && ESCAPABLE_RE.test(text[i + 1] ?? "")) {
      push(text[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = backtickRunLength(text, i);
      const close = findBacktickRun(text, i + run, run);
      if (close === -1) {
        push(text.slice(i, i + run));
        i += run;
      } else {
        push(trimCodeSpan(text.slice(i + run, close)), { ...style, code: true });
        i = close + run;
      }
      continue;
    }
    if (ch === "[") {
      const labelEnd = findCloser(i + 1, "]");
      const target = labelEnd === -1 ? null : LINK_TARGET_RE.exec(text.slice(labelEnd));
      if (target && labelEnd > i + 1) {
        const label = parseInlineSegments(text.slice(i + 1, labelEnd));
        push(label.map((seg) => seg.text).join(""), { ...style, url: target[1]! });
        i = labelEnd + target[0].length;
        continue;
      }
    }
    if (ch === "h" && !WORD_CHAR_RE.test(text[i - 1] ?? "")) {
      BARE_URL_RE.lastIndex = i;
      const bareUrl = BARE_URL_RE.exec(text);
      if (bareUrl) {
        const url = trimUrlPunctuation(bareUrl[0]);
        push(url, { ...style, url });
        i += url.length;
        continue;
      }
    }
    const delimiter = emphasisDelimiter(text, i);
    if (delimiter) {
      const close = findCloser(i + delimiter.length, delimiter);
      if (close !== -1 && !(delimiter === "__" && IDENTIFIER_RE.test(text.slice(i + 2, close)))) {
        const spanStyle: InlineStyle =
          delimiter === "~~"
            ? { strike: true }
            : { ...(delimiter.length >= 2 && { bold: true }), ...(delimiter.length !== 2 && { italic: true }) };
        parseInlineInto(text.slice(i + delimiter.length, close), { ...style, ...spanStyle }, out);
        i = close + delimiter.length;
        continue;
      }
    }
    push(ch);
    i += 1;
  }
}

/** Drop sentence punctuation after a bare URL, and a `)` that closes text around it. */
function trimUrlPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1]!;
    const head = url.slice(0, end);
    const strayParen =
      last === ")" && head.split(")").length > head.split("(").length;
    if (!/[.,;:!?'"]/.test(last) && !strayParen) break;
    end -= 1;
  }
  return url.slice(0, end);
}

function sameStyle(a: InlineStyle, b: InlineStyle): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.url === b.url
  );
}

function backtickRunLength(text: string, from: number): number {
  let end = from;
  while (text[end] === "`") end += 1;
  return end - from;
}

function findBacktickRun(text: string, from: number, length: number): number {
  for (let i = from; i < text.length; ) {
    const run = text[i] === "`" ? backtickRunLength(text, i) : 0;
    if (run === length) return i;
    i += Math.max(1, run);
  }
  return -1;
}

function trimCodeSpan(value: string): string {
  return value.length > 2 && value.startsWith(" ") && value.endsWith(" ") && value.trim() !== ""
    ? value.slice(1, -1)
    : value;
}

/** The emphasis delimiter that can open at `i`: `***`, `**`, `__`, `~~`, `*` or `_`. */
function emphasisDelimiter(text: string, i: number): string | null {
  const ch = text[i]!;
  if (ch !== "*" && ch !== "_" && ch !== "~") return null;
  const run = text[i + 1] !== ch ? 1 : ch === "*" && text[i + 2] === ch ? 3 : 2;
  const delimiter = ch.repeat(run);
  if (delimiter === "~") return null;
  const next = text[i + delimiter.length] ?? "";
  if (next === "" || /\s/.test(next)) return null;
  if (ch === "_" && WORD_CHAR_RE.test(text[i - 1] ?? "")) return null;
  return delimiter;
}

interface CloserScan {
  from: number;
  /** Where the scan stopped: a closer, an opener that blocks the span, or the end of text. */
  at: number;
  closes: boolean;
}

/**
 * Scan for the delimiter that closes a span opened before `from`, skipping escapes and
 * code spans. Emphasis closers need a non-space before them; `_` closers also need a word
 * boundary after. A single `*`/`_` stops at a new opener of the same kind, so `5*3 and *em*`
 * leaves the first `*` literal.
 */
function scanForCloser(text: string, from: number, delimiter: string): CloserScan {
  const ch = delimiter[0]!;
  for (let i = from; i < text.length; ) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      const run = backtickRunLength(text, i);
      const close = findBacktickRun(text, i + run, run);
      i = close === -1 ? i + run : close + run;
      continue;
    }
    if (delimiter === "]" && text[i] === "]") return { from, at: i, closes: true };
    if (text.startsWith(delimiter, i) && i > from && delimiter !== "]") {
      const isolated = delimiter.length > 1 || (text[i - 1] !== ch && text[i + 1] !== ch);
      const after = text[i + delimiter.length] ?? "";
      if (isolated && !/\s/.test(text[i - 1]!) && !(ch === "_" && WORD_CHAR_RE.test(after))) {
        return { from, at: i, closes: true };
      }
      if (isolated && delimiter.length === 1 && /\s/.test(text[i - 1]!) && after !== "" && !/\s/.test(after)) {
        return { from, at: i, closes: false };
      }
    }
    i += 1;
  }
  return { from, at: text.length, closes: false };
}

function renderSegments(
  segments: readonly TextSegment[],
  linkOptions: LinkRenderOptions,
  semantic: SemanticPalette,
): React.ReactNode {
  return segments.map((seg, i) => {
    if (!seg.bold && !seg.italic && !seg.strike && !seg.code && seg.url === undefined) {
      return seg.text;
    }
    const color =
      seg.code ? semantic.codeInline : seg.url !== undefined ? semantic.link : undefined;
    const styled = (
      <Text
        key={i}
        bold={seg.bold}
        italic={seg.italic}
        strikethrough={seg.strike}
        underline={seg.url !== undefined}
        color={color}
      >
        {seg.url === undefined ? seg.text : formatMarkdownLink(seg.text, seg.url, linkOptions)}
      </Text>
    );
    const host = seg.url === undefined ? undefined : formatLinkParts(seg.text, seg.url, linkOptions).host;
    if (host === undefined) return styled;
    // Outside the hyperlink, so the revealed host is not itself clickable.
    return (
      <React.Fragment key={i}>
        {styled}
        <Text dimColor>{` (${host})`}</Text>
      </React.Fragment>
    );
  });
}

/**
 * Render one inline markdown line as one Ink row.
 */
export function renderInlineLine(
  line: string,
  keyPrefix: string,
  linkOptions: LinkRenderOptions,
  semantic: SemanticPalette,
): React.JSX.Element {
  if (HORIZONTAL_RULE_RE.test(line)) {
    return (
      <Box
        key={keyPrefix}
        width="100%"
        borderStyle="single"
        borderTop
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={semantic.borderSubtle}
      />
    );
  }

  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    const level = headingMatch[1]!.length;
    const segments = parseInlineSegments(headingMatch[2]!);
    return (
      <Text
        key={keyPrefix}
        bold
        underline={level === 1}
        // h1/h2 stay in the default foreground, never the model accent.
        color={level <= 2 ? undefined : semantic.textMuted}
      >
        {segments.length === 0 ? " " : renderSegments(segments, linkOptions, semantic)}
      </Text>
    );
  }

  const quoteMatch = BLOCKQUOTE_RE.exec(line);
  if (quoteMatch) {
    const segments = parseInlineSegments(quoteMatch[1] ?? "");
    return (
      <Text key={keyPrefix}>
        <Text color={semantic.borderSubtle}>{"│ "}</Text>
        <Text color={semantic.textMuted}>
          {renderSegments(segments, linkOptions, semantic)}
        </Text>
      </Text>
    );
  }

  const item = parseListItem(line);
  if (item) {
    return (
      <Text key={keyPrefix} dimColor={item.done}>
        <Text color={semantic.textMuted}>{`${item.marker} `}</Text>
        {renderSegments(parseInlineSegments(item.text), linkOptions, semantic)}
      </Text>
    );
  }

  const segments = parseInlineSegments(line);
  if (segments.length === 0) {
    return <Text key={keyPrefix}>{" "}</Text>;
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

export type FenceSegment = Exclude<MarkdownBlock, { kind: "table" }>;

/**
 * Split markdown into prose and fenced code. Follows CommonMark fences: ``` or ~~~ runs
 * of three or more, closed only by the same character with a run at least as long. An
 * unclosed fence (still streaming) runs to the end of the text.
 */
export function scanFences(text: string): FenceSegment[] {
  const segments: FenceSegment[] = [];
  let prose: string[] = [];
  let fence: { marker: string; indent: RegExp; lang: string; lines: string[] } | null = null;

  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const close = FENCE_RE.exec(line);
      if (close && close[3]!.trim() === "" && close[2]!.startsWith(fence.marker)) {
        segments.push({ kind: "code", lang: fence.lang, lines: fence.lines });
        fence = null;
      } else {
        fence.lines.push(line.replace(fence.indent, ""));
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
      fence = {
        marker: open[2]!,
        indent: new RegExp(`^ {0,${open[1]!.length}}`),
        lang: info,
        lines: [],
      };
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
 * The one-row header above a fenced code block that names its language, cut to `width`
 * cells so it never wraps. Empty when the fence has no language.
 */
export function formatCodeLangHeader(lang: string, width: number): string {
  const label = stripTerminalControls(lang).replace(/\s+/g, " ").trim();
  if (label.length === 0) return "";
  const header = `── ${label} ──`;
  // The rules are non-ASCII, so measure only the label to stay on the ASCII fast path.
  return cellWidth(label) + 6 <= width ? header : truncateCells(header, width);
}

/**
 * Split markdown text into alternating prose text, GFM tables, and fenced code blocks.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks = scanFences(text).flatMap((segment) =>
    segment.kind === "code" ? [segment] : splitTextAndTableBlocks(segment.lines),
  );
  return normalizeTextLines(blocks);
}

function isParagraphLine(line: string): boolean {
  return (
    line.length > 0 &&
    !HORIZONTAL_RULE_RE.test(line) &&
    !HEADING_RE.test(line) &&
    !BLOCKQUOTE_RE.test(line) &&
    parseListItem(line) === null
  );
}

/**
 * Collapse every run of blank lines into one empty spacer line, keep exactly one spacer
 * around code blocks and tables and before headings, turn the setext underline of a
 * one-line paragraph into a heading, and drop blank lines at the start and end of the text.
 */
function normalizeTextLines(blocks: readonly MarkdownBlock[]): MarkdownBlock[] {
  const out: MarkdownBlock[] = [];
  let lines: string[] = [];
  let spacerPending = false;

  for (const block of blocks) {
    if (block.kind === "text") {
      for (const [index, rawLine] of block.lines.entries()) {
        if (rawLine.trim().length === 0) {
          spacerPending = true;
          continue;
        }
        let line = rawLine;
        // The last line may still be streaming (`-` before ` item`), so it never underlines.
        const isLastLine = block === blocks.at(-1) && index === block.lines.length - 1;
        const setext = isLastLine ? null : SETEXT_UNDERLINE_RE.exec(line);
        const previous = lines.at(-1);
        const beforePrevious = lines.at(-2);
        const oneLineParagraph =
          previous !== undefined &&
          isParagraphLine(previous) &&
          (beforePrevious === undefined || !isParagraphLine(beforePrevious));
        if (setext && !spacerPending && oneLineParagraph) {
          lines.pop();
          line = `${setext[1]!.startsWith("=") ? "#" : "##"} ${previous.trim()}`;
        }
        const needsSpacer = spacerPending || HEADING_RE.test(line);
        if (needsSpacer && (lines.length > 0 || out.length > 0) && lines.at(-1) !== "") {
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
