import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gitEnvForFolder } from "../acp/workspace.js";
import { fuzzyFilter, fuzzyScore } from "../util/fuzzy.js";
import {
  formatAddDirArg,
  isRepresentableAddDirPath,
  parseAddDirArg,
  resolveUserPath,
  unquoteAddDirQuery,
} from "../util/workspace-path.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const SKIPPED_SEGMENTS = new Set([".git", "node_modules"]);
const MANAGED_WORKTREES = ".sgy/worktrees";
const MAX_CACHED_ROOTS = 16;
export const LINE_COUNT_MAX_BYTES = 1024 * 1024;
const LINE_COUNT_CHUNK_BYTES = 64 * 1024;
const COMPLETE_RANGE_RE = /^#L([1-9]\d*)(?:-([1-9]\d*))?$/;
const PARTIAL_RANGE_RE = /^#(?:L(?:([1-9]\d*)-)?)?$/;

export interface WorkspaceEntry {
  path: string;
  isDir: boolean;
  lowerPath?: string;
}

export interface ActiveMention {
  start: number;
  end: number;
  query: string;
}

export interface MentionRange {
  start: number;
  end?: number;
  raw: string;
}

export interface ParsedMentionQuery {
  pathQuery: string;
  range?: MentionRange;
  partialRange?: boolean;
  literalQuery: string;
}

export interface WorkspaceListing {
  entries: WorkspaceEntry[];
  complete: boolean;
  source: "git" | "readdir";
  rest?: readonly string[];
}

interface CacheEntry {
  listing: WorkspaceListing;
  expiresAt: number;
}

const workspaceCache = new Map<string, CacheEntry>();

export function clearWorkspaceFileCache(): void {
  workspaceCache.clear();
}

export function findActiveMention(value: string, cursor: number): ActiveMention | null {
  const clampedCursor = Math.max(0, Math.min(cursor, value.length));
  const lineStart = value.lastIndexOf("\n", clampedCursor - 1) + 1;
  const lineEndRaw = value.indexOf("\n", clampedCursor);
  const lineEnd = lineEndRaw === -1 ? value.length : lineEndRaw;
  const line = value.slice(lineStart, lineEnd);
  const col = clampedCursor - lineStart;

  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i]!)) {
      i += 1;
      continue;
    }
    const tokenStart = i;
    if (line[i] === "@" && line[i + 1] === '"') {
      const closeQuote = line.indexOf('"', i + 2);
      if (closeQuote === -1) {
        i = Math.max(i + 2, col);
      } else {
        i = closeQuote + 1;
      }
      while (i < line.length && !/\s/.test(line[i]!)) {
        i += 1;
      }
      const tokenEnd = i;
      if (col >= tokenStart + 1 && col <= tokenEnd) {
        return {
          start: lineStart + tokenStart,
          end: lineStart + tokenEnd,
          query: line.slice(tokenStart + 1, tokenEnd),
        };
      }
      continue;
    }
    while (i < line.length && !/\s/.test(line[i]!)) {
      i += 1;
    }
    const tokenEnd = i;
    if (line[tokenStart] === "@" && col >= tokenStart + 1 && col <= tokenEnd) {
      return {
        start: lineStart + tokenStart,
        end: lineStart + tokenEnd,
        query: line.slice(tokenStart + 1, tokenEnd),
      };
    }
  }
  return null;
}

function parseRangeSuffix(suffix: string): { range?: MentionRange; partialRange?: boolean } | null {
  const complete = COMPLETE_RANGE_RE.exec(suffix);
  if (complete) {
    const start = Number(complete[1]);
    const end = complete[2] !== undefined ? Number(complete[2]) : undefined;
    if (!Number.isSafeInteger(start)) return null;
    if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return null;
    return {
      range: end !== undefined ? { start, end, raw: `#L${start}-${end}` } : { start, raw: `#L${start}` },
    };
  }
  const partial = PARTIAL_RANGE_RE.exec(suffix);
  if (partial) {
    if (partial[1] !== undefined && !Number.isSafeInteger(Number(partial[1]))) return null;
    return { partialRange: true };
  }
  return null;
}

