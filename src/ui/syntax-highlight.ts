import path from "node:path";
import type { SemanticPalette } from "./semantic-colors.js";
import type { ColorMode } from "./theme.js";

export type SyntaxTokenKind =
  "plain" | "keyword" | "string" | "number" | "comment" | "type" | "function" | "diffAdd" | "diffRemove" | "diffHunk";

export interface HighlightToken {
  readonly kind: SyntaxTokenKind;
  readonly text: string;
}

export type HighlightLang =
  "js" | "python" | "shell" | "json" | "systems" | "config" | "sql" | "web" | "diff" | "plain";

const LANG_ALIASES: Readonly<Record<string, HighlightLang>> = {
  ts: "js",
  tsx: "js",
  typescript: "js",
  js: "js",
  jsx: "js",
  javascript: "js",
  mjs: "js",
  cjs: "js",
  py: "python",
  python: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  json: "json",
  jsonc: "json",
  go: "systems",
  golang: "systems",
  rs: "systems",
  rust: "systems",
  c: "systems",
  h: "systems",
  cpp: "systems",
  cc: "systems",
  cxx: "systems",
  hpp: "systems",
  java: "systems",
  yaml: "config",
  yml: "config",
  toml: "config",
  sql: "sql",
  css: "web",
  scss: "web",
  html: "web",
  xml: "web",
  svg: "web",
  diff: "diff",
  patch: "diff",
};

const KEYWORDS: Readonly<Record<Exclude<HighlightLang, "plain" | "diff" | "json">, ReadonlySet<string>>> = {
  js: new Set([
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "of",
    "private",
    "protected",
    "public",
    "readonly",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "var",
    "void",
    "while",
    "yield",
    "as",
    "is",
    "keyof",
    "satisfies",
  ]),
  python: new Set([
    "and",
    "as",
    "assert",
    "async",
    "await",
    "break",
    "class",
    "continue",
    "def",
    "del",
    "elif",
    "else",
    "except",
    "False",
    "finally",
    "for",
    "from",
    "global",
    "if",
    "import",
    "in",
    "is",
    "lambda",
    "None",
    "nonlocal",
    "not",
    "or",
    "pass",
    "raise",
    "return",
    "True",
    "try",
    "while",
    "with",
    "yield",
    "match",
    "case",
  ]),
  shell: new Set([
    "if",
    "then",
    "else",
    "elif",
    "fi",
    "for",
    "in",
    "do",
    "done",
    "while",
    "until",
    "case",
    "esac",
    "function",
    "return",
    "local",
    "export",
    "readonly",
    "unset",
    "shift",
    "exit",
    "true",
    "false",
    "source",
    "echo",
    "cd",
    "set",
  ]),
  systems: new Set([
    "auto",
    "bool",
    "break",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "continue",
    "crate",
    "default",
    "defer",
    "do",
    "double",
    "else",
    "enum",
    "extern",
    "false",
    "final",
    "float",
    "fn",
    "for",
    "func",
    "go",
    "goto",
    "if",
    "impl",
    "import",
    "in",
    "inline",
    "int",
    "interface",
    "let",
    "long",
    "loop",
    "map",
    "match",
    "mod",
    "mut",
    "namespace",
    "new",
    "nil",
    "null",
    "package",
    "private",
    "protected",
    "pub",
    "public",
    "range",
    "ref",
    "return",
    "select",
    "self",
    "Self",
    "short",
    "signed",
    "sizeof",
    "static",
    "struct",
    "super",
    "switch",
    "template",
    "this",
    "throw",
    "trait",
    "true",
    "try",
    "type",
    "typedef",
    "typename",
    "unsigned",
    "unsafe",
    "use",
    "using",
    "var",
    "virtual",
    "void",
    "volatile",
    "where",
    "while",
  ]),
  config: new Set(["true", "false", "null", "yes", "no", "on", "off"]),
  sql: new Set([
    "SELECT",
    "FROM",
    "WHERE",
    "INSERT",
    "INTO",
    "VALUES",
    "UPDATE",
    "SET",
    "DELETE",
    "CREATE",
    "TABLE",
    "INDEX",
    "DROP",
    "ALTER",
    "ADD",
    "JOIN",
    "LEFT",
    "RIGHT",
    "INNER",
    "OUTER",
    "ON",
    "AS",
    "AND",
    "OR",
    "NOT",
    "NULL",
    "IS",
    "IN",
    "LIKE",
    "ORDER",
    "BY",
    "GROUP",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "DISTINCT",
    "UNION",
    "ALL",
    "CASE",
    "WHEN",
    "THEN",
    "ELSE",
    "END",
    "ASC",
    "DESC",
    "PRIMARY",
    "KEY",
    "FOREIGN",
    "REFERENCES",
    "DEFAULT",
    "TRUE",
    "FALSE",
  ]),
  web: new Set([
    "import",
    "from",
    "media",
    "keyframes",
    "supports",
    "important",
    "none",
    "auto",
    "inherit",
    "initial",
    "flex",
    "grid",
    "block",
    "inline",
    "solid",
  ]),
};

