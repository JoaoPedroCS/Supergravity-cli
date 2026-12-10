import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { Text } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { SemanticPalette } from "./semantic-colors.js";
import { supportsHyperlinks } from "./terminal.js";

export { supportsHyperlinks };

const BRACKETED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?\[\d+\]\s+\S/;
const NUMBERED_CHOICE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\[\d+\]|\d+[.)])\s+\S/;
const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*|\[([^\]]+)\]\(([^)\s]+)\))/g;
const HEADING_RE = /^(#{1,3})\s+(.*)$/;

export type TextSegment =
  | { kind: "plain"; value: string }
  | { kind: "bold"; value: string }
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
  | { kind: "code"; lang: string; lines: string[] };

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
    return headingMatch[2] ?? "";
  }
  const segments = parseInlineSegments(line);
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
 * Parse a single markdown line into inline plain, bold, code, and link segments.
 */
export function parseInlineSegments(line: string): TextSegment[] {
  if (line.length === 0) {
    return [];
  }
  if (!line.includes("`") && !line.includes("*") && !line.includes("[")) {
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

/**
 * Render one inline markdown line as an Ink `<Text>` element.
 */
export function renderInlineLine(
  line: string,
  keyPrefix: string,
  linkOptions: LinkRenderOptions,
  semantic: SemanticPalette,
): React.JSX.Element {
  const headingMatch = HEADING_RE.exec(line);
  if (headingMatch) {
    return (
      <Text key={keyPrefix} bold>
        {headingMatch[2]}
      </Text>
    );
  }

  const segments = parseInlineSegments(line);
  if (segments.length === 0) {
    return <Text key={keyPrefix}>{""}</Text>;
  }
  if (segments.length === 1 && segments[0]!.kind === "plain") {
    return <Text key={keyPrefix}>{segments[0]!.value}</Text>;
  }

  return (
    <Text key={keyPrefix}>
      {segments.map((seg, i) => {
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
        if (seg.kind === "link") {
          return (
            <Text key={i} color={semantic.link} underline>
              {formatMarkdownLink(seg.label, seg.url, linkOptions)}
            </Text>
          );
        }
        return seg.value;
      })}
    </Text>
  );
}

/**
 * Split markdown text into alternating prose text and fenced code blocks.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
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
