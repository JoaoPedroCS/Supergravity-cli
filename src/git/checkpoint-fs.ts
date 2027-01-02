import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnvForFolder } from "../acp/workspace.js";
import { parseSessionId, type SessionId } from "../domain/ids.js";
import { readJsonRecord } from "../store/atomic-file.js";
import type { ToolCallRecord } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { runGit } from "./git-command.js";

export type CheckpointFileMode = "100644" | "100755";

export interface CheckpointFileEntry {
  readonly path: string;
  readonly mode: CheckpointFileMode;
  readonly permissions: number;
  readonly oid: string;
  readonly sha256: string;
  readonly size: number;
}

export interface CheckpointPostTurnFile {
  readonly path: string;
  readonly existed: boolean;
  readonly beforeSha256?: string | null;
  readonly sha256?: string;
  readonly size?: number;
  readonly mode?: CheckpointFileMode;
  readonly permissions?: number;
  readonly source: "tool_diff" | "tool_path" | "workspace_scan";
}

export interface CheckpointPostTurnEvidence {
  readonly incomplete: boolean;
  readonly recordedAt: number;
  readonly stopReason?: string;
  readonly toolDiffPaths: readonly string[];
  readonly toolPathTruncated: boolean;
  readonly hasUnattributedWriteTool: boolean;
  readonly files: Readonly<Record<string, CheckpointPostTurnFile>>;
}

export interface CheckpointSummary {
  readonly id: string;
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
  readonly sessionId: SessionId;
  readonly turnId: string;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly promptSnippet: string;
  readonly treeOid: string;
  readonly refName: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly changedFileCount?: number;
  readonly evictedOverlaps?: readonly string[];
  readonly incompleteOverlap?: boolean;
}

export interface CheckpointRecord extends CheckpointSummary {
  readonly omitted: readonly string[];
  readonly files: Readonly<Record<string, CheckpointFileEntry>>;
  readonly postTurn?: CheckpointPostTurnEvidence;
}

export interface EnumeratedCandidates {
  readonly paths: string[];
  readonly truncated: boolean;
  readonly omitted: Set<string>;
  readonly stageModes: Map<string, CheckpointFileMode>;
}

const PROMPT_SNIPPET_MAX_CHARS = 100;
const USER_READ_GIT_ARGS = ["-c", "core.hooksPath=/dev/null"];
const PRESERVED_DISCOVERY_GIT_VARS = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]);

export function normalizeRootKey(root: string): string {
  return process.platform === "win32" ? path.normalize(root).toLowerCase() : path.normalize(root);
}

export function hashWorkspaceRoot(canonicalRoot: string): string {
  return createHash("sha256").update(normalizeRootKey(canonicalRoot)).digest("hex").slice(0, 32);
}

export function scrubGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !key.toUpperCase().startsWith("GIT_")) out[key] = value;
  }
  out.LC_ALL = "C";
  out.GIT_CONFIG_NOSYSTEM = "1";
  out.GIT_CONFIG_GLOBAL = "/dev/null";
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

export function scrubDiscoveryGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("GIT_") && !PRESERVED_DISCOVERY_GIT_VARS.has(upper)) continue;
    out[key] = value;
  }
  out.LC_ALL = "C";
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

export function sanitizePromptSnippet(promptText: string): string {
  const clean = stripTerminalControls(promptText, { keepLayout: true }).replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= PROMPT_SNIPPET_MAX_CHARS) return clean || "(empty prompt)";
  return `${chars.slice(0, PROMPT_SNIPPET_MAX_CHARS - 1).join("")}…`;
}

export function isSafeRelativeCheckpointPath(relPath: string): boolean {
  if (
    !relPath ||
    relPath.includes("\0") ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\")
  ) {
    return false;
  }
  if (path.posix.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) return false;
  const parts = relPath.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git")) return false;
  return !(parts[0]!.toLowerCase() === ".sgy" && parts[1]?.toLowerCase() === "worktrees");
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(normalizeRootKey(dir), normalizeRootKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isCheckpointId(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,15})-[1-9]\d{0,15}-[0-9a-f]{8}$/.test(value);
}