const BUILTIN_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "never",
  "unknown",
  "any",
  "object",
  "Promise",
  "Array",
  "Map",
  "Set",
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Omit",
  "Pick",
  "Error",
  "Date",
  "RegExp",
  "Buffer",
  "Uint8Array",
  "int",
  "float",
  "str",
  "list",
  "dict",
  "tuple",
  "set",
  "bytes",
  "bool",
  "i8",
  "i16",
  "i32",
  "i64",
  "u8",
  "u16",
  "u32",
  "u64",
  "usize",
  "isize",
  "f32",
  "f64",
  "Vec",
  "Option",
  "Result",
  "String",
  "Box",
  "Arc",
  "Mutex",
  "size_t",
  "uint32_t",
]);

interface CachedLineResult {
  readonly tokens: readonly HighlightToken[];
  readonly inBlockComment: boolean;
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

/** Normalize a markdown fence tag or file extension to a supported highlighter group. */
export function normalizeHighlightLang(tag: string): HighlightLang {
  const clean = tag.trim().toLowerCase().replace(/^\./, "").split(/\s+/)[0] ?? "";
  return LANG_ALIASES[clean] ?? "plain";
}

/** Infer a normalized language tag from a file path extension. */
export function langFromFilePath(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base === "makefile") {
    return "shell";
  }
  const ext = path.extname(base).slice(1);
  return ext in LANG_ALIASES ? ext : "";
}

/** Map a syntax token kind to its semantic palette color. */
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
  inBlockComment: boolean,
): CachedLineResult {
  const tokens: HighlightToken[] = [];
  const len = line.length;
  let i = 0;
  let blockComment = inBlockComment;

  const hasCBlockComments = lang === "js" || lang === "systems" || lang === "web" || lang === "sql" || lang === "json";
  const hasSlashLineComment = lang === "js" || lang === "systems" || lang === "json";
  const hasHashComment = lang === "python" || lang === "shell" || lang === "config";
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

    // Block comments /* ... */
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

    // Line comments
    if (
      (hasSlashLineComment && ch === "/" && next === "/") ||
      (hasHashComment && ch === "#") ||
      (hasDashComment && ch === "-" && next === "-")
    ) {
      pushToken(tokens, "comment", line.slice(i));
      return { tokens, inBlockComment: false };
    }

    // Strings
    if (ch === '"' || ch === "'" || (lang === "js" && ch === "`")) {
      const end = readQuoted(line, i, ch);
      const text = line.slice(i, end);
      // In JSON, keys before `:` are highlighted as types/properties for contrast.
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

    // Numbers (hex, float, scientific)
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

    // HTML/XML tags in web mode
    if (lang === "web" && ch === "<" && next && (isIdentStart(next) || next === "/")) {
      let end = i + (next === "/" ? 2 : 1);
      while (end < len && (isIdentPart(line[end]!) || line[end] === "-")) {
        end += 1;
      }
      pushToken(tokens, "keyword", line.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, types, function calls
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

/**
 * Tokenize a single line of code with FIFO caching, threading block-comment state.
 */
export function tokenizeCodeLine(line: string, lang: HighlightLang, inBlockComment = false): CachedLineResult {
  if (line.length === 0) {
    return { tokens: [], inBlockComment };
  }
  if (lang === "plain") {
    return { tokens: [{ kind: "plain", text: line }], inBlockComment: false };
  }
  if (lang === "diff") {
    return { tokens: tokenizeDiffLine(line), inBlockComment: false };
  }
  const key = `${lang}\0${inBlockComment ? 1 : 0}\0${line}`;
  const hit = lineCache.get(key);
  if (hit) {
    return hit;
  }
  const computed = tokenizeLineUncached(line, lang, inBlockComment);
  cacheSet(key, computed);
  return computed;
}

/**
 * Tokenize all lines of a code block. Short-circuits immediately when `colorMode === "none"`.
 */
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
  let inBlockComment = false;
  for (const line of lines) {
    const res = tokenizeCodeLine(line, lang, inBlockComment);
    inBlockComment = res.inBlockComment;
    out.push(res.tokens);
  }
  return out;
}
