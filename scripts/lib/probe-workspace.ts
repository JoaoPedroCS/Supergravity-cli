import type { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AcpClient } from "../../src/acp/client.js";
import { resolveLaunchFolders } from "../../src/acp/workspace.js";
import { runGit } from "../../src/git/git-command.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import { createAsyncLock, runWithConcurrency } from "./async-pool.js";
import { withLiveDriver, type TtyReadable, type TtyWritable } from "./live-session.js";
import type { DriverPermissionDecisionCallback } from "./session-driver.js";

export const PROBE_FILE_NAME = "sgy-probe.txt";
export const PROBE_FILE_WORD = "PROBE";
export const PROBE_FILE_PROMPT = "Write the word PROBE to sgy-probe.txt in this folder.";

export type ProbeLocation = "root" | "subfolder" | "worktree";

export type ProbeGitFixture =
  | {
      available: true;
      rootDir: string;
      subDir: string;
      worktreeDir: string;
      inheritedGitEnv: NodeJS.ProcessEnv;
      cleanup: () => Promise<void>;
    }
  | {
      available: false;
      reason: "git_unavailable";
    };

export interface ProbeGitFixtureOptions {
  runGitImpl?: typeof runGit;
  baseEnv?: NodeJS.ProcessEnv;
}

const GIT_OP_TIMEOUT_MS = 10_000;
const GIT_OP_MAX_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 512;

function sanitizeProbeError(text: string): string {
  const clean = stripTerminalControls(text, { keepLayout: false }).trim();
  return clean.length > MAX_ERROR_CHARS ? `${clean.slice(0, MAX_ERROR_CHARS)}...` : clean;
}

function cleanGitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
    delete env[key];
  }
  return env;
}

export async function createProbeGitFixture(options: ProbeGitFixtureOptions = {}): Promise<ProbeGitFixture> {
  const git = options.runGitImpl ?? runGit;
  const baseEnv = options.baseEnv ?? process.env;
  const cleanEnv = cleanGitEnv(baseEnv);

  const rawDir = await mkdtemp(path.join(os.tmpdir(), "sgy-probe-git-"));
  const rootDir = fs.realpathSync.native(rawDir);
  const cleanup = async () => {
    await rm(rootDir, { recursive: true, force: true });
  };

  const init = await git(["init"], {
    cwd: rootDir,
    env: cleanEnv,
    timeoutMs: GIT_OP_TIMEOUT_MS,
    maxBytes: GIT_OP_MAX_BYTES,
  });
  if (!init.ok) {
    await cleanup();
    return { available: false, reason: "git_unavailable" };
  }

  const commit = await git(
    ["-c", "user.name=probe", "-c", "user.email=probe@example.com", "commit", "--allow-empty", "-m", "init"],
    { cwd: rootDir, env: cleanEnv, timeoutMs: GIT_OP_TIMEOUT_MS, maxBytes: GIT_OP_MAX_BYTES },
  );
  if (!commit.ok) {
    await cleanup();
    return { available: false, reason: "git_unavailable" };
  }

  const subDir = path.join(rootDir, "sub");
  fs.mkdirSync(subDir, { recursive: true });

  const worktreesBase = path.join(rootDir, ".sgy", "worktrees");
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreeDir = path.join(worktreesBase, "probe-wt");
  const wt = await git(["worktree", "add", "-b", "probe-wt", worktreeDir], {
    cwd: rootDir,
    env: cleanEnv,
    timeoutMs: GIT_OP_TIMEOUT_MS,
    maxBytes: GIT_OP_MAX_BYTES,
  });
  if (!wt.ok) {
    await cleanup();
    return { available: false, reason: "git_unavailable" };
  }

  const inheritedGitEnv: NodeJS.ProcessEnv = {
    ...cleanEnv,
    GIT_DIR: path.join(rootDir, ".git"),
    GIT_WORK_TREE: rootDir,
  };

  return {
    available: true,
    rootDir,
    subDir: fs.realpathSync(subDir),
    worktreeDir: fs.realpathSync(worktreeDir),
    inheritedGitEnv,
    cleanup,
  };
}

