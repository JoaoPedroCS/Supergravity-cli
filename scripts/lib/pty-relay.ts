import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

export interface TerminalAttrs {
  echo: boolean;
  icanon: boolean;
  isig: boolean;
}

export type RelaySignal = "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGCONT" | "SIGKILL" | "SIGUSR2";

export interface ResolvedCliTarget {
  entry: string;
  nodeArgs: string[];
}

export interface PtyRelayOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  cols?: number;
  rows?: number;
  jobControl?: boolean;
  python3?: string;
  controlTimeoutMs?: number;
  onStdoutChunk?: (chunk: Buffer) => void;
  onStderrChunk?: (chunk: Buffer) => void;
}

export interface PtyRelayExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  relayExitCode: number | null;
  finalAttrs: TerminalAttrs | null;
}

export interface PtyRelayProcess {
  readonly child: ChildProcess;
  getChildPid(): number | null;
  getStdout(): string;
  getStderr(): string;
  getOutputBytes(): number;
  readonly exited: Promise<PtyRelayExit>;
  sendBytes(data: string | Uint8Array): void;
  waitForRawMode(timeoutMs?: number): Promise<void>;
  ping(timeoutMs?: number): Promise<string>;
  resize(cols: number, rows: number, timeoutMs?: number): Promise<{ cols: number; rows: number }>;
  resizeNowait(cols: number, rows: number): void;
  readAttrs(timeoutMs?: number): Promise<TerminalAttrs | null>;
  signal(sig: RelaySignal | number, timeoutMs?: number): Promise<void>;
  controlCount(): number;
  getControlHistory(): readonly string[];
  report(what: "stopped" | "continued", index: number, timeoutMs?: number): Promise<string>;
  fg(): void;
  bg(): void;
  getFinalAttrs(): TerminalAttrs | null;
  dispose(): void;
}

export const PTY_RELAY_SCRIPT = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios

def parse_dim(name, fallback):
    try:
        value = int(os.environ.get(name, str(fallback)))
        return value if value >= 1 else fallback
    except ValueError:
        return fallback

master, slave = pty.openpty()
os.set_blocking(master, False)
init_cols = parse_dim("SGY_PTY_COLS", 80)
init_rows = parse_dim("SGY_PTY_ROWS", 24)
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", init_rows, init_cols, 0, 0))
# Default: the app leads its own session, an orphaned process group, so stop signals are
# discarded (no job control). SGY_PTY_JOB_CONTROL=1: this wrapper acts as the shell, owning the
# session and the terminal, and runs the app as a foreground job in its own process group.
job_control = os.environ.get("SGY_PTY_JOB_CONTROL") == "1"
exit_rc = None

def foreground_job():
    os.setpgid(0, 0)
    os.tcsetpgrp(0, os.getpid())
    signal.signal(signal.SIGTTOU, signal.SIG_DFL)

if job_control:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    proc = subprocess.Popen(
        sys.argv[1:], stdin=slave, stdout=slave, stderr=subprocess.PIPE, close_fds=True,
        preexec_fn=foreground_job,
    )
else:
    proc = subprocess.Popen(
        sys.argv[1:], stdin=slave, stdout=slave, stderr=subprocess.PIPE, close_fds=True,
        start_new_session=True,
    )

ctl = os.fdopen(3, "wb", buffering=0)
waiting_raw = False

ALLOWED_SIGNALS = {
    "SIGINT": signal.SIGINT,
    "SIGTERM": signal.SIGTERM,
    "SIGHUP": signal.SIGHUP,
    "SIGCONT": signal.SIGCONT,
    "SIGKILL": signal.SIGKILL,
    "SIGUSR2": signal.SIGUSR2,
}
ALLOWED_SIGNUMS = {int(s): s for s in ALLOWED_SIGNALS.values()}

def reply(text):
    try:
        ctl.write((text + "\\n").encode())
    except OSError:
        pass

reply(f"pid {proc.pid}")