export function parseMentionRange(query: string): ParsedMentionQuery {
  if (query.startsWith('"')) {
    const closeQuote = query.indexOf('"', 1);
    if (closeQuote === -1) {
      const pathQuery = query.slice(1);
      return { pathQuery, literalQuery: pathQuery };
    }
    const basePath = query.slice(1, closeQuote);
    const afterQuote = query.slice(closeQuote + 1);
    const literalQuery = basePath + afterQuote;
    if (basePath.length > 0 && afterQuote.startsWith("#")) {
      const parsed = parseRangeSuffix(afterQuote);
      if (parsed) {
        return { pathQuery: basePath, ...parsed, literalQuery };
      }
    }
    return { pathQuery: literalQuery, literalQuery };
  }

  const hashIdx = query.lastIndexOf("#");
  if (hashIdx > 0) {
    const basePath = query.slice(0, hashIdx);
    const suffix = query.slice(hashIdx);
    const parsed = parseRangeSuffix(suffix);
    if (parsed) {
      return { pathQuery: basePath, ...parsed, literalQuery: query };
    }
  }
  return { pathQuery: query, literalQuery: query };
}

export function formatMentionInsertion(entry: WorkspaceEntry, range?: MentionRange): string {
  const hasSpace = /\s/.test(entry.path);
  if (entry.isDir) {
    return hasSpace ? `@"${entry.path}/"` : `@${entry.path}/`;
  }
  const suffix = range ? range.raw : "";
  return hasSpace ? `@"${entry.path}"${suffix} ` : `@${entry.path}${suffix} `;
}

export interface WorkspaceFilterOptions {
  dirtyPaths?: ReadonlySet<string>;
}

const DIRTY_PATH_BONUS = 200;
const BASENAME_MATCH_BONUS = 1_000;

export function normalizeDirtyPathsForWorkspace(
  repoRoot: string,
  files: readonly { path: string }[],
  workspaceRoot: string,
): Set<string> {
  const dirty = new Set<string>();
  const resolvedWorkspace = path.resolve(workspaceRoot);
  for (const file of files) {
    if (!file.path) continue;
    const absFile = path.resolve(repoRoot, ...file.path.split("/"));
    const rel = path.relative(resolvedWorkspace, absFile);
    if (rel.length === 0 || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      continue;
    }
    dirty.add(rel.split(path.sep).join("/"));
  }
  return dirty;
}

