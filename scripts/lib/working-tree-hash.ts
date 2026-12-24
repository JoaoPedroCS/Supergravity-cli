import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../src/git/git-command.js";
import { errorMessage } from "../../src/util/guards.js";

export const WORKING_TREE_HASH_VERSION = "sgy-working-tree-hash-v1";
const BINARY_SCAN_BYTES = 8000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;
const GIT_BATCH_MAX_BYTES = 256 * 1024 * 1024;

export type CanonicalEntryKind = "file" | "symlink" | "gitlink";
export type CanonicalEntryEncoding = "text" | "binary" | "symlink" | "gitlink";

export interface CanonicalHashEntry {
  readonly path: string;
  readonly kind: CanonicalEntryKind;
  readonly mode: string;
  readonly encoding: CanonicalEntryEncoding;
  readonly contentSize: number;
  readonly contentSha256: string;
}

export class WorkingTreeHashError extends Error {
  readonly code: "git_error" | "unreadable_input" | "changing_input" | "unsupported_input";

  constructor(code: WorkingTreeHashError["code"], message: string) {
    super(message);
    this.name = "WorkingTreeHashError";
    this.code = code;
  }
}

export interface WorkingTreeHashOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly afterRead?: (relPath: string) => void;
}

export function isExcludedFromInputHash(posixPath: string): boolean {
  return (
    posixPath === "docs/workflow" ||
    posixPath.startsWith("docs/workflow/") ||
    posixPath === ".git" ||
    posixPath.startsWith(".git/")
  );
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_SCAN_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function normalizeTextBytes(buf: Buffer): Buffer {
  let crlfCount = 0;
  for (let i = 0; i < buf.length - 1; i += 1) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) crlfCount += 1;
  }
  if (crlfCount === 0) return buf;
  const out = Buffer.allocUnsafe(buf.length - crlfCount);
  let dst = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[dst] = buf[i]!;
    dst += 1;
  }
  return out;
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function computeCanonicalInputHash(entries: readonly CanonicalHashEntry[]): string {
  const sorted = [...entries].sort((a, b) => compareUtf8Bytes(a.path, b.path));
  const hash = crypto.createHash("sha256");
  hash.update(`${WORKING_TREE_HASH_VERSION}\0`, "utf8");
  for (const entry of sorted) {
    const pathBuf = Buffer.from(entry.path, "utf8");
    hash.update(`${pathBuf.length}:`, "utf8");
    hash.update(pathBuf);
    hash.update(
      `\0${entry.kind}\0${entry.mode}\0${entry.encoding}\0${entry.contentSize}:${entry.contentSha256}\n`,
      "utf8",
    );
  }
  return hash.digest("hex");
}

function splitNulBuffers(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      if (i > start) out.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}

function splitNulPreserveEmpty(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      out.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}

async function runGitOrThrow(
  repoRoot: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBytes = GIT_LIST_MAX_BYTES,
  input?: Buffer | string,
): Promise<Buffer> {
  const result = await runGit(args, {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes,
    ...(input !== undefined ? { input } : {}),
  });
  if (!result.ok) {
    throw new WorkingTreeHashError(
      "git_error",
      `git ${args[0] ?? ""} failed (${result.reason}): ${result.stderr.trim() || "no stderr"}`,
    );
  }
  return result.stdout;
}

async function queryBinaryAttributes(
  repoRoot: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  treeRef?: string,
): Promise<ReadonlySet<string>> {
  const binaryPaths = new Set<string>();
  if (paths.length === 0) return binaryPaths;

  const stdinChunks: Buffer[] = [];
  for (const rel of paths) {
    stdinChunks.push(Buffer.from(rel, "utf8"), Buffer.from([0]));
  }
  const input = Buffer.concat(stdinChunks);
  const args = treeRef
    ? ["check-attr", `--source=${treeRef}`, "--stdin", "-z", "binary", "text"]
    : ["check-attr", "--stdin", "-z", "binary", "text"];

  const result = await runGit(args, {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: GIT_LIST_MAX_BYTES,
    input,
  });
  if (!result.ok) {
    throw new WorkingTreeHashError(
      "git_error",
      `git check-attr failed (${result.reason}): ${result.stderr.trim() || "no stderr"}`,
    );
  }

  const tokens = splitNulPreserveEmpty(result.stdout);
  const perFile = new Map<string, { binarySet: boolean; textValue?: string }>();
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const filePath = tokens[i]!.toString("utf8");
    const attr = tokens[i + 1]!.toString("utf8");
    const value = tokens[i + 2]!.toString("utf8");
    const state = perFile.get(filePath) ?? { binarySet: false };
    if (attr === "binary" && value === "set") state.binarySet = true;
    if (attr === "text") state.textValue = value;
    perFile.set(filePath, state);
  }
  for (const [filePath, state] of perFile) {
    if (state.textValue === "set") continue;
    if (state.textValue === "unset" || state.binarySet) {
      binaryPaths.add(filePath);
    }
  }
  return binaryPaths;
}