def read_attrs():
    try:
        lflag = termios.tcgetattr(slave)[3]
    except (termios.error, OSError):
        return None
    return (
        int(bool(lflag & termios.ECHO)),
        int(bool(lflag & termios.ICANON)),
        int(bool(lflag & termios.ISIG)),
    )

def format_attrs(prefix):
    attrs = read_attrs()
    if attrs is None:
        return f"{prefix} unavailable"
    return f"{prefix} echo={attrs[0]} icanon={attrs[1]} isig={attrs[2]}"

def check_raw():
    global waiting_raw
    if not waiting_raw:
        return
    attrs = read_attrs()
    if attrs is None:
        return
    if attrs[0] == 0 and attrs[1] == 0:
        waiting_raw = False
        reply("raw")

def alive():
    global exit_rc
    if not job_control:
        return proc.poll() is None
    while exit_rc is None:
        try:
            pid, status = os.waitpid(proc.pid, os.WNOHANG | os.WUNTRACED | os.WCONTINUED)
        except ChildProcessError:
            break
        if pid == 0:
            break
        if os.WIFSTOPPED(status):
            try:
                os.tcsetpgrp(slave, os.getpgrp())
            except OSError:
                pass
            reply("stopped")
        elif os.WIFCONTINUED(status):
            reply("continued")
        elif os.WIFSIGNALED(status):
            exit_rc = -os.WTERMSIG(status)
        else:
            exit_rc = os.WEXITSTATUS(status)
    return exit_rc is None

def forward_sig(signum, _frame):
    if alive():
        try:
            proc.send_signal(signum)
        except ProcessLookupError:
            pass

signal.signal(signal.SIGTERM, forward_sig)
signal.signal(signal.SIGINT, forward_sig)
signal.signal(signal.SIGHUP, forward_sig)

stdin_fd = sys.stdin.fileno()
stderr_fd = proc.stderr.fileno()
fds = [master, stderr_fd, stdin_fd]
stdin_buf = b""
write_buf = bytearray()

def flush_write_buf():
    if not write_buf or master not in fds:
        return
    try:
        written = os.write(master, write_buf)
        if written > 0:
            del write_buf[:written]
    except BlockingIOError:
        pass
    except OSError:
        write_buf.clear()

def drain_outputs():
    while True:
        watch = [f for f in (master, stderr_fd) if f in fds]
        if not watch:
            break
        try:
            rr, _, _ = select.select(watch, [], [], 0)
        except InterruptedError:
            continue
        if not rr:
            break
        progressed = False
        for fd in rr:
            try:
                chunk = os.read(fd, 4096)
            except BlockingIOError:
                continue
            except OSError:
                chunk = b""
            progressed = True
            if not chunk:
                fds.remove(fd)
                continue
            if fd == master:
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
            else:
                sys.stderr.buffer.write(chunk)
                sys.stderr.buffer.flush()
        if not progressed:
            break

