import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { requireAbsolutePath, requireWorkspaceRoot, type AbsolutePath, type WorkspaceRoot } from "../domain/ids.js";
import { killChildProcessSync, terminateChildProcess, type TerminationHandle } from "./agy-command.js";

const GIT_TIMEOUT_MS = 5_000;
const DEFAULT_GIT_KILL_GRACE_MS = 2_000;

export interface WorkspaceLookupOptions {
  signal?: AbortSignal;
  killGraceMs?: number;
  onTermination?: (handle: TerminationHandle) => void;
  env?: NodeJS.ProcessEnv;
}

interface GitLookupTracker {
  readonly signal?: AbortSignal;
  readonly killGraceMs: number;
  aborted: boolean;
  activeChild: ChildProcess | null;
  stop(): Promise<void>;
  stopSync(): void;
  dispose(): void;
}

function createGitLookupTracker(options?: WorkspaceLookupOptions): GitLookupTracker {
  const killGraceMs = options?.killGraceMs ?? DEFAULT_GIT_KILL_GRACE_MS;
  let aborted = Boolean(options?.signal?.aborted);
  let activeChild: ChildProcess | null = null;
  let terminatingChild: ChildProcess | null = null;
  let terminationPromise: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    aborted = true;
    const child = activeChild;
    if (!child || child.exitCode != null || child.signalCode != null) {
      return terminationPromise ?? Promise.resolve();
    }
    if (terminatingChild === child && terminationPromise) {
      return terminationPromise;
    }
    terminatingChild = child;
    const promise = terminateChildProcess(child, killGraceMs).finally(() => {
      if (terminatingChild === child) {
        terminatingChild = null;
        terminationPromise = null;
      }
    });
    terminationPromise = promise;
    return promise;
  };

  const stopSync = (): void => {
    aborted = true;
    const child = activeChild ?? terminatingChild;
    if (child && child.exitCode == null && child.signalCode == null) {
      killChildProcessSync(child);
    }
  };

  const onAbort = (): void => {
    void stop();
  };
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  const tracker: GitLookupTracker = {
    ...(options?.signal ? { signal: options.signal } : {}),
    killGraceMs,
    get aborted() {
      return aborted || Boolean(options?.signal?.aborted);
    },
    set aborted(value: boolean) {
      aborted = value;
    },
    get activeChild() {
      return activeChild;
    },
    set activeChild(child: ChildProcess | null) {
      activeChild = child;
    },
    stop,
    stopSync,
    dispose: () => {
      options?.signal?.removeEventListener("abort", onAbort);
    },
  };
  return tracker;
}