export function filterWorkspaceEntries(
  entries: readonly WorkspaceEntry[],
  query: string,
  limit?: number,
  options?: WorkspaceFilterOptions,
): WorkspaceEntry[] {
  if (limit !== undefined && limit <= 0) {
    return [];
  }
  const dirtyPaths = options?.dirtyPaths;
  const hasDirty = dirtyPaths !== undefined && dirtyPaths.size > 0;
  const normalizedQuery = normalizeMentionQuery(query);
  if (normalizedQuery.length === 0) {
    const cap = limit === undefined ? entries.length : Math.max(0, limit);
    if (!hasDirty) {
      return entries.slice(0, cap);
    }
    const dirty: WorkspaceEntry[] = [];
    const clean: WorkspaceEntry[] = [];
    for (const entry of entries) {
      if (dirtyPaths.has(entry.path)) {
        dirty.push(entry);
        if (dirty.length >= cap) return dirty;
      } else if (dirty.length + clean.length < cap) {
        clean.push(entry);
      }
    }
    return [...dirty, ...clean].slice(0, cap);
  }
  const drillDown = normalizedQuery.endsWith("/");
  const checkBasename = !normalizedQuery.includes("/");
  const scoreBonus =
    checkBasename || hasDirty
      ? (entry: WorkspaceEntry): number => {
          let bonus = 0;
          if (checkBasename) {
            const name = baseName(entry.path);
            const nameScore = fuzzyScore(normalizedQuery, name);
            if (nameScore !== null) {
              bonus += nameScore + BASENAME_MATCH_BONUS;
            }
          }
          if (hasDirty && dirtyPaths.has(entry.path)) {
            bonus += DIRTY_PATH_BONUS;
          }
          return bonus;
        }
      : undefined;
  const matched = fuzzyFilter(
    entries,
    normalizedQuery,
    (entry) => (entry.isDir ? `${entry.path}/` : entry.path),
    (entry) => {
      const lower = entry.lowerPath ?? entry.path.toLowerCase();
      return entry.isDir ? `${lower}/` : lower;
    },
    drillDown ? undefined : limit,
    scoreBonus,
  );

  let ordered = matched;
  if (drillDown) {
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

function isManagedWorktreePath(relPath: string): boolean {
  return relPath === MANAGED_WORKTREES || relPath.startsWith(`${MANAGED_WORKTREES}/`);
}

function shouldSkipRelPath(relPath: string): boolean {
  if (relPath.length === 0 || isManagedWorktreePath(relPath)) {
    return true;
  }
  let segmentStart = 0;
  for (let i = 0; i <= relPath.length; i += 1) {
    if (i === relPath.length || relPath[i] === "/") {
      if (SKIPPED_SEGMENTS.has(relPath.slice(segmentStart, i))) {
        return true;
      }
      segmentStart = i + 1;
    }
  }
  return false;
}

function makeEntry(entryPath: string, isDir: boolean): WorkspaceEntry {
  return { path: entryPath, isDir, lowerPath: entryPath.toLowerCase() };
}

export function buildEntriesFromFiles(
  filePaths: readonly string[],
  maxEntries: number,
): { entries: WorkspaceEntry[]; complete: boolean; rest: string[] } {
  const dirSet = new Set<string>();
  const fileSet = new Set<string>();
  const rest: string[] = [];
  let complete = true;

  for (const raw of filePaths) {
    const rel = normalizeRelPath(raw);
    if (shouldSkipRelPath(rel) || fileSet.has(rel)) {
      continue;
    }
    if (fileSet.size + dirSet.size >= maxEntries) {
      rest.push(rel);
      complete = false;
      continue;
    }
    fileSet.add(rel);

    let slashIdx = rel.indexOf("/");
    while (slashIdx !== -1) {
      const parent = rel.slice(0, slashIdx);
      if (parent.length > 0 && !dirSet.has(parent)) {
        if (fileSet.size + dirSet.size >= maxEntries) {
          complete = false;
          break;
        }
        dirSet.add(parent);
      }
      slashIdx = rel.indexOf("/", slashIdx + 1);
    }
  }

  const entries: WorkspaceEntry[] = [
    ...Array.from(dirSet, (dirPath) => makeEntry(dirPath, true)),
    ...Array.from(fileSet, (filePath) => makeEntry(filePath, false)),
  ];
  entries.sort(compareEntryPaths);
  return { entries, complete, rest };
}

function compareEntryPaths(a: WorkspaceEntry, b: WorkspaceEntry): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

async function listViaGit(
  workspaceRoot: string,
  maxEntries: number,
  timeoutMs: number,
): Promise<WorkspaceListing | null> {
  if (timeoutMs <= 0) {
    return null;
  }
  try {
    const started = Date.now();
    const { env } = await gitEnvForFolder(workspaceRoot, process.env, timeoutMs);
    const remainingMs = timeoutMs - (Date.now() - started);
    if (remainingMs <= 0) {
      return null;
    }
    const { stdout } = await execFileAsync(
      "git",
      ["-C", workspaceRoot, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { env, timeout: remainingMs, maxBuffer: GIT_MAX_BUFFER_BYTES, encoding: "utf8" },
    );
    const files = stdout.split("\0").filter((item) => item.length > 0);
    const built = buildEntriesFromFiles(files, maxEntries);
    return {
      entries: built.entries,
      complete: built.complete,
      source: "git",
      ...(built.rest.length > 0 ? { rest: built.rest } : {}),
    };
  } catch {
    return null;
  }
}

async function listViaReaddir(workspaceRoot: string, maxEntries: number, timeoutMs: number): Promise<WorkspaceListing> {
  const entries: WorkspaceEntry[] = [];
  const queue: string[] = [""];
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let head = 0;
  let skipped = false;

  while (head < queue.length && entries.length < maxEntries && Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    const batch = queue.slice(head, head + 16);
    head += batch.length;
    const listings = await Promise.all(
      batch.map(async (relDir) => {
        const absDir = relDir.length === 0 ? workspaceRoot : path.join(workspaceRoot, relDir);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remainingMs);
          timer.unref?.();
        });
        const listing = fs
          .readdir(absDir, { withFileTypes: true })
          .then((dirents) => dirents)
          .catch(() => undefined);
        const result = await Promise.race([listing, timeout]);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        return result === undefined ? null : { relDir, dirents: result };
      }),
    );

    for (const listing of listings) {
      if (!listing || Date.now() > deadline) {
        skipped = true;
        continue;
      }
      for (const dirent of listing.dirents) {
        if (SKIPPED_SEGMENTS.has(dirent.name)) {
          continue;
        }
        const relPath = listing.relDir.length === 0 ? dirent.name : `${listing.relDir}/${dirent.name}`;
        if (isManagedWorktreePath(relPath)) {
          continue;
        }
        if (entries.length >= maxEntries) {
          skipped = true;
          break;
        }
        if (dirent.isDirectory()) {
          entries.push(makeEntry(relPath, true));
          queue.push(relPath);
        } else if (dirent.isFile() || dirent.isSymbolicLink()) {
          entries.push(makeEntry(relPath, false));
        }
      }
    }
  }

  if (head < queue.length) {
    skipped = true;
  }
  entries.sort(compareEntryPaths);
  return { entries: entries.slice(0, maxEntries), complete: !skipped, source: "readdir" };
}

