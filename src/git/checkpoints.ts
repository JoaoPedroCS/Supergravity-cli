import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { readCheckout } from "../acp/git-checkout.js";
import type { SessionId } from "../domain/ids.js";
import { readJsonRecord, writeJsonAtomic } from "../store/atomic-file.js";
import { resolveStateDir } from "../store/state-dir.js";
import type { ToolCallRecord } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import {
  checkAncestorsClean,
  ensurePrivateDir,
  enumerateWorkspaceCandidates,
  extractTurnToolAttribution,
  hashWorkspaceRoot,
  isSafeRelativeCheckpointPath,
  normalizeRootKey,
  parseCheckpointRecord,
  readSafeRegularFile,
  readWorkspaceIndex,
  sanitizePromptSnippet,
  scrubDiscoveryGitEnv,
  scrubGitEnv,
  type CheckpointFileEntry,
  type CheckpointFileMode,
  type CheckpointPostTurnEvidence,
  type CheckpointPostTurnFile,
  type CheckpointRecord,
  type CheckpointSummary,
  type EnumeratedCandidates,
} from "./checkpoint-fs.js";
import { runGit } from "./git-command.js";

export {
  checkAncestorsClean,
  hashWorkspaceRoot,
  isSafeRelativeCheckpointPath,
  normalizeRootKey,
  readSafeRegularFile,
  sanitizePromptSnippet,
  scrubDiscoveryGitEnv,
  scrubGitEnv,
  type CheckpointFileEntry,
  type CheckpointFileMode,
  type CheckpointPostTurnEvidence,
  type CheckpointPostTurnFile,
  type CheckpointRecord,
  type CheckpointSummary,
  type EnumeratedCandidates,
};

export interface CheckpointCaptureHandle {
  readonly checkpointId: string;
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
}

export type CheckpointCaptureOutcome =
  | { kind: "disabled" }
  | { kind: "not-a-repo" }
  | { kind: "captured"; handle: CheckpointCaptureHandle }
  | { kind: "failed"; warning: string };

export interface CheckpointLimits {
  readonly timeoutMs?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
  readonly maxCheckpoints?: number;
  readonly maxWorkspaceBytes?: number;
}

export interface CheckpointServiceOptions {
  readonly isEnabled: () => boolean;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly limits?: CheckpointLimits;
}

export interface CheckpointService {
  readonly stateDir: string;
  readonly limits: Required<CheckpointLimits>;
  isEnabled(): boolean;
  resolveWorkspaceKey(cwd: string): Promise<{ root: string; hash: string } | null>;
  waitForRestoreOnCheckout(cwd: string): Promise<void>;
  withCheckoutRestoreLock<T>(canonicalRoot: string, fn: () => Promise<T>): Promise<T>;
  pinCheckpoint(workspaceHash: string, checkpointId: string): () => void;
  captureBeforeTurn(params: {
    sessionId: SessionId;
    turnId: string;
    cwd: string;
    promptText: string;
    signal?: AbortSignal;
  }): Promise<CheckpointCaptureOutcome>;
  recordPostTurnEvidence(params: {
    handle: CheckpointCaptureHandle;
    cwd: string;
    toolCalls: readonly ToolCallRecord[];
    stopReason?: string;
  }): Promise<void>;
  listCheckpoints(cwd: string): Promise<readonly CheckpointSummary[]>;
  loadCheckpoint(workspaceHash: string, checkpointId: string): Promise<CheckpointRecord | null>;
  readBlob(workspaceHash: string, oid: string): Promise<Buffer>;
  verifyShadowSnapshot(record: CheckpointRecord): Promise<boolean>;
  enumerateWorkspace(worktreeRoot: string, timeoutMs?: number): Promise<EnumeratedCandidates | null>;
}

const DEFAULT_LIMITS: Required<CheckpointLimits> = {
  timeoutMs: 8_000,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxFiles: 5_000,
  maxCheckpoints: 20,
  maxWorkspaceBytes: 128 * 1024 * 1024,
};

const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHADOW_GIT_ARGS = [
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "gc.auto=0",
];

function shadowGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  repoDir: string,
  workTree?: string,
  indexFile?: string,
): NodeJS.ProcessEnv {
  return {
    ...scrubGitEnv(baseEnv),
    GIT_DIR: repoDir,
    ...(workTree ? { GIT_WORK_TREE: workTree } : {}),
    ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
  };
}