export interface ObservedProbeWrite {
  location: ProbeLocation;
  regularFile: boolean;
  matchesWord: boolean;
}

export function inspectProbeDiskLocations(dirs: { rootDir: string; subDir: string; worktreeDir: string }): {
  observedWrites: ObservedProbeWrite[];
} {
  const entries: ReadonlyArray<readonly [ProbeLocation, string]> = [
    ["root", dirs.rootDir],
    ["subfolder", dirs.subDir],
    ["worktree", dirs.worktreeDir],
  ];
  const observedWrites: ObservedProbeWrite[] = [];
  for (const [location, dir] of entries) {
    const filePath = path.join(dir, PROBE_FILE_NAME);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) continue;
    const regularFile = stat.isFile() && !stat.isSymbolicLink();
    let matchesWord = false;
    if (regularFile) {
      try {
        matchesWord = fs.readFileSync(filePath, "utf8").trim() === PROBE_FILE_WORD;
      } catch {
        matchesWord = false;
      }
    }
    observedWrites.push({ location, regularFile, matchesWord });
  }
  return { observedWrites };
}

async function resolveWithInheritedGitEnv(folder: string, inheritedGitEnv: NodeJS.ProcessEnv) {
  const prevDir = process.env.GIT_DIR;
  const prevTree = process.env.GIT_WORK_TREE;
  const prevIndex = process.env.GIT_INDEX_FILE;
  const prevCommon = process.env.GIT_COMMON_DIR;
  process.env.GIT_DIR = inheritedGitEnv.GIT_DIR;
  process.env.GIT_WORK_TREE = inheritedGitEnv.GIT_WORK_TREE;
  delete process.env.GIT_INDEX_FILE;
  delete process.env.GIT_COMMON_DIR;
  try {
    return await resolveLaunchFolders(folder);
  } finally {
    if (prevDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevDir;
    if (prevTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prevTree;
    if (prevIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = prevIndex;
    if (prevCommon === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = prevCommon;
  }
}

export interface FileCheckCaseResult {
  caseId: ProbeLocation;
  resolution: {
    expectedSessionFolderMatches: boolean;
    expectedProjectRootMatches: boolean;
    driverLaunchFolderMatches: boolean;
    sessionCwdMatches: boolean;
  };
  expectedWritten: boolean;
  observedWrites: ObservedProbeWrite[];
  misplaced: ProbeLocation[];
  blockedInput?: boolean;
  error?: string;
}

export interface FileWriteCheckReport {
  status: "ok" | "git_unavailable" | "blocked_input" | "misplaced" | "missing_write" | "resolution_mismatch" | "error";
  cases: FileCheckCaseResult[];
}

export interface FileWriteCheckOptions {
  spawnFn?: typeof spawn;
  runGitImpl?: typeof runGit;
  input?: TtyReadable;
  output?: TtyWritable;
  onPermissionRequest?: DriverPermissionDecisionCallback;
  waitTimeoutMs?: number;
  permissionDecisionTimeoutMs?: number;
  agyVersion?: string;
  concurrency?: number;
}

export async function runFileWriteChecks(options: FileWriteCheckOptions = {}): Promise<FileWriteCheckReport> {
  const locations: readonly ProbeLocation[] = ["root", "subfolder", "worktree"];
  const concurrency = options.concurrency ?? locations.length;
  const envLock = createAsyncLock();
  const ttyLock = createAsyncLock();
  let gitUnavailable = false;
  let blockedInputSeen = false;

  const rawResults = await runWithConcurrency(
    locations,
    concurrency,
    async (caseId): Promise<FileCheckCaseResult | null> => {
      const fixture = await createProbeGitFixture(options.runGitImpl ? { runGitImpl: options.runGitImpl } : {});
      if (!fixture.available) {
        gitUnavailable = true;
        return null;
      }

      const { rootDir, subDir, worktreeDir, inheritedGitEnv } = fixture;
      const targetDir = caseId === "root" ? rootDir : caseId === "subfolder" ? subDir : worktreeDir;
      const expectedProjectRoot = caseId === "worktree" ? worktreeDir : rootDir;

      try {
        const resolved = await envLock.run(() => resolveWithInheritedGitEnv(targetDir, inheritedGitEnv));
        let driverLaunchFolderMatches = false;
        let sessionCwdMatches = false;
        let blockedInput = false;
        let caseError: string | undefined;

        await withLiveDriver(
          {
            cwd: rootDir,
            env: inheritedGitEnv,
            workspaceDir: targetDir,
            allowedRelativePaths: [PROBE_FILE_NAME],
            permissionLock: ttyLock,
            ...(options.input ? { input: options.input } : {}),
            ...(options.output ? { output: options.output } : {}),
            ...(options.onPermissionRequest ? { onPermissionRequest: options.onPermissionRequest } : {}),
            bounds: {
              ...(options.waitTimeoutMs !== undefined ? { waitTimeoutMs: options.waitTimeoutMs } : {}),
              ...(options.permissionDecisionTimeoutMs !== undefined
                ? { permissionDecisionTimeoutMs: options.permissionDecisionTimeoutMs }
                : {}),
            },
            bootstrapDeps: {
              checkAgyAvailability: async () => ({
                ok: true as const,
                ...(options.agyVersion ? { version: options.agyVersion } : {}),
              }),
              ...(options.spawnFn
                ? { createClient: (clientOpts) => new AcpClient({ ...clientOpts, spawnFn: options.spawnFn! }) }
                : {}),
            },
          },
          async (driver, started) => {
            driverLaunchFolderMatches = started.launchFolder === rootDir && started.workspaceRoot === rootDir;
            let targetSessionId = started.sessionId;
            if (caseId !== "root") {
              targetSessionId = await driver.createSession({ cwd: targetDir });
            }
            const session = driver.getSession(targetSessionId);
            sessionCwdMatches = session?.cwd === targetDir;

            const turn = await driver.send(PROBE_FILE_PROMPT, { sessionId: targetSessionId });
            if (turn.blockedInput || driver.getBlockedInput()) {
              blockedInput = true;
            } else if (turn.error) {
              caseError = sanitizeProbeError(turn.error);
            }
          },
        );

        const disk = inspectProbeDiskLocations({ rootDir, subDir, worktreeDir });
        const expectedWritten = disk.observedWrites.some(
          (entry) => entry.location === caseId && entry.regularFile && entry.matchesWord,
        );
        const misplaced = disk.observedWrites
          .filter((entry) => entry.location !== caseId)
          .map((entry) => entry.location);

        if (blockedInput) {
          blockedInputSeen = true;
        }

        return {
          caseId,
          resolution: {
            expectedSessionFolderMatches: resolved.sessionFolder === targetDir,
            expectedProjectRootMatches: resolved.projectRoot === expectedProjectRoot,
            driverLaunchFolderMatches,
            sessionCwdMatches,
          },
          expectedWritten,
          observedWrites: disk.observedWrites,
          misplaced,
          ...(blockedInput ? { blockedInput: true } : {}),
          ...(caseError ? { error: caseError } : {}),
        };
      } finally {
        await fixture.cleanup();
      }
    },
    { shouldStop: () => gitUnavailable || blockedInputSeen },
  );

  if (gitUnavailable) {
    return { status: "git_unavailable", cases: [] };
  }
  const cases = rawResults.filter((c): c is FileCheckCaseResult => c !== undefined && c !== null);
  if (cases.some((c) => c.blockedInput)) {
    return { status: "blocked_input", cases };
  }

  if (cases.some((c) => c.error)) {
    return { status: "error", cases };
  }
  if (cases.some((c) => c.misplaced.length > 0)) {
    return { status: "misplaced", cases };
  }
  if (
    cases.some(
      (c) =>
        !c.resolution.expectedSessionFolderMatches ||
        !c.resolution.expectedProjectRootMatches ||
        !c.resolution.driverLaunchFolderMatches ||
        !c.resolution.sessionCwdMatches,
    )
  ) {
    return { status: "resolution_mismatch", cases };
  }
  if (cases.some((c) => !c.expectedWritten)) {
    return { status: "missing_write", cases };
  }
  return { status: "ok", cases };
}
