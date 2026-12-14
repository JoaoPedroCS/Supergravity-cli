import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../util/guards.js";
import { withEnsuredDir } from "./atomic-file.js";

/** Default grace window before treating a 0-byte or truncated lock file as abandoned. */
export const DEFAULT_LOCK_CREATING_GRACE_MS = 500;

export interface FileLockOptions {
  /** Override current PID (primarily for tests). */
  pid?: number;
  /** Override clock (primarily for tests). */
  now?: () => number;
  /** Override PID liveness check (primarily for tests). `undefined` means indeterminate (never break). */
  isPidAlive?: (pid: number) => boolean | undefined;
  /** Grace window (ms) before reclaiming a corrupt/empty lock file. */
  creatingGraceMs?: number;
  /** Optional test seam invoked right after deciding a lock is stale, before entering the reclaim gate. */
  beforeReclaim?: () => void;
}

export interface FileLockHandle {
  readonly lockPath: string;
  readonly pid: number;
  readonly token: string;
  /**
   * Release the lock only if the file still belongs to this `(pid, token)`.
   * Returns `true` if this handle removed its own lock file, `false` otherwise.
   */
  release(): boolean;
}

export type AcquireLockResult = { status: "acquired"; handle: FileLockHandle } | { status: "busy"; ownerPid?: number };

type LockInspection =
  | { kind: "missing" }
  | { kind: "valid"; pid: number; token: string; createdAt?: number }
  | { kind: "corrupt"; fingerprint: string; mtimeMs: number };

const FALLBACK_LINK_ERRORS = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"]);

export function defaultIsPidAlive(pid: number): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM: process exists, owned by another user.
    return code === "ESRCH" ? false : code === "EPERM" ? true : undefined;
  }
}

export function lockPathFor(filePath: string): string {
  return `${filePath}.lock`;
}

function unlinkQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT or cleanup races.
  }
}

function closeQuiet(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore close errors during cleanup.
  }
}

function sanitizeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "unknown";
}

function formatLockPayload(pid: number, token: string, createdAt: number): string {
  return `${JSON.stringify({ pid, token, createdAt })}\n`;
}

/**
 * Create `targetPath` exclusively with `payload` already written (mode 0600).
 * Uses temp file + atomic `linkSync` so there is no 0-byte creation window; falls
 * back to `O_CREAT | O_EXCL` only when the filesystem does not support hardlinks.
 */
