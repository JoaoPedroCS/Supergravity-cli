import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import type { EffortLevel } from "../../src/domain/models.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "../../src/acp/client.js";
import { EXIT_CODE_SIGINT, EXIT_CODE_SIGTERM, main } from "../../src/cli.js";
import type { QuotaManager } from "../../src/acp/quota.js";
import { saveLocalConfig } from "../../src/store/local-config.js";
import { loadLocalStats, type LocalStatsStore } from "../../src/store/local-stats.js";
import type { SessionStore } from "../../src/store/session-store.js";
import {
  BEGIN_SYNC_OUTPUT,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  END_SYNC_OUTPUT,
} from "../../src/ui/terminal.js";
import { FakeAgyServer } from "../helpers/fake-agy.js";
import { COLOR_SGR, makeSession } from "../helpers/ui.js";

type MainStdout = NonNullable<NonNullable<Parameters<typeof main>[2]>["stdout"]>;

/** An 80x24 TTY-like stdout for `main()`; `onWrite` sees every chunk written to it. */
function fakeTtyStdout(onWrite?: (chunk: string) => void): MainStdout {
  const stream = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  if (onWrite) {
    stream.write = ((chunk: string) => {
      onWrite(chunk);
      return true;
    }) as typeof stream.write;
  }
  return stream as unknown as MainStdout;
}

const CLI_ENTRY = path.resolve(__dirname, "../../src/cli.ts");
const FAKE_AGY_BIN = path.resolve(__dirname, "../helpers/fake-agy-bin.mjs");
const PYTHON3 =
  process.platform === "win32" ? "python3" : execFileSync("which", ["python3"], { encoding: "utf8" }).trim();