function copyListing(listing: WorkspaceListing): WorkspaceListing {
  return { ...listing, entries: listing.entries.slice() };
}

export async function listWorkspaceEntries(
  workspaceRoot: string,
  options?: { maxEntries?: number; timeoutMs?: number },
): Promise<WorkspaceListing> {
  if (!workspaceRoot) {
    return { entries: [], complete: true, source: "readdir" };
  }
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheKey = `${path.resolve(workspaceRoot)}\0${maxEntries}`;
  const now = Date.now();
  for (const [key, entry] of workspaceCache) {
    if (entry.expiresAt <= now) workspaceCache.delete(key);
  }
  const cached = workspaceCache.get(cacheKey);
  if (cached) {
    return copyListing(cached.listing);
  }

  try {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const gitListing = await listViaGit(workspaceRoot, maxEntries, Math.max(0, deadline - Date.now()));
    const listing = gitListing ?? (await listViaReaddir(workspaceRoot, maxEntries, Math.max(0, deadline - Date.now())));
    if (Date.now() < deadline) {
      workspaceCache.set(cacheKey, { listing, expiresAt: Date.now() + CACHE_TTL_MS });
      if (workspaceCache.size > MAX_CACHED_ROOTS) {
        workspaceCache.delete(workspaceCache.keys().next().value!);
      }
    }
    return copyListing(listing);
  } catch {
    return { entries: [], complete: false, source: "readdir" };
  }
}

export function normalizeMentionQuery(query: string): string {
  if (!query.startsWith('"')) return query;
  return query.endsWith('"') && query.length > 1 ? query.slice(1, -1) : query.slice(1);
}

export function hasExactListingPath(listing: WorkspaceListing, target: string): boolean {
  if (!target) return false;
  const lower = target.toLowerCase();
  if (listing.entries.some((entry) => (entry.lowerPath ?? entry.path.toLowerCase()) === lower)) {
    return true;
  }
  if (!listing.complete && listing.rest) {
    return listing.rest.some((file) => file.toLowerCase() === lower);
  }
  return false;
}

function baseName(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash === -1 ? relPath : relPath.slice(slash + 1);
}

function keepShortest(paths: string[], file: string, limit: number): void {
  let i = paths.length;
  while (i > 0) {
    const previous = paths[i - 1]!;
    if (previous === file) return;
    if (previous.length < file.length || (previous.length === file.length && previous < file)) break;
    i--;
  }
  if (i >= limit) return;
  paths.splice(i, 0, file);
  if (paths.length > limit) paths.pop();
}

