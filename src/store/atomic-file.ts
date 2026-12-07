import fs from "node:fs";
import path from "node:path";

/**
 * Write a whole file atomically (temp file + rename). The directory is created
 * `0o700` and the file `0o600`; the temp file is opened with `O_EXCL`.
 */
export function writeFileAtomic(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fs.writeSync(fd, data, null, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if the temp file was never created or already moved.
    }
    throw error;
  }
}

/** Parsed JSON, or `undefined` when the file is missing, unreadable or not JSON. */
export function readJsonFile(filePath: string): unknown | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}