function execGit(
  args: readonly string[],
  {
    cwd,
    env,
    timeoutMs,
    tracker,
  }: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; tracker?: GitLookupTracker },
): Promise<string> {
  if (tracker?.aborted) {
    return Promise.reject(new Error("git lookup aborted"));
  }
  return new Promise<string>((resolve, reject) => {
    const child = execFile("git", [...args], { cwd, env, timeout: timeoutMs }, (error, stdout) => {
      if (tracker && tracker.activeChild === child) {
        tracker.activeChild = null;
      }
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
    if (tracker) {
      tracker.activeChild = child;
      if (tracker.aborted) {
        void tracker.stop();
      }
    }
  });
}

type GitRootRunner = (cwd: string, timeoutMs: number, options?: WorkspaceLookupOptions) => Promise<string>;

async function runGitRoot(
  cwd: string,
  timeoutMs: number,
  tracker?: GitLookupTracker,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (tracker?.aborted) throw new Error("git lookup aborted");
  const started = Date.now();
  const association = await inheritedGitAssociation(cwd, baseEnv, timeoutMs, tracker);
  if (tracker?.aborted) throw new Error("git lookup aborted");
  if (association === "elsewhere") return cwd;
  if (typeof association === "object") return association.root;
  const env = withoutGitLocation(baseEnv);
  const remaining = timeoutMs - (Date.now() - started);
  if (remaining <= 0) return cwd;
  const stdout = await execGit(["rev-parse", "--show-toplevel"], { cwd, env, timeoutMs: remaining, tracker });
  return stdout.replace(/\r?\n$/, "");
}

export async function resolveWorkspaceRoot(
  cwd: string = process.cwd(),
  gitRootRunner?: GitRootRunner,
  options?: WorkspaceLookupOptions,
): Promise<WorkspaceRoot> {
  const tracker = options ? createGitLookupTracker(options) : undefined;
  if (tracker && options?.onTermination) {
    options.onTermination({ stop: () => tracker.stop(), stopSync: () => tracker.stopSync() });
  }
  try {
    const targetCwd = path.resolve(cwd);
    const lookupEnv = options?.env ?? process.env;

    let useGit = envHas(lookupEnv, "GIT_DIR");
    if (!useGit) {
      let dir = targetCwd;
      while (true) {
        if (tracker?.aborted) throw new Error("git lookup aborted");
        try {
          const gitPath = await fs.promises.stat(path.join(dir, ".git"));
          if (gitPath.isDirectory()) {
            return requireWorkspaceRoot(fs.realpathSync(dir), "workspace root");
          }
          useGit = true;
          break;
        } catch {}

        const parent = path.dirname(dir);
        if (parent === dir) {
          break;
        }
        dir = parent;
      }
    }

    if (useGit) {
      if (tracker?.aborted) throw new Error("git lookup aborted");
      try {
        const toplevel = gitRootRunner
          ? options
            ? await gitRootRunner(targetCwd, GIT_TIMEOUT_MS, options)
            : await gitRootRunner(targetCwd, GIT_TIMEOUT_MS)
          : await runGitRoot(targetCwd, GIT_TIMEOUT_MS, tracker, lookupEnv);
        if (toplevel.length > 0) {
          return requireWorkspaceRoot(fs.realpathSync(toplevel), "workspace root");
        }
      } catch (error) {
        if (tracker?.aborted) throw error;
      }
    }
    return requireWorkspaceRoot(fs.realpathSync(targetCwd), "workspace root");
  } finally {
    tracker?.dispose();
  }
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

export const MANAGED_WORKTREES_DIR = path.join(".sgy", "worktrees");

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

async function inheritedGitAssociation(
  folder: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  tracker?: GitLookupTracker,
): Promise<"none" | "unassociated" | { root: string } | "elsewhere"> {
  if (!envHas(env, "GIT_DIR")) return "none";
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  try {
    if (!envHas(env, "GIT_WORK_TREE")) {
      const timeout = left();
      if (timeout <= 0) return "elsewhere";
      const stdout = await execGit(["config", "--get", "core.worktree"], {
        cwd: folder,
        env,
        timeoutMs: timeout,
        tracker,
      });
      if (stdout.trim().length === 0) return "unassociated";
    }
  } catch (error) {
    if (tracker?.aborted) throw error;
    return "unassociated";
  }
  try {
    const timeout = left();
    if (timeout <= 0) return "elsewhere";
    const stdout = await execGit(["rev-parse", "--show-toplevel"], {
      cwd: folder,
      env,
      timeoutMs: timeout,
      tracker,
    });
    const toplevel = stdout.replace(/\r?\n$/, "");
    if (!toplevel) return "elsewhere";
    const root = fs.realpathSync(toplevel);
    const realFolder = fs.realpathSync(folder);
    if (!isResolvedPathUnderRoot(realFolder, root)) return "elsewhere";
    // A worktree Supergravity made inside that work tree is a checkout of its own: Git
    // discovers it from its own `.git` file instead.
    return isManagedWorktreePath(realFolder, root) ? "unassociated" : { root };
  } catch (error) {
    if (tracker?.aborted) throw error;
    return "elsewhere";
  }
}

export async function gitEnvForFolder(
  folder: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<{ env: NodeJS.ProcessEnv; honored: boolean }> {
  if (timeoutMs > 0 && typeof (await inheritedGitAssociation(folder, env, timeoutMs)) === "object") {
    return { env, honored: true };
  }
  return { env: withoutGitLocation(env), honored: false };
}

export interface LaunchFolders {
  sessionFolder: AbsolutePath;
  projectRoot: WorkspaceRoot;
}

export async function resolveLaunchFolders(
  dir: string = process.cwd(),
  gitRootRunner?: GitRootRunner,
  options?: WorkspaceLookupOptions,
): Promise<LaunchFolders> {
  const sessionFolder = requireAbsolutePath(fs.realpathSync(dir), "session folder");
  const projectRoot = await resolveWorkspaceRoot(sessionFolder, gitRootRunner, options);
  return {
    sessionFolder,
    projectRoot: isResolvedPathUnderRoot(sessionFolder, projectRoot)
      ? projectRoot
      : requireWorkspaceRoot(sessionFolder, "workspace root"),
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
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

export function filterSessionsByRoot<T extends { cwd: string }>(sessions: T[], root: string): T[] {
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
