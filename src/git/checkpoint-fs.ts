import { createHash } from "node:crypto";
import fs from "node:fs";
import { devNull } from "node:os";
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
  readonly oid: string;
  readonly sha256: string;
  readonly size: number;
}

export interface CheckpointPostTurnFile {
  readonly path: string;
  readonly existed: boolean;
  readonly sha256?: string;
  readonly size?: number;
  readonly mode?: CheckpointFileMode;
  readonly source: "tool_diff" | "tool_path" | "workspace_scan";
}

export interface CheckpointPostTurnEvidence {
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
}

export interface CheckpointRecord extends CheckpointSummary {
  readonly files: Readonly<Record<string, CheckpointFileEntry>>;
  readonly postTurn?: CheckpointPostTurnEvidence;
}

export interface EnumeratedCandidates {
  readonly paths: string[];
  readonly stageModes: Map<string, CheckpointFileMode>;
}

const PROMPT_SNIPPET_MAX_CHARS = 100;
const USER_READ_GIT_ARGS = ["-c", `core.hooksPath=${devNull}`];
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
  out.GIT_CONFIG_GLOBAL = devNull;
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
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(normalizeRootKey(dir), normalizeRootKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await fs.promises.chmod(dir, 0o700);
    } catch {}
  }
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
      } catch {}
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

export async function checkAncestorsClean(
  worktreeRoot: string,
  relPath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const statusCache = new Map<string, AncestorStatus>();
  for (const [k, v] of cache) statusCache.set(k, v ? "clean" : "unsafe");
  const status = await checkAncestorsStatus(worktreeRoot, relPath, statusCache);
  for (const [k, v] of statusCache) cache.set(k, v === "clean");
  return status === "clean";
}

