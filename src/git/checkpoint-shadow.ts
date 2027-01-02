import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isCheckpointId, isWorkspaceHash, scrubGitEnv } from "./checkpoint-fs.js";
import { defaultIsPidAlive, tryAcquireFileLock } from "../store/state-lock.js";
import { runGit } from "./git-command.js";

const SHADOW_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "gc.auto=0",
  "-c",
  "gc.autoDetach=false",
  "--no-replace-objects",
];
const BARE_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";

export function requireGitOk(result: Awaited<ReturnType<typeof runGit>>, op: string): Buffer {
  if (!result.ok) throw new Error(`git ${op} failed: ${result.stderr.trim() || result.reason}`);
  return result.stdout;
}

function checkOwner(st: fs.Stats) {
  if (st.isSymbolicLink() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0))) {
    throw new Error("Unsafe checkpoint store owner or permissions");
  }
}

function privateDirectory(dir: string, create: boolean) {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const st = fs.lstatSync(dir);
  checkOwner(st);
  if (!st.isDirectory() || fs.realpathSync(dir) !== dir || (process.getuid && (st.mode & 0o077) !== 0)) {
    throw new Error("Unsafe checkpoint directory");
  }
}

function resolveStateParent(state: string) {
  let parent = path.dirname(state);
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  return path.join(fs.realpathSync(parent), path.relative(parent, state));
}

export function workspacePaths(stateDir: string, hash: string) {
  if (!isWorkspaceHash(hash)) throw new Error("Invalid checkpoint workspace");
  const base = path.join(resolveStateParent(path.resolve(stateDir)), "checkpoints");
  const dir = path.join(base, hash);
  const repoDir = path.join(dir, "repo.git");
  const metaDir = path.join(dir, "meta");
  const tmpDir = path.join(dir, "tmp");
  const indexPath = path.join(dir, "index.json");
  function validate(create = false) {
    if (create) fs.mkdirSync(path.dirname(base), { recursive: true, mode: 0o700 });
    const state = path.dirname(base);
    checkOwner(fs.lstatSync(state));
    if (fs.realpathSync(state) !== state) throw new Error("Redirected checkpoint state");
    for (const folder of [base, dir, metaDir, tmpDir]) privateDirectory(folder, create);
    const index = fs.lstatSync(indexPath, { throwIfNoEntry: false });
    if (index) checkOwner(index);
  }
  function metaPath(id: string) {
    if (!isCheckpointId(id)) throw new Error("Invalid checkpoint id");
    const filename = path.join(metaDir, id + ".json");
    const st = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (st) checkOwner(st);
    return filename;
  }
  return { hash, dir, repoDir, metaDir, tmpDir, indexPath, metaPath, validate };
}

type Paths = ReturnType<typeof workspacePaths>;

export async function withWorkspaceLock<T>(paths: Paths, timeLeft: () => number, fn: () => Promise<T>): Promise<T> {
  const target = path.join(paths.dir, "write");
  for (;;) {
    paths.validate();
    const lock = tryAcquireFileLock(target, { acceptLegacyPid: true });
    if (lock.status === "acquired") {
      try {
        removeAbandonedPins(paths);
        return await fn();
      } finally {
        paths.validate();
        lock.handle.release();
      }
    }
    if (timeLeft() <= 0) throw new Error("Checkpoint lock timed out");
    await delay(Math.min(10, timeLeft()));
  }
}

function removeAbandonedPins(paths: Paths) {
  for (const name of fs.readdirSync(paths.metaDir)) {
    const match = /^(.+)\.json\.([1-9]\d{0,9})\.[^.]+\.pin$/.exec(name);
    if (match && isCheckpointId(match[1]) && defaultIsPidAlive(Number(match[2])) === false) {
      fs.rmSync(path.join(paths.metaDir, name), { force: true });
    }
  }
}

export function pinCheckpoint(paths: Paths, id: string) {
  paths.validate();
  const pin = paths.metaPath(id) + `.${process.pid}.${randomUUID()}.pin`;
  fs.writeFileSync(pin, "", { flag: "wx", mode: 0o600 });
  return () => {
    paths.validate();
    fs.rmSync(pin, { force: true });
  };
}

export function isPinned(paths: Paths, id: string) {
  return fs.readdirSync(paths.metaDir).some((name) => name.startsWith(id + ".json.") && name.endsWith(".pin"));
}

function validateLayout(repo: string, hash: string, st: fs.Stats) {
  const read = (name: string) => fs.readFileSync(path.join(repo, name), "utf8");
  for (const file of fs.readdirSync(repo, { recursive: true, withFileTypes: true })) {
    const entry = fs.lstatSync(path.join(file.parentPath, file.name));
    checkOwner(entry);
    if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Unsafe shadow entry");
  }
  if (
    ["commondir", "objects/info/alternates", "objects/info/http-alternates", "config.worktree"].some((file) =>
      fs.existsSync(path.join(repo, file)),
    ) ||
    read("sgy-private") !== identity(hash, st) ||
    read("config") !== BARE_CONFIG ||
    read("HEAD") !== "ref: refs/heads/main\n"
  ) {
    throw new Error("Invalid private bare checkpoint repository");
  }
}

function identity(hash: string, st: fs.Stats) {
  return `sgy-checkpoint-v1 ${hash} ${st.dev} ${st.ino}\n`;
}

async function inRepository<T>(paths: Paths, init: boolean, fn: (cwd: string, st: fs.Stats) => Promise<T>) {
  paths.validate();
  privateDirectory(paths.repoDir, false);
  const fd = fs.openSync(paths.repoDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const cwd = process.platform === "linux" ? `/proc/self/fd/${fd}` : paths.repoDir;
    const st = fs.fstatSync(fd);
    if (init) {
      if (fs.readdirSync(cwd).length) throw new Error("Expected empty checkpoint repository");
    } else validateLayout(cwd, paths.hash, st);
    return await fn(cwd, st);
  } finally {
    fs.closeSync(fd);
  }
}

export async function ensureShadowRepo(paths: Paths, env: NodeJS.ProcessEnv, timeLeft: () => number) {
  paths.validate();
  if (fs.lstatSync(paths.repoDir, { throwIfNoEntry: false })) return;
  fs.mkdirSync(paths.repoDir, { mode: 0o700 });
  await inRepository(paths, true, async (cwd, st) => {
    requireGitOk(
      await runGit([...SHADOW_GIT_ARGS, "init", "--bare", "--template=", "-b", "main", "."], {
        cwd,
        privateFiles: true,
        env: scrubGitEnv(env),
        timeoutMs: timeLeft(),
        maxBytes: 256 * 1024,
      }),
      "init",
    );
    fs.writeFileSync(path.join(cwd, "config"), BARE_CONFIG);
    fs.writeFileSync(path.join(cwd, "sgy-private"), identity(paths.hash, st), { flag: "wx", mode: 0o600 });
  });
}

export function runShadow(
  env: NodeJS.ProcessEnv,
  paths: Paths,
  args: readonly string[],
  opts: { timeoutMs: number; maxBytes?: number; input?: string | Buffer; indexFile?: string },
) {
  return inRepository(paths, false, (cwd) =>
    runGit([...SHADOW_GIT_ARGS, ...args], {
      cwd,
      privateFiles: true,
      env: {
        ...scrubGitEnv(env),
        GIT_DIR: ".",
        ...(opts.indexFile ? { GIT_INDEX_FILE: opts.indexFile, GIT_WORK_TREE: paths.tmpDir } : {}),
      },
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxBytes ?? 256 * 1024,
      input: opts.input,
    }),
  );
}
