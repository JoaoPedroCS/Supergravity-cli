import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { cleanTranscriptText, stripTerminalControls } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";
import { parseTableRowCells, parseTableSeparator, type TableAlign } from "./markdown-table.js";
import { cellWidth, truncateCells } from "./text-layout.js";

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
const HOSTISH_LABEL_RE =
  /^(?:(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]*|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]|localhost)(?::\d+)?(?:[/?#]\S*)?$/iu;

export interface TextSegment {
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
  url?: string;
}

type InlineStyle = Omit<TextSegment, "text">;

export interface LinkRenderOptions {
  workspaceRoot?: string;
  hyperlinksEnabled: boolean;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
}

export interface LinkParts {
  text: string;
  host?: string;
  plain?: boolean;
}

export interface ListItem {
  marker: string;
  text: string;
  done: boolean;
}

export type MarkdownBlock =
  | { kind: "text"; lines: string[] }
  | { kind: "code"; lang: string; lines: string[] }
  | { kind: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] };

export type FenceSegment = Exclude<MarkdownBlock, { kind: "table" }>;

export type ClassifiedMarkdownLine =
  | { kind: "hr" }
  | { kind: "heading"; level: number; segments: TextSegment[] }
  | { kind: "blockquote"; segments: TextSegment[] }
  | { kind: "list"; item: ListItem; segments: TextSegment[] }
  | { kind: "text"; segments: TextSegment[] };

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
    return cleanTranscriptText(rel === fsPath ? `${fsPath}${fragment}` : `${rel.split(path.sep).join("/")}${fragment}`);
  } catch {
    return null;
  }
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

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function labelHost(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed.includes("://")) return parseUrl(trimmed)?.host ?? "";
  if (!HOSTISH_LABEL_RE.test(trimmed)) return null;
  return parseUrl(`http://${trimmed}`)?.host ?? "";
}

export function formatLinkParts(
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

export function tableCellSegments(
  cell: string,
  options: Pick<LinkRenderOptions, "workspaceRoot" | "hyperlinksEnabled">,
): TextSegment[] {
  return parseInlineSegments(cell).flatMap((segment) => {
    if (segment.url === undefined) return [segment];
    const parts = formatLinkParts(segment.text, segment.url, options);
    const { url, ...style } = segment;
    return [
      { ...style, text: parts.text, ...(options.hyperlinksEnabled && !parts.plain ? { url } : {}) },
      ...(parts.host ? [{ text: " (" + parts.host + ")" }] : []),
    ];
  });
}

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

export function classifyMarkdownLine(line: string): ClassifiedMarkdownLine {
  if (HORIZONTAL_RULE_RE.test(line)) {
    return { kind: "hr" };
  }
  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    return {
      kind: "heading",
      level: headingMatch[1]!.length,
      segments: parseInlineSegments(headingMatch[2]!),
    };
  }
  const quoteMatch = BLOCKQUOTE_RE.exec(line);
  if (quoteMatch) {
    return {
      kind: "blockquote",
      segments: parseInlineSegments(quoteMatch[1] ?? ""),
    };
  }
  const item = parseListItem(line);
  if (item) {
    return {
      kind: "list",
      item,
      segments: parseInlineSegments(item.text),
    };
  }
  return { kind: "text", segments: parseInlineSegments(line) };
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

export function parseInlineSegments(line: string): TextSegment[] {
  if (line.length === 0) return [];
  if (!INLINE_SYNTAX_RE.test(line) && !INNER_SPACE_RUN_RE.test(line)) return [{ text: line }];
  const segments: TextSegment[] = [];
  parseInlineInto(line, {}, segments);
  return segments;
}

function parseInlineInto(text: string, style: InlineStyle, out: TextSegment[]): void {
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

function trimUrlPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1]!;
    const head = url.slice(0, end);
    const strayParen = last === ")" && head.split(")").length > head.split("(").length;
    if (!/[.,;:!?'"]/.test(last) && !strayParen) break;
    end -= 1;
  }
  return url.slice(0, end);
}

function sameStyle(a: InlineStyle, b: InlineStyle): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.code === b.code && a.url === b.url;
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
  at: number;
  closes: boolean;
}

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
    const alignments = headerCells && sepLine !== undefined ? parseTableSeparator(sepLine, headerCells.length) : null;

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
        const normalized = Array.from({ length: headerCells.length }, (_, idx) => cells[idx] ?? "");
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