export async function readSafeRegularFile(
  fullPath: string,
  maxFileBytes: number,
  indexMode?: CheckpointFileMode,
): Promise<{ bytes: Buffer; mode: CheckpointFileMode; sha256: string } | "skip" | "too-large"> {
  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(fullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "skip";
    throw error;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) return "skip";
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
    return { bytes, mode, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

export async function enumerateWorkspaceCandidates(
  worktreeRoot: string,
  stateDir: string,
  baseEnv: NodeJS.ProcessEnv,
  timeLeft: () => number,
): Promise<{ ok: true; data: EnumeratedCandidates } | { ok: false; message: string }> {
  const { env: gitEnv } = await gitEnvForFolder(worktreeRoot, scrubDiscoveryGitEnv(baseEnv), timeLeft());
  const readEnv = { ...gitEnv, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  const [staged, others] = await Promise.all([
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
  ]);
  if (!staged.ok) return { ok: false, message: `git ls-files --stage failed (${staged.reason})` };
  if (!others.ok) return { ok: false, message: `git ls-files --others failed (${others.reason})` };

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
      continue;
    }
    if (!isSafeRelativeCheckpointPath(relPath)) continue;
    if (isInsideDir(path.join(worktreeRoot, ...relPath.split("/")), resolvedStateDir)) continue;
    if (modeRaw === "100755" || modeRaw === "100644") stageModes.set(relPath, modeRaw);
    pathSet.add(relPath);
  }

  for (const relPath of others.stdout.toString("utf8").split("\0")) {
    if (!relPath || excludedTracked.has(relPath) || !isSafeRelativeCheckpointPath(relPath)) continue;
    if (isInsideDir(path.join(worktreeRoot, ...relPath.split("/")), resolvedStateDir)) continue;
    pathSet.add(relPath);
  }

  return { ok: true, data: { paths: [...pathSet].sort(), stageModes } };
}

export function parseCheckpointSummary(raw: unknown): CheckpointSummary | null {
  if (!isRecord(raw)) return null;
  const sessionId = parseSessionId(raw.sessionId);
  if (
    sessionId === null ||
    typeof raw.id !== "string" ||
    typeof raw.workspaceRoot !== "string" ||
    typeof raw.workspaceHash !== "string" ||
    typeof raw.turnId !== "string" ||
    typeof raw.createdAt !== "number" ||
    typeof raw.lastAccessedAt !== "number" ||
    typeof raw.promptSnippet !== "string" ||
    typeof raw.treeOid !== "string" ||
    typeof raw.refName !== "string" ||
    typeof raw.fileCount !== "number" ||
    typeof raw.totalBytes !== "number"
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
    ...(typeof raw.changedFileCount === "number" ? { changedFileCount: raw.changedFileCount } : {}),
  };
}

export function parseCheckpointRecord(raw: unknown): CheckpointRecord | null {
  const summary = parseCheckpointSummary(raw);
  if (!summary || !isRecord(raw) || !isRecord(raw.files)) return null;
  const files: Record<string, CheckpointFileEntry> = {};
  for (const [key, value] of Object.entries(raw.files)) {
    if (
      !isSafeRelativeCheckpointPath(key) ||
      !isRecord(value) ||
      value.path !== key ||
      (value.mode !== "100644" && value.mode !== "100755") ||
      typeof value.oid !== "string" ||
      typeof value.sha256 !== "string" ||
      typeof value.size !== "number"
    ) {
      return null;
    }
    files[key] = { path: key, mode: value.mode, oid: value.oid, sha256: value.sha256, size: value.size };
  }
  let postTurn: CheckpointPostTurnEvidence | undefined;
  if (isRecord(raw.postTurn) && typeof raw.postTurn.recordedAt === "number" && isRecord(raw.postTurn.files)) {
    const ptFiles: Record<string, CheckpointPostTurnFile> = {};
    for (const [key, value] of Object.entries(raw.postTurn.files)) {
      if (!isSafeRelativeCheckpointPath(key) || !isRecord(value) || typeof value.existed !== "boolean") continue;
      const source =
        value.source === "tool_diff" || value.source === "tool_path" || value.source === "workspace_scan"
          ? value.source
          : "workspace_scan";
      ptFiles[key] = {
        path: key,
        existed: value.existed,
        source,
        ...(typeof value.sha256 === "string" ? { sha256: value.sha256 } : {}),
        ...(typeof value.size === "number" ? { size: value.size } : {}),
        ...(value.mode === "100644" || value.mode === "100755" ? { mode: value.mode } : {}),
      };
    }
    postTurn = {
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
  return { ...summary, files, ...(postTurn ? { postTurn } : {}) };
}

export function readWorkspaceIndex(indexPath: string): CheckpointSummary[] {
  const raw = readJsonRecord(indexPath);
  if (!Array.isArray(raw.checkpoints)) return [];
  const entries: CheckpointSummary[] = [];
  for (const item of raw.checkpoints) {
    const parsed = parseCheckpointSummary(item);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

function toPosixRelative(worktreeRoot: string, rawPath: string, fallbackCwd: string): string | null {
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(fallbackCwd, rawPath);
  let resolved = abs;
  try {
    resolved = fs.realpathSync(abs);
  } catch {
    try {
      resolved = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
    } catch {}
  }
  const rel = path.relative(worktreeRoot, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const posixRel = rel.split(path.sep).join("/");
  return isSafeRelativeCheckpointPath(posixRel) ? posixRel : null;
}

export function extractTurnToolAttribution(worktreeRoot: string, cwd: string, toolCalls: readonly ToolCallRecord[]) {
  const diffPaths = new Set<string>();
  const namedPaths = new Set<string>();
  let toolPathTruncated = false;
  let hasUnattributedWriteTool = false;

  for (const tc of toolCalls) {
    if (tc.local) continue;
    let callAttributed = false;
    if (tc.diffPathsTruncated) toolPathTruncated = true;
    for (const diff of tc.diffs ?? []) {
      if (diff.pathTruncated) {
        toolPathTruncated = true;
        continue;
      }
      const rel = toPosixRelative(worktreeRoot, diff.path, cwd);
      if (rel) {
        diffPaths.add(rel);
        callAttributed = true;
      }
    }
    for (const p of tc.diffPaths ?? []) {
      const rel = toPosixRelative(worktreeRoot, p, cwd);
      if (rel) {
        namedPaths.add(rel);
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
  return { diffPaths, namedPaths, toolPathTruncated, hasUnattributedWriteTool };
}