export function matchWorkspaceListing(
  listing: WorkspaceListing,
  query: string,
  limit: number,
  options?: WorkspaceFilterOptions,
): WorkspaceEntry[] {
  const parsed = parseMentionRange(query);
  const effectiveQuery =
    (parsed.range !== undefined || parsed.partialRange) && !hasExactListingPath(listing, parsed.literalQuery)
      ? parsed.pathQuery
      : parsed.literalQuery;
  const fuzzy = filterWorkspaceEntries(listing.entries, effectiveQuery, limit, options);
  const rest = listing.rest;
  const normalized = effectiveQuery;
  if (listing.complete || !rest || rest.length === 0 || normalized.length === 0) {
    return fuzzy;
  }
  const lower = normalized.toLowerCase();
  const drillDown = lower.endsWith("/");
  const byName = !lower.includes("/");
  const directChild = (key: string) => key.startsWith(lower) && !key.includes("/", lower.length);
  const exactPaths: WorkspaceEntry[] = [];
  const exactNames: WorkspaceEntry[] = [];
  const consider = (entry: WorkspaceEntry, key: string) => {
    const group = key === lower ? exactPaths : exactNames;
    if (group.some((match) => match.path === entry.path)) return;
    if (entry.path === normalized) group.unshift(entry);
    else if (group.length < limit) group.push(entry);
  };
  const exact = (key: string) => key === lower || (byName && baseName(key) === lower);
  for (const entry of listing.entries) {
    const key = entry.lowerPath ?? entry.path.toLowerCase();
    if (exact(key)) consider(entry, key);
  }

  const children: string[] = [];
  const substring: string[] = [];
  for (const file of rest) {
    const key = file.toLowerCase();
    if (exact(key)) consider(makeEntry(file, false), key);
    else if (drillDown && directChild(key)) keepShortest(children, file, limit);
    else if ((drillDown || fuzzy.length < limit) && key.includes(lower)) {
      keepShortest(substring, file, limit);
    }
  }

  const out: WorkspaceEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: WorkspaceEntry) => {
    if (out.length < limit && !seen.has(entry.path)) {
      seen.add(entry.path);
      out.push(entry);
    }
  };
  for (const entry of exactPaths) add(entry);
  for (const entry of exactNames) add(entry);
  if (drillDown) {
    for (const entry of fuzzy) {
      if (directChild(entry.path.toLowerCase())) add(entry);
    }
    for (const file of children) add(makeEntry(file, false));
  }
  for (const entry of fuzzy) {
    if (!drillDown || entry.path.toLowerCase() + "/" !== lower) add(entry);
  }
  for (const file of substring) add(makeEntry(file, false));
  return out;
}

async function resolveWorkspaceTarget(
  workspaceRoot: string,
  query: string,
): Promise<{ rel: string; target: string; stat: import("node:fs").Stats } | null> {
  const rel = normalizeMentionQuery(query).replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    rel.length === 0 ||
    rel.startsWith("/") ||
    /^[a-zA-Z]:/.test(rel) ||
    rel.split("/").some((segment) => segment === ".." || segment === "." || segment.length === 0) ||
    shouldSkipRelPath(rel)
  ) {
    return null;
  }
  try {
    const root = await fs.realpath(workspaceRoot);
    const target = await fs.realpath(path.join(root, ...rel.split("/")));
    const relative = path.relative(root, target);
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    const canonical = relative.split(path.sep).join("/");
    if (shouldSkipRelPath(process.platform === "win32" ? canonical.toLowerCase() : canonical)) return null;
    const stat = await fs.stat(target);
    return { rel, target, stat };
  } catch {
    return null;
  }
}

export async function probeWorkspacePath(workspaceRoot: string, query: string): Promise<WorkspaceEntry | null> {
  const resolved = await resolveWorkspaceTarget(workspaceRoot, query);
  if (!resolved || (!resolved.stat.isFile() && !resolved.stat.isDirectory())) return null;
  return makeEntry(resolved.rel, resolved.stat.isDirectory());
}

const DEFAULT_DIR_SUGGEST_LIMIT = 50;
const DEFAULT_DIR_SUGGEST_TIMEOUT_MS = 1_500;

