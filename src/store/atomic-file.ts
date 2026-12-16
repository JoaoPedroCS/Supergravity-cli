import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../util/guards.js";

const ensuredDirs = new Set<string>();

export function ensureDir(dir: string): void {
  if (ensuredDirs.has(dir)) {
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  ensuredDirs.add(dir);
}

export function withEnsuredDir<T>(dir: string, fn: () => T): T {
  const cached = ensuredDirs.has(dir);
  ensureDir(dir);
  try {
    return fn();
  } catch (error) {
    if (cached && (error as NodeJS.ErrnoException).code === "ENOENT") {
      ensuredDirs.delete(dir);
      ensureDir(dir);
      return fn();
    }
    throw error;
  }
}

function renameSyncWithRetry(tmpPath: string, filePath: string): void {
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= maxAttempts || (code !== "EPERM" && code !== "EBUSY")) {
        throw error;
      }
    }
  }
}

export function writeFileAtomic(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;

  let fd: number | null = null;
  try {
    fd = withEnsuredDir(dir, () => fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600));
    fs.writeSync(fd, data, null, "utf8");
    fs.closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

export function readJsonRecord(filePath: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  if (raw.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  return isRecord(parsed) ? parsed : {};
}

export function readJsonStrict(filePath: string): unknown {
  if (!fs.lstatSync(filePath, { throwIfNoEntry: false })) {
    return undefined;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    // The native SyntaxError can quote private file contents into the UI banner.
    throw new Error(`Invalid JSON in ${path.basename(filePath)}`);
  }
}

export function readJsonRecordStrict(filePath: string): Record<string, unknown> {
  const parsed = readJsonStrict(filePath);
  if (parsed === undefined) {
    return {};
  }
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in ${path.basename(filePath)}`);
  }
  return parsed;
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
