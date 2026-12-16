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
  cwd?: string;
  cwdBase?: string | (() => string);
  stateHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface SessionIsolationCleanupOptions {
  keepState?: boolean;
  keepWorkspace?: boolean;
}

export interface SessionIsolation {
  readonly stateHome: string;
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly ownsStateHome: boolean;
  readonly ownsWorkspace: boolean;
  readonly env: NodeJS.ProcessEnv;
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
  } catch {}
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

export function allocateSessionIsolation(options: SessionIsolationOptions = {}): SessionIsolation {
  const platform = options.platform ?? process.platform;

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
        } catch {}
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
