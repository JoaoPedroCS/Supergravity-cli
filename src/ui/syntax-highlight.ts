import path from "node:path";
import { KEYWORDS, LANG_ALIASES, BUILTIN_TYPES, type HighlightLang } from "./syntax-languages.js";
import type { SemanticPalette } from "./semantic-colors.js";
import type { ColorMode } from "./theme.js";

export type SyntaxTokenKind =
  "plain" | "keyword" | "string" | "number" | "comment" | "type" | "function" | "diffAdd" | "diffRemove" | "diffHunk";

export interface HighlightToken {
  readonly kind: SyntaxTokenKind;
  readonly text: string;
}

export type { HighlightLang };
interface HighlightState {
  inBlockComment: boolean;
  delimiter?: string;
}

interface CachedLineResult extends HighlightState {
  readonly tokens: readonly HighlightToken[];
}

const MAX_CACHE_ENTRIES = 4000;
const lineCache = new Map<string, CachedLineResult>();

function cacheSet(key: string, value: CachedLineResult): void {
  if (lineCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = lineCache.keys().next().value;
    if (oldest !== undefined) {
      lineCache.delete(oldest);
    }
  }
  lineCache.set(key, value);
}

export function normalizeHighlightLang(tag: string): HighlightLang {
  const clean = tag.trim().toLowerCase().replace(/^\./, "").split(/\s+/)[0] ?? "";
  return Object.hasOwn(LANG_ALIASES, clean) ? LANG_ALIASES[clean]! : "plain";
}

export function langFromFilePath(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base === "makefile") {
    return "shell";
  }
  const ext = path.extname(base).slice(1);
  return ext in LANG_ALIASES ? ext : "";
}

export function syntaxTokenColor(kind: SyntaxTokenKind, semantic: SemanticPalette): string | undefined {
  switch (kind) {
    case "keyword":
      return semantic.syntaxKeyword;
    case "string":
      return semantic.syntaxString;
    case "number":
      return semantic.syntaxNumber;
    case "comment":
      return semantic.syntaxComment;
    case "type":
      return semantic.syntaxType;
    case "function":
      return semantic.syntaxFunction;
    case "diffAdd":
      return semantic.diffAdd;
    case "diffRemove":
      return semantic.diffRemove;
    case "diffHunk":
      return semantic.syntaxType;
    default:
      return undefined;
  }
}

function pushToken(tokens: HighlightToken[], kind: SyntaxTokenKind, text: string): void {
  if (text.length === 0) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) {
    tokens[tokens.length - 1] = { kind, text: last.text + text };
  } else {
    tokens.push({ kind, text });
  }
}