function classifyFilePayload(raw: Buffer, forcedBinary: boolean): { encoding: "text" | "binary"; payload: Buffer } {
  if (forcedBinary || isBinaryBuffer(raw)) {
    return { encoding: "binary", payload: raw };
  }
  return { encoding: "text", payload: normalizeTextBytes(raw) };
}

function normalizeRegularMode(mode: string): "100644" | "100755" {
  return mode === "100755" ? "100755" : "100644";
}

interface ParsedTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly path: string;
}

function parseLsTreeZ(stdout: Buffer): ParsedTreeEntry[] {
  const entries: ParsedTreeEntry[] = [];
  for (const record of splitNulBuffers(stdout)) {
    const tab = record.indexOf(0x09);
    if (tab === -1) continue;
    const header = record.subarray(0, tab).toString("utf8").split(" ");
    if (header.length < 3) continue;
    const [mode, type, sha] = header as [string, string, string];
    const relPath = record.subarray(tab + 1).toString("utf8");
    entries.push({ mode, type, sha, path: relPath });
  }
  return entries;
}

async function readBlobsBatch(
  repoRoot: string,
  shas: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  const uniqueShas = [...new Set(shas)];
  if (uniqueShas.length === 0) return blobs;

  const stdout = await runGitOrThrow(
    repoRoot,
    ["cat-file", "--batch"],
    env,
    GIT_BATCH_MAX_BYTES,
    `${uniqueShas.join("\n")}\n`,
  );

  let offset = 0;
  for (const requestedSha of uniqueShas) {
    const newline = stdout.indexOf(0x0a, offset);
    if (newline === -1) {
      throw new WorkingTreeHashError("git_error", `Truncated git cat-file header for ${requestedSha}`);
    }
    const header = stdout.subarray(offset, newline).toString("utf8");
    offset = newline + 1;
    const parts = header.split(" ");
    if (parts.length < 3 || parts[1] !== "blob") {
      throw new WorkingTreeHashError("unreadable_input", `Unexpected git object for ${requestedSha}: ${header}`);
    }
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > stdout.length) {
      throw new WorkingTreeHashError("git_error", `Invalid blob size for ${requestedSha}: ${parts[2]}`);
    }
    blobs.set(requestedSha, stdout.subarray(offset, offset + size));
    offset += size;
    if (offset < stdout.length && stdout[offset] === 0x0a) offset += 1;
  }

  return blobs;
}

export async function computeCommittedTreeHash(
  repoRoot: string,
  treeRef: string,
  options: WorkingTreeHashOptions = {},
): Promise<{ hash: string; fileCount: number }> {
  const env = options.env ?? process.env;
  const stdout = await runGitOrThrow(repoRoot, ["ls-tree", "-r", "-z", treeRef], env);
  const rawEntries = parseLsTreeZ(stdout).filter((entry) => !isExcludedFromInputHash(entry.path));
  const hasGitAttributes = rawEntries.some((entry) => path.posix.basename(entry.path) === ".gitattributes");
  const regularPaths = rawEntries.filter((e) => e.mode === "100644" || e.mode === "100755").map((e) => e.path);
  const binaryAttrPaths = hasGitAttributes
    ? await queryBinaryAttributes(repoRoot, regularPaths, env, treeRef)
    : new Set<string>();

  const blobShas = rawEntries
    .filter((e) => e.mode === "100644" || e.mode === "100755" || e.mode === "120000")
    .map((e) => e.sha);
  const blobs = await readBlobsBatch(repoRoot, blobShas, env);

  const canonical: CanonicalHashEntry[] = [];
  for (const entry of rawEntries) {
    if (entry.mode === "160000" || entry.type === "commit") {
      const payload = Buffer.from(entry.sha, "utf8");
      canonical.push({
        path: entry.path,
        kind: "gitlink",
        mode: "160000",
        encoding: "gitlink",
        contentSize: payload.length,
        contentSha256: sha256Hex(payload),
      });
      continue;
    }

    const raw = blobs.get(entry.sha);
    if (!raw) {
      throw new WorkingTreeHashError("unreadable_input", `Missing blob ${entry.sha} for ${entry.path}`);
    }

    if (entry.mode === "120000") {
      canonical.push({
        path: entry.path,
        kind: "symlink",
        mode: "120000",
        encoding: "symlink",
        contentSize: raw.length,
        contentSha256: sha256Hex(raw),
      });
      continue;
    }

    const { encoding, payload } = classifyFilePayload(raw, binaryAttrPaths.has(entry.path));
    canonical.push({
      path: entry.path,
      kind: "file",
      mode: normalizeRegularMode(entry.mode),
      encoding,
      contentSize: payload.length,
      contentSha256: sha256Hex(payload),
    });
  }

  return { hash: computeCanonicalInputHash(canonical), fileCount: canonical.length };
}

