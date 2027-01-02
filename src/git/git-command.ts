import { execFile } from "node:child_process";

/** Applied before every subcommand: avoid index lock contention with agent commits, fsmonitor daemons, and quoted paths. */
const SAFETY_ARGS = ["--no-optional-locks", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false"];

export type GitResult =
  | { ok: true; stdout: Buffer }
  | {
      ok: false;
      reason: "missing-git" | "timeout" | "too-large" | "failed";
      stderr: string;
      exitCode?: number;
    };

export interface GitRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes: number;
  input?: string | Buffer;
  privateFiles?: boolean;
}

export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
  if (options.timeoutMs <= 0) return Promise.resolve({ ok: false, reason: "timeout", stderr: "" });
  return new Promise((resolve) => {
    const privateFiles = options.privateFiles && process.platform !== "win32";
    const gitArgs = [...SAFETY_ARGS, ...args];
    const child = execFile(
      privateFiles ? "/bin/sh" : "git",
      privateFiles ? ["-c", 'umask 077 && exec git "$@"', "git", ...gitArgs] : gitArgs,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBytes,
        windowsHide: true,
        encoding: "buffer",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }
        const failure = error as Omit<NodeJS.ErrnoException, "code"> & { code?: string | number; killed?: boolean };
        const reason =
          failure.code === "ENOENT"
            ? "missing-git"
            : failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? "too-large"
              : failure.killed
                ? "timeout"
                : "failed";
        resolve({
          ok: false,
          reason,
          stderr: stderr.toString("utf8"),
          ...(reason === "failed" && typeof failure.code === "number" ? { exitCode: failure.code } : {}),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}
