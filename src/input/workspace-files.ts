import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fuzzyFilter } from "../util/fuzzy.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SKIPPED_SEGMENTS = new Set([".git", "node_modules"]);

/** Workspace-relative POSIX entry (`path` has no leading `./` or trailing `/`). */
export interface WorkspaceEntry {
  path: string;
  isDir: boolean;
}

/** Byte/code-unit range of an active `@token` mention including `@`. */
export interface ActiveMention {
  start: number;
  end: number;
  query: string;
}

interface CacheEntry {
  entries: WorkspaceEntry[];
  expiresAt: number;
}

const workspaceCache = new Map<string, CacheEntry>();

/** Clear the per-workspace file listing cache (intended for tests). */
export function clearWorkspaceFileCache(): void {
  workspaceCache.clear();
}

/**
 * Find the active `@mention` ending at `cursor`, or `null` when `@` is mid-word
 * (such as `user@example.com`), preceded by non-whitespace, or closed by whitespace.
 */
export function findActiveMention(value: string, cursor: number): ActiveMention | null {
  const clampedCursor = Math.max(0, Math.min(cursor, value.length));
  for (let i = clampedCursor - 1; i >= 0; i -= 1) {
    const ch = value[i]!;
    if (/\s/.test(ch)) {
      break;
    }
    if (ch === "@") {
      if (i === 0 || /\s/.test(value[i - 1]!)) {
        return {
          start: i,
          end: clampedCursor,
          query: value.slice(i + 1, clampedCursor),
        };
      }
      return null;
    }
  }
  const lineStart = value.lastIndexOf("\n", clampedCursor - 1) + 1;
  const linePrefix = value.slice(lineStart, clampedCursor);
  const quotedAt = linePrefix.lastIndexOf('@"');
  if (
    quotedAt !== -1 &&
    (quotedAt === 0 || /\s/.test(linePrefix[quotedAt - 1]!)) &&
    !linePrefix.slice(quotedAt + 2).includes('"')
  ) {
    return {
      start: lineStart + quotedAt,
      end: clampedCursor,
      query: linePrefix.slice(quotedAt + 1),
    };
  }
  return null;
}

/** Format a workspace entry as a plain `@path` mention token. */
export function formatMentionInsertion(entry: WorkspaceEntry): string {
  const hasSpace = /\s/.test(entry.path);
  if (entry.isDir) {
    return hasSpace ? `@"${entry.path}/"` : `@${entry.path}/`;
  }
  return hasSpace ? `@"${entry.path}" ` : `@${entry.path} `;
}

/**
 * Fuzzy-filter workspace entries by `query`, stripping a leading `"` if present
 * and prioritizing direct children when `query` ends with `/`.
 */
export function filterWorkspaceEntries(
  entries: readonly WorkspaceEntry[],
  query: string,
  limit?: number,
): WorkspaceEntry[] {
  const normalizedQuery = query.startsWith('"') ? query.slice(1) : query;
  const matched = fuzzyFilter(entries, normalizedQuery, (entry) =>
    entry.isDir ? `${entry.path}/` : entry.path,
  );

  let ordered = matched;
  if (normalizedQuery.endsWith("/")) {
    const directChildren: WorkspaceEntry[] = [];
    const deeperDescendants: WorkspaceEntry[] = [];
    const others: WorkspaceEntry[] = [];
    for (const entry of matched) {
      if (entry.path.startsWith(normalizedQuery)) {
        const rest = entry.path.slice(normalizedQuery.length);
        if (!rest.includes("/")) {
          directChildren.push(entry);
        } else {
          deeperDescendants.push(entry);
        }
      } else {
        others.push(entry);
      }
    }
    ordered = [...directChildren, ...deeperDescendants, ...others];
  }

  if (limit === undefined) {
    return ordered;
  }
  return ordered.slice(0, Math.max(0, limit));
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function shouldSkipRelPath(relPath: string): boolean {
  if (relPath.length === 0) {
    return true;
  }
  return relPath.split("/").some((segment) => SKIPPED_SEGMENTS.has(segment));
}

function buildEntriesFromFiles(filePaths: readonly string[], maxEntries: number): WorkspaceEntry[] {
  const dirSet = new Set<string>();
  const fileSet = new Set<string>();

  for (const raw of filePaths) {
    if (fileSet.size + dirSet.size >= maxEntries) {
      break;
    }
    const rel = normalizeRelPath(raw);
    if (shouldSkipRelPath(rel)) {
      continue;
    }
    fileSet.add(rel);

    let slashIdx = rel.indexOf("/");
    while (slashIdx !== -1) {
      const parent = rel.slice(0, slashIdx);
      if (parent.length > 0 && !dirSet.has(parent)) {
        if (fileSet.size + dirSet.size >= maxEntries) {
          break;
        }
        dirSet.add(parent);
      }
      slashIdx = rel.indexOf("/", slashIdx + 1);
    }
  }

  const entries: WorkspaceEntry[] = [
    ...Array.from(dirSet, (dirPath) => ({ path: dirPath, isDir: true })),
    ...Array.from(fileSet, (filePath) => ({ path: filePath, isDir: false })),
  ];
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries.slice(0, maxEntries);
}

async function listViaGit(
  workspaceRoot: string,
  maxEntries: number,
  timeoutMs: number,
): Promise<WorkspaceEntry[] | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", workspaceRoot, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER_BYTES, encoding: "utf8" },
    );
    const files = stdout.split("\0").filter((item) => item.length > 0);
    return buildEntriesFromFiles(files, maxEntries);
  } catch {
    return null;
  }
}

async function listViaReaddir(
  workspaceRoot: string,
  maxEntries: number,
): Promise<WorkspaceEntry[]> {
  const entries: WorkspaceEntry[] = [];
  const queue: string[] = [""];

  while (queue.length > 0 && entries.length < maxEntries) {
    const relDir = queue.shift()!;
    const absDir = relDir.length === 0 ? workspaceRoot : path.join(workspaceRoot, relDir);
    let dirents;
    try {
      dirents = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (entries.length >= maxEntries) {
        break;
      }
      if (SKIPPED_SEGMENTS.has(dirent.name)) {
        continue;
      }
      const relPath = relDir.length === 0 ? dirent.name : `${relDir}/${dirent.name}`;
      if (dirent.isDirectory()) {
        entries.push({ path: relPath, isDir: true });
        queue.push(relPath);
      } else if (dirent.isFile() || dirent.isSymbolicLink()) {
        entries.push({ path: relPath, isDir: false });
      }
    }
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

/**
 * List workspace files and parent directories for `@` mention autocomplete.
 * Uses `git ls-files` in git repos and falls back to bounded `fs.readdir`,
 * skipping `.git` and `node_modules`. Never throws; caches per root for 5 s.
 */
export async function listWorkspaceEntries(
  workspaceRoot: string,
  options?: { maxEntries?: number; timeoutMs?: number },
): Promise<WorkspaceEntry[]> {
  if (!workspaceRoot) {
    return [];
  }
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheKey = path.resolve(workspaceRoot);
  const now = Date.now();
  const cached = workspaceCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.entries.slice(0, maxEntries);
  }

  try {
    const gitEntries = await listViaGit(workspaceRoot, maxEntries, timeoutMs);
    const entries = gitEntries ?? (await listViaReaddir(workspaceRoot, maxEntries));
    workspaceCache.set(cacheKey, {
      entries,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    return entries;
  } catch {
    return [];
  }
}
