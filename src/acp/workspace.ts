import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Resolve the workspace root to the enclosing git repository toplevel when
 * available, falling back to the real path of `cwd` (defaulting to `process.cwd()`).
 */
export async function resolveWorkspaceRoot(cwd: string = process.cwd()): Promise<string> {
  const targetCwd = path.resolve(cwd);
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: targetCwd },
    );
    const toplevel = stdout.trim();
    if (toplevel.length > 0) {
      return fs.realpathSync(toplevel);
    }
  } catch {
    // Non-git directories or missing git binary fall back to the realpath of cwd.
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
  const rel = path.relative(safeRealpath(root), safeRealpath(candidateCwd));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Filter session descriptors to those whose `cwd` belongs to `root`.
 */
export function filterSessionsByRoot<T extends { cwd: string }>(
  sessions: T[],
  root: string,
): T[] {
  return sessions.filter((session) => isUnderRoot(session.cwd, root));
}
