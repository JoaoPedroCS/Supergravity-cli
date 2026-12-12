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

const GIT_LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

function isGitLocationVariable(key: string): boolean {
  return GIT_LOCATION_VARIABLES.includes(process.platform === "win32" ? key.toUpperCase() : key);
}

/**
 * The environment for running Git on `folder`. Inherited Git location variables apply only
 * when `GIT_DIR` is set and the work tree they select contains the folder (a separate git dir,
 * such as a bare "dotfiles" repository with `GIT_WORK_TREE=~`); otherwise all four are dropped
 * and Git discovers the folder's own repository. `resolveLaunchFolders` applies the same rule
 * to the project root. Relative values are resolved by Git against `folder`.
 */
export async function gitEnvForFolder(
  folder: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<{ env: NodeJS.ProcessEnv; honored: boolean }> {
  const hasGitDir = Object.keys(env).some(
    (key) => (process.platform === "win32" ? key.toUpperCase() : key) === "GIT_DIR" && env[key],
  );
  if (hasGitDir && timeoutMs > 0) {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
        cwd: folder,
        env,
        timeout: timeoutMs,
      });
      const toplevel = stdout.trim();
      if (
        toplevel.length > 0 &&
        isResolvedPathUnderRoot(fs.realpathSync(folder), fs.realpathSync(toplevel))
      ) {
        return { env, honored: true };
      }
    } catch {
      // No usable work tree from the inherited variables: discover the folder's own.
    }
  }
  const stripped = { ...env };
  for (const key of Object.keys(stripped)) {
    if (isGitLocationVariable(key)) delete stripped[key];
  }
  return { env: stripped, honored: false };
}

export interface LaunchFolders {
  /** Where new sessions open: the launch folder (or `--cwd`), as a real path. */
  sessionFolder: string;
  /** The enclosing git toplevel, used to group sessions in `/resume` and the Agents view. */
  projectRoot: string;
}

/**
 * The folder a launch opens sessions in, and the project root that groups them. The root is
 * worked out from the real path of `dir`: walking up from a symlink's own spelling would group
 * a link into another repository under the wrong one. When the root does not contain the
 * folder (an inherited `GIT_DIR` and `GIT_WORK_TREE` can do that), the folder is its own root,
 * like a folder outside any repository.
 */
export async function resolveLaunchFolders(
  dir: string = process.cwd(),
  gitRootRunner: GitRootRunner = runGitRoot,
): Promise<LaunchFolders> {
  const sessionFolder = fs.realpathSync(dir);
  const projectRoot = await resolveWorkspaceRoot(sessionFolder, gitRootRunner);
  return {
    sessionFolder,
    projectRoot: isResolvedPathUnderRoot(sessionFolder, projectRoot) ? projectRoot : sessionFolder,
  };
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

export function isResolvedPathUnderRoot(
  candidateCwd: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const normCandidate = platform === "win32" ? candidateCwd.toLowerCase() : candidateCwd;
  const normRoot = platform === "win32" ? root.toLowerCase() : root;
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