export function isWorkspaceHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export function isObjectId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export type AncestorStatus = "clean" | "missing" | "unsafe";

export async function checkAncestorsStatus(
  worktreeRoot: string,
  relPath: string,
  cache: Map<string, AncestorStatus>,
): Promise<AncestorStatus> {
  const parts = relPath.split("/");
  let current = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = current ? `${current}/${parts[i]!}` : parts[i]!;
    const cached = cache.get(current);
    if (cached !== undefined) {
      if (cached !== "clean") return cached;
      continue;
    }
    const abs = path.join(worktreeRoot, ...current.split("/"));
    try {
      const st = await fs.promises.lstat(abs);
      let hasNestedGit = false;
      try {
        await fs.promises.lstat(path.join(abs, ".git"));
        hasNestedGit = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const status: AncestorStatus = st.isDirectory() && !st.isSymbolicLink() && !hasNestedGit ? "clean" : "unsafe";
      cache.set(current, status);
      if (status !== "clean") return status;
    } catch (error) {
      const status: AncestorStatus = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
      cache.set(current, status);
      return status;
    }
  }
  return "clean";
}

class UnsafeCheckpointDirectory extends Error {}

export async function withCheckpointParent<T>(
  root: string,
  relative: string,
  recreate: boolean,
  authorize: (() => void) | undefined,
  run: (target: string, validateParent: () => void) => Promise<T>,
): Promise<T> {
  const fds: number[] = [];
  const bind = (dir: string) => {
    if (process.platform !== "linux") {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new UnsafeCheckpointDirectory("Unsafe checkpoint directory");
      return dir;
    }
    const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    fds.push(fd);
    return `/proc/self/fd/${fd}`;
  };
  try {
    let parent = bind(path.parse(root).root);
    for (const part of root.slice(path.parse(root).root.length).split(path.sep).filter(Boolean))
      parent = bind(path.join(parent, part));
    let canonical = root;
    function validateParent() {
      authorize?.();
      if (normalizeRootKey(fs.realpathSync.native(parent)) !== normalizeRootKey(canonical))
        throw new UnsafeCheckpointDirectory("Checkout directory changed");
      if (canonical !== root && fs.lstatSync(path.join(parent, ".git"), { throwIfNoEntry: false }))
        throw new UnsafeCheckpointDirectory("Nested repository");
    }
    validateParent();
    for (const part of relative.split("/").slice(0, -1)) {
      const child = path.join(parent, part);
      if (recreate && !fs.lstatSync(child, { throwIfNoEntry: false })) {
        validateParent();
        fs.mkdirSync(child, { mode: 0o755 });
      }
      parent = bind(child);
      canonical = path.join(canonical, part);
      validateParent();
    }
    return await run(path.join(parent, path.basename(relative)), validateParent);
  } finally {
    for (const fd of fds.reverse()) fs.closeSync(fd);
  }
}