function parseFenceOpen(line: string): { marker: string; indent: RegExp; lang: string } | null {
  const open = FENCE_RE.exec(line);
  if (!open) return null;
  const info = open[3]?.trim() ?? "";
  if (open[2]!.startsWith("`") && info.includes("`")) return null;
  return {
    marker: open[2]!,
    indent: new RegExp(`^ {0,${open[1]!.length}}`),
    lang: info,
  };
}

function isFenceClose(line: string, marker: string): boolean {
  const close = FENCE_RE.exec(line);
  return close !== null && close[3]!.trim() === "" && close[2]!.startsWith(marker);
}

export function scanFences(text: string): FenceSegment[] {
  const segments: FenceSegment[] = [];
  let prose: string[] = [];
  let fence: { marker: string; indent: RegExp; lang: string; lines: string[] } | null = null;

  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (isFenceClose(line, fence.marker)) {
        segments.push({ kind: "code", lang: fence.lang, lines: fence.lines });
        fence = null;
      } else {
        fence.lines.push(line.replace(fence.indent, ""));
      }
      continue;
    }
    const open = parseFenceOpen(line);
    if (open) {
      if (prose.length > 0) {
        segments.push({ kind: "text", lines: prose });
        prose = [];
      }
      fence = { ...open, lines: [] };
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

export function formatCodeLangHeader(lang: string, width: number): string {
  const label = stripTerminalControls(lang).replace(/\s+/g, " ").trim();
  if (label.length === 0) return "";
  const header = `── ${label} ──`;
  return cellWidth(label) + 6 <= width ? header : truncateCells(header, width);
}

export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks = scanFences(text).flatMap((segment) =>
    segment.kind === "code" ? [segment] : splitTextAndTableBlocks(segment.lines),
  );
  return normalizeTextLinesFrom(blocks);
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

interface NormalizeCarry {
  spacerPending: boolean;
  hasOutput: boolean;
  prevWasParagraph: boolean;
}

function normalizeTextLinesFrom(
  blocks: readonly MarkdownBlock[],
  initial: NormalizeCarry = { spacerPending: false, hasOutput: false, prevWasParagraph: false },
): MarkdownBlock[] {
  const out: MarkdownBlock[] = [];
  let lines: string[] = [];
  let spacerPending = initial.spacerPending;
  let hasOutput = initial.hasOutput;

  for (const block of blocks) {
    if (block.kind === "text") {
      for (const [index, rawLine] of block.lines.entries()) {
        if (rawLine.trim().length === 0) {
          spacerPending = true;
          continue;
        }
        let line = rawLine;
        const isLastLine = block === blocks.at(-1) && index === block.lines.length - 1;
        const setext = isLastLine ? null : SETEXT_UNDERLINE_RE.exec(line);
        const previous = lines.at(-1);
        const beforePreviousIsParagraph = lines.length >= 2 ? isParagraphLine(lines.at(-2)!) : initial.prevWasParagraph;
        const oneLineParagraph = previous !== undefined && isParagraphLine(previous) && !beforePreviousIsParagraph;
        if (setext && !spacerPending && oneLineParagraph) {
          lines.pop();
          line = `${setext[1]!.startsWith("=") ? "#" : "##"} ${previous.trim()}`;
        }
        const needsSpacer = spacerPending || HEADING_RE.test(line);
        if (needsSpacer && (lines.length > 0 || hasOutput) && lines.at(-1) !== "") {
          lines.push("");
        }
        spacerPending = false;
        lines.push(line);
      }
      continue;
    }
    if (lines.length > 0 || hasOutput) {
      lines.push("");
    }
    if (lines.length > 0) {
      out.push({ kind: "text", lines });
      lines = [];
      hasOutput = true;
    }
    out.push(block);
    hasOutput = true;
    spacerPending = true;
  }

  if (lines.length > 0) {
    out.push({ kind: "text", lines });
  }
  return out;
}

export type KeyedMarkdownBlock = MarkdownBlock & { readonly id: number };

export interface IncrementalMarkdownState {
  readonly source: string;
  readonly generation: number;
  readonly committedOffset: number;
  readonly committedSpacerPending: boolean;
  readonly committedHasOutput: boolean;
  readonly committedPrevWasParagraph: boolean;
  readonly committed: readonly KeyedMarkdownBlock[];
  readonly nextId: number;
  readonly tail: readonly KeyedMarkdownBlock[];
  readonly blocks: readonly KeyedMarkdownBlock[];
}

interface CompleteLine {
  text: string;
  start: number;
  end: number;
}

function collectCompleteLines(suffix: string): CompleteLine[] {
  const lines: CompleteLine[] = [];
  let pos = 0;
  while (pos < suffix.length) {
    const nl = suffix.indexOf("\n", pos);
    if (nl === -1) break;
    const lineEnd = nl > pos && suffix.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push({ text: suffix.slice(pos, lineEnd), start: pos, end: nl + 1 });
    pos = nl + 1;
  }
  return lines;
}

function detachString(value: string): string {
  if (value.length === 0) return "";
  return Buffer.from(value, "utf16le").toString("utf16le");
}

function detachBlock(block: MarkdownBlock): MarkdownBlock {
  if (block.kind === "code") {
    return {
      kind: "code",
      lang: detachString(block.lang),
      lines: block.lines.map(detachString),
    };
  }
  if (block.kind === "table") {
    return {
      kind: "table",
      headers: block.headers.map(detachString),
      alignments: block.alignments,
      rows: block.rows.map((row) => row.map(detachString)),
    };
  }
  return {
    kind: "text",
    lines: block.lines.map(detachString),
  };
}

export function updateIncrementalMarkdown(
  prev: IncrementalMarkdownState | null,
  text: string,
): IncrementalMarkdownState {
  if (prev !== null && text === prev.source) {
    return prev;
  }

  const isAppend = prev !== null && text.length > prev.source.length && text.startsWith(prev.source);
  const generation = prev === null ? 0 : isAppend ? prev.generation : prev.generation + 1;
  const baseCommitted = isAppend ? prev.committed : [];
  let committedOffset = isAppend ? prev.committedOffset : 0;
  let spacerPending = isAppend ? prev.committedSpacerPending : false;
  let hasOutput = isAppend ? prev.committedHasOutput : false;
  let prevWasParagraph = isAppend ? prev.committedPrevWasParagraph : false;
  let nextId = isAppend ? prev.nextId : 0;

  const suffix = text.slice(committedOffset);
  const completeLines = collectCompleteLines(suffix);
  const totalComplete = completeLines.length;

  let nextCommitted: KeyedMarkdownBlock[] | null = null;
  let pendingLines: string[] = [];
  let advanceRel = 0;

  const pushCommitted = (block: MarkdownBlock): void => {
    if (nextCommitted === null) nextCommitted = baseCommitted.slice();
    nextCommitted.push({ ...detachBlock(block), id: nextId++ });
    hasOutput = true;
  };

  const flushPendingLines = (): void => {
    if (pendingLines.length > 0) {
      pushCommitted({ kind: "text", lines: pendingLines });
      pendingLines = [];
    }
  };

  const commitPendingBeforeStop = (stopRel: number): void => {
    if (pendingLines.length > 0) {
      const lastIsPara = isParagraphLine(pendingLines.at(-1)!);
      flushPendingLines();
      prevWasParagraph = !spacerPending && lastIsPara;
    }
    advanceRel = stopRel;
  };

  let i = 0;
  while (i < totalComplete) {
    const raw = completeLines[i]!;

    const fenceOpen = parseFenceOpen(raw.text);
    if (fenceOpen !== null) {
      let closeIdx = -1;
      for (let j = i + 1; j < totalComplete; j += 1) {
        if (isFenceClose(completeLines[j]!.text, fenceOpen.marker)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx === -1) {
        commitPendingBeforeStop(raw.start);
        break;
      }
      if (pendingLines.length > 0 || hasOutput) {
        pendingLines.push("");
      }
      flushPendingLines();
      const codeLines: string[] = [];
      for (let j = i + 1; j < closeIdx; j += 1) {
        codeLines.push(completeLines[j]!.text.replace(fenceOpen.indent, ""));
      }
      pushCommitted({ kind: "code", lang: fenceOpen.lang, lines: codeLines });
      spacerPending = true;
      prevWasParagraph = false;
      advanceRel = completeLines[closeIdx]!.end;
      i = closeIdx + 1;
      continue;
    }

    const headerCells = parseTableRowCells(raw.text);
    if (headerCells !== null) {
      if (i + 1 >= totalComplete) {
        commitPendingBeforeStop(raw.start);
        break;
      }
      const alignments = parseTableSeparator(completeLines[i + 1]!.text, headerCells.length);
      if (alignments !== null) {
        const rows: string[][] = [];
        let j = i + 2;
        while (j < totalComplete) {
          const rowText = completeLines[j]!.text;
          if (rowText.trim().length === 0 || parseFenceOpen(rowText) !== null) break;
          const cells = parseTableRowCells(rowText);
          if (!cells) break;
          rows.push(Array.from({ length: headerCells.length }, (_, idx) => cells[idx] ?? ""));
          j += 1;
        }
        if (j === totalComplete) {
          commitPendingBeforeStop(raw.start);
          break;
        }
        if (pendingLines.length > 0 || hasOutput) {
          pendingLines.push("");
        }
        flushPendingLines();
        pushCommitted({ kind: "table", headers: headerCells, alignments, rows });
        spacerPending = true;
        prevWasParagraph = false;
        advanceRel = completeLines[j - 1]!.end;
        i = j;
        continue;
      }
    }

    if (raw.text.trim().length === 0) {
      flushPendingLines();
      spacerPending = true;
      prevWasParagraph = false;
      advanceRel = raw.end;
      i += 1;
      continue;
    }

    let line = raw.text;
    const setext = SETEXT_UNDERLINE_RE.exec(line);
    const previous = pendingLines.at(-1);
    const beforePreviousIsParagraph =
      pendingLines.length >= 2 ? isParagraphLine(pendingLines.at(-2)!) : prevWasParagraph;
    const prevOneLineParagraph = previous !== undefined && isParagraphLine(previous) && !beforePreviousIsParagraph;
    if (setext && !spacerPending && prevOneLineParagraph) {
      pendingLines.pop();
      line = `${setext[1]!.startsWith("=") ? "#" : "##"} ${previous.trim()}`;
    }

    const lineIsPara = isParagraphLine(line);
    const prevLineIsPara = spacerPending
      ? false
      : pendingLines.length > 0
        ? isParagraphLine(pendingLines.at(-1)!)
        : prevWasParagraph;
    if (lineIsPara && !prevLineIsPara && i + 1 === totalComplete) {
      commitPendingBeforeStop(raw.start);
      break;
    }

    if (HEADING_RE.test(line) && pendingLines.length > 0 && pendingLines.at(-1) !== "") {
      flushPendingLines();
      prevWasParagraph = false;
    }

    const needsSpacer = spacerPending || HEADING_RE.test(line);
    if (needsSpacer && (pendingLines.length > 0 || hasOutput) && pendingLines.at(-1) !== "") {
      pendingLines.push("");
    }
    spacerPending = false;
    pendingLines.push(line);
    i += 1;

    if (i === totalComplete) {
      const lastIsPara = isParagraphLine(pendingLines.at(-1)!);
      flushPendingLines();
      prevWasParagraph = lastIsPara;
      advanceRel = raw.end;
    }
  }

  committedOffset += advanceRel;
  const committed = nextCommitted ?? baseCommitted;

  const tailSource = text.slice(committedOffset);
  let tail: KeyedMarkdownBlock[];
  if (tailSource.length === 0) {
    tail = [];
  } else {
    const rawTailBlocks = scanFences(tailSource).flatMap((segment) =>
      segment.kind === "code" ? [segment] : splitTextAndTableBlocks(segment.lines),
    );
    const normalizedTail = normalizeTextLinesFrom(rawTailBlocks, {
      spacerPending,
      hasOutput,
      prevWasParagraph,
    });
    tail = normalizedTail.map((block, idx) => ({ ...block, id: nextId + idx }));
  }

  const blocks = tail.length === 0 ? committed : committed.length === 0 ? tail : [...committed, ...tail];

  return {
    source: text,
    generation,
    committedOffset,
    committedSpacerPending: spacerPending,
    committedHasOutput: hasOutput,
    committedPrevWasParagraph: prevWasParagraph,
    committed,
    nextId,
    tail,
    blocks,
  };
}
