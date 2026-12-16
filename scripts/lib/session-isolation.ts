import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeEnv } from "../../src/acp/agy-command.js";
import { resolveCwdArg } from "../../src/cli-args.js";
import { resolveStateDir } from "../../src/store/state-dir.js";

export type DriverErrorCode =
  | "INVALID_CWD"
  | "INVALID_STATE"
  | "STARTUP_FAILED"
  | "STARTUP_TIMEOUT"
  | "SETTINGS_REJECTED"
  | "LOCAL_COMMAND_BLOCKED"
  | "UNADVERTISED_SLASH_COMMAND"
  | "WAIT_TIMEOUT"
  | "STOPPED"
  | "NOT_STARTED";

export class SessionDriverError extends Error {
  readonly code: DriverErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DriverErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "SessionDriverError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface SessionIsolationOptions {
  /** Explicit `--cwd` folder resolved through the shared CLI resolver. */
  cwd?: string;
  /** Optional base folder for resolving a relative `cwd`. */
  cwdBase?: string | (() => string);
  /** Existing private scenario state home to reuse across restart/resume. */
  stateHome?: string;
  /** Base environment cloned before pinning `XDG_STATE_HOME` (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Platform override (primarily for tests). */
  platform?: NodeJS.Platform;
}

export interface SessionIsolationCleanupOptions {
  /** Keep an owned `stateHome` on disk (e.g. for cross-process restart/resume). */
  keepState?: boolean;
  /** Keep an owned disposable `workspaceDir` on disk. */
  keepWorkspace?: boolean;
}

export interface SessionIsolation {
  /** Private `XDG_STATE_HOME` root allocated before state migration. */
  readonly stateHome: string;
  /** Resolved Supergravity state dir (`<stateHome>/supergravity`) for history, stats, debug and locks. */
  readonly stateDir: string;
  /** Resolved session workspace folder (explicit `--cwd` or separate disposable folder). */
  readonly workspaceDir: string;
  /** True when this handle allocated `stateHome` and may remove it on cleanup. */
  readonly ownsStateHome: boolean;
  /** True when this handle allocated a disposable `workspaceDir` and may remove it on cleanup. */
  readonly ownsWorkspace: boolean;
  /** Cloned environment pinned to `stateHome` so migration and stores never touch user state. */
  readonly env: NodeJS.ProcessEnv;
  /** Idempotent synchronous cleanup of directories owned by this handle. */
  cleanup(options?: SessionIsolationCleanupOptions): void;
}

function realPathOrSelf(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

function removeDirQuiet(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Best-effort cleanup of temp directories.
  }
}

const SCENARIO_MARKER = ".sgy-driver-state";

function validateExistingStateHome(raw: string): string {
  if (!path.isAbsolute(raw)) {
    throw new SessionDriverError("INVALID_STATE", `Scenario stateHome must be an absolute path: ${raw}`);
  }
  let real: string;
  try {
    real = fs.realpathSync(raw);
    if (!fs.statSync(real).isDirectory()) {
      throw new SessionDriverError("INVALID_STATE", `Scenario stateHome is not a directory: ${raw}`);
    }
  } catch (error) {
    if (error instanceof SessionDriverError) throw error;
    throw new SessionDriverError("INVALID_STATE", `Scenario stateHome does not exist: ${raw}`);
  }
  const marker = fs.lstatSync(path.join(real, SCENARIO_MARKER), { throwIfNoEntry: false });
  if (!marker?.isFile()) {
    throw new SessionDriverError("INVALID_STATE", "Only a saved driver state home can be reopened");
  }
  for (const name of ["supergravity", "anti-friction"]) {
    if (fs.lstatSync(path.join(real, name), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new SessionDriverError("INVALID_STATE", "Scenario state directories cannot be symbolic links");
    }
  }
  return real;
}

/**
 * Allocate an isolated temporary state home (before migration runs) and a separate
 * disposable workspace by default, or validate an explicit `--cwd` via the shared
 * CLI resolver and/or reuse a scenario's own state home.
 *
 * Never inspects agy private storage and never modifies the caller's global state home.
 */
export function allocateSessionIsolation(options: SessionIsolationOptions = {}): SessionIsolation {
  const platform = options.platform ?? process.platform;

  // Validate explicit `--cwd` first so bad invocations leave no temp directories behind.
  let workspaceDir: string;
  let ownsWorkspace = false;
  if (options.cwd !== undefined) {
    const resolved = resolveCwdArg(options.cwd, options.cwdBase);
    if ("error" in resolved) {
      throw new SessionDriverError("INVALID_CWD", resolved.error);
    }
    workspaceDir = resolved.folder;
  } else {
    workspaceDir = realPathOrSelf(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-driver-ws-")));
    ownsWorkspace = true;
  }

  let stateHome: string;
  let ownsStateHome = false;
  try {
    if (options.stateHome !== undefined) {
      stateHome = validateExistingStateHome(options.stateHome);
    } else {
      stateHome = realPathOrSelf(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-driver-state-")));
      try {
        fs.writeFileSync(path.join(stateHome, SCENARIO_MARKER), "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        removeDirQuiet(stateHome);
        throw error;
      }
      ownsStateHome = true;
      if (platform !== "win32") {
        try {
          fs.chmodSync(stateHome, 0o700);
        } catch {
          // Ignore chmod failures on filesystems that don't support POSIX modes.
        }
      }
    }
  } catch (error) {
    if (ownsWorkspace) {
      removeDirQuiet(workspaceDir);
    }
    throw error;
  }

  const overrides: NodeJS.ProcessEnv = {
    XDG_STATE_HOME: stateHome,
    ...(platform === "win32" ? { LOCALAPPDATA: stateHome } : {}),
  };
  const env = mergeEnv(options.baseEnv ?? process.env, overrides, platform);
  const stateDir = resolveStateDir(env, undefined, platform);

  let stateCleaned = false;
  let workspaceCleaned = false;

  const cleanup = (cleanupOpts: SessionIsolationCleanupOptions = {}): void => {
    if (ownsStateHome && !cleanupOpts.keepState && !stateCleaned) {
      stateCleaned = true;
      removeDirQuiet(stateHome);
    }
    if (ownsWorkspace && !cleanupOpts.keepWorkspace && !workspaceCleaned) {
      workspaceCleaned = true;
      removeDirQuiet(workspaceDir);
    }
  };

  return {
    stateHome,
    stateDir,
    workspaceDir,
    ownsStateHome,
    ownsWorkspace,
    env,
    cleanup,
  };
}
