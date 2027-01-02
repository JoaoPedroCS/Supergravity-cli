import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../util/guards.js";
import { withEnsuredDir } from "./atomic-file.js";

export const DEFAULT_LOCK_CREATING_GRACE_MS = 500;
export const MAX_LOCK_RELEASE_RETRY_MS = 30_000;

export interface FileLockOptions {
  pid?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean | undefined;
  creatingGraceMs?: number;
  acceptLegacyPid?: boolean;
  beforeReclaim?: (targetPath?: string) => void;
}

export interface FileLockHandle {
  readonly lockPath: string;
  readonly pid: number;
  readonly token: string;
  release(): boolean;
}

export type AcquireLockResult = { status: "acquired"; handle: FileLockHandle } | { status: "busy"; ownerPid?: number };

type LockInspection =
  | { kind: "missing" }
  | { kind: "transient" }
  | { kind: "valid"; pid: number; token: string; isDir: boolean; createdAt?: number; legacyPid?: boolean }
  | { kind: "corrupt"; isDir: boolean; fingerprint: string; mtimeMs: number };

type ConcreteLockInspection = Extract<LockInspection, { kind: "valid" | "corrupt" }>;

const FALLBACK_LINK_ERRORS = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"]);
const WIN32_BUSY_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const DIR_LOCK_OWNER_FILE = "owner";
const MAX_RECLAIM_DEPTH = 2;

export function defaultIsPidAlive(pid: number): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? false : code === "EPERM" ? true : undefined;
  }
}

export function lockPathFor(filePath: string): string {
  return `${filePath}.lock`;
}

function unlinkQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

function closeQuiet(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {}
}

function rmDirQuiet(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function pathExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sanitizeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "unknown";
}

