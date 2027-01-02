import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readCheckout } from "../acp/git-checkout.js";
import type { SessionId } from "../domain/ids.js";
import { readJsonRecord, writeJsonAtomic } from "../store/atomic-file.js";
import { resolveStateDir } from "../store/state-dir.js";
import type { ToolCallRecord } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import {
  checkAncestorsStatus,
  isCheckpointId,
  isWorkspaceHash,
  isObjectId,
  isOmitted,
  enumerateWorkspaceCandidates,
  extractTurnToolAttribution,
  hashWorkspaceRoot,
  isSafeRelativeCheckpointPath,
  normalizeRootKey,
  parseCheckpointRecord,
  readWorkspaceFile,
  readWorkspaceIndex,
  sanitizePromptSnippet,
  scrubDiscoveryGitEnv,
  scrubGitEnv,
  type AncestorStatus,
  type CheckpointFileEntry,
  type CheckpointFileMode,
  type CheckpointPostTurnEvidence,
  type CheckpointPostTurnFile,
  type CheckpointRecord,
  type CheckpointSummary,
  type EnumeratedCandidates,
} from "./checkpoint-fs.js";
import {
  workspacePaths as pathsFor,
  withWorkspaceLock,
  requireGitOk,
  ensureShadowRepo,
  runShadow as runInShadow,
  pinCheckpoint as pin,
  isPinned,
} from "./checkpoint-shadow.js";

export {
  checkAncestorsStatus,
  hashWorkspaceRoot,
  isSafeRelativeCheckpointPath,
  normalizeRootKey,
  readWorkspaceFile,
  sanitizePromptSnippet,
  scrubDiscoveryGitEnv,
  scrubGitEnv,
  type AncestorStatus,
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
  waitForRestoreOnCheckout(cwd: string, additionalDirectories?: readonly string[]): Promise<void>;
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
    signal?: AbortSignal;
  }): Promise<void>;
  listCheckpoints(cwd: string): Promise<readonly CheckpointSummary[]>;
  loadCheckpoint(workspaceHash: string, checkpointId: string, touch?: boolean): Promise<CheckpointRecord | null>;
  readBlob(workspaceHash: string, oid: string, timeoutMs?: number): Promise<Buffer>;
  verifyShadowSnapshot(record: CheckpointRecord): Promise<boolean>;
  enumerateWorkspace(
    worktreeRoot: string,
    timeoutMs?: number,
    includeMissing?: readonly string[],
    signal?: AbortSignal,
    temporaryPath?: string,
  ): Promise<EnumeratedCandidates | null>;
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

export async function resolveCheckoutMembership(
  cwd: string,
  additionalDirectories: readonly string[] = [],
  lookup: (folder: string) => ReturnType<typeof readCheckout>,
) {
  const checkouts = await Promise.all([cwd, ...additionalDirectories].map((folder) => lookup(folder)));
  return (root: string) => {
    const target = normalizeRootKey(root);
    for (const info of checkouts) {
      if (info.kind === "unavailable") return "unresolved_checkout" as const;
      if (info.kind === "git") {
        if (normalizeRootKey(info.toplevel) === target) return "shared_checkout" as const;
      } else {
        const rel = path.relative(target, normalizeRootKey(info.cwd));
        if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
          return "shared_checkout" as const;
      }
    }
    return null;
  };
}