describe("CLI real subprocess & terminal contract", () => {
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    while (children.length > 0) {
      const child = children.pop()!;
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeEnv(extra: Record<string, string | undefined> = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-e2e-"));
    tempDirs.push(tmp);
    const binDir = path.join(tmp, "bin");
    const stateHome = path.join(tmp, "state");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateHome, { recursive: true });
    if (process.platform === "win32") {
      fs.writeFileSync(
        path.join(binDir, "agy.cmd"),
        `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`,
      );
    } else {
      fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
    }
    const existingPathKey =
      Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [existingPathKey]: `${binDir}${path.delimiter}${process.env[existingPathKey] ?? ""}`,
      XDG_STATE_HOME: stateHome,
      ...extra,
    };
    delete env.CI;
    delete env.GITHUB_ACTIONS;
    return {
      tmp,
      binDir,
      stateHome,
      recordFile: path.join(tmp, "agy-record.jsonl"),
      env,
    };
  }

  const PTY_WRAPPER = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
proc = subprocess.Popen(
    sys.argv[1:],
    stdin=slave,
    stdout=slave,
    stderr=subprocess.PIPE,
    close_fds=True,
    start_new_session=True,
)
os.close(slave)

def forward_sig(signum, _frame):
    if proc.poll() is None:
        proc.send_signal(signum)

signal.signal(signal.SIGTERM, forward_sig)
signal.signal(signal.SIGINT, forward_sig)

stdin_fd = sys.stdin.fileno()
fds = [master, proc.stderr.fileno(), stdin_fd]
stdin_buf = b""
while fds:
    try:
        r, _, _ = select.select(fds, [], [], 0.2)
    except InterruptedError:
        continue
    for fd in list(r):
        try:
            chunk = os.read(fd, 4096)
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
                if len(parts) == 3 and parts[0] == "resize":
                    cols, rows = int(parts[1]), int(parts[2])
                    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
                    if proc.poll() is None:
                        os.killpg(proc.pid, signal.SIGWINCH)
        else:
            sys.stderr.buffer.write(chunk)
            sys.stderr.buffer.flush()
    if proc.poll() is not None and not [f for f in r if f != stdin_fd]:
        break

os.close(master)
rc = proc.wait()
sys.exit(rc if rc >= 0 else 128 - rc)
`;

  function spawnCliTty(argv: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(
      PYTHON3,
      ["-c", PTY_WRAPPER, process.execPath, "--import", "tsx", CLI_ENTRY, ...argv],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { child, getStdout: () => stdout, getStderr: () => stderr, exited };
  }

  function spawnCli(
    argv: string[],
    env: NodeJS.ProcessEnv,
    entry = CLI_ENTRY,
  ) {
    const child = spawn(
      process.execPath,
      entry.endsWith(".ts")
        ? ["--import", "tsx", entry, ...argv]
        : [entry, ...argv],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { child, getStdout: () => stdout, getStderr: () => stderr, exited };
  }

  it("handles --help and -v without touching agy", async () => {
    const { recordFile, env } = makeEnv();

    const help = spawnCli(["--help"], {
      ...env,
      FAKE_AGY_RECORD_FILE: recordFile,
    });

    expect((await help.exited).code).toBe(0);
    expect(help.getStdout()).toContain("--process-per-session");
    expect(fs.existsSync(recordFile)).toBe(false);

    const ver = spawnCli(["-v"], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
    expect((await ver.exited).code).toBe(0);
    expect(ver.getStdout()).toMatch(/sgy \d+\.\d+\.\d+/);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  it.each([[], ["--help"], ["--version"]])(
    "rejects unknown flags with usage and exit code 2 even alongside %j",
    async (...prefix) => {
      const { recordFile, env } = makeEnv();
      const typo = spawnCli([...prefix, "--isloated"], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      expect((await typo.exited).code).toBe(2);
      expect(typo.getStderr()).toContain("--isloated");
      expect(typo.getStderr()).toContain("--help");
      expect(typo.getStderr().trim().split("\n").length).toBeLessThanOrEqual(3);
      expect(fs.existsSync(recordFile)).toBe(false);
    },
  );

  it("sgy --version exits fast without loading Ink or ACP SDK", async () => {
    const { env } = makeEnv();
    const start = performance.now();
    const version = spawnCli(
      ["--version"],
      env,
      path.resolve(__dirname, "../../dist/cli.js"),
    );
    const result = await version.exited;
    expect(result.code).toBe(0);
    expect(version.getStdout()).toMatch(/^sgy \d+\.\d+\.\d+/);
    expect(performance.now() - start).toBeLessThan(
      process.env.CI || process.platform === "win32" ? 400 : 120,
    );
  });

  describe.skipIf(process.platform === "win32")("POSIX PTY terminal contract", () => {
    it("applies --process-per-session, autoCompactOverride, defaultEffort, migration warning, and exits 143 restoring terminal on SIGTERM", async () => {
    const { stateHome, recordFile, env } = makeEnv({ SUPERGRAVITY_DEBUG: "1" });
    fs.mkdirSync(path.join(stateHome, "anti-friction"), { recursive: true });
    saveLocalConfig(
      {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        defaultEffort: "high",
        autoCompactOverride: "600K",
      },
      path.join(stateHome, "supergravity", "config.json"),
    );

    const proc = spawnCliTty(["--process-per-session"], {
      ...env,
      FAKE_AGY_RECORD_FILE: recordFile,
    });
    await vi.waitFor(
      () => {
        const text = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
        expect(text).toContain("session/set_config_option");
      },
      { timeout: 5000 },
    );

    proc.child.kill("SIGTERM");
    const res = await proc.exited;
    expect(res.code).toBe(EXIT_CODE_SIGTERM);

    const records = fs
      .readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            event: string;
            args?: string[];
            autoCompactOverride?: string;
            method?: string;
            params?: Record<string, unknown>;
          },
      );

    expect(records.find((r) => r.event === "spawn")).toMatchObject({
      args: ["acp", "--process-per-session"],
      autoCompactOverride: "600K",
    });
    expect(
      records.some((r) => r.method === "session/set_config_option" && r.params?.value === "high"),
    ).toBe(true);

    const logPath = proc.getStderr().match(/Supergravity debug log: (.+)/)?.[1];
    expect(logPath).toBeTruthy();
    expect(fs.readFileSync(logPath!, "utf8")).toContain("state_migration_warning");
    expect(fs.existsSync(path.join(stateHome, "anti-friction"))).toBe(true);
    expect(fs.existsSync(path.join(stateHome, "supergravity"))).toBe(true);

    expect(proc.getStdout()).toContain(ENABLE_SGR_MOUSE);
    expect(proc.getStdout()).toContain(DISABLE_SGR_MOUSE);
    expect(proc.getStdout()).toContain(ENABLE_AUTOWRAP);
  });

  it(
    "warns at startup when the saved default model is no longer offered",
    { timeout: 10_000 },
    async () => {
      const { stateHome, recordFile, env } = makeEnv();
      fs.mkdirSync(path.join(stateHome, "supergravity"), { recursive: true });
      fs.writeFileSync(
        path.join(stateHome, "supergravity", "config.json"),
        JSON.stringify({ defaultModel: "gone-model" }),
      );
      const proc = spawnCliTty([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      await vi.waitFor(() => expect(proc.getStdout()).toContain("isn't available"), {
        timeout: 8000,
      });
      proc.child.kill("SIGTERM");
      await proc.exited;
    },
  );

  it(
    "supports --no-mouse and escalates SIGTERM to SIGKILL on a hung agy child during shutdown",
    { timeout: 10_000 },
    async () => {
      const { recordFile, env } = makeEnv();
      const proc = spawnCliTty(["--no-mouse"], {
        ...env,
        FAKE_AGY_RECORD_FILE: recordFile,
        FAKE_AGY_IGNORE_SIGTERM: "1",
      });
      await vi.waitFor(
        () => {
          const text = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
          expect(text).toContain("session/new");
        },
        { timeout: 5000 },
      );

      proc.child.kill("SIGTERM");
      const res = await proc.exited;
      expect(res.code).toBe(EXIT_CODE_SIGTERM);
      expect(proc.getStdout()).not.toContain(ENABLE_SGR_MOUSE);
      expect(fs.readFileSync(recordFile, "utf8")).toContain("sigterm_ignored");
    },
  );

  it(
    "handles rapid PTY shrink/grow resizes with balanced synchronized frames and zero unsynchronized clears",
    { timeout: 15_000 },
    async () => {
      const { recordFile, env } = makeEnv();
      const proc = spawnCliTty([], {
        ...env,
        FAKE_AGY_RECORD_FILE: recordFile,
      });
      await vi.waitFor(() => expect(proc.getStdout()).toContain("Supergravity"), {
        timeout: 8000,
      });
      // Allow initial frame + Kitty probe to settle before measuring resize output.
      await new Promise((r) => setTimeout(r, 250));
      const beforeOffset = proc.getStdout().length;

      for (const [cols, rows] of [
        [100, 30],
        [92, 28],
        [84, 25],
        [76, 22],
        [96, 28],
      ] as const) {
        proc.child.stdin?.write(`resize ${cols} ${rows}\n`);
        await new Promise((r) => setTimeout(r, 12));
      }
      // Slow CI (macOS) can take well over 150ms to repaint; wait for the synchronized frame.
      await vi.waitFor(
        () => expect(proc.getStdout().slice(beforeOffset)).toContain(END_SYNC_OUTPUT),
        { timeout: 4000 },
      );
      await new Promise((r) => setTimeout(r, 150));

      const resizeOutput = proc.getStdout().slice(beforeOffset);
      expect(resizeOutput.length).toBeGreaterThan(0);
      expect(resizeOutput).toContain(BEGIN_SYNC_OUTPUT);
      expect(resizeOutput).toContain(END_SYNC_OUTPUT);
      expect(resizeOutput).not.toContain("\u001b[2J");

      // Strip every balanced BSU..ESU synchronized block; nothing outside should erase the screen or lines.
      const outsideSync = resizeOutput.replace(
        /\u001b\[\?2026h[\s\S]*?\u001b\[\?2026l/g,
        "",
      );
      expect(outsideSync).not.toContain(BEGIN_SYNC_OUTPUT);
      expect(outsideSync).not.toContain(END_SYNC_OUTPUT);
      expect(outsideSync).not.toMatch(/\u001b\[[0-2]?[JK]/);

      proc.child.kill("SIGTERM");
      const res = await proc.exited;
      expect(res.code).toBe(EXIT_CODE_SIGTERM);
    },
  );
  });

  it("overlaps startup checks, starts quota before agy is ready, and skips a redundant or failing defaultEffort", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-startup-"));
    tempDirs.push(stateDir);
    const fakeRender = () =>
      ({
        unmount: () => {},
        waitUntilExit: async () => 0,
        rerender: () => {},
        cleanup: () => {},
        clear: () => {},
        waitUntilRenderFlush: async () => {},
      }) as never;
    const quiet = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    const quotaStub = (events: string[]) =>
      ({
        start: () => events.push("quota.start"),
        dispose: () => {},
        getState: () => ({
          enabled: true,
          loading: false,
          snapshot: null,
          error: null,
        }),
        subscribe: () => () => {},
      }) as unknown as QuotaManager;

    // The agy check and the workspace lookup run together, and quota starts while agy is
    // still initializing (startup latency, not correctness, is what this guards).
    const events: string[] = [];
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((r) => (releaseCheck = r));
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => (releaseInit = r));
    const slowServer = new FakeAgyServer({
      onInitialize: (msg, child) => {
        events.push("agy.initialize");
        void initGate.then(() =>
          child.respond(msg.id!, {
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.25" },
            agentCapabilities: { loadSession: true },
          }),
        );
      },
    });
    const ordered = main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        checkAgyAvailability: async () => {
          events.push("check");
          await checkGate;
          return { ok: true, version: "1.5.25" };
        },
        resolveWorkspaceRoot: async () => {
          events.push("resolve");
          return "/workspace/app";
        },
        createClient: (options) =>
          new AcpClient({
            ...options,
            spawnFn: slowServer.spawnFn,
            killGraceMs: 30,
          }),
        quotaManager: quotaStub(events),
        stderr: () => {},
        stdin: { isTTY: true },
        stdout: quiet as unknown as NodeJS.WriteStream,
        render: fakeRender,
      },
    );
    await vi.waitFor(() => expect(events).toEqual(["check", "resolve"]));
    releaseCheck();
    await vi.waitFor(() =>
      expect(events).toEqual(["check", "resolve", "quota.start", "agy.initialize"]),
    );
    releaseInit();
    await ordered;

    // defaultEffort equal to the session's level sends nothing; a rejected change never
    // blocks startup.
    const runWithDefault = async (defaultEffort: EffortLevel, rejectConfig: boolean) => {
      saveLocalConfig(
        {
          quotaEnabled: true,
          stickyHeader: true,
          headerSize: "full",
          fileIcons: "unicode",
          chatDetail: "detailed",
          defaultMode: "auto",
          defaultEffort,
        },
        path.join(stateDir, "supergravity", "config.json"),
      );
      const server = new FakeAgyServer({
        onSetConfigOption: (msg, child) => {
          if (rejectConfig) child.respondError(msg.id!, -32000, "RPC failed");
          else child.respond(msg.id!, {});
        },
      });
      let rendered = 0;
      await main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => "/workspace/app",
          createClient: (options) =>
            new AcpClient({
              ...options,
              spawnFn: server.spawnFn,
              killGraceMs: 30,
            }),
          quotaManager: quotaStub([]),
          stderr: () => {},
        stdin: { isTTY: true },
        stdout: quiet as unknown as NodeJS.WriteStream,
          render: () => {
            rendered += 1;
            return fakeRender();
          },
        },
      );
      return {
        rendered,
        configCalls: server.requests.filter((r) => r.method === "session/set_config_option").length,
      };
    };
    expect(await runWithDefault("medium", false)).toEqual({
      rendered: 1,
      configCalls: 0,
    });
    expect(await runWithDefault("high", true)).toEqual({
      rendered: 1,
      configCalls: 1,
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("wires TTY alternate-screen, double Ctrl+C exit 130, quota disposal before client.stop(), and stats.jsonl durability", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-tty-"));
    tempDirs.push(stateDir);
    const events: string[] = [];
    let capturedStore!: SessionStore;

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 90,
      rows: 24,
    });
    let written = "";
    stdout.on("data", (c: Buffer) => {
      written += c.toString();
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });
    const server = new FakeAgyServer();
    const quotaState = {
      enabled: true,
      loading: false,
      snapshot: null,
      error: null,
    };
    const quota = {
      start: () => events.push("quota.start"),
      dispose: () => events.push("quota.dispose"),
      getState: () => quotaState,
      subscribe: () => () => {},
      refresh: vi.fn(),
      setEnabled: vi.fn(),
      notifyTurnCompleted: vi.fn(),
    } as unknown as QuotaManager;

    const done = main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: (options) => {
          capturedStore = options.store;
          const c = new AcpClient({
            ...options,
            spawnFn: server.spawnFn,
            killGraceMs: 30,
          });
          const origStop = c.stop.bind(c);
          c.stop = async () => {
            events.push("client.stop");
            await origStop();
          };
          return c;
        },
        quotaManager: quota,
        stdin,
        stdout: stdout as unknown as NodeJS.WriteStream,
        render: (node, opts) =>
          inkRender(node, {
            ...opts,
            interactive: true,
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            patchConsole: false,
          }),
      },
    );

    await vi.waitFor(() => expect(written).toContain("\u001b[?1049h"), {
      timeout: 5000,
    });
    expect(written).toContain("\u001b[?25l");

    capturedStore.beginTurn("s-1", "hi");
    capturedStore.completeTurn("s-1", "end_turn", {
      inputTokens: 100,
      outputTokens: 200,
    });
    await vi.waitFor(() =>
      expect(loadLocalStats(path.join(stateDir, "supergravity", "stats.jsonl"))).toHaveLength(1),
    );

    // A turn recorded right before SIGINT is flushed synchronously during teardown.
    capturedStore.beginTurn("s-1", "bye");
    capturedStore.completeTurn("s-1", "end_turn", {
      inputTokens: 50,
      outputTokens: 60,
    });

    capturedStore.setSessionLocalTitle("s-1", `evil\u001b]0;pwned\u0007\u001b[?1049h${"x".repeat(200)}`);

    // Double Ctrl+C exits Ink with 130
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\u0003");
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\u0003");
    await done;

    expect(loadLocalStats(path.join(stateDir, "supergravity", "stats.jsonl"))).toHaveLength(2);

    expect(process.exitCode).toBe(EXIT_CODE_SIGINT);
    expect(written).toContain("\u001b[?1049l");
    expect(written.lastIndexOf("\u001b[?25h")).toBeGreaterThan(
      written.lastIndexOf("\u001b[?1049l"),
    );
    const afterExit = written.slice(written.lastIndexOf("\u001b[?1049l"));
    expect(afterExit).toContain("/resume");
    expect(afterExit).not.toContain("\u001b]");
    expect(afterExit).not.toContain("\u001b[?1049h");
    expect(afterExit).not.toContain("x".repeat(100));
    // The boot status line is erased before Ink takes over the screen.
    const altScreen = written.indexOf("\u001b[?1049h");
    const starting = written.indexOf("Starting agy acp");
    expect(starting).toBeGreaterThanOrEqual(0);
    expect(written.lastIndexOf("\r\u001b[2K", altScreen)).toBeGreaterThan(starting);
    expect(events.indexOf("quota.dispose")).toBeLessThan(events.indexOf("client.stop"));

    // Throwing statsStore must not break completeTurn
    const throwingStats: LocalStatsStore = {
      getTurns: () => [],
      recordTurn: () => {
        throw new Error("read-only");
      },
      subscribe: () => () => {},
    };
    const server2 = new FakeAgyServer();
    let store2!: SessionStore;
    await main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: (options) => {
          store2 = options.store;
          return new AcpClient({
            ...options,
            spawnFn: server2.spawnFn,
            killGraceMs: 30,
          });
        },
        statsStore: throwingStats,
        quotaManager: quota,
        stdin,
        stdout: stdout as unknown as NodeJS.WriteStream,
        render: () =>
          ({
            unmount: () => {},
            waitUntilExit: async () => 0,
            rerender: () => {},
            cleanup: () => {},
            clear: () => {},
            waitUntilRenderFlush: async () => {},
          }) as never,
      },
    );
    store2.upsertSession(makeSession({ sessionId: "s-x" }));
    store2.beginTurn("s-x", "hi");
    expect(() =>
      store2.completeTurn("s-x", "end_turn", {
        inputTokens: 1,
        outputTokens: 2,
      }),
    ).not.toThrow();
    expect(store2.getSession("s-x")?.status).toBe("done");
  });

  describe("startup checks, help and colors", () => {
    it("refuses to start without a TTY, before writing any escape sequence", async () => {
      const { recordFile, env } = makeEnv();
      const piped = spawnCli([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      expect((await piped.exited).code).toBe(2);
      expect(piped.getStderr()).toContain("interactive terminal");
      expect(piped.getStderr().trim().split("\n").length).toBeLessThanOrEqual(3);
      expect(piped.getStdout()).not.toContain("\x1b[");
      expect(fs.existsSync(recordFile)).toBe(false);
    });

    it.each([
      ["an outdated", { FAKE_AGY_HELP: "agy 1.4.0\n" }, "agy --version"],
      ["a signed-out", { FAKE_AGY_AUTH_ERROR: "1" }, "agy acp --login"],
    ] as const)("explains %s agy before the app starts, on every platform", async (_name, extra, hint) => {
      const { binDir, stateHome } = makeEnv();
      if (process.platform !== "win32") {
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
      }
      const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      const savedEnv = { ...process.env };
      // Only the temp bin dir goes on PATH, so a real agy on this machine is never reached.
      Object.assign(process.env, extra, { [pathKey]: binDir });
      const errors: string[] = [];
      const render = vi.fn();
      try {
        await main(
          [],
          { XDG_STATE_HOME: stateHome },
          {
            resolveWorkspaceRoot: async () => "/workspace/app",
            stdin: { isTTY: true },
            stdout: fakeTtyStdout(),
            stderr: (message) => errors.push(message),
            render: render as never,
          },
        );
      } finally {
        for (const key of Object.keys(process.env)) {
          if (!(key in savedEnv)) delete process.env[key];
        }
        Object.assign(process.env, savedEnv);
      }
      expect(process.exitCode).toBe(1);
      expect(render).not.toHaveBeenCalled();
      // The fix appears once, not repeated by every layer that saw the error.
      expect(errors.join("\n").split(hint)).toHaveLength(2);
    });

    it("erases the Starting line when Ctrl+C arrives during the agy check", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const { stateHome } = makeEnv();
      let written = "";
      const stdout = fakeTtyStdout((chunk) => {
        written += chunk;
      });
      void main(
        [],
        { XDG_STATE_HOME: stateHome },
        {
          checkAgyAvailability: () => new Promise(() => {}),
          resolveWorkspaceRoot: async () => "/workspace/app",
          stdin: { isTTY: true },
          stdout,
        },
      );
      await vi.waitFor(() => expect(written).toContain("Starting agy acp"));
      process.emit("SIGINT", "SIGINT");
      expect(written.endsWith("\r\u001b[2K")).toBe(true);
      expect(exit).toHaveBeenCalledWith(EXIT_CODE_SIGINT);
    });

    it.skipIf(process.platform === "win32")(
      "explains a missing or non-executable agy in plain words",
      async () => {
        // Only temp dirs go on PATH, so a real agy installed on this machine can never be reached.
        const hermetic = (setup: (binDir: string) => void) => {
          const { binDir, env } = makeEnv();
          fs.rmSync(path.join(binDir, "agy"));
          setup(binDir);
          return { ...env, PATH: binDir };
        };
        const missing = spawnCliTty([], hermetic(() => {}));
        const denied = spawnCliTty(
          [],
          hermetic((binDir) => fs.writeFileSync(path.join(binDir, "agy"), "#!/bin/sh\n", { mode: 0o644 })),
        );
        const codes = await Promise.all(
          [missing, denied].map(async (run) => (await run.exited).code),
        );

        expect(codes).toEqual([1, 1]);
        expect(missing.getStderr()).toContain("sgy:");
        expect(missing.getStderr()).toContain("not found on PATH");
        expect(missing.getStderr()).not.toContain("ENOENT");
        expect(denied.getStderr()).toContain("not executable");
      },
      15_000,
    );

    it("prints the resolved state directory in --help", async () => {
      const { stateHome, env } = makeEnv();
      const help = spawnCli(["--help"], env);
      expect((await help.exited).code).toBe(0);
      expect(help.getStdout()).toContain(path.join(stateHome, "supergravity"));
    });

    it.skipIf(process.platform === "win32")(
      "honours NO_COLOR for every color, not only themed ones",
      async () => {
        const { recordFile, env } = makeEnv({ NO_COLOR: "1", COLORTERM: "truecolor" });
        delete env.FORCE_COLOR;
        const proc = spawnCliTty([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
        await vi.waitFor(
          () => {
            const text = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
            expect(text).toContain("session/new");
          },
          { timeout: 8000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        proc.child.kill("SIGTERM");
        expect((await proc.exited).code).toBe(EXIT_CODE_SIGTERM);
        expect(proc.getStdout()).toContain("\x1b[?1049h");
        expect(proc.getStdout()).not.toMatch(COLOR_SGR);
      },
      15_000,
    );

    it("stops the client when setup fails after it was created", async () => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-abort-"));
      tempDirs.push(stateDir);
      const server = new FakeAgyServer();
      const stopSync = vi.fn();
      const quotaDispose = vi.fn();
      const errors: string[] = [];
      await main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => "/workspace/app",
          createClient: (options) => {
            const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
            client.stopSync = stopSync;
            return client;
          },
          quotaManager: {
            start: () => {
              throw new Error("probe setup failed");
            },
            dispose: quotaDispose,
          } as unknown as QuotaManager,
          stderr: (text: string) => errors.push(text),
          stdin: { isTTY: true },
          stdout: { write: () => true, isTTY: true, columns: 80, rows: 24 } as unknown as NodeJS.WriteStream,
          render: () => {
            throw new Error("render must not be reached");
          },
        },
      );
      expect(errors.join("")).toContain("probe setup failed");
      expect(process.exitCode).toBe(1);
      expect(stopSync).toHaveBeenCalled();
      expect(quotaDispose).toHaveBeenCalled();
      process.exitCode = 0;
    });
  });
});