while fds:
    w_fds = [master] if (write_buf and master in fds) else []
    try:
        r, w, _ = select.select(fds, w_fds, [], 0.015)
    except InterruptedError:
        continue
    if master in w and write_buf:
        flush_write_buf()
    for fd in list(r):
        try:
            chunk = os.read(fd, 4096)
        except BlockingIOError:
            continue
        except OSError:
            chunk = b""
        if not chunk:
            fds.remove(fd)
            continue
        if fd == master:
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
        elif fd == stdin_fd:
            stdin_buf += chunk
            while b"\\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\\n", 1)
                parts = line.decode("utf-8", "ignore").strip().split()
                if len(parts) == 2 and parts[0] == "send":
                    try:
                        write_buf.extend(bytes.fromhex(parts[1]))
                    except ValueError:
                        pass
                    flush_write_buf()
                elif parts == ["waitraw"]:
                    waiting_raw = True
                    check_raw()
                elif parts == ["ping"]:
                    reply("pong")
                elif parts == ["attrs"]:
                    reply(format_attrs("attrs"))
                elif len(parts) == 2 and parts[0] == "signal":
                    token = parts[1]
                    sig = ALLOWED_SIGNALS.get(token)
                    if sig is None and token.isdigit():
                        sig = ALLOWED_SIGNUMS.get(int(token))
                    if sig is None:
                        reply(f"signaled invalid {token}")
                    elif not alive():
                        reply(f"signaled dead {token}")
                    else:
                        try:
                            if sig == signal.SIGKILL:
                                os.killpg(proc.pid, sig)
                            elif sig == signal.SIGCONT and job_control:
                                os.killpg(proc.pid, sig)
                            else:
                                proc.send_signal(sig)
                        except OSError:
                            pass
                        reply(f"signaled {token}")
                elif len(parts) == 3 and parts[0] == "resize":
                    cols, rows = max(1, int(parts[1])), max(1, int(parts[2]))
                    try:
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
                    except OSError:
                        pass
                    # With job control the kernel signals the terminal's foreground group itself:
                    # a stopped job, which doesn't own the terminal, gets no SIGWINCH.
                    if alive() and not job_control:
                        try:
                            os.killpg(proc.pid, signal.SIGWINCH)
                        except OSError:
                            pass
                    reply(f"resized {cols} {rows}")
                elif parts == ["fg"] and job_control and alive():
                    # Like a shell's fg: give the job the terminal, then continue the whole group
                    # (agy included) so a stopped backend can't hang the test.
                    try:
                        os.tcsetpgrp(slave, proc.pid)
                        os.killpg(proc.pid, signal.SIGCONT)
                    except OSError:
                        pass
                elif parts == ["bg"] and job_control and alive():
                    # Like a shell's bg: continue the job, keeping the terminal.
                    try:
                        os.killpg(proc.pid, signal.SIGCONT)
                    except OSError:
                        pass
        else:
            sys.stderr.buffer.write(chunk)
            sys.stderr.buffer.flush()
    check_raw()
    if not alive():
        drain_outputs()
        break

if job_control:
    while exit_rc is None:
        try:
            pid, status = os.waitpid(proc.pid, 0)
        except InterruptedError:
            continue
        except ChildProcessError:
            exit_rc = 0
            break
        if os.WIFSIGNALED(status):
            exit_rc = -os.WTERMSIG(status)
        elif os.WIFEXITED(status):
            exit_rc = os.WEXITSTATUS(status)
    rc = exit_rc
else:
    rc = proc.wait()

drain_outputs()
exit_code = rc if rc >= 0 else 128 - rc
reply(format_attrs("exit_attrs"))
reply(f"exited {exit_code}")
try:
    os.close(master)
except OSError:
    pass
try:
    os.close(slave)
except OSError:
    pass