function relativeInsideRoot(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  if (rel.length === 0) return "";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

function splitDirQuery(rawQuery: string): { rawParent: string; namePrefix: string; displayPrefix: string } {
  const sepIdx =
    process.platform === "win32"
      ? Math.max(rawQuery.lastIndexOf("/"), rawQuery.lastIndexOf("\\"))
      : rawQuery.lastIndexOf("/");
  if (sepIdx === -1) {
    return { rawParent: "", namePrefix: rawQuery, displayPrefix: "" };
  }
  const rawParent = rawQuery.slice(0, sepIdx + 1);
  return { rawParent, namePrefix: rawQuery.slice(sepIdx + 1), displayPrefix: rawParent };
}

export async function suggestWorkspaceDirectories(
  workspaceRoot: string,
  rawQuery: string,
  options?: { baseDir?: string; limit?: number; timeoutMs?: number },
): Promise<string[]> {
  if (!workspaceRoot || rawQuery.includes("\0")) return [];
  const limit = Math.max(0, options?.limit ?? DEFAULT_DIR_SUGGEST_LIMIT);
  if (limit === 0) return [];
  const timeoutMs = Math.max(0, options?.timeoutMs ?? DEFAULT_DIR_SUGGEST_TIMEOUT_MS);

  const { rawParent, namePrefix, displayPrefix } = splitDirQuery(rawQuery);
  if (namePrefix.startsWith(".") || rawParent.split(/[/\\]/).includes("..")) return [];

  const effectiveBase = options?.baseDir || workspaceRoot;
  const candidateParent =
    rawParent.length > 0 ? resolveUserPath(rawParent, effectiveBase) : path.resolve(effectiveBase);
  const absRoot = path.resolve(workspaceRoot);

  if (timeoutMs === 0) return [];
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  const bounded = <T>(task: Promise<T>) => Promise.race([task, timeout]);
  try {
    const realRoot = await bounded(fs.realpath(workspaceRoot));
    if (!realRoot) return [];
    const relFromWorkspace =
      relativeInsideRoot(absRoot, candidateParent) ?? relativeInsideRoot(realRoot, candidateParent);
    if (relFromWorkspace === null) return [];

    const segments = relFromWorkspace.split(path.sep).filter((segment) => segment.length > 0);
    let walk = realRoot;
    for (const segment of segments) {
      if (Date.now() >= deadline || segment.startsWith(".") || SKIPPED_SEGMENTS.has(segment)) return [];
      walk = path.join(walk, segment);
      const stat = await bounded(fs.lstat(walk));
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    }

    const realTarget = await bounded(fs.realpath(walk));
    if (!realTarget || relativeInsideRoot(realRoot, realTarget) === null) return [];

    const dirents = await bounded(fs.readdir(walk, { withFileTypes: true }));
    if (!dirents) return [];

    const needle = namePrefix.toLowerCase();
    const candidates: Array<{ name: string; candidate: string; tier: number; score: number }> = [];
    const trim = () => {
      candidates.sort(
        (a, b) => b.tier - a.tier || b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      if (candidates.length > limit) candidates.length = limit;
    };
    for (const dirent of dirents) {
      if (Date.now() >= deadline) return [];
      if (candidates.length >= 2 * limit) trim();
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      if (dirent.name.startsWith(".") || SKIPPED_SEGMENTS.has(dirent.name)) continue;
      const isLiteralHomeMarker =
        displayPrefix.length === 0 &&
        (dirent.name === "~" ||
          dirent.name.startsWith("~/") ||
          (process.platform === "win32" && dirent.name.startsWith("~\\")));
      const candidate = isLiteralHomeMarker ? `./${dirent.name}` : `${displayPrefix}${dirent.name}`;
      if (!isRepresentableAddDirPath(candidate)) continue;
      const expectedAbs = path.resolve(candidateParent, dirent.name);
      const enterText = formatAddDirArg(candidate).text;
      const tabText = formatAddDirArg(candidate, { trailingSlash: true }).text;
      if (
        resolveUserPath(parseAddDirArg(enterText), effectiveBase) !== expectedAbs ||
        resolveUserPath(unquoteAddDirQuery(tabText).query, effectiveBase) !== expectedAbs
      ) {
        continue;
      }
      if (needle.length === 0) {
        candidates.push({ name: dirent.name, candidate, tier: 0, score: 0 });
        continue;
      }
      const score = fuzzyScore(needle, dirent.name);
      if (score === null) continue;
      const lower = dirent.name.toLowerCase();
      const tier = dirent.name === namePrefix ? 4 : lower === needle ? 3 : lower.startsWith(needle) ? 2 : 1;
      candidates.push({ name: dirent.name, candidate, tier, score });
    }

    trim();
    return candidates.map((c) => c.candidate);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function readWorkspaceFileLineCount(
  workspaceRoot: string,
  relPath: string,
  maxBytes = LINE_COUNT_MAX_BYTES,
): Promise<number | null> {
  const resolved = await resolveWorkspaceTarget(workspaceRoot, relPath);
  if (!resolved || !resolved.stat.isFile() || resolved.stat.size > maxBytes) {
    return null;
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(resolved.target, "r");
    const fstat = await handle.stat();
    if (!fstat.isFile() || fstat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(Math.min(LINE_COUNT_CHUNK_BYTES, maxBytes + 1));
    let totalBytes = 0;
    let newlines = 0;
    let lastByte = -1;
    while (true) {
      const toRead = Math.min(buf.length, maxBytes + 1 - totalBytes);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return null;
      for (let i = 0; i < bytesRead; i += 1) {
        if (buf[i] === 0x0a) newlines += 1;
      }
      lastByte = buf[bytesRead - 1]!;
    }
    if (totalBytes === 0) return 0;
    return lastByte === 0x0a ? newlines : newlines + 1;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
