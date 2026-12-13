import { execFile } from "node:child_process";

/**
 * Put before the subcommand on every call: never take the index lock or refresh the index
 * (an agent may be running `git commit`), never start an fsmonitor daemon, and print paths
 * unquoted (with `-z`, as raw bytes).
 */
const SAFETY_ARGS = ["--no-optional-locks", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false"];

export type GitResult =
  | { ok: true; stdout: Buffer }
  | {
      ok: false;
      reason: "missing-git" | "timeout" | "too-large" | "failed";
      stderr: string;
      /** Git's exit status, when it exited on its own with one. */
      exitCode?: number;
    };

export interface GitRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes: number;
  /** Written to git's stdin, which is then closed. */
  input?: string | Buffer;
}

/** Run git with argument arrays only, bounded in time and output, and return stdout as bytes. */
export function runGit(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
  if (options.timeoutMs <= 0) return Promise.resolve({ ok: false, reason: "timeout", stderr: "" });
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      [...SAFETY_ARGS, ...args],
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
        // `code` is an error name, or the exit status when git exited non-zero.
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
    // git may exit before reading all of its input; the result above still reports why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}