function tokenizeDiffLine(line: string): readonly HighlightToken[] {
  if (line.startsWith("+++") || line.startsWith("---")) {
    return [{ kind: "comment", text: line }];
  }
  if (line.startsWith("@@")) {
    return [{ kind: "diffHunk", text: line }];
  }
  if (line.startsWith("+")) {
    return [{ kind: "diffAdd", text: line }];
  }
  if (line.startsWith("-")) {
    return [{ kind: "diffRemove", text: line }];
  }
  return [{ kind: "plain", text: line }];
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function readQuoted(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return line.length;
}

function tokenizeLineUncached(
  line: string,
  lang: Exclude<HighlightLang, "plain" | "diff">,
  state: HighlightState,
): CachedLineResult {
  const tokens: HighlightToken[] = [];
  const len = line.length;
  let i = 0;
  let blockComment = state.inBlockComment;
  let delimiter = state.delimiter;
  if (lang === "markdown" && /^\s*(?:#{1,6} |>|[-*+] |\x60{3})/.test(line))
    return { tokens: [{ kind: "keyword", text: line }], inBlockComment: false };

  const hasCBlockComments = lang === "js" || lang === "systems" || lang === "web" || lang === "sql" || lang === "json";
  const hasSlashLineComment = lang === "js" || lang === "systems" || lang === "json";
  const hasHashComment = lang === "ruby" || lang === "python" || lang === "shell" || lang === "config";
  const hasDashComment = lang === "sql";

  while (i < len) {
    if (blockComment) {
      const end = line.indexOf("*/", i);
      if (end === -1) {
        pushToken(tokens, "comment", line.slice(i));
        return { tokens, inBlockComment: true };
      }
      pushToken(tokens, "comment", line.slice(i, end + 2));
      i = end + 2;
      blockComment = false;
      continue;
    }

    const ch = line[i]!;
    const next = line[i + 1];

    const quote =
      delimiter ??
      (lang === "js" && ch === "`"
        ? ch
        : lang === "python" && (ch === "'" || ch === '"') && line.startsWith(ch.repeat(3), i)
          ? ch.repeat(3)
          : undefined);
    if (quote) {
      let end = i + (delimiter ? 0 : quote.length);
      while (end < len && !line.startsWith(quote, end)) end += line[end] === "\\" ? 2 : 1;
      if (end >= len) {
        pushToken(tokens, "string", line.slice(i));
        return { tokens, inBlockComment: false, delimiter: quote };
      }
      end += quote.length;
      pushToken(tokens, "string", line.slice(i, end));
      i = end;
      delimiter = undefined;
      continue;
    }

    if (hasCBlockComments && ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        pushToken(tokens, "comment", line.slice(i));
        return { tokens, inBlockComment: true };
      }
      pushToken(tokens, "comment", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    if (
      (hasSlashLineComment && ch === "/" && next === "/") ||
      (hasHashComment && ch === "#") ||
      (hasDashComment && ch === "-" && next === "-")
    ) {
      pushToken(tokens, "comment", line.slice(i));
      return { tokens, inBlockComment: false };
    }

    if (ch === '"' || ch === "'") {
      const end = readQuoted(line, i, ch);
      const text = line.slice(i, end);
      if (lang === "json" && ch === '"') {
        let j = end;
        while (j < len && (line[j] === " " || line[j] === "\t")) j += 1;
        pushToken(tokens, line[j] === ":" ? "type" : "string", text);
      } else {
        pushToken(tokens, "string", text);
      }
      i = end;
      continue;
    }

    if (isDigit(ch) || (ch === "." && next !== undefined && isDigit(next))) {
      let end = i + 1;
      while (end < len && /[0-9a-fA-FxXoObB._eE+-]/.test(line[end]!)) {
        if ((line[end] === "+" || line[end] === "-") && line[end - 1] !== "e" && line[end - 1] !== "E") {
          break;
        }
        end += 1;
      }
      pushToken(tokens, "number", line.slice(i, end));
      i = end;
      continue;
    }

    if (lang === "web" && ch === "<" && next && (isIdentStart(next) || next === "/")) {
      let end = i + (next === "/" ? 2 : 1);
      while (end < len && (isIdentPart(line[end]!) || line[end] === "-")) {
        end += 1;
      }
      pushToken(tokens, "keyword", line.slice(i, end));
      i = end;
      continue;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(line[end]!)) {
        end += 1;
      }
      const word = line.slice(i, end);
      if (lang === "json") {
        const isLit = word === "true" || word === "false" || word === "null";
        pushToken(tokens, isLit ? "keyword" : "plain", word);
      } else if (lang === "config") {
        let j = end;
        while (j < len && (line[j] === " " || line[j] === "\t")) j += 1;
        if (line[j] === ":" || line[j] === "=") {
          pushToken(tokens, "type", word);
        } else if (KEYWORDS.config.has(word.toLowerCase())) {
          pushToken(tokens, "keyword", word);
        } else {
          pushToken(tokens, "plain", word);
        }
      } else if (lang === "sql" && KEYWORDS.sql.has(word.toUpperCase())) {
        pushToken(tokens, "keyword", word);
      } else if (KEYWORDS[lang].has(word)) {
        pushToken(tokens, "keyword", word);
      } else if (
        BUILTIN_TYPES.has(word) ||
        (word.length >= 2 && word[0]! >= "A" && word[0]! <= "Z" && /[a-z]/.test(word))
      ) {
        pushToken(tokens, "type", word);
      } else {
        let j = end;
        while (j < len && line[j] === " ") j += 1;
        pushToken(tokens, line[j] === "(" ? "function" : "plain", word);
      }
      i = end;
      continue;
    }

    pushToken(tokens, "plain", ch);
    i += 1;
  }

  return { tokens, inBlockComment: blockComment };
}

export function tokenizeCodeLine(line: string, lang: HighlightLang, inBlockComment = false): CachedLineResult {
  return tokenizeState(line, lang, { inBlockComment });
}
function tokenizeState(line: string, lang: HighlightLang, state: HighlightState): CachedLineResult {
  const { inBlockComment } = state;
  if (line.length === 0) {
    return { tokens: [], inBlockComment, ...(state.delimiter ? { delimiter: state.delimiter } : {}) };
  }
  if (lang === "plain") {
    return { tokens: [{ kind: "plain", text: line }], inBlockComment: false };
  }
  if (lang === "diff") {
    return { tokens: tokenizeDiffLine(line), inBlockComment: false };
  }
  const key = `${state.delimiter ?? ""}:${lang}\0${inBlockComment ? 1 : 0}\0${line}`;
  const hit = lineCache.get(key);
  if (hit) {
    return hit;
  }
  const computed = tokenizeLineUncached(line, lang, state);
  if (line.length <= 8192) cacheSet(key, computed);
  return computed;
}

export function tokenizeCodeLines(
  lines: readonly string[],
  langTag: string,
  colorMode: ColorMode,
): readonly (readonly HighlightToken[])[] {
  const lang = colorMode === "none" ? "plain" : normalizeHighlightLang(langTag);
  if (lang === "plain") {
    return lines.map((line) => (line.length > 0 ? [{ kind: "plain", text: line }] : []));
  }
  const out: (readonly HighlightToken[])[] = [];
  let state: HighlightState = { inBlockComment: false };
  for (const line of lines) {
    const res = tokenizeState(line, lang, state);
    state = res;
    out.push(res.tokens);
  }
  return out;
}