interface StageInfo {
  readonly mode: string;
  readonly sha: string;
}

function parseLsFilesStageZ(stdout: Buffer): Map<string, StageInfo> {
  const map = new Map<string, StageInfo>();
  for (const record of splitNulBuffers(stdout)) {
    const tab = record.indexOf(0x09);
    if (tab === -1) continue;
    const parts = record.subarray(0, tab).toString("utf8").split(" ");
    if (parts.length < 3) continue;
    const relPath = record.subarray(tab + 1).toString("utf8");
    const stage = parts[2]!;
    if (!map.has(relPath) || stage === "0") {
      map.set(relPath, { mode: parts[0]!, sha: parts[1]! });
    }
  }
  return map;
}

async function isGitBoolConfigEnabled(
  repoRoot: string,
  key: string,
  defaultValue: boolean,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const result = await runGit(["config", "--bool", "--get", key], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: 4096,
  });
  if (!result.ok) return defaultValue;
  return result.stdout.toString("utf8").trim() === "true";
}

function sameBigIntStat(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode && a.ino === b.ino && a.dev === b.dev;
}

async function listWorkingTreeCandidates(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  tracked: Map<string, StageInfo>;
  untracked: Set<string>;
  allPaths: string[];
}> {
  const [stageBuf, untrackedBuf] = await Promise.all([
    runGitOrThrow(repoRoot, ["ls-files", "--stage", "-z"], env),
    runGitOrThrow(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], env),
  ]);
  const tracked = parseLsFilesStageZ(stageBuf);
  const untracked = new Set<string>();
  for (const entry of splitNulBuffers(untrackedBuf)) {
    const relPath = entry.toString("utf8");
    if (!isExcludedFromInputHash(relPath)) untracked.add(relPath);
  }
  const pathSet = new Set<string>();
  for (const relPath of tracked.keys()) {
    if (!isExcludedFromInputHash(relPath)) pathSet.add(relPath);
  }
  for (const relPath of untracked) {
    pathSet.add(relPath);
  }
  const allPaths = [...pathSet].sort(compareUtf8Bytes);
  return { tracked, untracked, allPaths };
}

function readRegularFileChecked(
  absPath: string,
  relPath: string,
  beforeStat: fs.BigIntStats,
  afterRead?: (relPath: string) => void,
): Buffer {
  let fd: number;
  try {
    const nofollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | nofollow);
  } catch (error) {
    throw new WorkingTreeHashError("unreadable_input", `Unable to open ${relPath} for hashing: ${errorMessage(error)}`);
  }

  let data: Buffer;
  let openStat: fs.BigIntStats;
  try {
    openStat = fs.fstatSync(fd, { bigint: true });
    if (!openStat.isFile()) {
      throw new WorkingTreeHashError("changing_input", `${relPath} changed type while hashing`);
    }
    if (!sameBigIntStat(beforeStat, openStat)) {
      throw new WorkingTreeHashError("changing_input", `${relPath} changed while opening`);
    }
    data = fs.readFileSync(fd);
  } catch (error) {
    if (error instanceof WorkingTreeHashError) throw error;
    throw new WorkingTreeHashError("unreadable_input", `Unable to read ${relPath}: ${errorMessage(error)}`);
  } finally {
    fs.closeSync(fd);
  }

  afterRead?.(relPath);

  let afterStat: fs.BigIntStats;
  try {
    afterStat = fs.lstatSync(absPath, { bigint: true });
  } catch (error) {
    throw new WorkingTreeHashError("changing_input", `${relPath} disappeared while hashing: ${errorMessage(error)}`);
  }
  if (!sameBigIntStat(beforeStat, afterStat) || BigInt(data.length) !== beforeStat.size) {
    throw new WorkingTreeHashError("changing_input", `${relPath} changed during hashing`);
  }
  return data;
}

