import { spawn, type ChildProcess } from "node:child_process";
import { isWindowsAbsoluteDir, markWrappedChild, terminateChildProcess } from "../acp/agy-command.js";
import { errorMessage } from "../util/guards.js";

/** Output kept from the start and the end of a command; the middle is counted, not kept. */
export const OUTPUT_HEAD_BYTES = 64 * 1024;
export const OUTPUT_TAIL_BYTES = 192 * 1024;
/** How long a stopped command gets after TERM before its process group is killed. */
export const STOP_GRACE_MS = 2000;

export interface LocalCommandOutput {
  head: string;
  tail: string;
  /** Bytes dropped between `head` and `tail`. */
  omittedBytes: number;
}

export interface LocalCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stopped: boolean;
  /** The shell could not be started. */
  error?: string;
}

export interface LocalShell {
  cmd: string;
  args: string[];
  /** Windows: the command line is passed as is (`cmd.exe /d /s /c "…"`). */
  verbatim: boolean;
}

/** Bytes before `end` that begin a UTF-8 character, so a cut never splits one. */
function charStart(buf: Buffer, index: number): number {
  let i = Math.max(0, Math.min(index, buf.length));
  while (i > 0 && i < buf.length && (buf[i]! & 0xc0) === 0x80) i -= 1;
  return i;
}

/** Merged stdout and stderr: the first 64 KiB and the last 192 KiB, split on characters. */
export class OutputWindow {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private omitted = 0;
  private headFull = false;

  push(chunk: Buffer): void {
    let rest = chunk;
    if (!this.headFull) {
      const room = OUTPUT_HEAD_BYTES - this.head.length;
      if (rest.length <= room) {
        this.head = Buffer.concat([this.head, rest]);
        return;
      }
      const joined = Buffer.concat([this.head, rest]);
      const cut = charStart(joined, OUTPUT_HEAD_BYTES);
      this.head = joined.subarray(0, cut);
      rest = joined.subarray(cut);
      this.headFull = true;
    }
    const joined = Buffer.concat([this.tail, rest]);
    if (joined.length <= OUTPUT_TAIL_BYTES) {
      this.tail = joined;
      return;
    }
    let start = joined.length - OUTPUT_TAIL_BYTES;
    while (start < joined.length && (joined[start]! & 0xc0) === 0x80) start += 1;
    this.omitted += start;
    this.tail = Buffer.from(joined.subarray(start));
  }

  read(): LocalCommandOutput {
    return { head: this.head.toString("utf8"), tail: this.tail.toString("utf8"), omittedBytes: this.omitted };
  }
}

/**
 * The shell for one command: `$SHELL -c` (else `/bin/sh`) on POSIX; on Windows a fully
 * qualified `ComSpec`, else `%SystemRoot%\System32\cmd.exe`, with `/d /s /c`.
 */
export function resolveLocalShell(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): LocalShell {
  if (platform === "win32") {
    const comspec = env.ComSpec ?? env.COMSPEC;
    const root = env.SystemRoot ?? env.SYSTEMROOT;
    const cmd =
      comspec && isWindowsAbsoluteDir(comspec)
        ? comspec
        : `${root && isWindowsAbsoluteDir(root) ? root.replace(/[\\/]+$/, "") : "C:\\Windows"}\\System32\\cmd.exe`;
    return { cmd, args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  }
  const shell = env.SHELL?.startsWith("/") ? env.SHELL : "/bin/sh";
  return { cmd: shell, args: ["-c", command], verbatim: false };
}

export interface LocalCommandHandle {
  /** Stop the command and everything it started. Safe to call more than once. */
  stop(force?: boolean): void;
  readonly done: Promise<LocalCommandResult>;
}

const running = new Set<LocalCommandHandle>();

/** sgy is exiting: stop every local command. */
export function stopAllLocalCommands(): void {
  for (const handle of running) handle.stop(true);
}

/**
 * Run `command` in a fresh shell in `cwd` with no input. Output is merged in arrival order
 * into an `OutputWindow`; `onOutput` is called after each chunk. `done` settles once, after
 * the exit and the pipes closing (or a launch failure).
 */
export function startLocalCommand(options: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  output: OutputWindow;
  onOutput: () => void;
}): LocalCommandHandle {
  const platform = options.platform ?? process.platform;
  const shell = resolveLocalShell(options.command, options.env, platform);
  let stopped = false;
  let killTimer: NodeJS.Timeout | undefined;
  let child: ChildProcess | null = null;
  let settle!: (result: LocalCommandResult) => void;
  const done = new Promise<LocalCommandResult>((resolve) => {
    settle = resolve;
  });

  const handle: LocalCommandHandle = {
    done,
    stop(force = false) {
      if (!child || finished || (stopped && !force)) return;
      stopped = true;
      if (platform === "win32") {
        void terminateChildProcess(child, STOP_GRACE_MS, platform);
        return;
      }
      const group = child.pid;
      if (group === undefined) return;
      const signalGroup = (signal: NodeJS.Signals): void => {
        try {
          process.kill(-group, signal);
        } catch {
          // The group is gone.
        }
      };
      if (force) {
        signalGroup("SIGKILL");
        return;
      }
      signalGroup("SIGTERM");
      // Not tied to the shell's exit: a descendant can keep the pipes open and ignore TERM.
      killTimer = setTimeout(() => {
        signalGroup("SIGKILL");
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      }, STOP_GRACE_MS);
      killTimer.unref?.();
    },
  };

  let finished = false;
  const finish = (result: LocalCommandResult): void => {
    if (finished) return;
    finished = true;
    running.delete(handle);
    if (killTimer) clearTimeout(killTimer);
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    settle(result);
  };

  try {
    child = spawn(shell.cmd, shell.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: shell.verbatim,
    });
  } catch (error) {
    finish({ exitCode: null, signal: null, stopped: false, error: errorMessage(error) });
    return handle;
  }
  if (platform === "win32") markWrappedChild(child);
  running.add(handle);
  const onData = (chunk: Buffer): void => {
    options.output.push(chunk);
    options.onOutput();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("error", (error) => {
    finish({ exitCode: null, signal: null, stopped, error: errorMessage(error) });
  });
  child.once("close", (exitCode, signal) => finish({ exitCode, signal, stopped }));
  return handle;
}