sys.exit(exit_code)
`;

const cachedPython3ByPath = new Map<string, string | null>();

function pythonPathCacheKey(env?: NodeJS.ProcessEnv): string {
  const source = env ?? process.env;
  if (source.PATH !== undefined) return source.PATH;
  const key = Object.keys(source).find((entry) => entry.toLowerCase() === "path");
  return (key ? source[key] : undefined) ?? "";
}

export function hasPython3(env?: NodeJS.ProcessEnv): boolean {
  try {
    resolvePython3(env);
    return true;
  } catch {
    return false;
  }
}

export function resolvePython3(env?: NodeJS.ProcessEnv): string {
  const cacheKey = pythonPathCacheKey(env);
  if (cachedPython3ByPath.has(cacheKey)) {
    const cached = cachedPython3ByPath.get(cacheKey) ?? null;
    if (cached === null) {
      throw new Error("python3 is required for the POSIX PTY relay");
    }
    return cached;
  }
  const result = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: env ?? process.env,
    timeout: 5000,
  });
  const resolved =
    result.error === undefined && result.status === 0 && result.stdout.trim().length > 0 ? result.stdout.trim() : null;
  cachedPython3ByPath.set(cacheKey, resolved);
  if (resolved === null) {
    throw new Error("python3 is required for the POSIX PTY relay");
  }
  return resolved;
}

export function resolveProjectCliTarget(
  target: "source" | "dist",
  repoRoot: string = DEFAULT_REPO_ROOT,
): ResolvedCliTarget {
  const root = path.resolve(repoRoot);
  const relEntry = target === "dist" ? path.join("dist", "cli.js") : path.join("src", "cli.ts");
  const entry = path.resolve(root, relEntry);
  const relative = path.relative(root, entry);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`CLI entry escapes repository root: ${entry}`);
  }
  if (!fs.existsSync(entry)) {
    if (target === "dist") {
      throw new Error(`Built CLI entry not found at ${entry}. Run "npm run build" first.`);
    }
    throw new Error(`Source CLI entry not found at ${entry}.`);
  }
  if (target === "dist") {
    return { entry, nodeArgs: [] };
  }
  const tsxLoader = path.resolve(root, "node_modules", "tsx", "dist", "loader.mjs");
  if (!fs.existsSync(tsxLoader)) {
    throw new Error(`tsx loader not found at ${tsxLoader}`);
  }
  return {
    entry,
    nodeArgs: ["--import", pathToFileURL(tsxLoader).href],
  };
}

export function parseAttrsLine(line: string): TerminalAttrs | null {
  const match = /^(?:attrs|exit_attrs) echo=([01]) icanon=([01]) isig=([01])$/.exec(line.trim());
  if (!match) return null;
  return {
    echo: match[1] === "1",
    icanon: match[2] === "1",
    isig: match[3] === "1",
  };
}

function parseExitedLine(line: string): number | null {
  const match = /^exited (-?\d+)$/.exec(line.trim());
  if (!match) return null;
  return Number(match[1]);
}

function parsePidLine(line: string): number | null {
  const match = /^pid (\d+)$/.exec(line.trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

function validateDim(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer, got ${value}`);
  }
  return value;
}

