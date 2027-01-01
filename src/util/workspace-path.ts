import os from "node:os";
import path from "node:path";
import { stripTerminalControls } from "./terminal-text.js";

export function workspaceRelativePath(filePath: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(workspaceRoot, filePath);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) return filePath;
  return filePath.includes("\\") ? rel : rel.split(path.sep).join("/");
}

export function resolveUserPath(raw: string, base: string | (() => string)): string {
  const home = os.homedir();
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))
        ? path.join(home, raw.slice(2))
        : raw;
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(typeof base === "function" ? base() : base, expanded);
}

export function parseAddDirArg(args: string): string {
  const input = args.replace(/[\r\n]+/g, " ").trim();
  const quoted = /^(["'])(.*)\1$/.exec(input);
  const escapes = process.platform === "win32" ? /\\( )/g : /\\(.)/g;
  return quoted?.[2] ?? input.replace(escapes, "$1");
}

export function unquoteAddDirQuery(rawArg: string): { query: string; quote: '"' | "'" | null } {
  const trimmed = rawArg.replace(/[\r\n]+/g, " ").trimStart();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0] as '"' | "'";
    const hasClose = trimmed.length > 1 && trimmed.endsWith(quote);
    return { query: hasClose ? trimmed.slice(1, -1) : trimmed.slice(1), quote };
  }
  const escapes = process.platform === "win32" ? /\\( )/g : /\\(.)/g;
  return { query: trimmed.replace(escapes, "$1"), quote: null };
}

const UNREPRESENTABLE_ADD_DIR_RE = /[\r\n\0\ue000-\uf8ff]/;

export function isRepresentableAddDirPath(dirPath: string): boolean {
  return dirPath.length > 0 && !UNREPRESENTABLE_ADD_DIR_RE.test(dirPath) && stripTerminalControls(dirPath) === dirPath;
}

export function formatAddDirArg(
  dirPath: string,
  options?: { quote?: '"' | "'" | null; trailingSlash?: boolean },
): { text: string; cursorOffset: number } {
  const normalized = dirPath === "~" ? "./~" : dirPath;
  const endsWithSep = normalized.endsWith("/") || (process.platform === "win32" && normalized.endsWith("\\"));
  const suffix = options?.trailingSlash && !endsWithSep ? "/" : "";
  const body = `${normalized}${suffix}`;
  const needsQuote =
    options?.quote !== null && options?.quote !== undefined
      ? true
      : /\s/.test(body) || body.startsWith('"') || body.startsWith("'");
  if (!needsQuote) {
    const text = process.platform === "win32" ? body : body.replace(/\\/g, "\\\\");
    return { text, cursorOffset: text.length };
  }
  const preferred = options?.quote ?? '"';
  const quote = body.includes(preferred) ? (preferred === '"' ? "'" : '"') : preferred;
  const text = `${quote}${body}${quote}`;
  const cursorOffset = options?.trailingSlash ? text.length - 1 : text.length;
  return { text, cursorOffset };
}