export function createCheckpointService(options: CheckpointServiceOptions): CheckpointService {
  const env = options.env ?? process.env;
  const discoveryEnv = scrubDiscoveryGitEnv(env);
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const checkpointsBaseDir = path.join(stateDir, "checkpoints");
  const now = options.now ?? Date.now;
  const limits: Required<CheckpointLimits> = { ...DEFAULT_LIMITS, ...options.limits };

  const workspaceLocks = new Map<string, Promise<void>>();
  const activeCaptures = new Map<string, number>();
  const pinnedCheckpoints = new Map<string, Map<string, number>>();
  const activeRestores = new Map<string, Promise<void>>();
  let idSeq = 0;

  const workspacePaths = (hash: string) => {
    const dir = path.join(checkpointsBaseDir, hash);
    return {
      dir,
      repoDir: path.join(dir, "repo.git"),
      metaDir: path.join(dir, "meta"),
      tmpDir: path.join(dir, "tmp"),
      indexPath: path.join(dir, "index.json"),
      metaPath: (id: string) => path.join(dir, "meta", `${id}.json`),
    };
  };

  const runShadow = (
    paths: ReturnType<typeof workspacePaths>,
    args: readonly string[],
    opts: { timeoutMs: number; maxBytes?: number; input?: string | Buffer; workTree?: string; indexFile?: string },
  ) =>
    runGit([...SHADOW_GIT_ARGS, ...args], {
      cwd: paths.dir,
      env: shadowGitEnv(env, paths.repoDir, opts.workTree, opts.indexFile),
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxBytes ?? 256 * 1024,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });

  const withWorkspaceLock = async <T>(hash: string, fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceLocks.get(hash) ?? Promise.resolve();
    let release!: () => void;
    const chain = prev.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    workspaceLocks.set(hash, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (workspaceLocks.get(hash) === chain) workspaceLocks.delete(hash);
    }
  };

  const isPinned = (hash: string, id: string): boolean => (pinnedCheckpoints.get(hash)?.get(id) ?? 0) > 0;

  const pinCheckpoint = (workspaceHash: string, checkpointId: string): (() => void) => {
    let map = pinnedCheckpoints.get(workspaceHash);
    if (!map) {
      map = new Map();
      pinnedCheckpoints.set(workspaceHash, map);
    }
    map.set(checkpointId, (map.get(checkpointId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (map.get(checkpointId) ?? 0) - 1;
      if (next <= 0) map.delete(checkpointId);
      else map.set(checkpointId, next);
      if (map.size === 0) pinnedCheckpoints.delete(workspaceHash);
    };
  };

  const resolveWorkspaceKey = async (cwd: string): Promise<{ root: string; hash: string } | null> => {
    const checkout = await readCheckout(cwd, { env: discoveryEnv, timeoutMs: limits.timeoutMs });
    return checkout.kind === "git" ? { root: checkout.toplevel, hash: hashWorkspaceRoot(checkout.toplevel) } : null;
  };

  const waitForRestoreOnCheckout = async (cwd: string): Promise<void> => {
    if (activeRestores.size === 0) return;
    const key = await resolveWorkspaceKey(cwd);
    if (!key) return;
    const rootKey = normalizeRootKey(key.root);
    while (activeRestores.has(rootKey)) await activeRestores.get(rootKey)?.catch(() => {});
  };

  const withCheckoutRestoreLock = async <T>(canonicalRoot: string, fn: () => Promise<T>): Promise<T> => {
    const rootKey = normalizeRootKey(canonicalRoot);
    const prev = activeRestores.get(rootKey) ?? Promise.resolve();
    let release!: () => void;
    const chain = prev.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    activeRestores.set(rootKey, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (activeRestores.get(rootKey) === chain) activeRestores.delete(rootKey);
    }
  };

  const ensureShadowRepo = async (hash: string, timeLeft: () => number): Promise<void> => {
    const paths = workspacePaths(hash);
    await ensurePrivateDir(checkpointsBaseDir);
    await ensurePrivateDir(paths.dir);
    await ensurePrivateDir(paths.metaDir);
    await ensurePrivateDir(paths.tmpDir);
    if (fs.existsSync(path.join(paths.repoDir, "HEAD"))) return;
    await ensurePrivateDir(paths.repoDir);
    const init = await runGit([...SHADOW_GIT_ARGS, "init", "--bare", "--template=", "-b", "main", paths.repoDir], {
      cwd: paths.dir,
      env: scrubGitEnv(env),
      timeoutMs: timeLeft(),
      maxBytes: 256 * 1024,
    });
    if (!init.ok) throw new Error(`Failed to initialize checkpoint shadow repo: ${init.stderr.trim() || init.reason}`);
  };

  const pruneLocked = async (
    hash: string,
    entries: CheckpointSummary[],
    timeLeft: () => number,
  ): Promise<CheckpointSummary[]> => {
    const paths = workspacePaths(hash);
    let kept = [...entries];
    const totalBytesOf = (list: readonly CheckpointSummary[]) => list.reduce((sum, item) => sum + item.totalBytes, 0);
    const evicted: CheckpointSummary[] = [];

    while (kept.length > limits.maxCheckpoints || totalBytesOf(kept) > limits.maxWorkspaceBytes) {
      const victim = kept
        .filter((item) => !isPinned(hash, item.id))
        .sort(
          (a, b) => a.lastAccessedAt - b.lastAccessedAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
        )[0];
      if (!victim) break;
      evicted.push(victim);
      kept = kept.filter((item) => item.id !== victim.id);
    }
    if (evicted.length === 0) return kept;

    for (const item of evicted) {
      await runShadow(paths, ["update-ref", "-d", item.refName], { timeoutMs: Math.max(1_000, timeLeft()) }).catch(
        () => {},
      );
      await fs.promises.rm(paths.metaPath(item.id), { force: true }).catch(() => {});
    }
    if ((activeCaptures.get(hash) ?? 0) === 0) {
      await runShadow(paths, ["gc", "--prune=now", "--quiet"], { timeoutMs: Math.max(2_000, timeLeft()) }).catch(
        () => {},
      );
    }
    return kept;
  };

  const captureBeforeTurn: CheckpointService["captureBeforeTurn"] = async ({
    sessionId,
    turnId,
    cwd,
    promptText,
    signal,
  }) => {
    if (!options.isEnabled()) return { kind: "disabled" };
    if (signal?.aborted) return { kind: "failed", warning: "File checkpoint cancelled before capture." };

    const deadline = Date.now() + limits.timeoutMs;
    const timeLeft = () => Math.max(0, deadline - Date.now());

    const checkout = await readCheckout(cwd, { env: discoveryEnv, timeoutMs: timeLeft() });
    if (signal?.aborted) return { kind: "failed", warning: "File checkpoint cancelled." };
    if (checkout.kind === "folder") return { kind: "not-a-repo" };
    if (checkout.kind !== "git") {
      return { kind: "failed", warning: `File checkpoint skipped: checkout unavailable (${checkout.reason}).` };
    }

    const worktreeRoot = checkout.toplevel;
    const hash = hashWorkspaceRoot(worktreeRoot);
    const paths = workspacePaths(hash);
    const createdAt = now();
    idSeq += 1;
    const checkpointId = `${createdAt}-${idSeq}-${randomBytes(4).toString("hex")}`;
    const refName = `refs/sgy/checkpoints/${checkpointId}`;

    activeCaptures.set(hash, (activeCaptures.get(hash) ?? 0) + 1);
    let decremented = false;
    const releaseActiveCapture = () => {
      if (decremented) return;
      decremented = true;
      const nextCount = (activeCaptures.get(hash) ?? 1) - 1;
      if (nextCount <= 0) activeCaptures.delete(hash);
      else activeCaptures.set(hash, nextCount);
    };
    let captureTmpDir: string | null = null;
    let refCreated = false;
    let metaWritten = false;
    let published = false;

    try {
      await withWorkspaceLock(hash, () => ensureShadowRepo(hash, timeLeft));
      if (signal?.aborted) throw new Error("Capture aborted");

      const enumerated = await enumerateWorkspaceCandidates(worktreeRoot, stateDir, env, timeLeft);
      if (!enumerated.ok) throw new Error(enumerated.message);
      if (enumerated.data.paths.length > limits.maxFiles) {
        throw new Error(`workspace exceeds ${limits.maxFiles} file checkpoint limit`);
      }

      const ancestorCache = new Map<string, boolean>();
      const stagedFiles: Array<{ relPath: string; mode: CheckpointFileMode; bytes: Buffer; sha256: string }> = [];
      let totalBytes = 0;

      for (const relPath of enumerated.data.paths) {
        if (signal?.aborted) throw new Error("Capture aborted");
        if (timeLeft() <= 0) throw new Error("checkpoint capture timed out");
        if (!(await checkAncestorsClean(worktreeRoot, relPath, ancestorCache))) continue;
        const readResult = await readSafeRegularFile(
          path.join(worktreeRoot, ...relPath.split("/")),
          limits.maxFileBytes,
          enumerated.data.stageModes.get(relPath),
        );
        if (readResult === "skip") continue;
        if (readResult === "too-large") {
          throw new Error(`file ${relPath} exceeds ${Math.round(limits.maxFileBytes / (1024 * 1024))} MiB limit`);
        }
        totalBytes += readResult.bytes.length;
        if (totalBytes > limits.maxTotalBytes) {
          throw new Error(`workspace exceeds ${Math.round(limits.maxTotalBytes / (1024 * 1024))} MiB capture limit`);
        }
        stagedFiles.push({ relPath, ...readResult });
      }

      if (signal?.aborted) throw new Error("Capture aborted");
      captureTmpDir = await fs.promises.mkdtemp(path.join(paths.tmpDir, `cap-${checkpointId}-`));
      const tempIndex = path.join(captureTmpDir, "index");
      const tempMarks = path.join(captureTmpDir, "marks");

      const filesManifest: Record<string, CheckpointFileEntry> = {};
      let treeOid = EMPTY_TREE_OID;

      if (stagedFiles.length > 0) {
        const chunks: Buffer[] = [];
        for (let i = 0; i < stagedFiles.length; i += 1) {
          const item = stagedFiles[i]!;
          chunks.push(
            Buffer.from(`blob\nmark :${i + 1}\ndata ${item.bytes.length}\n`, "utf8"),
            item.bytes,
            Buffer.from("\n"),
          );
        }
        chunks.push(Buffer.from("done\n", "utf8"));

        const imported = await runShadow(paths, ["fast-import", "--quiet", "--done", `--export-marks=${tempMarks}`], {
          timeoutMs: timeLeft(),
          workTree: worktreeRoot,
          indexFile: tempIndex,
          input: Buffer.concat(chunks),
        });
        if (!imported.ok) throw new Error(`git fast-import failed: ${imported.stderr.trim() || imported.reason}`);

        const markToOid = new Map<string, string>();
        for (const line of (await fs.promises.readFile(tempMarks, "utf8")).split(/\r?\n/)) {
          const space = line.indexOf(" ");
          if (space !== -1) markToOid.set(line.slice(0, space), line.slice(space + 1).trim());
        }

        const indexLines: string[] = [];
        for (let i = 0; i < stagedFiles.length; i += 1) {
          const item = stagedFiles[i]!;
          const oid = markToOid.get(`:${i + 1}`);
          if (!oid || !/^[0-9a-f]{40}$/.test(oid)) throw new Error(`Missing blob OID for ${item.relPath}`);
          indexLines.push(`${item.mode} ${oid}\t${item.relPath}\x00`);
          filesManifest[item.relPath] = {
            path: item.relPath,
            mode: item.mode,
            oid,
            sha256: item.sha256,
            size: item.bytes.length,
          };
        }

        const updatedIndex = await runShadow(paths, ["update-index", "-z", "--index-info"], {
          timeoutMs: timeLeft(),
          workTree: worktreeRoot,
          indexFile: tempIndex,
          input: indexLines.join(""),
        });
        if (!updatedIndex.ok) {
          throw new Error(`git update-index failed: ${updatedIndex.stderr.trim() || updatedIndex.reason}`);
        }

        const writtenTree = await runShadow(paths, ["write-tree"], {
          timeoutMs: timeLeft(),
          maxBytes: 64 * 1024,
          workTree: worktreeRoot,
          indexFile: tempIndex,
        });
        if (!writtenTree.ok) {
          throw new Error(`git write-tree failed: ${writtenTree.stderr.trim() || writtenTree.reason}`);
        }
        treeOid = writtenTree.stdout.toString("utf8").trim();
      }

      if (signal?.aborted) throw new Error("Capture aborted");
      const pinnedRef = await runShadow(paths, ["update-ref", refName, treeOid], {
        timeoutMs: timeLeft(),
        maxBytes: 64 * 1024,
      });
      if (!pinnedRef.ok) throw new Error(`git update-ref failed: ${pinnedRef.stderr.trim() || pinnedRef.reason}`);
      refCreated = true;

      const summary: CheckpointSummary = {
        id: checkpointId,
        workspaceRoot: worktreeRoot,
        workspaceHash: hash,
        sessionId,
        turnId,
        createdAt,
        lastAccessedAt: createdAt,
        promptSnippet: sanitizePromptSnippet(promptText),
        treeOid,
        refName,
        fileCount: stagedFiles.length,
        totalBytes,
      };
      writeJsonAtomic(paths.metaPath(checkpointId), { ...summary, files: filesManifest } satisfies CheckpointRecord);
      metaWritten = true;

      await withWorkspaceLock(hash, async () => {
        const existing = readWorkspaceIndex(paths.indexPath);
        const next = [summary, ...existing.filter((item) => item.id !== checkpointId)];
        releaseActiveCapture();
        const pruned = await pruneLocked(hash, next, timeLeft);
        writeJsonAtomic(paths.indexPath, { version: 1, workspaceRoot: worktreeRoot, checkpoints: pruned });
        published = true;
      });

      return { kind: "captured", handle: { checkpointId, workspaceRoot: worktreeRoot, workspaceHash: hash } };
    } catch (error) {
      releaseActiveCapture();
      if (metaWritten && !published)
        await fs.promises.rm(paths.metaPath(checkpointId), { force: true }).catch(() => {});
      if (refCreated && !published) {
        await runShadow(paths, ["update-ref", "-d", refName], { timeoutMs: 2_000, maxBytes: 64 * 1024 }).catch(
          () => {},
        );
      }
      return { kind: "failed", warning: `File checkpoint skipped: ${errorMessage(error)}` };
    } finally {
      if (captureTmpDir) await fs.promises.rm(captureTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const recordPostTurnEvidence: CheckpointService["recordPostTurnEvidence"] = async ({
    handle,
    cwd,
    toolCalls,
    stopReason,
  }) => {
    const { checkpointId, workspaceRoot, workspaceHash } = handle;
    const paths = workspacePaths(workspaceHash);
    const metaPath = paths.metaPath(checkpointId);
    if (!fs.existsSync(metaPath)) return;
    const record = parseCheckpointRecord(readJsonRecord(metaPath));
    if (!record) return;

    const deadline = Date.now() + limits.timeoutMs;
    const timeLeft = () => Math.max(0, deadline - Date.now());
    const attribution = extractTurnToolAttribution(workspaceRoot, cwd, toolCalls);
    const enumerated = await enumerateWorkspaceCandidates(workspaceRoot, stateDir, env, timeLeft).catch(() => null);
    const candidateSet = new Set<string>([
      ...Object.keys(record.files),
      ...attribution.diffPaths,
      ...attribution.namedPaths,
      ...(enumerated?.ok ? enumerated.data.paths : []),
    ]);
    const stageModes = enumerated?.ok ? enumerated.data.stageModes : new Map<string, CheckpointFileMode>();
    const ancestorCache = new Map<string, boolean>();
    const postFiles: Record<string, CheckpointPostTurnFile> = {};
    let changedCount = 0;

    for (const relPath of [...candidateSet].sort()) {
      if (!isSafeRelativeCheckpointPath(relPath)) continue;
      const pre = record.files[relPath];
      const inDiff = attribution.diffPaths.has(relPath);
      const inNamed = attribution.namedPaths.has(relPath);
      const source: CheckpointPostTurnFile["source"] = inDiff ? "tool_diff" : inNamed ? "tool_path" : "workspace_scan";

      const ancestorsOk = await checkAncestorsClean(workspaceRoot, relPath, ancestorCache);
      const current = ancestorsOk
        ? await readSafeRegularFile(
            path.join(workspaceRoot, ...relPath.split("/")),
            limits.maxFileBytes,
            stageModes.get(relPath),
          ).catch(() => "skip" as const)
        : ("skip" as const);

      if (current === "too-large") {
        postFiles[relPath] = { path: relPath, existed: true, source };
        changedCount += 1;
        continue;
      }
      if (current === "skip") {
        if (pre || inDiff || inNamed) {
          postFiles[relPath] = { path: relPath, existed: false, source };
          if (pre) changedCount += 1;
        }
        continue;
      }
      const changed = !pre || pre.sha256 !== current.sha256 || pre.mode !== current.mode;
      if (changed || inDiff || inNamed) {
        postFiles[relPath] = {
          path: relPath,
          existed: true,
          sha256: current.sha256,
          size: current.bytes.length,
          mode: current.mode,
          source,
        };
        if (changed) changedCount += 1;
      }
    }

    const postTurn: CheckpointPostTurnEvidence = {
      recordedAt: now(),
      ...(stopReason ? { stopReason } : {}),
      toolDiffPaths: [...new Set([...attribution.diffPaths, ...attribution.namedPaths])].sort(),
      toolPathTruncated: attribution.toolPathTruncated,
      hasUnattributedWriteTool: attribution.hasUnattributedWriteTool,
      files: postFiles,
    };

    await withWorkspaceLock(workspaceHash, async () => {
      if (!fs.existsSync(metaPath)) return;
      writeJsonAtomic(metaPath, { ...record, changedFileCount: changedCount, postTurn } satisfies CheckpointRecord);
      const indexEntries = readWorkspaceIndex(paths.indexPath);
      if (indexEntries.some((item) => item.id === checkpointId)) {
        writeJsonAtomic(paths.indexPath, {
          version: 1,
          workspaceRoot,
          checkpoints: indexEntries.map((item) =>
            item.id === checkpointId ? { ...item, changedFileCount: changedCount } : item,
          ),
        });
      }
    });
  };

  const listCheckpoints: CheckpointService["listCheckpoints"] = async (cwd) => {
    const key = await resolveWorkspaceKey(cwd);
    if (!key) return [];
    const paths = workspacePaths(key.hash);
    if (!fs.existsSync(paths.indexPath)) return [];
    return readWorkspaceIndex(paths.indexPath).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  };

  const loadCheckpoint: CheckpointService["loadCheckpoint"] = async (workspaceHash, checkpointId) => {
    const paths = workspacePaths(workspaceHash);
    const metaPath = paths.metaPath(checkpointId);
    if (!fs.existsSync(metaPath)) return null;
    const record = parseCheckpointRecord(readJsonRecord(metaPath));
    if (!record) return null;
    const touchedAt = now();
    await withWorkspaceLock(workspaceHash, async () => {
      if (!fs.existsSync(paths.indexPath)) return;
      const entries = readWorkspaceIndex(paths.indexPath);
      if (!entries.some((item) => item.id === checkpointId)) return;
      writeJsonAtomic(paths.indexPath, {
        version: 1,
        workspaceRoot: record.workspaceRoot,
        checkpoints: entries.map((item) =>
          item.id === checkpointId ? { ...item, lastAccessedAt: Math.max(item.lastAccessedAt, touchedAt) } : item,
        ),
      });
    });
    return record;
  };

  const readBlob: CheckpointService["readBlob"] = async (workspaceHash, oid) => {
    if (!/^[0-9a-f]{40}$/.test(oid)) throw new Error("Invalid checkpoint object id");
    const paths = workspacePaths(workspaceHash);
    const result = await runShadow(paths, ["cat-file", "blob", oid], {
      timeoutMs: limits.timeoutMs,
      maxBytes: limits.maxFileBytes + 64 * 1024,
    });
    if (!result.ok) throw new Error(`Failed to read checkpoint blob: ${result.stderr.trim() || result.reason}`);
    return result.stdout;
  };

  const verifyShadowSnapshot: CheckpointService["verifyShadowSnapshot"] = async (record) => {
    const paths = workspacePaths(record.workspaceHash);
    if (!fs.existsSync(path.join(paths.repoDir, "HEAD"))) return false;
    const rev = await runShadow(paths, ["rev-parse", "--verify", "--quiet", `${record.refName}^{tree}`], {
      timeoutMs: limits.timeoutMs,
      maxBytes: 1024,
    });
    return rev.ok && rev.stdout.toString("utf8").trim() === record.treeOid;
  };

  const enumerateWorkspace: CheckpointService["enumerateWorkspace"] = async (
    worktreeRoot,
    timeoutMs = limits.timeoutMs,
  ) => {
    const deadline = Date.now() + timeoutMs;
    const res = await enumerateWorkspaceCandidates(worktreeRoot, stateDir, env, () =>
      Math.max(0, deadline - Date.now()),
    );
    return res.ok ? res.data : null;
  };

  return {
    stateDir,
    limits,
    isEnabled: () => options.isEnabled(),
    resolveWorkspaceKey,
    waitForRestoreOnCheckout,
    withCheckoutRestoreLock,
    pinCheckpoint,
    captureBeforeTurn,
    recordPostTurnEvidence,
    listCheckpoints,
    loadCheckpoint,
    readBlob,
    verifyShadowSnapshot,
    enumerateWorkspace,
  };
}
