import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isOmitted, isCheckpointId } from "./checkpoint-fs.js";
import { readCheckout } from "../acp/git-checkout.js";
import type { SessionId } from "../domain/ids.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { isSessionBusy } from "../store/session-transitions.js";
import type { SessionState, SessionStatus } from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines, type CollapsedDiffOp } from "../util/diff.js";
import { errorMessage } from "../util/guards.js";
import {
  checkAncestorsStatus,
  isSafeRelativeCheckpointPath,
  normalizeRootKey,
  readSafeRegularFile,
  scrubDiscoveryGitEnv,
  type AncestorStatus,
  type CheckpointFileEntry,
  type CheckpointFileMode,
  type CheckpointRecord,
  type CheckpointService,
} from "./checkpoints.js";

export type RestoreEffect = "restore" | "recreate" | "delete";

export type RestoreConfidence = "proven" | "ambiguous" | "modified_after_turn" | "overlapping" | "external" | "unsafe";

export type ExpectedDiskState =
  | { readonly kind: "missing" }
  | {
      readonly kind: "file";
      readonly sha256: string;
      readonly mode: CheckpointFileMode;
      readonly permissions: number;
      readonly size: number;
    };

export interface RestorePreviewFile {
  readonly path: string;
  readonly effect: RestoreEffect;
  readonly confidence: RestoreConfidence;
  readonly preselected: boolean;
  readonly selectable: boolean;
  readonly reason: string;
  readonly added: number | null;
  readonly removed: number | null;
  readonly isBinary: boolean;
  readonly diffOps: readonly CollapsedDiffOp[];
  readonly preEntry?: CheckpointFileEntry;
  readonly expectedCurrent?: ExpectedDiskState;
}

export interface BlockingSession {
  readonly sessionId: SessionId;
  readonly label: string;
  readonly status: SessionStatus;
  readonly reason: "shared_checkout" | "unresolved_checkout";
}

export interface RestorePreview {
  readonly checkpointId: string;
  readonly workspaceRoot: string;
  readonly workspaceHash: string;
  readonly record: CheckpointRecord;
  readonly ownerSessionId: SessionId | null;
  readonly files: readonly RestorePreviewFile[];
  readonly blockingSessions: readonly BlockingSession[];
  readonly incompleteEvidence: boolean;
  dispose(): void;
}

export type PreviewRestoreResult =
  | { readonly ok: true; readonly preview: RestorePreview }
  | {
      readonly ok: false;
      readonly reason: "disabled" | "not-a-repo" | "not-found" | "checkout-mismatch" | "snapshot-missing";
      readonly message: string;
    };