function staleGateKey(expected: ConcreteLockInspection): string {
  const raw =
    expected.kind === "valid"
      ? `v:${expected.isDir ? "d" : "f"}:${expected.pid}:${expected.token}`
      : `c:${expected.isDir ? "d" : "f"}:${expected.fingerprint}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function formatLockPayload(pid: number, token: string, createdAt: number): string {
  return `${JSON.stringify({ pid, token, createdAt })}\n`;
}

function createExclusiveDirAtomic(targetPath: string, payload: string, pid: number, token: string): boolean {
  const dir = path.dirname(targetPath);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const tmpDir = path.join(dir, `.${path.basename(targetPath)}.${pid}.${sanitizeKey(token)}.dir.tmp`);
  const ownerPath = path.join(tmpDir, DIR_LOCK_OWNER_FILE);

  let dirCreated = false;
  let fd: number | null = null;
  let published = false;
  try {
    withEnsuredDir(dir, () => fs.mkdirSync(tmpDir, { mode: 0o700 }));
    dirCreated = true;
    fd = fs.openSync(ownerPath, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fs.writeSync(fd, payload, null, "utf8");
    fs.closeSync(fd);
    fd = null;

    try {
      fs.renameSync(tmpDir, targetPath);
      published = true;
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") {
        return false;
      }
      if (
        code &&
        WIN32_BUSY_ERRORS.has(code) &&
        (pathExists(targetPath) || (process.platform === "win32" && code === "EBUSY"))
      ) {
        return false;
      }
      throw error;
    }
  } finally {
    if (fd !== null) closeQuiet(fd);
    if (dirCreated && !published) rmDirQuiet(tmpDir);
  }
}

/** Nonempty directory rename fallback avoids a 0-byte publication window when hardlinks fail. */
function createExclusiveAtomic(targetPath: string, payload: string, pid: number, token: string): boolean {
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

  return createExclusiveDirAtomic(targetPath, payload, pid, token);
}

function inspectLock(lockPath: string, acceptLegacyPid = false): LockInspection {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    return {
      kind: "corrupt",
      isDir: false,
      fingerprint: `link-${stat.dev}-${stat.ino}-${Math.trunc(stat.mtimeMs)}`,
      mtimeMs: stat.mtimeMs,
    };
  }

  const isDir = stat.isDirectory();
  const contentPath = isDir ? path.join(lockPath, DIR_LOCK_OWNER_FILE) : lockPath;
  let raw: string;
  try {
    raw = fs.readFileSync(contentPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (!pathExists(lockPath)) {
        return { kind: "missing" };
      }
      return {
        kind: "corrupt",
        isDir,
        fingerprint: `${isDir ? "dir" : "file"}-${stat.dev}-${stat.ino}-${Math.trunc(stat.mtimeMs)}`,
        mtimeMs: stat.mtimeMs,
      };
    }
    if (
      code === "EISDIR" ||
      code === "ENOTDIR" ||
      (process.platform === "win32" && code && WIN32_BUSY_ERRORS.has(code))
    ) {
      return { kind: "transient" };
    }
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (acceptLegacyPid && !isDir && typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed > 0) {
      return {
        kind: "valid",
        pid: parsed,
        token: `legacy-${stat.dev}-${stat.ino}-${stat.mtimeMs}`,
        isDir,
        legacyPid: true,
      };
    }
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
        isDir,
        ...(typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
          ? { createdAt: parsed.createdAt }
          : {}),
      };
    }
  } catch {}
  return {
    kind: "corrupt",
    isDir,
    fingerprint: `${isDir ? "dir" : "file"}-${stat.dev}-${stat.ino}-${stat.size}-${Math.trunc(stat.mtimeMs)}`,
    mtimeMs: stat.mtimeMs,
  };
}

function matchesInspection(
  current: LockInspection,
  expected: ConcreteLockInspection,
): current is ConcreteLockInspection {
  if (expected.kind === "valid") {
    return (
      current.kind === "valid" &&
      current.isDir === expected.isDir &&
      current.pid === expected.pid &&
      current.token === expected.token
    );
  }
  return current.kind === "corrupt" && current.isDir === expected.isDir && current.fingerprint === expected.fingerprint;
}

function runWithWin32BusyRetry(fn: () => void): void {
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      fn();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= maxAttempts || !code || !WIN32_BUSY_ERRORS.has(code)) {
        throw error;
      }
    }
  }
}

function removeLockEntry(lockPath: string, isDir: boolean): void {
  if (!isDir) {
    runWithWin32BusyRetry(() => fs.unlinkSync(lockPath));
    return;
  }
  // Atomically move the nonempty directory out of the way before removing its
  // contents so `lockPath` is never observed as an empty directory.
  const trashDir = path.join(
    path.dirname(lockPath),
    `.${path.basename(lockPath)}.${process.pid}.${crypto.randomUUID()}.rm.tmp`,
  );
  runWithWin32BusyRetry(() => fs.renameSync(lockPath, trashDir));
  rmDirQuiet(trashDir);
}

function releaseOwnedLock(
  filePath: string,
  pid: number,
  token: string,
  delay = 25,
  deadline = performance.now() + MAX_LOCK_RELEASE_RETRY_MS,
): boolean {
  // An open Windows owner handle can outlast the synchronous retries. Recheck
  // ownership on each later attempt, including for reclaim gates.
  const retry = (): false => {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return false;
    const nextDelay = Math.min(delay, remainingMs);
    setTimeout(() => releaseOwnedLock(filePath, pid, token, Math.min(delay * 2, 1000), deadline), nextDelay).unref();
    return false;
  };
  try {
    const current = inspectLock(filePath);
    if (current.kind === "transient" && process.platform === "win32") return retry();
    if (current.kind !== "valid" || current.pid !== pid || current.token !== token) return false;
    removeLockEntry(filePath, current.isDir);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && code && WIN32_BUSY_ERRORS.has(code)) return retry();
    return false;
  }
}

function reclaimStaleTarget(
  targetPath: string,
  expected: ConcreteLockInspection,
  pid: number,
  now: () => number,
  isPidAlive: (pid: number) => boolean | undefined,
  creatingGraceMs: number,
  beforeReclaim: ((targetPath?: string) => void) | undefined,
  depth: number,
): boolean {
  beforeReclaim?.(targetPath);
  const gateKey = staleGateKey(expected);
  const gatePath = depth === 0 ? `${targetPath}.reclaim.${gateKey}` : `${targetPath}.r.${gateKey}`;
  const gateToken = crypto.randomUUID();

  let acquiredGate = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const gatePayload = formatLockPayload(pid, gateToken, now());
    if (createExclusiveAtomic(gatePath, gatePayload, pid, gateToken)) {
      acquiredGate = true;
      break;
    }

    // Another reclaimer owns the gate. Recover it only through a nested keyed gate
    // so competing recoverers can never delete a newer live gate via check-unlink races.
    let gate: LockInspection;
    try {
      gate = inspectLock(gatePath);
    } catch {
      return false;
    }
    if (gate.kind === "missing") {
      continue;
    }
    if (gate.kind === "transient") {
      return false;
    }
    const gateStale =
      (gate.kind === "valid" && isPidAlive(gate.pid) === false) ||
      (gate.kind === "corrupt" && now() - gate.mtimeMs >= creatingGraceMs);
    if (!gateStale || depth >= MAX_RECLAIM_DEPTH) {
      return false;
    }
    const recovered = reclaimStaleTarget(
      gatePath,
      gate,
      pid,
      now,
      isPidAlive,
      creatingGraceMs,
      beforeReclaim,
      depth + 1,
    );
    if (!recovered) {
      return false;
    }
  }

  if (!acquiredGate) {
    return false;
  }

  try {
    const current = inspectLock(targetPath, expected.kind === "valid" && expected.legacyPid);
    if (!matchesInspection(current, expected)) {
      return false;
    }
    try {
      removeLockEntry(targetPath, current.isDir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return true;
      }
      if (process.platform === "win32" && code && WIN32_BUSY_ERRORS.has(code)) {
        return false;
      }
      throw error;
    }
  } finally {
    releaseOwnedLock(gatePath, pid, gateToken);
  }
}

export function tryAcquireFileLock(filePath: string, options: FileLockOptions = {}): AcquireLockResult {
  const lockPath = lockPathFor(filePath);
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const creatingGraceMs = options.creatingGraceMs ?? DEFAULT_LOCK_CREATING_GRACE_MS;
  const token = crypto.randomUUID();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const payload = formatLockPayload(pid, token, now());
    if (createExclusiveAtomic(lockPath, payload, pid, token)) {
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
          return releaseOwnedLock(lockPath, pid, token);
        },
      };
      return { status: "acquired", handle };
    }

    const inspected = inspectLock(lockPath, options.acceptLegacyPid);
    if (inspected.kind === "missing") {
      continue;
    }
    if (inspected.kind === "transient") {
      return { status: "busy" };
    }
    if (inspected.kind === "valid") {
      const alive = isPidAlive(inspected.pid);
      if (alive !== false) {
        return { status: "busy", ownerPid: inspected.pid };
      }
      const reclaimed = reclaimStaleTarget(
        lockPath,
        inspected,
        pid,
        now,
        isPidAlive,
        creatingGraceMs,
        options.beforeReclaim,
        0,
      );
      if (reclaimed) {
        continue;
      }
      return { status: "busy", ownerPid: inspected.pid };
    }

    if (now() - inspected.mtimeMs < creatingGraceMs) {
      return { status: "busy" };
    }
    const reclaimed = reclaimStaleTarget(
      lockPath,
      inspected,
      pid,
      now,
      isPidAlive,
      creatingGraceMs,
      options.beforeReclaim,
      0,
    );
    if (reclaimed) {
      continue;
    }
    return { status: "busy" };
  }

  return { status: "busy" };
}