function createExclusiveFileAtomic(targetPath: string, payload: string, pid: number, token: string): boolean {
  const dir = path.dirname(targetPath);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${pid}.${sanitizeKey(token)}.tmp`);

  let fd: number | null = null;
  let tmpCreated = false;
  try {
    fd = withEnsuredDir(dir, () => fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600));
    tmpCreated = true;
    fs.writeSync(fd, payload, null, "utf8");
    fs.closeSync(fd);
    fd = null;

    try {
      fs.linkSync(tmpPath, targetPath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return false;
      }
      if (!code || !FALLBACK_LINK_ERRORS.has(code)) {
        throw error;
      }
    }
  } finally {
    if (fd !== null) closeQuiet(fd);
    if (tmpCreated) unlinkQuiet(tmpPath);
  }

  // Fallback for filesystems without hardlinks.
  let fallbackFd: number | null = null;
  let createdTarget = false;
  try {
    fallbackFd = withEnsuredDir(dir, () => fs.openSync(targetPath, O_WRONLY | O_CREAT | O_EXCL, 0o600));
    createdTarget = true;
    fs.writeSync(fallbackFd, payload, null, "utf8");
    fs.closeSync(fallbackFd);
    fallbackFd = null;
    return true;
  } catch (error) {
    if (fallbackFd !== null) closeQuiet(fallbackFd);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    if (createdTarget) unlinkQuiet(targetPath);
    throw error;
  }
}

function inspectLockFile(lockPath: string): LockInspection {
  let stat: fs.Stats;
  let raw: string;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        kind: "valid",
        pid: parsed.pid,
        token: parsed.token,
        ...(typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
          ? { createdAt: parsed.createdAt }
          : {}),
      };
    }
  } catch {
    // Fall through to corrupt inspection.
  }
  return {
    kind: "corrupt",
    fingerprint: `${stat.dev}-${stat.ino}-${stat.size}-${Math.trunc(stat.mtimeMs)}`,
    mtimeMs: stat.mtimeMs,
  };
}

function matchesInspection(current: LockInspection, expected: Exclude<LockInspection, { kind: "missing" }>): boolean {
  if (expected.kind === "valid") {
    return current.kind === "valid" && current.pid === expected.pid && current.token === expected.token;
  }
  return current.kind === "corrupt" && current.fingerprint === expected.fingerprint;
}

function releaseOwnedFile(filePath: string, pid: number, token: string): boolean {
  let current: LockInspection;
  try {
    current = inspectLockFile(filePath);
  } catch {
    return false;
  }
  if (current.kind !== "valid" || current.pid !== pid || current.token !== token) {
    return false;
  }
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function reclaimStaleLock(
  lockPath: string,
  expected: Exclude<LockInspection, { kind: "missing" }>,
  pid: number,
  now: () => number,
  isPidAlive: (pid: number) => boolean | undefined,
  creatingGraceMs: number,
  beforeReclaim?: () => void,
): boolean {
  beforeReclaim?.();
  const staleKey =
    expected.kind === "valid" ? sanitizeKey(expected.token) : `corrupt-${sanitizeKey(expected.fingerprint)}`;
  const reclaimPath = `${lockPath}.reclaim.${staleKey}`;
  const reclaimToken = crypto.randomUUID();
  const reclaimPayload = formatLockPayload(pid, reclaimToken, now());

  if (!createExclusiveFileAtomic(reclaimPath, reclaimPayload, pid, reclaimToken)) {
    // Another reclaimer owns the gate. Clean up only if that reclaimer itself died.
    try {
      const gate = inspectLockFile(reclaimPath);
      if (gate.kind === "valid" && isPidAlive(gate.pid) === false) {
        releaseOwnedFile(reclaimPath, gate.pid, gate.token);
      } else if (gate.kind === "corrupt" && now() - gate.mtimeMs >= creatingGraceMs) {
        const recheck = inspectLockFile(reclaimPath);
        if (recheck.kind === "corrupt" && recheck.fingerprint === gate.fingerprint) {
          unlinkQuiet(reclaimPath);
        }
      }
    } catch {
      // Ignore inspection errors on the reclaim gate.
    }
    return false;
  }

  try {
    const current = inspectLockFile(lockPath);
    if (!matchesInspection(current, expected)) {
      return false;
    }
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return true;
      }
      throw error;
    }
  } finally {
    releaseOwnedFile(reclaimPath, pid, reclaimToken);
  }
}

/**
 * Nonblocking exclusive per-file lock acquisition.
 * Never breaks a lock whose owner PID is alive or indeterminate, regardless of age.
 */
export function tryAcquireFileLock(filePath: string, options: FileLockOptions = {}): AcquireLockResult {
  const lockPath = lockPathFor(filePath);
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const creatingGraceMs = options.creatingGraceMs ?? DEFAULT_LOCK_CREATING_GRACE_MS;
  const token = crypto.randomUUID();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const payload = formatLockPayload(pid, token, now());
    if (createExclusiveFileAtomic(lockPath, payload, pid, token)) {
      let released = false;
      const handle: FileLockHandle = {
        lockPath,
        pid,
        token,
        release(): boolean {
          if (released) {
            return false;
          }
          released = true;
          return releaseOwnedFile(lockPath, pid, token);
        },
      };
      return { status: "acquired", handle };
    }

    const inspected = inspectLockFile(lockPath);
    if (inspected.kind === "missing") {
      continue;
    }
    if (inspected.kind === "valid") {
      const alive = isPidAlive(inspected.pid);
      if (alive !== false) {
        return { status: "busy", ownerPid: inspected.pid };
      }
      const reclaimed = reclaimStaleLock(
        lockPath,
        inspected,
        pid,
        now,
        isPidAlive,
        creatingGraceMs,
        options.beforeReclaim,
      );
      if (reclaimed) {
        continue;
      }
      return { status: "busy", ownerPid: inspected.pid };
    }

    // Corrupt or 0-byte lock file (e.g., writer died during creation).
    if (now() - inspected.mtimeMs < creatingGraceMs) {
      return { status: "busy" };
    }
    const reclaimed = reclaimStaleLock(
      lockPath,
      inspected,
      pid,
      now,
      isPidAlive,
      creatingGraceMs,
      options.beforeReclaim,
    );
    if (reclaimed) {
      continue;
    }
    return { status: "busy" };
  }

  return { status: "busy" };
}