export interface PreviewRestoreOptions {
  readonly signal?: AbortSignal;
  readonly service: CheckpointService;
  readonly checkpointId: string;
  readonly cwd: string;
  readonly ownerSessionId: SessionId | null;
  readonly sessions: readonly SessionState[];
  readonly getLocalTitle?: (sessionId: SessionId) => string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ApplyRestoreOptions {
  readonly service: CheckpointService;
  readonly preview: RestorePreview;
  readonly selectedPaths: readonly string[];
  readonly cwd: string;
  readonly expectedOwnerSessionId: SessionId | null;
  readonly currentOwnerSessionId: () => SessionId | null;
  readonly isCurrent?: () => boolean;
  readonly sessions: () => readonly SessionState[];
  readonly getLocalTitle?: (sessionId: SessionId) => string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RestorePathFailure {
  readonly path: string;
  readonly reason: string;
}

export type ApplyRestoreResult =
  | {
      readonly ok: true;
      readonly restored: readonly string[];
      readonly failed: readonly [];
      readonly workspaceRoot: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "disabled"
        | "owner-changed"
        | "nothing-selected"
        | "invalid-path"
        | "checkout-mismatch"
        | "snapshot-missing"
        | "busy"
        | "partial-failure";
      readonly message: string;
      readonly restored: readonly string[];
      readonly failed: readonly RestorePathFailure[];
      readonly blockingSessions?: readonly BlockingSession[];
    };

const MAX_PREVIEW_OPS = 200;

async function safeLstat(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function safeLstatBigInt(target: string): Promise<fs.BigIntStats | null> {
  try {
    return await fs.promises.lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function safeRealpath(target: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return null;
  }
}

function isSubPath(candidate: string, root: string): boolean {
  const rel = path.relative(normalizeRootKey(root), normalizeRootKey(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sessionDisplayLabel(session: SessionState, overrideTitle?: string): string {
  const { text } = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: session.firstPrompt,
    overrideTitle,
  });
  return session.role === "builder" ? `${text} (builder)` : text;
}

export async function findBlockingSessions(params: {
  targetRoot: string;
  sessions: readonly SessionState[];
  getLocalTitle?: (sessionId: SessionId) => string | undefined;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<BlockingSession[]> {
  const { targetRoot, sessions, getLocalTitle, env = process.env, timeoutMs = 5_000 } = params;
  const busy = sessions.filter((s) => isSessionBusy(s.status));
  if (busy.length === 0) return [];

  const targetKey = normalizeRootKey(targetRoot);
  const discoveryEnv = scrubDiscoveryGitEnv(env);
  const cache = new Map<string, ReturnType<typeof readCheckout>>();
  const checkFolder = (folder: string) => {
    let promise = cache.get(folder);
    if (!promise) {
      promise = readCheckout(folder, { env: discoveryEnv, timeoutMs });
      cache.set(folder, promise);
    }
    return promise;
  };

  const blockers: BlockingSession[] = [];
  for (const session of busy) {
    const folders = [session.cwd, ...(session.additionalDirectories ?? [])];
    let reason: BlockingSession["reason"] | null = null;
    for (const folder of folders) {
      const info = await checkFolder(folder);
      if (info.kind === "unavailable") {
        reason = "unresolved_checkout";
        break;
      }
      if (info.kind === "git" && normalizeRootKey(info.toplevel) === targetKey) {
        reason = "shared_checkout";
        break;
      }
      if (info.kind === "folder" && isSubPath(info.cwd, targetRoot)) {
        reason = "shared_checkout";
        break;
      }
    }
    if (reason) {
      blockers.push({
        sessionId: session.sessionId,
        label: sessionDisplayLabel(session, getLocalTitle?.(session.sessionId)),
        status: session.status,
        reason,
      });
    }
  }
  return blockers;
}

export function formatBlockingSessionsMessage(blockers: readonly BlockingSession[]): string {
  const names = blockers.map((b) =>
    b.reason === "unresolved_checkout" ? `${b.label} (unresolved checkout)` : b.label,
  );
  return `Restore blocked while active ${blockers.length === 1 ? "session uses" : "sessions use"} this checkout: ${names.join(", ")}`;
}

function isUtf8Text(buf: Buffer): boolean {
  return isUtf8(buf) && !buf.includes(0);
}

function computePreviewDiff(
  currentBytes: Buffer | null,
  preBytes: Buffer | null,
): { added: number | null; removed: number | null; isBinary: boolean; diffOps: CollapsedDiffOp[] } {
  if ((currentBytes && !isUtf8Text(currentBytes)) || (preBytes && !isUtf8Text(preBytes))) {
    return { added: null, removed: null, isBinary: true, diffOps: [] };
  }
  const oldText = currentBytes === null ? null : currentBytes.toString("utf8");
  const newText = preBytes === null ? "" : preBytes.toString("utf8");
  if (preBytes === null && currentBytes !== null) {
    const lines = currentBytes.length === 0 ? [] : currentBytes.toString("utf8").replace(/\r\n?/g, "\n").split("\n");
    const ops = lines.map((line) => ({ op: "-" as const, line }));
    return { added: 0, removed: ops.length, isBinary: false, diffOps: ops.slice(0, MAX_PREVIEW_OPS) };
  }
  const rawOps = diffLines(oldText, newText);
  const stats = computeDiffStats(rawOps);
  const collapsed = collapseDiffOps(rawOps, 2).slice(0, MAX_PREVIEW_OPS);
  return { added: stats.added, removed: stats.removed, isBinary: false, diffOps: collapsed };
}

async function collectOverlaps(
  service: CheckpointService,
  cwd: string,
  record: CheckpointRecord,
  expired: () => boolean,
) {
  const overlapping = new Set<string>();
  const all = await service.listCheckpoints(cwd);
  let incomplete = false;
  for (const item of all) {
    if (item.id === record.id) continue;
    if (expired()) {
      incomplete = true;
      break;
    }
    const other = await service.loadCheckpoint(record.workspaceHash, item.id, false);
    if (!other?.postTurn) {
      incomplete = true;
      continue;
    }
    if (other.postTurn.recordedAt < record.createdAt) continue;
    if (other.postTurn.incomplete) incomplete = true;
    for (const rel of Object.keys(other.postTurn.files)) overlapping.add(rel);
  }
  return { overlapping, incomplete };
}

export async function previewRestore(options: PreviewRestoreOptions): Promise<PreviewRestoreResult> {
  const { service, checkpointId, cwd, ownerSessionId, sessions, getLocalTitle, env } = options;
  if (!service.isEnabled()) {
    return {
      ok: false,
      reason: "disabled",
      message: "File checkpoints are off. Enable with /config set fileCheckpoints on or Settings > Config.",
    };
  }

  const deadline = Date.now() + service.limits.timeoutMs;
  const timeLeft = () => Math.max(0, deadline - Date.now());
  const expired = () => timeLeft() === 0 || !!options.signal?.aborted || !service.isEnabled();
  if (options.signal?.aborted) return { ok: false, reason: "disabled", message: "Preview cancelled" };
  const key = await service.resolveWorkspaceKey(cwd);
  if (!key) {
    return { ok: false, reason: "not-a-repo", message: "Not a Git repository: /restore requires a Git checkout." };
  }

  if (!isCheckpointId(checkpointId)) return { ok: false, reason: "not-found", message: "Invalid checkpoint id" };
  let releasePin: (() => void) | undefined;
  try {
    releasePin = service.pinCheckpoint(key.hash, checkpointId);
    const record = await service.loadCheckpoint(key.hash, checkpointId);
    if (!record) {
      releasePin();
      return { ok: false, reason: "not-found", message: "Checkpoint not found or already pruned." };
    }
    if (normalizeRootKey(record.workspaceRoot) !== normalizeRootKey(key.root)) {
      releasePin();
      return { ok: false, reason: "checkout-mismatch", message: "Checkpoint belongs to a different checkout." };
    }
    if (!(await service.verifyShadowSnapshot(record))) {
      releasePin();
      return { ok: false, reason: "snapshot-missing", message: "Checkpoint snapshot is missing or damaged." };
    }

    const [blockingSessions, enumerated, overlaps] = await Promise.all([
      findBlockingSessions({ targetRoot: key.root, sessions, getLocalTitle, env, timeoutMs: timeLeft() }),
      service.enumerateWorkspace(key.root, timeLeft(), Object.keys(record.files), options.signal),
      collectOverlaps(service, cwd, record, expired),
    ]);
    const omitted = new Set(record.omitted);
    const stageModes = enumerated?.stageModes;
    const candidatePaths = enumerated?.paths ?? [];
    let scanIncomplete = !enumerated || enumerated.truncated || overlaps.incomplete;
    let remaining = service.limits.maxTotalBytes;
    let blobBudget = service.limits.maxTotalBytes;
    const ancestorCache = new Map<string, AncestorStatus>();
    const files: RestorePreviewFile[] = [];

    for (const relPath of candidatePaths.slice(0, service.limits.maxFiles)) {
      if (expired()) {
        scanIncomplete = true;
        break;
      }
      if (!isSafeRelativeCheckpointPath(relPath) || isOmitted(relPath, omitted)) continue;
      const pre = record.files[relPath];
      const post = record.postTurn?.files[relPath];
      if (!pre && (!post?.existed || post.source !== "tool_diff")) continue;
      const fullPath = path.join(key.root, ...relPath.split("/"));

      const ancestorStatus = await checkAncestorsStatus(key.root, relPath, ancestorCache);
      const lstat = ancestorStatus === "clean" ? await safeLstat(fullPath) : null;

      let currentKind: "missing" | "file" | "unsafe" | "too-large" = "missing";
      let currentFile: { bytes: Buffer; mode: CheckpointFileMode; permissions: number; sha256: string } | null = null;
      let unsafeReason = "";

      if (ancestorStatus === "unsafe") {
        currentKind = "unsafe";
        unsafeReason = "Unsafe ancestor directory (symlink or nested repository)";
      } else if (ancestorStatus === "missing" || lstat === null) {
        currentKind = "missing";
      } else if (lstat.isSymbolicLink() || !lstat.isFile()) {
        currentKind = "unsafe";
        unsafeReason = lstat.isSymbolicLink() ? "Target is a symlink" : "Target is not a regular file";
      } else {
        const readRes = await readSafeRegularFile(
          fullPath,
          Math.min(remaining, service.limits.maxFileBytes),
          stageModes?.get(relPath),
        );
        if (readRes === "too-large") {
          scanIncomplete = true;
          currentKind = "too-large";
          unsafeReason = "Current file exceeds size limit";
        } else if (readRes === "skip") {
          currentKind = "unsafe";
          unsafeReason = "Target changed or is not a safe regular file";
        } else {
          currentKind = "file";
          remaining -= readRes.bytes.length;
          currentFile = readRes;
        }
      }

      if (currentKind === "missing" && !pre) continue;
      if (
        currentKind === "file" &&
        pre &&
        currentFile!.sha256 === pre.sha256 &&
        currentFile!.mode === pre.mode &&
        currentFile!.permissions === pre.permissions
      ) {
        continue;
      }

      const effect: RestoreEffect = !pre ? "delete" : currentKind === "missing" ? "recreate" : "restore";

      if (currentKind === "unsafe" || currentKind === "too-large") {
        files.push({
          path: relPath,
          effect,
          confidence: "unsafe",
          preselected: false,
          selectable: false,
          reason: unsafeReason,
          added: null,
          removed: null,
          isBinary: false,
          diffOps: [],
          ...(pre ? { preEntry: pre } : {}),
        });
        continue;
      }

      let confidence: RestoreConfidence;
      let reason: string;
      let preselected = false;

      if (!record.postTurn) {
        confidence = "ambiguous";
        reason = "No post-turn evidence recorded";
      } else if (!post) {
        confidence = "external";
        reason = "Modified after turn ended";
      } else if (overlaps.overlapping.has(relPath)) {
        confidence = "overlapping";
        reason = "Touched by a concurrent or later turn";
      } else if (
        post.source !== "tool_diff" ||
        !post.existed ||
        record.postTurn.incomplete ||
        record.postTurn.stopReason !== "end_turn" ||
        record.postTurn.toolPathTruncated
      ) {
        confidence = "ambiguous";
        reason = record.postTurn.toolPathTruncated
          ? "Tool diff paths were truncated"
          : "Changed during turn without tool diff attribution";
      } else {
        const matchesPost =
          currentKind === "file" &&
          post.sha256 !== undefined &&
          currentFile!.sha256 === post.sha256 &&
          currentFile!.mode === post.mode &&
          currentFile!.permissions === post.permissions;
        if (!matchesPost) {
          confidence = "modified_after_turn";
          reason = "Modified after turn ended";
        } else {
          confidence = "proven";
          reason =
            effect === "delete"
              ? "Created by this turn · will delete"
              : "Edited by this turn · will restore pre-turn content";
          preselected = true;
        }
      }

      if (expired() || (pre && pre.size > blobBudget)) {
        scanIncomplete = true;
        break;
      }
      const preBytes = pre ? await service.readBlob(key.hash, pre.oid, timeLeft()) : null;
      if (preBytes) {
        blobBudget -= preBytes.length;
        if (preBytes.length !== pre!.size || createHash("sha256").update(preBytes).digest("hex") !== pre!.sha256)
          throw new Error("Invalid checkpoint blob");
      }
      const diff = computePreviewDiff(currentFile ? currentFile.bytes : null, preBytes);
      const expectedCurrent: ExpectedDiskState =
        currentKind === "missing"
          ? { kind: "missing" }
          : {
              kind: "file",
              sha256: currentFile!.sha256,
              mode: currentFile!.mode,
              permissions: currentFile!.permissions,
              size: currentFile!.bytes.length,
            };

      files.push({
        path: relPath,
        effect,
        confidence,
        preselected,
        selectable: true,
        reason,
        added: diff.added,
        removed: diff.removed,
        isBinary: diff.isBinary,
        diffOps: diff.diffOps,
        ...(pre ? { preEntry: pre } : {}),
        expectedCurrent,
      });
    }

    if (options.signal?.aborted || !service.isEnabled()) throw new Error("Preview cancelled");
    scanIncomplete ||= expired();
    const incompleteEvidence =
      scanIncomplete ||
      !record.postTurn ||
      record.postTurn.incomplete ||
      record.postTurn.toolPathTruncated ||
      record.postTurn.hasUnattributedWriteTool;

    return {
      ok: true,
      preview: {
        checkpointId,
        workspaceRoot: key.root,
        workspaceHash: key.hash,
        record,
        ownerSessionId,
        files: scanIncomplete
          ? files.map((file) =>
              file.preselected
                ? { ...file, preselected: false, confidence: "ambiguous" as const, reason: "Incomplete workspace scan" }
                : file,
            )
          : files,
        blockingSessions,
        incompleteEvidence,
        dispose: releasePin,
      },
    };
  } catch (error) {
    releasePin?.();
    return { ok: false, reason: "snapshot-missing", message: `Failed to build preview: ${errorMessage(error)}` };
  }
}

async function ensureSafeParentDir(worktreeRoot: string, relPath: string, createMissing: boolean): Promise<string> {
  const parentParts = relPath.split("/").slice(0, -1);
  let current = worktreeRoot;
  for (const part of parentParts) {
    current = path.join(current, part);
    const st = await safeLstat(current);
    if (st === null) {
      if (!createMissing) throw new Error("Parent directory does not exist");
      await fs.promises.mkdir(current, { mode: 0o755 });
    } else if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error("Unsafe ancestor directory (symlink or non-directory)");
    }
    if ((await safeLstat(path.join(current, ".git"))) !== null) {
      throw new Error("Refusing to write inside nested Git repository");
    }
  }
  const realParent = await safeRealpath(current);
  if (!realParent || normalizeRootKey(realParent) !== normalizeRootKey(current)) {
    throw new Error("Parent directory resolves outside canonical checkout");
  }
  return current;
}

async function verifyExpectedDiskState(
  fullPath: string,
  expected: ExpectedDiskState,
  maxFileBytes: number,
  indexMode?: CheckpointFileMode,
): Promise<{ dev: bigint; ino: bigint } | null> {
  const lstat = await safeLstatBigInt(fullPath);
  if (expected.kind === "missing") {
    if (lstat !== null) throw new Error("File appeared after preview");
    return null;
  }
  if (!lstat) throw new Error("File disappeared after preview");
  if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error("Refusing to modify symlink or non-regular target");
  if (process.platform !== "win32" && lstat.nlink !== 1n) throw new Error("Refusing to modify hardlinked file");

  const current = await readSafeRegularFile(fullPath, maxFileBytes, indexMode);
  if (
    current === "too-large" ||
    current === "skip" ||
    current.sha256 !== expected.sha256 ||
    current.mode !== expected.mode
  ) {
    throw new Error("File changed after preview");
  }
  return { dev: lstat.dev, ino: lstat.ino };
}

async function atomicWriteRestoredFile(params: {
  parentDir: string;
  fullPath: string;
  bytes: Buffer;
  mode: CheckpointFileMode;
  effect: "restore" | "recreate";
  expectedInode: { dev: bigint; ino: bigint } | null;
}): Promise<void> {
  const { parentDir, fullPath, bytes, mode, effect, expectedInode } = params;
  const tmpName = `.sgy-restore-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

  let handle: fs.promises.FileHandle | null = null;
  let replaced = false;
  try {
    handle = await fs.promises.open(tmpPath, openFlags, 0o600);
    await handle.writeFile(bytes);
    await handle.close();
    handle = null;
    if (process.platform !== "win32") await fs.promises.chmod(tmpPath, mode === "100755" ? 0o755 : 0o644);

    const realParent = await safeRealpath(parentDir);
    const liveStat = await safeLstatBigInt(fullPath);
    if (!realParent || normalizeRootKey(realParent) !== normalizeRootKey(parentDir)) {
      throw new Error("Parent directory changed before write");
    }
    if (effect === "recreate") {
      if (liveStat !== null) throw new Error("File appeared before recreate");
      await fs.promises.link(tmpPath, fullPath);
      replaced = true;
      return;
    }
    if (
      !liveStat ||
      liveStat.isSymbolicLink() ||
      !liveStat.isFile() ||
      (expectedInode && (liveStat.dev !== expectedInode.dev || liveStat.ino !== expectedInode.ino))
    ) {
      throw new Error("Target changed to unsafe type before replace");
    }
    await fs.promises.rename(tmpPath, fullPath);
    replaced = true;
  } finally {
    if (handle) await handle.close();
    if (!replaced || effect === "recreate") await fs.promises.rm(tmpPath, { force: true });
  }
}

export async function applyRestore(options: ApplyRestoreOptions): Promise<ApplyRestoreResult> {
  const {
    service,
    preview,
    selectedPaths,
    cwd,
    expectedOwnerSessionId,
    currentOwnerSessionId,
    isCurrent,
    sessions,
    getLocalTitle,
    env,
  } = options;

  const isStillOwned = () => currentOwnerSessionId() === expectedOwnerSessionId && (isCurrent?.() ?? true);
  const checkPreconditions = (): ApplyRestoreResult | null => {
    if (!service.isEnabled()) {
      return { ok: false, reason: "disabled", message: "File checkpoints are off.", restored: [], failed: [] };
    }
    if (!isStillOwned()) {
      return {
        ok: false,
        reason: "owner-changed",
        message: "Active session or overlay changed before restore.",
        restored: [],
        failed: [],
      };
    }
    return null;
  };
  const preFail = checkPreconditions();
  if (preFail) return preFail;

  const byPath = new Map(preview.files.map((item) => [item.path, item]));
  const targets: RestorePreviewFile[] = [];
  const seen = new Set<string>();
  for (const rawPath of selectedPaths) {
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    const entry = byPath.get(rawPath);
    if (!isSafeRelativeCheckpointPath(rawPath) || !entry || !entry.selectable || !entry.expectedCurrent) {
      return {
        ok: false,
        reason: "invalid-path",
        message: `Refusing to restore unselected or unsafe path: ${rawPath}`,
        restored: [],
        failed: [{ path: rawPath, reason: "Path is not a valid selectable preview entry" }],
      };
    }
    targets.push(entry);
  }
  if (targets.length === 0) {
    return {
      ok: false,
      reason: "nothing-selected",
      message: "No files selected to restore.",
      restored: [],
      failed: [],
    };
  }

  const liveKey = await service.resolveWorkspaceKey(cwd);
  const realRoot = await safeRealpath(preview.workspaceRoot);
  if (
    !liveKey ||
    !realRoot ||
    normalizeRootKey(liveKey.root) !== normalizeRootKey(preview.workspaceRoot) ||
    normalizeRootKey(realRoot) !== normalizeRootKey(preview.workspaceRoot) ||
    liveKey.hash !== preview.workspaceHash
  ) {
    return {
      ok: false,
      reason: "checkout-mismatch",
      message: "Checkout changed since preview was generated.",
      restored: [],
      failed: [],
    };
  }

  return service.withCheckoutRestoreLock(preview.workspaceRoot, async () => {
    const lockedFail = checkPreconditions();
    if (lockedFail) return lockedFail;

    const blockers = await findBlockingSessions({
      targetRoot: preview.workspaceRoot,
      sessions: sessions(),
      getLocalTitle,
      env,
      timeoutMs: service.limits.timeoutMs,
    });
    if (blockers.length > 0) {
      return {
        ok: false,
        reason: "busy",
        message: formatBlockingSessionsMessage(blockers),
        restored: [],
        failed: [],
        blockingSessions: blockers,
      };
    }

    if (!(await service.verifyShadowSnapshot(preview.record))) {
      return {
        ok: false,
        reason: "snapshot-missing",
        message: "Checkpoint snapshot is no longer available.",
        restored: [],
        failed: [],
      };
    }

    const restored: string[] = [];
    const failed: RestorePathFailure[] = [];

    for (const item of targets) {
      if (!service.isEnabled() || !isStillOwned()) {
        failed.push({ path: item.path, reason: "Restore aborted: session or setting changed" });
        continue;
      }
      try {
        const parentDir = await ensureSafeParentDir(preview.workspaceRoot, item.path, item.effect === "recreate");
        const fullPath = path.join(preview.workspaceRoot, ...item.path.split("/"));
        const expectedInode = await verifyExpectedDiskState(
          fullPath,
          item.expectedCurrent!,
          service.limits.maxFileBytes,
          item.expectedCurrent!.kind === "file" ? item.expectedCurrent!.mode : undefined,
        );

        if (item.effect === "delete") {
          await fs.promises.unlink(fullPath);
          restored.push(item.path);
          continue;
        }

        const preBytes = await service.readBlob(preview.workspaceHash, item.preEntry!.oid);
        if (createHash("sha256").update(preBytes).digest("hex") !== item.preEntry!.sha256) {
          throw new Error("Checkpoint blob integrity check failed");
        }
        await atomicWriteRestoredFile({
          parentDir,
          fullPath,
          bytes: preBytes,
          mode: item.preEntry!.mode,
          effect: item.effect,
          expectedInode,
        });
        restored.push(item.path);
      } catch (error) {
        failed.push({ path: item.path, reason: errorMessage(error) });
      }
    }

    if (failed.length > 0) {
      return {
        ok: false,
        reason: "partial-failure",
        message: `Restored ${restored.length}/${targets.length} files (${failed.length} failed).`,
        restored,
        failed,
      };
    }

    return {
      ok: true,
      restored,
      failed: [],
      workspaceRoot: preview.workspaceRoot,
    };
  });
}