export function createCheckpointService(options: CheckpointServiceOptions): CheckpointService {
  const env = options.env ?? process.env;
  const discoveryEnv = scrubDiscoveryGitEnv(env);
  const stateDir = options.stateDir ?? resolveStateDir(env);

  const now = options.now ?? Date.now;
  const limits: Required<CheckpointLimits> = { ...DEFAULT_LIMITS, ...options.limits };

  const activeRestores = new Map<string, Promise<void>>();
  let idSeq = 0;
  const workspacePaths = (hash: string) => pathsFor(stateDir, hash);
  const runShadow = runInShadow.bind(null, env);
  const pinCheckpoint: CheckpointService["pinCheckpoint"] = (hash, id) => {
    if (!isWorkspaceHash(hash) || !isCheckpointId(id)) throw new Error("Invalid checkpoint pin");
    return pin(workspacePaths(hash), id);
  };
  const readRecord = (hash: string, id: string) => {
    if (!isWorkspaceHash(hash) || !isCheckpointId(id)) return null;
    const paths = workspacePaths(hash);
    if (!fs.existsSync(paths.indexPath)) return null;
    paths.validate();
    const summary = readWorkspaceIndex(paths.indexPath, hash).find((entry) => entry.id === id);
    if (!summary) return null;
    const record = parseCheckpointRecord(readJsonRecord(paths.metaPath(id)));
    return record?.id === id && record.workspaceHash === hash && record.treeOid === summary.treeOid ? record : null;
  };

  const resolveWorkspaceKey = async (cwd: string): Promise<{ root: string; hash: string } | null> => {
    const checkout = await readCheckout(cwd, { env: discoveryEnv, timeoutMs: limits.timeoutMs });
    return checkout.kind === "git" ? { root: checkout.toplevel, hash: hashWorkspaceRoot(checkout.toplevel) } : null;
  };

  const waitForRestoreOnCheckout: CheckpointService["waitForRestoreOnCheckout"] = async (
    cwd,
    additionalDirectories,
  ) => {
    if (activeRestores.size === 0) return;
    const membership = await resolveCheckoutMembership(cwd, additionalDirectories, (folder) =>
      readCheckout(folder, { env: discoveryEnv, timeoutMs: limits.timeoutMs }),
    );
    while (activeRestores.size) {
      const pending = [...activeRestores].filter(([root]) => membership(root)).map(([, lock]) => lock);
      if (!pending.length) return;
      await Promise.all(pending);
    }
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

  function retention(paths: ReturnType<typeof workspacePaths>, summary: CheckpointSummary) {
    const kept = readWorkspaceIndex(paths.indexPath, paths.hash);
    if (kept.some((entry) => entry.id === summary.id)) throw new Error("Duplicate checkpoint");
    const victims: CheckpointSummary[] = [];
    let bytes = kept.reduce((total, item) => total + item.totalBytes, summary.totalBytes);
    while (kept.length + 1 > limits.maxCheckpoints || bytes > limits.maxWorkspaceBytes) {
      const victim = kept
        .filter((item) => !isPinned(paths, item.id))
        .sort(
          (a, b) => a.lastAccessedAt - b.lastAccessedAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
        )[0];
      if (!victim) throw new Error("Checkpoint retention limit reached");
      kept.splice(kept.indexOf(victim), 1);
      victims.push(victim);
      bytes -= victim.totalBytes;
    }
    if (!victims.length) return { kept: [summary, ...kept], victims };
    const removed = victims.map((item) => readRecord(paths.hash, item.id)?.postTurn);
    const retained = kept.map((item) => {
      const evidence = readRecord(paths.hash, item.id)?.postTurn;
      const overlaps = new Set(item.evictedOverlaps);
      let incomplete = item.incompleteOverlap;
      for (const other of removed) {
        if (other && other.recordedAt < item.createdAt) continue;
        if (!other || other.incomplete || !evidence) incomplete = true;
        if (!other || !evidence) continue;
        for (const name of Object.keys(other.files)) {
          if (evidence.files[name]) overlaps.add(name);
        }
      }
      return {
        ...item,
        ...(overlaps.size ? { evictedOverlaps: [...overlaps] } : {}),
        ...(incomplete ? { incompleteOverlap: true } : {}),
      };
    });
    return { kept: [summary, ...retained], victims };
  }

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

    if (!options.isEnabled()) return { kind: "disabled" };
    const guard = () => {
      if (signal?.aborted || !options.isEnabled()) throw new Error("Capture cancelled");
      if (timeLeft() <= 0) throw new Error("Capture timed out");
    };
    const worktreeRoot = checkout.toplevel;
    const hash = hashWorkspaceRoot(worktreeRoot);
    const paths = workspacePaths(hash);
    const createdAt = now();
    idSeq += 1;
    const checkpointId = `${createdAt}-${idSeq}-${randomBytes(4).toString("hex")}`;
    const refName = `refs/sgy/checkpoints/${checkpointId}`;

    try {
      guard();
      if (!isCheckpointId(checkpointId)) throw new Error("Invalid checkpoint id");
      const enumerated = await enumerateWorkspaceCandidates(
        worktreeRoot,
        stateDir,
        env,
        () => (signal?.aborted || !options.isEnabled() ? 0 : timeLeft()),
        [],
        limits.maxFiles,
      );
      if (!enumerated.ok) throw new Error(enumerated.message);
      if (enumerated.data.truncated) {
        throw new Error(`workspace exceeds ${limits.maxFiles} file checkpoint limit`);
      }

      const omitted = enumerated.data.omitted;
      const stagedFiles: Array<{
        relPath: string;
        mode: CheckpointFileMode;
        permissions: number;
        bytes: Buffer;
        sha256: string;
      }> = [];
      let totalBytes = 0;

      for (const relPath of enumerated.data.paths) {
        guard();

        const readResult = await readWorkspaceFile(
          worktreeRoot,
          relPath,
          limits.maxFileBytes,
          enumerated.data.stageModes.get(relPath),
        );
        if (readResult === "skip" || readResult === "symlink" || readResult === "missing") {
          omitted.add(relPath);
          continue;
        }
        if (readResult === "too-large") {
          throw new Error(`file ${relPath} exceeds ${Math.round(limits.maxFileBytes / (1024 * 1024))} MiB limit`);
        }
        totalBytes += readResult.bytes.length;
        if (totalBytes > limits.maxTotalBytes) {
          throw new Error(`workspace exceeds ${Math.round(limits.maxTotalBytes / (1024 * 1024))} MiB capture limit`);
        }
        stagedFiles.push({ relPath, ...readResult });
      }

      guard();
      paths.validate(true);
      return await withWorkspaceLock(paths, timeLeft, async (): Promise<CheckpointCaptureOutcome> => {
        guard();
        await ensureShadowRepo(paths, env, timeLeft);
        guard();
        paths.validate();
        const captureTmpDir = await fs.promises.mkdtemp(path.join(paths.tmpDir, `cap-${checkpointId}-`));
        let importAttempted = false;
        let refAttempted = false;
        let published = false;
        let treeOid = EMPTY_TREE_OID;
        try {
          const tempIndex = path.join(captureTmpDir, "index");
          const tempMarks = path.join(captureTmpDir, "marks");

          const filesManifest: Record<string, CheckpointFileEntry> = Object.create(null);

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

            importAttempted = true;
            requireGitOk(
              await runShadow(paths, ["fast-import", "--quiet", "--done", `--export-marks=${tempMarks}`], {
                timeoutMs: timeLeft(),
                indexFile: tempIndex,
                input: Buffer.concat(chunks),
              }),
              "fast-import",
            );

            const markToOid = new Map<string, string>();
            for (const line of (await fs.promises.readFile(tempMarks, "utf8")).split(/\r?\n/)) {
              const space = line.indexOf(" ");
              if (space !== -1) markToOid.set(line.slice(0, space), line.slice(space + 1).trim());
            }

            const indexLines: string[] = [];
            for (let i = 0; i < stagedFiles.length; i += 1) {
              const item = stagedFiles[i]!;
              const oid = markToOid.get(`:${i + 1}`)!;
              if (!isObjectId(oid)) throw new Error("Invalid imported object id");
              indexLines.push(`${item.mode} ${oid}\t${item.relPath}\x00`);
              filesManifest[item.relPath] = {
                path: item.relPath,
                mode: item.mode,
                permissions: item.permissions,
                oid,
                sha256: item.sha256,
                size: item.bytes.length,
              };
            }

            requireGitOk(
              await runShadow(paths, ["update-index", "-z", "--index-info"], {
                timeoutMs: timeLeft(),
                indexFile: tempIndex,
                input: indexLines.join(""),
              }),
              "update-index",
            );

            const writtenTree = requireGitOk(
              await runShadow(paths, ["write-tree"], {
                timeoutMs: timeLeft(),
                maxBytes: 64 * 1024,
                indexFile: tempIndex,
              }),
              "write-tree",
            );
            treeOid = writtenTree.toString("utf8").trim();
          }

          guard();
          if (!isObjectId(treeOid)) throw new Error("Invalid checkpoint tree id");
          refAttempted = true;
          requireGitOk(
            await runShadow(paths, ["update-ref", "--no-deref", refName, treeOid, "0".repeat(40)], {
              timeoutMs: timeLeft(),
              maxBytes: 64 * 1024,
            }),
            "update-ref",
          );
          guard();
          paths.validate();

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
          const record = { ...summary, files: filesManifest, omitted: [...omitted] } satisfies CheckpointRecord;
          if (!parseCheckpointRecord(record)) throw new Error("Invalid checkpoint manifest");
          const { kept, victims } = retention(paths, summary);
          guard();
          writeJsonAtomic(paths.metaPath(checkpointId), record);
          guard();
          writeJsonAtomic(paths.indexPath, { version: 1, workspaceRoot: worktreeRoot, checkpoints: kept });
          published = true;
          for (const item of victims) {
            requireGitOk(
              await runShadow(paths, ["update-ref", "--no-deref", "-d", item.refName, item.treeOid], {
                timeoutMs: Math.max(1000, timeLeft()),
              }),
              "prune",
            );
            paths.validate();
            fs.rmSync(paths.metaPath(item.id), { force: true });
          }
          if (victims.length)
            await runShadow(paths, ["gc", "--prune=now", "--quiet"], { timeoutMs: Math.max(2000, timeLeft()) });
          return { kind: "captured", handle: { checkpointId, workspaceRoot: worktreeRoot, workspaceHash: hash } };
        } finally {
          paths.validate();
          await fs.promises.rm(captureTmpDir, { recursive: true, force: true });
          if (!published && refAttempted) {
            paths.validate();
            fs.rmSync(paths.metaPath(checkpointId), { force: true });
            requireGitOk(
              await runShadow(paths, ["update-ref", "--no-deref", "-d", refName, treeOid], { timeoutMs: 2000 }),
              "rollback",
            );
          }
          if (!published && importAttempted) {
            requireGitOk(await runShadow(paths, ["gc", "--prune=now", "--quiet"], { timeoutMs: 5000 }), "gc");
          }
        }
      });
    } catch (error) {
      return { kind: "failed", warning: `File checkpoint skipped: ${errorMessage(error)}` };
    }
  };

  const recordPostTurnEvidence: CheckpointService["recordPostTurnEvidence"] = async ({
    handle,
    cwd,
    toolCalls,
    stopReason,
    signal,
  }) => {
    const { checkpointId, workspaceRoot, workspaceHash } = handle;
    const active = () => options.isEnabled() && !signal?.aborted;
    if (!active()) return;
    const deadline = Date.now() + limits.timeoutMs;
    const timeLeft = () => Math.max(0, deadline - Date.now());
    const record = readRecord(workspaceHash, checkpointId);
    if (!record || record.workspaceRoot !== workspaceRoot || record.postTurn) return;
    const paths = workspacePaths(workspaceHash);
    const attribution = extractTurnToolAttribution(workspaceRoot, cwd, toolCalls);
    const candidates = await enumerateWorkspace(workspaceRoot, timeLeft(), Object.keys(record.files), signal);
    if (!active()) return;
    const omitted = new Set(record.omitted);
    const postFiles: Record<string, CheckpointPostTurnFile> = Object.create(null);
    let changedCount = 0;
    let bytesLeft = limits.maxTotalBytes;
    let incomplete = !candidates || candidates.truncated || stopReason !== "end_turn" || attribution.toolPathTruncated;
    for (const rel of candidates?.paths.slice(0, limits.maxFiles) ?? []) {
      if (!active()) return;
      if (timeLeft() <= 0) {
        incomplete = true;
        break;
      }
      if (isOmitted(rel, omitted)) continue;
      const pre = record.files[rel];
      const diff = attribution.writes.get(rel);
      const current = await readWorkspaceFile(
        workspaceRoot,
        rel,
        Math.min(limits.maxFileBytes, bytesLeft),
        candidates?.stageModes.get(rel),
      );
      if (current === "skip" || current === "symlink") continue;
      if (current === "too-large") {
        incomplete = true;
        continue;
      }
      if (current === "missing") {
        if (pre) {
          postFiles[rel] = { path: rel, existed: false, source: "workspace_scan" };
          changedCount++;
        }
        continue;
      }
      bytesLeft -= current.bytes.length;
      const changed =
        !pre || pre.sha256 !== current.sha256 || pre.permissions !== current.permissions || pre.mode !== current.mode;
      const named = attribution.diffPaths.has(rel) || attribution.namedPaths.has(rel);
      if (!changed && !named) continue;
      const verified =
        diff &&
        diff.before === (pre?.sha256 ?? null) &&
        diff.after === current.sha256 &&
        (!pre || pre.permissions === current.permissions);
      postFiles[rel] = {
        path: rel,
        existed: true,
        sha256: current.sha256,
        size: current.bytes.length,
        mode: current.mode,
        permissions: current.permissions,
        ...(verified ? { beforeSha256: diff.before } : {}),
        source: verified ? "tool_diff" : named ? "tool_path" : "workspace_scan",
      };
      if (changed) changedCount++;
    }
    if (!active()) return;
    const postTurn: CheckpointPostTurnEvidence = {
      recordedAt: now(),
      stopReason,
      incomplete: incomplete || timeLeft() <= 0,
      toolDiffPaths: Object.keys(postFiles).filter((rel) => postFiles[rel]!.source !== "workspace_scan"),
      toolPathTruncated: attribution.toolPathTruncated,
      hasUnattributedWriteTool: attribution.hasUnattributedWriteTool,
      files: postFiles,
    };
    await withWorkspaceLock(paths, timeLeft, async () => {
      const current = readRecord(workspaceHash, checkpointId);
      if (!active() || current?.treeOid !== record.treeOid || current.postTurn) return;
      const entries = readWorkspaceIndex(paths.indexPath, workspaceHash);
      const next = {
        ...record,
        changedFileCount: changedCount,
        postTurn: { ...postTurn, incomplete: postTurn.incomplete || timeLeft() <= 0 },
      };
      if (!active() || !parseCheckpointRecord(next)) return;
      writeJsonAtomic(paths.metaPath(checkpointId), next);
      writeJsonAtomic(paths.indexPath, {
        version: 1,
        workspaceRoot,
        checkpoints: entries.map((item) =>
          item.id === checkpointId ? { ...item, changedFileCount: changedCount } : item,
        ),
      });
    });
  };

  const listCheckpoints: CheckpointService["listCheckpoints"] = async (cwd) => {
    const key = await resolveWorkspaceKey(cwd);
    if (!key) return [];
    const paths = workspacePaths(key.hash);
    if (!fs.existsSync(paths.indexPath)) return [];
    paths.validate();
    return readWorkspaceIndex(paths.indexPath, key.hash).sort(
      (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
  };

  const loadCheckpoint: CheckpointService["loadCheckpoint"] = async (hash, id, touch = true) => {
    const record = readRecord(hash, id);
    if (!record || !touch) return record;
    const paths = workspacePaths(hash);
    const deadline = Date.now() + limits.timeoutMs;
    return withWorkspaceLock(
      paths,
      () => deadline - Date.now(),
      async () => {
        const live = readRecord(hash, id);
        if (!live) return null;
        const entries = readWorkspaceIndex(paths.indexPath, hash);
        writeJsonAtomic(paths.indexPath, {
          version: 1,
          workspaceRoot: live.workspaceRoot,
          checkpoints: entries.map((item) =>
            item.id === id ? { ...item, lastAccessedAt: Math.max(item.lastAccessedAt, now()) } : item,
          ),
        });
        return live;
      },
    );
  };

  const readBlob: CheckpointService["readBlob"] = async (workspaceHash, oid, timeoutMs = limits.timeoutMs) => {
    if (!isObjectId(oid)) throw new Error("Invalid checkpoint object id");
    const paths = workspacePaths(workspaceHash);
    return requireGitOk(
      await runShadow(paths, ["cat-file", "blob", oid], {
        timeoutMs,
        maxBytes: limits.maxFileBytes + 64 * 1024,
      }),
      "cat-file",
    );
  };

  const verifyShadowSnapshot: CheckpointService["verifyShadowSnapshot"] = async (record) => {
    if (!parseCheckpointRecord(record)) return false;
    try {
      const paths = workspacePaths(record.workspaceHash);
      const rev = await runShadow(paths, ["rev-parse", "--verify", "--quiet", record.refName], {
        timeoutMs: limits.timeoutMs,
        maxBytes: 1024,
      });
      if (!rev.ok || rev.stdout.toString().trim() !== record.treeOid) return false;
      const tree = await runShadow(paths, ["ls-tree", "-r", "-z", record.treeOid], {
        timeoutMs: limits.timeoutMs,
        maxBytes: 16 * 1024 * 1024,
      });
      if (!tree.ok) return false;
      const entries = tree.stdout.toString().split("\0").filter(Boolean);
      return (
        entries.length === record.fileCount &&
        entries.every((line) => {
          const tab = line.indexOf("\t");
          const entry = record.files[line.slice(tab + 1)];
          return entry && line.slice(0, tab) === entry.mode + " blob " + entry.oid;
        })
      );
    } catch {
      return false;
    }
  };

  const enumerateWorkspace: CheckpointService["enumerateWorkspace"] = async (
    worktreeRoot,
    timeoutMs = limits.timeoutMs,
    includeMissing = [],
    signal,
    temporaryPath,
  ) => {
    const deadline = Date.now() + timeoutMs;
    const res = await enumerateWorkspaceCandidates(
      worktreeRoot,
      stateDir,
      env,
      () => (signal?.aborted || !options.isEnabled() ? 0 : Math.max(0, deadline - Date.now())),
      includeMissing,
      limits.maxFiles,
      temporaryPath,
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