export function spawnPtyRelay(options: PtyRelayOptions): PtyRelayProcess {
  const cols = validateDim(options.cols ?? DEFAULT_COLS, "cols");
  const rows = validateDim(options.rows ?? DEFAULT_ROWS, "rows");
  const defaultTimeout = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    SGY_PTY_COLS: String(cols),
    SGY_PTY_ROWS: String(rows),
  };
  if (options.jobControl !== undefined) {
    if (options.jobControl) env.SGY_PTY_JOB_CONTROL = "1";
    else delete env.SGY_PTY_JOB_CONTROL;
  }

  const python3 = options.python3 ?? resolvePython3();
  const child = spawn(python3, ["-c", PTY_RELAY_SCRIPT, options.command, ...options.args], {
    env,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });

  let stdout = "";
  let stderr = "";
  let outputBytes = 0;
  let childPid: number | null = null;
  let finalAttrs: TerminalAttrs | null = null;
  let relayExitCode: number | null = null;
  let closed = false;

  child.stdin?.on("error", () => {});

  child.stdout?.on("data", (chunk: Buffer) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    outputBytes += buf.byteLength;
    stdout += buf.toString("utf8");
    options.onStdoutChunk?.(buf);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    stderr += buf.toString("utf8");
    options.onStderrChunk?.(buf);
  });

  const control: string[] = [];
  let controlBuf = "";
  const controlWaiters = new Set<() => void>();
  const wakeWaiters = () => {
    for (const wake of [...controlWaiters]) {
      wake();
    }
  };

  const controlStream = child.stdio[3] as NodeJS.ReadableStream | null;
  controlStream?.on("data", (chunk: Buffer | string) => {
    controlBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx = controlBuf.indexOf("\n");
    while (idx !== -1) {
      const line = controlBuf.slice(0, idx);
      controlBuf = controlBuf.slice(idx + 1);
      control.push(line);
      if (line.startsWith("pid ")) {
        childPid = parsePidLine(line);
      } else if (line.startsWith("exit_attrs ")) {
        finalAttrs = parseAttrsLine(line);
      } else if (line.startsWith("exited ")) {
        relayExitCode = parseExitedLine(line);
      }
      idx = controlBuf.indexOf("\n");
    }
    wakeWaiters();
  });

  const exited = new Promise<PtyRelayExit>((resolve) => {
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      closed = true;
      wakeWaiters();
      resolve({ code, signal, relayExitCode, finalAttrs });
    };
    child.once("close", (code, signal) => {
      settle(code, signal);
    });
    child.once("error", () => {
      settle(null, null);
    });
  });

  const waitForControl = (
    index: number,
    matcher: (line: string) => boolean,
    label: string,
    timeoutMs: number = defaultTimeout,
  ): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        controlWaiters.delete(check);
        reject(new Error(`PTY wrapper never answered ${label}`));
      }, timeoutMs);
      timer.unref?.();
      const check = () => {
        const line = control.slice(index).find(matcher);
        if (line !== undefined) {
          clearTimeout(timer);
          controlWaiters.delete(check);
          resolve(line);
          return;
        }
        if (closed) {
          clearTimeout(timer);
          controlWaiters.delete(check);
          reject(new Error(`PTY wrapper exited before answering ${label}`));
        }
      };
      controlWaiters.add(check);
      check();
    });

  const writeControl = (line: string): void => {
    if (!closed && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
      try {
        child.stdin.write(`${line}\n`);
      } catch {}
    }
  };

  const sendBytes = (data: string | Uint8Array): void => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    if (buf.byteLength === 0) return;
    writeControl(`send ${buf.toString("hex")}`);
  };

  const waitForRawMode = async (timeoutMs?: number): Promise<void> => {
    const index = control.length;
    writeControl("waitraw");
    await waitForControl(index, (line) => line === "raw", "waitraw", timeoutMs);
  };

  const ping = (timeoutMs?: number): Promise<string> => {
    const index = control.length;
    writeControl("ping");
    return waitForControl(index, (line) => line === "pong", "ping", timeoutMs);
  };

  const resizeNowait = (nextCols: number, nextRows: number): void => {
    const c = validateDim(nextCols, "cols");
    const r = validateDim(nextRows, "rows");
    writeControl(`resize ${c} ${r}`);
  };

  const resize = async (
    nextCols: number,
    nextRows: number,
    timeoutMs?: number,
  ): Promise<{ cols: number; rows: number }> => {
    const c = validateDim(nextCols, "cols");
    const r = validateDim(nextRows, "rows");
    const index = control.length;
    const expected = `resized ${c} ${r}`;
    writeControl(`resize ${c} ${r}`);
    await waitForControl(index, (line) => line === expected, expected, timeoutMs);
    return { cols: c, rows: r };
  };

  const readAttrs = async (timeoutMs?: number): Promise<TerminalAttrs | null> => {
    const index = control.length;
    writeControl("attrs");
    const line = await waitForControl(index, (item) => item.startsWith("attrs "), "attrs", timeoutMs);
    return parseAttrsLine(line);
  };

  const signalChild = async (sig: RelaySignal | number, timeoutMs?: number): Promise<void> => {
    const token = String(sig);
    const index = control.length;
    writeControl(`signal ${token}`);
    const line = await waitForControl(index, (item) => item.startsWith("signaled "), `signal ${token}`, timeoutMs);
    if (line.startsWith("signaled invalid ")) {
      throw new Error(`Unsupported PTY relay signal: ${token}`);
    }
  };

  const report = (what: "stopped" | "continued", index: number, timeoutMs?: number): Promise<string> =>
    waitForControl(index, (line) => line === what, what, timeoutMs);

  const dispose = (): void => {
    if (!closed && childPid !== null && childPid > 1) {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {}
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  };

  return {
    child,
    getChildPid: () => childPid,
    getStdout: () => stdout,
    getStderr: () => stderr,
    getOutputBytes: () => outputBytes,
    exited,
    sendBytes,
    waitForRawMode,
    ping,
    resize,
    resizeNowait,
    readAttrs,
    signal: signalChild,
    controlCount: () => control.length,
    getControlHistory: () => [...control],
    report,
    fg: () => writeControl("fg"),
    bg: () => writeControl("bg"),
    getFinalAttrs: () => finalAttrs,
    dispose,
  };
}
