import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CACHE_ROOT = path.join(REPO_ROOT, "node_modules", ".cache", "sgy-test-built-cli");
const LOCK_STALE_MS = 120_000;
const LOCK_POLL_MS = 20;
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export interface BuiltCliTarget {
  readonly rootDir: string;
  readonly distDir: string;
  readonly cliEntry: string;
}

let memoized: { readonly hash: string; readonly target: BuiltCliTarget } | undefined;

function sleepSync(ms: number): void {
  Atomics.wait(WAIT_ARRAY, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function computeSourceFingerprint(repoRoot: string): string {
  const hash = crypto.createHash("sha256");
  for (const rel of ["tsconfig.json", "package.json"]) {
    const file = path.join(repoRoot, rel);
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  const srcRoot = path.join(repoRoot, "src");
  const files = collectSourceFiles(srcRoot).sort();
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readStampHash(stampPath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8")) as { hash?: unknown };
    return typeof parsed.hash === "string" ? parsed.hash : null;
  } catch {
    return null;
  }
}

function acquireBuildLock(lockPath: string): () => void {
  const deadline = Date.now() + LOCK_STALE_MS + 30_000;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockPath);
        let ownerAlive = true;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown };
          if (typeof parsed.pid === "number") ownerAlive = isPidAlive(parsed.pid);
        } catch {}
        if (!ownerAlive || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for built-cli cache lock at ${lockPath}`);
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

export function ensureBuiltCli(): BuiltCliTarget {
  if (process.env.SGY_PREBUILT_DIST === "1") {
    const prebuiltDist = path.join(REPO_ROOT, "dist");
    const prebuiltEntry = path.join(prebuiltDist, "cli.js");
    if (fs.existsSync(prebuiltEntry)) {
      return { rootDir: REPO_ROOT, distDir: prebuiltDist, cliEntry: prebuiltEntry };
    }
  }

  const inputHash = computeSourceFingerprint(REPO_ROOT);
  if (memoized && memoized.hash === inputHash && fs.existsSync(memoized.target.cliEntry)) {
    return memoized.target;
  }

  const distDir = path.join(CACHE_ROOT, "dist");
  const cliEntry = path.join(distDir, "cli.js");
  const pkgDest = path.join(CACHE_ROOT, "package.json");
  const stampPath = path.join(CACHE_ROOT, "stamp.json");
  const target: BuiltCliTarget = { rootDir: CACHE_ROOT, distDir, cliEntry };

  if (fs.existsSync(cliEntry) && fs.existsSync(pkgDest) && readStampHash(stampPath) === inputHash) {
    memoized = { hash: inputHash, target };
    return target;
  }

  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const release = acquireBuildLock(path.join(CACHE_ROOT, "build.lock"));
  try {
    if (fs.existsSync(cliEntry) && fs.existsSync(pkgDest) && readStampHash(stampPath) === inputHash) {
      memoized = { hash: inputHash, target };
      return target;
    }

    fs.rmSync(stampPath, { force: true });
    const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    const tsconfigPath = path.join(REPO_ROOT, "tsconfig.json");
    const buildInfoPath = path.join(CACHE_ROOT, "tsconfig.tsbuildinfo");
    const build = spawnSync(
      process.execPath,
      [tscBin, "-p", tsconfigPath, "--outDir", distDir, "--incremental", "--tsBuildInfoFile", buildInfoPath],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    if (build.status !== 0) {
      throw new Error(`tsc build failed (status=${String(build.status)}):\n${build.stdout}\n${build.stderr}`);
    }
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), pkgDest);
    const stampTmp = `${stampPath}.${process.pid}.tmp`;
    fs.writeFileSync(stampTmp, JSON.stringify({ hash: inputHash }));
    fs.renameSync(stampTmp, stampPath);
    memoized = { hash: inputHash, target };
    return target;
  } finally {
    release();
  }
}
