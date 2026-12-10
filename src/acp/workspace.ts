import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;

type GitRootRunner = (cwd: string, timeoutMs: number) => Promise<string>;

async function runGitRoot(cwd: string, timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd, timeout: timeoutMs },
  );
  return stdout.trim();
}

/**
 * Resolve the workspace root to the enclosing git repository toplevel when
 * available, falling back to the real path of `cwd` (defaulting to `process.cwd()`).
 */
export async function resolveWorkspaceRoot(
  cwd: string = process.cwd(),
  gitRootRunner: GitRootRunner = runGitRoot,
): Promise<string> {
  const targetCwd = path.resolve(cwd);

  let useGit = Boolean(process.env.GIT_DIR);
  if (!useGit) {
    let dir = targetCwd;
    while (true) {
      try {
        const gitPath = await fs.promises.stat(path.join(dir, ".git"));
        if (gitPath.isDirectory()) {
          return fs.realpathSync(dir);
        }
        useGit = true;
        break;
      } catch {
        // Continue walking toward the filesystem root.
      }

      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }

  if (useGit) {
    try {
      const toplevel = await gitRootRunner(targetCwd, GIT_TIMEOUT_MS);
      if (toplevel.length > 0) {
        return fs.realpathSync(toplevel);
      }
    } catch {
      // Non-git directories, invalid worktrees or missing git fall back to cwd.
    }
  }
  return fs.realpathSync(targetCwd);
}

function safeRealpath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Return whether `candidateCwd` is equal to or nested beneath `root`,
 * avoiding sibling prefix collisions such as `/proj/app` vs `/proj/app-other`.
 */
export function isUnderRoot(candidateCwd: string, root: string): boolean {
  return isResolvedPathUnderRoot(safeRealpath(candidateCwd), safeRealpath(root));
}

function normalizeDriveLetter(p: string): string {
  return /^[A-Za-z]:/.test(p) ? `${p[0]!.toUpperCase()}${p.slice(1)}` : p;
}

export function isResolvedPathUnderRoot(
  candidateCwd: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const normCandidate = platform === "win32" ? normalizeDriveLetter(candidateCwd) : candidateCwd;
  const normRoot = platform === "win32" ? normalizeDriveLetter(root) : root;
  const rel = p.relative(normRoot, normCandidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel))
  );
}

/**
 * Filter session descriptors to those whose `cwd` belongs to `root`.
 */
export function filterSessionsByRoot<T extends { cwd: string }>(
  sessions: T[],
  root: string,
): T[] {
  const resolvedRoot = safeRealpath(root);
  const resolvedCwds = new Map<string, string>();
  return sessions.filter((session) => {
    let resolvedCwd = resolvedCwds.get(session.cwd);
    if (!resolvedCwd) {
      resolvedCwd = safeRealpath(session.cwd);
      resolvedCwds.set(session.cwd, resolvedCwd);
    }
    return isResolvedPathUnderRoot(resolvedCwd, resolvedRoot);
  });
}
