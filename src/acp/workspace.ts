import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;

type GitRootRunner = (cwd: string, timeoutMs: number) => Promise<string>;

async function runGitRoot(cwd: string, timeoutMs: number): Promise<string> {
  const started = Date.now();
  const association = await inheritedGitAssociation(cwd, process.env, timeoutMs);
  if (association === "elsewhere") return cwd;
  if (typeof association === "object") return association.root;
  // A linked checkout needs Git for discovery even without GIT_DIR.
  const env = withoutGitLocation(process.env);
  const remaining = timeoutMs - (Date.now() - started);
  if (remaining <= 0) return cwd;
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd, env, timeout: remaining },
  );
  return stdout.replace(/\r?\n$/, "");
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

function envHas(env: NodeJS.ProcessEnv, name: string): boolean {
  return Object.keys(env).some(
    (key) => (process.platform === "win32" ? key.toUpperCase() : key) === name && Boolean(env[key]),
  );
}

function withoutGitLocation(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped = { ...env };
  for (const key of Object.keys(stripped)) {
    if (isGitLocationVariable(key)) delete stripped[key];
  }
  return stripped;
}

/** Where Supergravity creates worktrees, relative to the project root. */
export const MANAGED_WORKTREES_DIR = path.join(".sgy", "worktrees");

/** Whether `folder` lies inside one worktree under `<root>/.sgy/worktrees/` (both real paths). */
export function isManagedWorktreePath(folder: string, root: string): boolean {
  const relative = path.relative(root, folder);
  const parts = relative.split(path.sep);
  const managed = MANAGED_WORKTREES_DIR.split(path.sep);
  return (
    parts.length > managed.length &&
    managed.every((part, i) => (process.platform === "win32" ? parts[i]!.toLowerCase() === part : parts[i] === part)) &&
    !path.isAbsolute(relative)
  );
}

/**
 * What inherited Git location variables mean for `folder`:
 * - `none`: no `GIT_DIR`.
 * - `unassociated`: `GIT_DIR` names no work tree (no `GIT_WORK_TREE`, no `core.worktree`), so
 *   Git would take the current folder as the work tree of whatever repository it names.
 * - `{ root }`: the work tree they name contains the folder (but not as a worktree under
 *   `.sgy/worktrees/`, which counts as `unassociated` so Git finds its own metadata).
 * - `elsewhere`: it does not, or Git could not tell in time.
 */
async function inheritedGitAssociation(
  folder: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<"none" | "unassociated" | { root: string } | "elsewhere"> {
  if (!envHas(env, "GIT_DIR")) return "none";
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  try {
    if (!envHas(env, "GIT_WORK_TREE")) {
      const timeout = left();
      if (timeout <= 0) return "elsewhere";
      const { stdout } = await execFileAsync("git", ["config", "--get", "core.worktree"], {
        cwd: folder,
        env,
        timeout,
      });
      if (stdout.trim().length === 0) return "unassociated";
    }
  } catch {
    // `git config --get` exits 1 when the key is unset.
    return "unassociated";
  }
  try {
    const timeout = left();
    if (timeout <= 0) return "elsewhere";
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: folder,
      env,
      timeout,
    });
    const toplevel = stdout.replace(/\r?\n$/, "");
    if (!toplevel) return "elsewhere";
    const root = fs.realpathSync(toplevel);
    const realFolder = fs.realpathSync(folder);
    if (!isResolvedPathUnderRoot(realFolder, root)) return "elsewhere";
    // A worktree Supergravity made inside that work tree is a checkout of its own: Git
    // discovers it from its own `.git` file instead.
    return isManagedWorktreePath(realFolder, root) ? "unassociated" : { root };
  } catch {
    return "elsewhere";
  }
}

/**
 * The environment for running Git on `folder`. Inherited Git location variables apply only
 * when `GIT_DIR` is set with a work tree of its own (`GIT_WORK_TREE` or `core.worktree`) and
 * that work tree contains the folder (a separate git dir, such as a bare "dotfiles"
 * repository with `GIT_WORK_TREE=~`); otherwise all four are dropped and Git discovers the
 * folder's own repository. `GIT_DIR` alone is dropped too: Git would treat the current folder
 * as the work tree of the repository it names, whatever that repository is.
 * `resolveLaunchFolders` applies the same rule to the project root. Relative values are
 * resolved by Git against `folder`.
 */
export async function gitEnvForFolder(
  folder: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<{ env: NodeJS.ProcessEnv; honored: boolean }> {
  if (timeoutMs > 0 && typeof await inheritedGitAssociation(folder, env, timeoutMs) === "object") {
    return { env, honored: true };
  }
  return { env: withoutGitLocation(env), honored: false };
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