export async function readWorkspaceFile(
  root: string,
  relative: string,
  maxFileBytes: number,
  indexMode?: CheckpointFileMode,
) {
  try {
    return await withCheckpointParent(root, relative, false, undefined, async (target, validateParent) => {
      const file = await readSafeRegularFile(target, maxFileBytes, indexMode, validateParent);
      validateParent();
      return file;
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing" as const;
    if (error instanceof UnsafeCheckpointDirectory || code === "ENOTDIR" || code === "ELOOP") return "skip" as const;
    throw error;
  }
}

export async function readSafeRegularFile(
  fullPath: string,
  maxFileBytes: number,
  indexMode?: CheckpointFileMode,
  validateParent?: () => void,
): Promise<
  | { bytes: Buffer; mode: CheckpointFileMode; permissions: number; sha256: string }
  | "skip"
  | "symlink"
  | "missing"
  | "too-large"
> {
  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(fullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    throw error;
  }
  if (lstat.isSymbolicLink()) return "symlink";
  if (!lstat.isFile()) return "skip";
  if (lstat.size > maxFileBytes) return "too-large";

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(fullPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") return "skip";
    throw error;
  }

  try {
    const fstat = await handle.stat();
    validateParent?.();
    if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) return "skip";
    if (fstat.size > maxFileBytes) return "too-large";
    const buf = Buffer.allocUnsafe(fstat.size + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxFileBytes) return "too-large";
    }
    const bytes = buf.subarray(0, total);
    const mode: CheckpointFileMode =
      process.platform === "win32" ? (indexMode ?? "100644") : (fstat.mode & 0o111) !== 0 ? "100755" : "100644";
    if (total !== fstat.size) return "skip";
    return { bytes, mode, permissions: fstat.mode & 0o777, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

export async function enumerateWorkspaceCandidates(
  worktreeRoot: string,
  stateDir: string,
  baseEnv: NodeJS.ProcessEnv,
  timeLeft: () => number,
  includeMissing: readonly string[] = [],
  maxFiles = 5000,
  temporaryPath?: string,
): Promise<{ ok: true; data: EnumeratedCandidates } | { ok: false; message: string }> {
  const { env: gitEnv } = await gitEnvForFolder(worktreeRoot, scrubDiscoveryGitEnv(baseEnv), timeLeft());
  const readEnv = { ...gitEnv, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  const [staged, others, ignored] = await Promise.all([
    runGit([...USER_READ_GIT_ARGS, "ls-files", "--stage", "-z"], {
      cwd: worktreeRoot,
      env: readEnv,
      timeoutMs: timeLeft(),
      maxBytes: 16 * 1024 * 1024,
    }),
    runGit([...USER_READ_GIT_ARGS, "ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: worktreeRoot,
      env: readEnv,
      timeoutMs: timeLeft(),
      maxBytes: 16 * 1024 * 1024,
    }),
    runGit([...USER_READ_GIT_ARGS, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], {
      cwd: worktreeRoot,
      env: readEnv,
      timeoutMs: timeLeft(),
      maxBytes: 16 * 1024 * 1024,
    }),
  ]);
  if (!staged.ok) return { ok: false, message: `git ls-files --stage failed (${staged.reason})` };
  if (!others.ok) return { ok: false, message: `git ls-files --others failed (${others.reason})` };

  if (!ignored.ok) return { ok: false, message: "Cannot check ignored files" };
  const omitted = new Set<string>();
  const addOmitted = (name: string) => {
    const rel = name.replace(/\/$/, "");
    if (isSafeRelativeCheckpointPath(rel)) omitted.add(rel);
  };
  for (const name of ignored.stdout.toString().split("\0")) addOmitted(name);
  const pathSet = new Set<string>();
  const stageModes = new Map<string, CheckpointFileMode>();
  const excludedTracked = new Set<string>();
  const resolvedStateDir = realOrResolved(stateDir);

  for (const record of staged.stdout.toString("utf8").split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const modeRaw = record.slice(0, record.indexOf(" "));
    const relPath = record.slice(tab + 1);
    if (modeRaw === "160000" || modeRaw === "120000") {
      excludedTracked.add(relPath);
      addOmitted(relPath);
      continue;
    }
    if (!isSafeRelativeCheckpointPath(relPath)) continue;
    if (isInsideDir(path.join(worktreeRoot, ...relPath.split("/")), resolvedStateDir)) continue;
    if (modeRaw === "100755" || modeRaw === "100644") stageModes.set(relPath, modeRaw);
    pathSet.add(relPath);
  }

  for (const relPath of others.stdout.toString("utf8").split("\0")) {
    if (relPath === temporaryPath) continue;
    if (relPath.endsWith("/")) addOmitted(relPath);
    if (!relPath || excludedTracked.has(relPath) || !isSafeRelativeCheckpointPath(relPath)) continue;
    if (isInsideDir(path.join(worktreeRoot, ...relPath.split("/")), resolvedStateDir)) continue;
    pathSet.add(relPath);
  }

  for (const rel of includeMissing) {
    if (isSafeRelativeCheckpointPath(rel) && !isInsideDir(path.join(worktreeRoot, rel), resolvedStateDir))
      pathSet.add(rel);
  }
  const check = [...pathSet].filter((rel) => !isOmitted(rel, omitted));
  if (check.length > maxFiles) return { ok: true, data: { paths: [], stageModes, omitted, truncated: true } };
  const toCheck: string[] = [];
  const cache = new Map<string, AncestorStatus>();
  for (const rel of check) {
    if (timeLeft() <= 0) return { ok: false, message: "Checkpoint scan timed out" };
    if ((await checkAncestorsStatus(worktreeRoot, rel, cache)) !== "unsafe") toCheck.push(rel);
  }
  if (toCheck.length) {
    const result = await runGit([...USER_READ_GIT_ARGS, "check-ignore", "--no-index", "--stdin", "-z"], {
      cwd: worktreeRoot,
      env: readEnv,
      timeoutMs: timeLeft(),
      maxBytes: 16 * 1024 * 1024,
      input: toCheck.map((rel) => "./" + rel + "\0").join(""),
    });
    if (result.ok) {
      for (const name of result.stdout.toString().split("\0")) addOmitted(name.replace(/^\.\//, ""));
    } else if (result.exitCode !== 1) return { ok: false, message: "Cannot verify file exclusions" };
  }
  const paths = check.filter((rel) => !isOmitted(rel, omitted)).sort();
  return { ok: true, data: { paths, stageModes, omitted, truncated: false } };
}

export function isOmitted(rel: string, omitted: ReadonlySet<string>): boolean {
  for (let name = rel; name !== "."; name = path.posix.dirname(name)) {
    if (omitted.has(name)) return true;
  }
  return false;
}

export function parseCheckpointSummary(raw: unknown): CheckpointSummary | null {
  if (!isRecord(raw)) return null;
  const sessionId = parseSessionId(raw.sessionId);
  if (
    sessionId === null ||
    !isCheckpointId(raw.id) ||
    typeof raw.workspaceRoot !== "string" ||
    !path.isAbsolute(raw.workspaceRoot) ||
    !isWorkspaceHash(raw.workspaceHash) ||
    raw.workspaceHash !== hashWorkspaceRoot(raw.workspaceRoot) ||
    typeof raw.turnId !== "string" ||
    !isCount(raw.createdAt) ||
    !raw.id.startsWith(String(raw.createdAt) + "-") ||
    !isCount(raw.lastAccessedAt) ||
    typeof raw.promptSnippet !== "string" ||
    !isObjectId(raw.treeOid) ||
    raw.refName !== "refs/sgy/checkpoints/" + raw.id ||
    (raw.evictedOverlaps !== undefined &&
      (!Array.isArray(raw.evictedOverlaps) ||
        !raw.evictedOverlaps.every((name) => typeof name === "string" && isSafeRelativeCheckpointPath(name)))) ||
    !isCount(raw.fileCount) ||
    !isCount(raw.totalBytes)
  ) {
    return null;
  }
  return {
    id: raw.id,
    workspaceRoot: raw.workspaceRoot,
    workspaceHash: raw.workspaceHash,
    sessionId,
    turnId: raw.turnId,
    createdAt: raw.createdAt,
    lastAccessedAt: raw.lastAccessedAt,
    promptSnippet: raw.promptSnippet,
    treeOid: raw.treeOid,
    refName: raw.refName,
    fileCount: raw.fileCount,
    totalBytes: raw.totalBytes,
    ...(raw.evictedOverlaps ? { evictedOverlaps: raw.evictedOverlaps } : {}),
    ...(raw.incompleteOverlap === true ? { incompleteOverlap: true } : {}),
    ...(typeof raw.changedFileCount === "number" ? { changedFileCount: raw.changedFileCount } : {}),
  };
}

export function parseCheckpointRecord(raw: unknown): CheckpointRecord | null {
  const summary = parseCheckpointSummary(raw);
  if (!summary || !isRecord(raw) || !isRecord(raw.files)) return null;
  if (
    !Array.isArray(raw.omitted) ||
    !raw.omitted.every((p) => typeof p === "string" && isSafeRelativeCheckpointPath(p))
  )
    return null;
  const files: Record<string, CheckpointFileEntry> = Object.create(null);
  for (const [key, value] of Object.entries(raw.files)) {
    if (
      !isSafeRelativeCheckpointPath(key) ||
      !isRecord(value) ||
      value.path !== key ||
      (value.mode !== "100644" && value.mode !== "100755") ||
      !isObjectId(value.oid) ||
      !isDigest(value.sha256) ||
      !isCount(value.permissions) ||
      value.permissions > 0o777 ||
      !isCount(value.size)
    ) {
      return null;
    }
    files[key] = {
      path: key,
      permissions: value.permissions,
      mode: value.mode,
      oid: value.oid,
      sha256: value.sha256,
      size: value.size,
    };
  }
  if (
    Object.keys(files).length !== summary.fileCount ||
    Object.values(files).reduce((sum, f) => sum + f.size, 0) !== summary.totalBytes
  )
    return null;
  let postTurn: CheckpointPostTurnEvidence | undefined;
  if (isRecord(raw.postTurn) && isCount(raw.postTurn.recordedAt) && isRecord(raw.postTurn.files)) {
    const ptFiles: Record<string, CheckpointPostTurnFile> = Object.create(null);
    for (const [key, value] of Object.entries(raw.postTurn.files)) {
      if (
        !isSafeRelativeCheckpointPath(key) ||
        !isRecord(value) ||
        value.path !== key ||
        typeof value.existed !== "boolean"
      )
        return null;
      const source =
        value.source === "tool_diff" || value.source === "tool_path" || value.source === "workspace_scan"
          ? value.source
          : "workspace_scan";
      if (
        source === "tool_diff" &&
        (!value.existed ||
          value.beforeSha256 !== (files[key]?.sha256 ?? null) ||
          !isDigest(value.sha256) ||
          !isCount(value.size) ||
          !isCount(value.permissions) ||
          (value.mode !== "100644" && value.mode !== "100755"))
      )
        return null;
      ptFiles[key] = {
        ...(source === "tool_diff" ? { beforeSha256: files[key]?.sha256 ?? null } : {}),
        path: key,
        existed: value.existed,
        source,
        ...(isCount(value.permissions) && value.permissions <= 0o777 ? { permissions: value.permissions } : {}),
        ...(isDigest(value.sha256) ? { sha256: value.sha256 } : {}),
        ...(isCount(value.size) ? { size: value.size } : {}),
        ...(value.mode === "100644" || value.mode === "100755" ? { mode: value.mode } : {}),
      };
    }
    postTurn = {
      incomplete: raw.postTurn.incomplete !== false,
      recordedAt: raw.postTurn.recordedAt,
      ...(typeof raw.postTurn.stopReason === "string" ? { stopReason: raw.postTurn.stopReason } : {}),
      toolDiffPaths: Array.isArray(raw.postTurn.toolDiffPaths)
        ? raw.postTurn.toolDiffPaths.filter((p): p is string => typeof p === "string")
        : [],
      toolPathTruncated: raw.postTurn.toolPathTruncated === true,
      hasUnattributedWriteTool: raw.postTurn.hasUnattributedWriteTool === true,
      files: ptFiles,
    };
  }
  return { ...summary, omitted: raw.omitted, files, ...(postTurn ? { postTurn } : {}) };
}

export function readWorkspaceIndex(indexPath: string, hash: string): CheckpointSummary[] {
  const raw = readJsonRecord(indexPath);
  if (!Array.isArray(raw.checkpoints)) return [];
  const entries: CheckpointSummary[] = [];
  for (const item of raw.checkpoints) {
    const parsed = parseCheckpointSummary(item);
    if (parsed?.workspaceHash === hash && !entries.some((item) => item.id === parsed.id)) entries.push(parsed);
  }
  return entries;
}

function toPosixRelative(worktreeRoot: string, rawPath: string, cwd: string, canonicalCwd: string): string | null {
  if (rawPath.split(path.sep).includes("..")) return null;
  let abs = path.resolve(canonicalCwd, rawPath);
  if (path.isAbsolute(rawPath) && !isInsideDir(abs, worktreeRoot) && isInsideDir(abs, cwd)) {
    abs = path.resolve(canonicalCwd, path.relative(cwd, abs));
  }
  const rel = path.relative(worktreeRoot, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const posixRel = rel.split(path.sep).join("/");
  return isSafeRelativeCheckpointPath(posixRel) ? posixRel : null;
}

export function extractTurnToolAttribution(worktreeRoot: string, cwd: string, toolCalls: readonly ToolCallRecord[]) {
  const canonicalCwd = realOrResolved(cwd);
  const diffPaths = new Set<string>();
  const namedPaths = new Set<string>();
  const writes = new Map<string, { before: string | null; after: string }>();
  const invalid = new Set<string>();
  let toolPathTruncated = false;
  let hasUnattributedWriteTool = false;

  for (const tc of toolCalls) {
    if (tc.local) continue;
    let callAttributed = false;
    const described = new Set<string>();
    if (tc.diffPathsTruncated) toolPathTruncated = true;
    for (const diff of tc.diffs ?? []) {
      if (diff.pathTruncated) {
        toolPathTruncated = true;
        continue;
      }
      const rel = toPosixRelative(worktreeRoot, diff.path, cwd, canonicalCwd);
      if (rel) {
        diffPaths.add(rel);
        described.add(rel);
        if (
          tc.kind !== "edit" ||
          tc.status !== "completed" ||
          tc.interrupted ||
          tc.diffPathsTruncated ||
          diff.precomputed ||
          (tc.exitCode !== undefined && tc.exitCode !== 0)
        ) {
          invalid.add(rel);
        } else {
          const { before, after } = diff.rawDigests ?? {
            before: diff.oldText === null ? null : createHash("sha256").update(diff.oldText).digest("hex"),
            after: createHash("sha256").update(diff.newText).digest("hex"),
          };
          const previous = writes.get(rel);
          if (previous && previous.after !== before) invalid.add(rel);
          writes.set(rel, {
            before: previous ? previous.before : before,
            after,
          });
        }
        callAttributed = true;
      }
    }
    for (const p of tc.diffPaths ?? []) {
      const rel = toPosixRelative(worktreeRoot, p, cwd, canonicalCwd);
      if (rel) {
        namedPaths.add(rel);
        if (!described.has(rel)) invalid.add(rel);
        callAttributed = true;
      }
    }
    const isReadOnly =
      tc.kind === "read" ||
      tc.kind === "search" ||
      tc.kind === "think" ||
      tc.kind === "fetch" ||
      tc.questions !== undefined ||
      tc.hasValidSteps === true;
    if (tc.kind === "execute" || (!isReadOnly && !callAttributed)) hasUnattributedWriteTool = true;
  }
  for (const rel of invalid) writes.delete(rel);
  return { diffPaths, namedPaths, toolPathTruncated, hasUnattributedWriteTool, writes };
}