async function resolveGitlinkSha(absPath: string, fallbackSha: string, env: NodeJS.ProcessEnv): Promise<string> {
  const headRes = await runGit(["rev-parse", "HEAD"], {
    cwd: absPath,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: 4096,
  });
  if (headRes.ok) {
    const sha = headRes.stdout.toString("utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
  }
  return fallbackSha;
}

export async function computeWorkingTreeHash(
  repoRoot: string,
  options: WorkingTreeHashOptions = {},
): Promise<{ hash: string; fileCount: number }> {
  const env = options.env ?? process.env;
  const [{ tracked, untracked, allPaths }, coreFileMode, coreSymlinks] = await Promise.all([
    listWorkingTreeCandidates(repoRoot, env),
    isGitBoolConfigEnabled(repoRoot, "core.filemode", process.platform !== "win32", env),
    isGitBoolConfigEnabled(repoRoot, "core.symlinks", process.platform !== "win32", env),
  ]);

  const hasGitAttributes = allPaths.some((relPath) => path.posix.basename(relPath) === ".gitattributes");
  const binaryAttrPaths = hasGitAttributes ? await queryBinaryAttributes(repoRoot, allPaths, env) : new Set<string>();

  const canonical: CanonicalHashEntry[] = [];
  for (const relPath of allPaths) {
    const absPath = path.join(repoRoot, ...relPath.split("/"));
    const stageInfo = tracked.get(relPath);
    let beforeStat: fs.BigIntStats;
    try {
      beforeStat = fs.lstatSync(absPath, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (stageInfo && !untracked.has(relPath)) continue;
        throw new WorkingTreeHashError("changing_input", `Untracked file ${relPath} vanished while hashing`);
      }
      throw new WorkingTreeHashError("unreadable_input", `Unable to stat ${relPath}: ${errorMessage(error)}`);
    }

    if (beforeStat.isSymbolicLink()) {
      let targetBuf: Buffer;
      try {
        const rawTarget = fs.readlinkSync(absPath, { encoding: "buffer" });
        targetBuf = Buffer.isBuffer(rawTarget) ? rawTarget : Buffer.from(rawTarget, "utf8");
      } catch (error) {
        throw new WorkingTreeHashError("unreadable_input", `Unable to read symlink ${relPath}: ${errorMessage(error)}`);
      }
      options.afterRead?.(relPath);
      let afterStat: fs.BigIntStats;
      try {
        afterStat = fs.lstatSync(absPath, { bigint: true });
      } catch (error) {
        throw new WorkingTreeHashError(
          "changing_input",
          `Symlink ${relPath} vanished while hashing: ${errorMessage(error)}`,
        );
      }
      if (!afterStat.isSymbolicLink() || !sameBigIntStat(beforeStat, afterStat)) {
        throw new WorkingTreeHashError("changing_input", `Symlink ${relPath} changed during hashing`);
      }
      canonical.push({
        path: relPath,
        kind: "symlink",
        mode: "120000",
        encoding: "symlink",
        contentSize: targetBuf.length,
        contentSha256: sha256Hex(targetBuf),
      });
      continue;
    }

    if (beforeStat.isDirectory()) {
      if (stageInfo?.mode === "160000") {
        const sha = await resolveGitlinkSha(absPath, stageInfo.sha, env);
        const payload = Buffer.from(sha, "utf8");
        canonical.push({
          path: relPath,
          kind: "gitlink",
          mode: "160000",
          encoding: "gitlink",
          contentSize: payload.length,
          contentSha256: sha256Hex(payload),
        });
      }
      continue;
    }

    if (!beforeStat.isFile()) {
      throw new WorkingTreeHashError("unsupported_input", `Unsupported non-regular file ${relPath}`);
    }

    const raw = readRegularFileChecked(absPath, relPath, beforeStat, options.afterRead);
    if (!coreSymlinks && stageInfo?.mode === "120000") {
      canonical.push({
        path: relPath,
        kind: "symlink",
        mode: "120000",
        encoding: "symlink",
        contentSize: raw.length,
        contentSha256: sha256Hex(raw),
      });
      continue;
    }
    const { encoding, payload } = classifyFilePayload(raw, binaryAttrPaths.has(relPath));
    const mode = coreFileMode
      ? (beforeStat.mode & 0o111n) !== 0n
        ? "100755"
        : "100644"
      : stageInfo && (stageInfo.mode === "100755" || stageInfo.mode === "100644")
        ? stageInfo.mode
        : "100644";

    canonical.push({
      path: relPath,
      kind: "file",
      mode,
      encoding,
      contentSize: payload.length,
      contentSha256: sha256Hex(payload),
    });
  }

  const afterCandidates = await listWorkingTreeCandidates(repoRoot, env);
  if (
    afterCandidates.allPaths.length !== allPaths.length ||
    afterCandidates.allPaths.some((p, i) => p !== allPaths[i])
  ) {
    throw new WorkingTreeHashError("changing_input", "Working tree file list changed during hashing");
  }

  return { hash: computeCanonicalInputHash(canonical), fileCount: canonical.length };
}
