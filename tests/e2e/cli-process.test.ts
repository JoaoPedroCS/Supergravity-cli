import { absPath, sid, wsRoot } from "../helpers/ids.js";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { EffortLevel } from "../../src/domain/models.js";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "../../src/acp/client.js";
import { checkAgyAvailability } from "../../src/acp/agy-command.js";
import { bootstrapEngine } from "../../src/engine/bootstrap.js";
import { findExecutableOnPath, formatDoctorReport, formatDoctorSummary, runDoctor } from "../../src/engine/doctor.js";
import { createSessionDriver, SessionDriverError } from "../../scripts/lib/session-driver.js";
import { parseNdjsonEvents, type HeadlessResultEvent } from "../../scripts/lib/headless-events.js";
import { runHeadless } from "../../scripts/headless-runner.js";
import { resolveProjectCliTarget, spawnPtyRelay } from "../../scripts/lib/pty-relay.js";
import { checkTerminalRestoration, createPtySession, type PtySession } from "../../scripts/lib/pty-session.js";
import { paceResizeStep, waitForQuietOutput, withControlDeadline } from "../../scripts/lib/pty-timing.js";
import { createXtermTerminal, type TerminalSnapshot } from "../../scripts/lib/xterm-terminal.js";
import { MASCOT_MIN_COLUMNS } from "../../src/ui/layout-rect.js";
import { cellWidth } from "../../src/ui/text-layout.js";
import { errorMessage } from "../../src/util/guards.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import { createPilotDriver, PilotError } from "../../scripts/lib/pilot-driver.js";
import { startPilotMcpServer } from "../../scripts/lib/pilot-mcp.js";
import { callPilotSocket, PilotSocketError, startPilotDaemon } from "../../scripts/lib/pilot-socket.js";
import { runPilotCli } from "../../scripts/sgy-pilot.js";
import { preloadProductionReact } from "../../src/react-runtime.js";
import { EXIT_CODE_SIGHUP, EXIT_CODE_SIGINT, EXIT_CODE_SIGTERM, main, parseCliFlags } from "../../src/cli.js";
import type { QuotaManager } from "../../src/acp/quota.js";
import { createLocalConfigStore, saveLocalConfig } from "../../src/store/local-config.js";
import { createLocalHistoryStore, loadPromptHistory, type LocalHistoryStore } from "../../src/store/local-history.js";
import { createLocalOpenSessionsStore, type LocalOpenSessionsStore } from "../../src/store/local-open-sessions.js";
import { createLocalSessionMetaStore, type LocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { tryAcquireFileLock } from "../../src/store/state-lock.js";
import {
  createInternalErrorChannel,
  describeRejection,
  type InternalErrorChannel,
} from "../../src/ui/app/internal-errors.js";
import { createLocalStatsStore, loadLocalStats, type LocalStatsStore } from "../../src/store/local-stats.js";
import type { SessionStore } from "../../src/store/session-store.js";
import {
  BEGIN_SYNC_OUTPUT,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  END_SYNC_OUTPUT,
} from "../../src/ui/terminal.js";
import { defaultSessionNewPayload, FakeAgyServer, type FakeAgyHandlers } from "../helpers/fake-agy.js";
import { COLOR_SGR, makeSession } from "../helpers/ui.js";
import { armProcessKillDeadline, gitEnvFor, hasCommand, isPosix, withPlatform } from "../helpers/env.js";
import { ensureBuiltCli } from "../helpers/built-cli.js";

const CLI_ENTRY = path.resolve(__dirname, "../../src/cli.ts");
const FAKE_AGY_BIN = path.resolve(__dirname, "../helpers/fake-agy-bin.mjs");
const REACT_BUILD_ENTRY =
  process.env.SGY_CLI_ENTRY === "dist" ? path.resolve(__dirname, "../../dist/cli.js") : CLI_ENTRY;
const REACT_ROLLBACK_HELPER = path.resolve(__dirname, "../helpers/react-rollback.mjs");
const TSX_LOADER = pathToFileURL(path.resolve(__dirname, "../../node_modules/tsx/dist/loader.mjs")).href;
const IMPORT_TRACE = pathToFileURL(path.resolve(__dirname, "../helpers/import-trace.mjs")).href;

type MainStdout = NonNullable<NonNullable<Parameters<typeof main>[2]>["stdout"]>;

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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function installFakeAgyBinary(binDir: string): void {
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`);
  } else {
    fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
  }
}

function linkNodeBinaryOnPosix(binDir: string): void {
  if (process.platform !== "win32") {
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
  }
}

function writeFakeDoctorAgy(binDir: string): void {
  const fakeAgyPath = path.join(binDir, process.platform === "win32" ? "agy.cmd" : "agy");
  if (process.platform === "win32") {
    fs.writeFileSync(fakeAgyPath, "@echo off\r\necho agy 1.5.25\r\n");
  } else {
    fs.writeFileSync(fakeAgyPath, "#!/bin/sh\necho 'agy 1.5.25'\n", { mode: 0o755 });
  }
}

function createSuiteCleanup() {
  const disposers = new Set<() => void>();
  const dirs = new Set<string>();
  return {
    trackCleanup(dispose: () => void, exited?: Promise<unknown>): void {
      let ran = false;
      const once = () => {
        if (ran) return;
        ran = true;
        disposers.delete(once);
        try {
          dispose();
        } catch {}
      };
      disposers.add(once);
      void exited?.finally(() => {
        disposers.delete(once);
      });
    },
    trackChild<T extends ChildProcess>(child: T): T {
      const dispose = () => {
        disposers.delete(dispose);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      };
      disposers.add(dispose);
      child.once("close", () => {
        disposers.delete(dispose);
      });
      return child;
    },
    trackTempDir(dir: string): string {
      dirs.add(dir);
      return dir;
    },
    flush(): void {
      for (const dispose of [...disposers]) {
        dispose();
      }
      disposers.clear();
      for (const dir of [...dirs]) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
      dirs.clear();
    },
  };
}

const suiteCleanup = createSuiteCleanup();
const { trackCleanup, trackChild, trackTempDir } = suiteCleanup;
afterAll(() => {
  suiteCleanup.flush();
});

describe("CLI real subprocess & terminal contract", () => {
  function getBuiltCliEntry(): string {
    return ensureBuiltCli().cliEntry;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  function makeEnv(extra: Record<string, string | undefined> = {}) {
    const tmp = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-e2e-")));
    const binDir = path.join(tmp, "bin");
    const stateHome = path.join(tmp, "state");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(stateHome, "supergravity"), { recursive: true });
    fs.writeFileSync(path.join(stateHome, "supergravity", "config.json"), "{}");
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`);
    } else {
      fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
    }
    const existingPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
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

  const PROMPT_PLACEHOLDER_RE = /> +(?:\/ *commands|\? for help)/;

  function spawnCliSession(
    argv: string[],
    env: NodeJS.ProcessEnv,
    options: {
      cols?: number;
      rows?: number;
      jobControl?: boolean;
      cwd?: string;
      nodeArgs?: string[];
      entry?: string;
    } = {},
  ): PtySession {
    const entry = options.entry ?? getBuiltCliEntry();
    const nodeArgs = options.nodeArgs ?? [];
    const session = createPtySession({
      command: process.execPath,
      args: [...(entry.endsWith(".ts") ? ["--import", TSX_LOADER] : []), ...nodeArgs, entry, ...argv],
      env,
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      ...(options.jobControl !== undefined ? { jobControl: options.jobControl } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    trackCleanup(() => session.dispose(), session.relay.exited);
    return session;
  }

  async function waitForCliPrompt(session: PtySession, timeoutMs = 10_000): Promise<TerminalSnapshot> {
    const snap = await session.waitForText(PROMPT_PLACEHOLDER_RE, { timeoutMs, allowStale: true });
    await session.waitForRawMode(timeoutMs);
    return snap;
  }

  async function assertSemanticLayoutRegions(
    session: PtySession,
    snap: TerminalSnapshot,
    expected: { cols: number; rows: number; draft: string },
  ): Promise<void> {
    expect(snap.cols).toBe(expected.cols);
    expect(snap.rows).toBe(expected.rows);
    expect(snap.lines).toHaveLength(expected.rows);
    expect(snap.text).not.toContain("Terminal too small");
    for (const line of snap.lines) {
      expect(cellWidth(line)).toBeLessThanOrEqual(expected.cols);
    }
    const headerLines = await session.readRegion({
      top: 0,
      left: 0,
      height: Math.min(4, expected.rows),
      width: expected.cols,
    });
    const headerText = headerLines.join("\n");
    expect(headerText).toContain("Current chat");
    expect(headerText).toContain("Idle");
    if (expected.cols >= MASCOT_MIN_COLUMNS) {
      expect(headerText).toContain("Supergravity");
    }

    const bodyLines = await session.readRegion({
      top: 1,
      left: 0,
      height: Math.max(1, expected.rows - 5),
      width: expected.cols,
    });
    expect(bodyLines.some((line) => line.trim().length > 0)).toBe(true);

    const promptLines = await session.readRegion({
      top: expected.rows - 4,
      left: 0,
      height: 3,
      width: expected.cols,
    });
    const promptText = promptLines.join("\n");
    expect(promptText).toContain(">");
    expect(promptText).toContain(expected.draft);
    expect(promptLines[0]).toContain("─");
    expect(promptLines[2]).toContain("─");

    const footerLines = await session.readRegion({
      top: expected.rows - 1,
      left: 0,
      height: 1,
      width: expected.cols,
    });
    expect(footerLines[0]).toContain("▸");
  }

  function spawnCliTty(
    argv: string[],
    env: NodeJS.ProcessEnv,
    nodeArgs: string[] = [],
    entry = getBuiltCliEntry(),
    cwd?: string,
  ) {
    const relay = spawnPtyRelay({
      command: process.execPath,
      args: [...(entry.endsWith(".ts") ? ["--import", TSX_LOADER] : []), ...nodeArgs, entry, ...argv],
      env,
      cwd,
    });
    trackCleanup(() => relay.dispose(), relay.exited);
    return {
      child: relay.child,
      getStdout: relay.getStdout,
      getStderr: relay.getStderr,
      exited: relay.exited,
      waitForRawMode: relay.waitForRawMode,
      ping: relay.ping,
      controlCount: relay.controlCount,
      report: relay.report,
      fg: relay.fg,
      bg: relay.bg,
      resize: relay.resizeNowait,
      dispose: relay.dispose,
    };
  }

  async function waitForPrompt(proc: ReturnType<typeof spawnCliTty>, draft?: string) {
    await vi.waitFor(
      () => {
        const frame = stripVTControlCharacters(proc.getStdout());
        if (draft) expect(frame).toContain(draft);
        else expect(frame).toMatch(/> +(?:\/ *commands|\? for help)/);
      },
      { timeout: 10_000, interval: 10 },
    );
    if (!draft) await proc.waitForRawMode();
  }

  function spawnCli(argv: string[], env: NodeJS.ProcessEnv, entry = CLI_ENTRY, nodeArgs: string[] = [], cwd?: string) {
    const child = spawn(
      process.execPath,
      entry.endsWith(".ts") ? [...nodeArgs, "--import", TSX_LOADER, entry, ...argv] : [...nodeArgs, entry, ...argv],
      { env, ...(cwd ? { cwd } : {}), stdio: ["pipe", "pipe", "pipe"] },
    );
    trackChild(child);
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

  it("handles --help and -v without touching agy", { timeout: 30_000 }, async () => {
    const { recordFile, env } = makeEnv();
    const recorded = { ...env, FAKE_AGY_RECORD_FILE: recordFile };
    const help = spawnCli(["--help"], recorded);
    const ver = spawnCli(["-v"], recorded);
    const [helpRes, verRes] = await Promise.all([help.exited, ver.exited]);

    expect(helpRes.code).toBe(0);
    expect(help.getStdout()).toContain("--process-per-session");
    expect(verRes.code).toBe(0);
    expect(ver.getStdout()).toMatch(/sgy \d+\.\d+\.\d+/);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  it("aligns package manifests and matches source and built --version output without touching agy", {
    timeout: 60_000,
  }, async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string };
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8")) as {
      version: string;
      packages?: Record<string, { version?: string }>;
    };

    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages?.[""]?.version).toBe(pkg.version);

    const { recordFile, env } = makeEnv();
    const recorded = { ...env, FAKE_AGY_RECORD_FILE: recordFile };
    const sourceVer = spawnCli(["--version"], recorded, CLI_ENTRY);
    const builtVer = spawnCli(["--version"], recorded, getBuiltCliEntry());
    const [sourceRes, builtRes] = await Promise.all([sourceVer.exited, builtVer.exited]);

    const expected = `sgy ${pkg.version}\n`;
    expect(sourceRes.code).toBe(0);
    expect(sourceVer.getStderr()).toBe("");
    expect(sourceVer.getStdout()).toBe(expected);
    expect(builtRes.code).toBe(0);
    expect(builtVer.getStderr()).toBe("");
    expect(builtVer.getStdout()).toBe(expected);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  // Windows cannot remove a process's current folder, so the spawned rows are POSIX only. tsx
  // (esbuild) itself reads the current folder at load, so they run a fresh build of src/.
  describe.runIf(isPosix)("a current folder that no longer exists", () => {
    beforeAll(() => {
      getBuiltCliEntry();
    }, 60_000);

    it.each([
      { row: "--version", argv: () => ["--version"], code: 0, stdout: /^sgy \d+\.\d+\.\d+/, stderr: /^$/ },
      { row: "--help", argv: () => ["--help"], code: 0, stdout: /--process-per-session/, stderr: /^$/ },
      {
        row: "an absolute --cwd with --version",
        argv: (tmp: string) => ["--cwd", tmp, "--version"],
        code: 0,
        stdout: /^sgy \d/,
        stderr: /^$/,
      },
      {
        row: "a relative --cwd with --version",
        argv: () => ["--cwd", "rel", "--version"],
        code: 2,
        stdout: /^$/,
        stderr: /--cwd: the current folder no longer exists; use an absolute path/,
      },
      ...[
        ["-r", "-c"],
        ["-r", "--resume"],
        ["--model", "--mode"],
        ["--mode", "x", "--mode=y"],
        ["--effort"],
        ["one", "two"],
        ["--", "one", "two"],
        ["--isloated", "x"],
      ].map((args) => ({ row: args.join(" "), argv: () => args, code: 2, stdout: /^$/, stderr: /--help/ })),
      { row: "an unknown option", argv: () => ["--bogus"], code: 2, stdout: /^$/, stderr: /unknown option.*--bogus/ },
      {
        row: "no arguments, not a TTY",
        argv: () => [],
        code: 2,
        stdout: /^$/,
        stderr: /needs an interactive terminal/,
      },
    ])("$row", { timeout: 20_000 }, async ({ argv, code, stdout, stderr }) => {
      const { tmp, env } = makeEnv();
      const gone = path.join(tmp, "gone");
      fs.mkdirSync(gone);
      const child = spawn(
        "sh",
        [
          "-c",
          'cd "$1" && rmdir "$1" && shift && exec "$@"',
          "sh",
          gone,
          process.execPath,
          getBuiltCliEntry(),
          ...argv(tmp),
        ],
        { env, stdio: ["pipe", "pipe", "pipe"] },
      );
      trackChild(child);
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => {
        out += String(d);
      });
      child.stderr.on("data", (d) => {
        err += String(d);
      });
      const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      expect({ exitCode, out, err }).toMatchObject({ exitCode: code });
      expect(out).toMatch(stdout);
      expect(err).toMatch(stderr);
      expect(fs.existsSync(gone)).toBe(false);
    });

    it("a TTY start with the folder gone exits 1 with the folder message, before Starting or agy", async () => {
      vi.spyOn(process, "cwd").mockImplementation(() => {
        throw Object.assign(new Error("ENOENT: process.cwd failed with error no such file or directory"), {
          code: "ENOENT",
        });
      });
      const written: string[] = [];
      const errs: string[] = [];
      const checkAgyAvailability = vi.fn();
      const render = vi.fn();
      await main(
        [],
        {},
        {
          checkAgyAvailability,
          render,
          stderr: (m) => errs.push(m),
          stdin: { isTTY: true },
          stdout: fakeTtyStdout((chunk) => written.push(chunk)),
        },
      );
      expect(process.exitCode).toBe(1);
      expect(errs.join("\n")).toContain("the current folder no longer exists. cd into a folder, or pass --cwd <dir>");
      expect(written.join("")).not.toContain("Starting agy acp");
      expect(checkAgyAvailability).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    });
  });

  describe("argument errors exit 2 before anything is written or started", () => {
    const argErrorRows = (): Array<{ row: string; argv: (tmp: string) => string[]; message: RegExp }> => [
      { row: "an unknown option", argv: () => ["--isloated"], message: /unknown options? .*--isloated/ },
      { row: "--cwd without a value", argv: () => ["--cwd"], message: /option '--cwd' needs a folder/ },
      { row: "--cwd with an empty value", argv: () => ["--cwd", ""], message: /option '--cwd' needs a folder/ },
      {
        row: "--cwd followed by an option",
        argv: () => ["--cwd", "--debug"],
        message: /option '--cwd' needs a folder/,
      },
      {
        row: "--cwd given twice",
        argv: () => ["--cwd", "a", "--cwd=b"],
        message: /option '--cwd' was given more than once/,
      },
      {
        row: "a missing folder",
        argv: () => ["--cwd", "/no/such/folder"],
        message: /--cwd: not a folder: \/no\/such\/folder/,
      },
      {
        row: "a missing folder with spaces",
        argv: () => ["--cwd", "/no/such dir/with spaces"],
        message: /--cwd: not a folder: \/no\/such dir\/with spaces/,
      },
      {
        row: "a regular file",
        argv: (tmp) => ["--cwd", path.join(tmp, "file.txt")],
        message: /--cwd: not a folder: .*file\.txt/,
      },
      {
        row: "a value with a terminal escape",
        argv: () => ["--cwd=\u001b[31m/no/such"],
        message: /--cwd: not a folder: \/no\/such/,
      },
      {
        row: "a typo next to a bare --cwd",
        argv: () => ["--isloated", "--cwd"],
        message: /--isloated[\s\S]*needs a folder/,
      },
    ];

    const assertArgError = async (
      argv: (tmp: string) => string[],
      message: RegExp,
      prefix: string[],
      setupTmp?: (tmp: string) => void,
    ) => {
      const tmp = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-args-")));
      fs.writeFileSync(path.join(tmp, "file.txt"), "x");
      setupTmp?.(tmp);
      const errs: string[] = [];
      const checkAgyAvailability = vi.fn();
      const render = vi.fn();
      const out = { write: vi.fn(), columns: 80, rows: 24 };
      await main(
        [...prefix, ...argv(tmp)],
        {},
        {
          checkAgyAvailability,
          render,
          stderr: (m) => errs.push(m),
          stdout: out as never,
        },
      );
      const text = errs.join("\n");
      expect(process.exitCode).toBe(2);
      expect(text).toMatch(message);
      expect(text).toContain("sgy --help");
      expect(text).not.toContain("\u001b");
      expect(out.write).not.toHaveBeenCalled();
      expect(checkAgyAvailability).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    };

    it.each(
      argErrorRows().flatMap((r) =>
        [[], ["--help"], ["--version"], ["-v", "stray"]].map((prefix) => ({ ...r, prefix })),
      ),
    )("$row, even alongside $prefix", async ({ argv, message, prefix }) => {
      await assertArgError(argv, message, prefix);
    });

    it.runIf(isPosix).each([[], ["--help"], ["--version"], ["-v", "stray"]].map((prefix) => ({ prefix })))(
      "a broken symlink, even alongside $prefix",
      async ({ prefix }) => {
        await assertArgError(
          (tmp) => ["--cwd", path.join(tmp, "broken")],
          /--cwd: not a folder: .*broken/,
          prefix,
          (tmp) => fs.symlinkSync(path.join(tmp, "gone"), path.join(tmp, "broken")),
        );
      },
    );

    it.runIf(isPosix && process.getuid?.() !== 0)("a folder that cannot be opened", async () => {
      const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-denied-")));
      fs.chmodSync(dir, 0o000);
      try {
        const errs: string[] = [];
        const checkAgyAvailability = vi.fn();
        await main(
          ["--cwd", dir],
          {},
          { checkAgyAvailability, stderr: (m) => errs.push(m), stdout: { write: vi.fn() } as never },
        );
        expect(process.exitCode).toBe(2);
        expect(errs.join("\n")).toContain("--cwd: can't open folder");
        expect(checkAgyAvailability).not.toHaveBeenCalled();
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    });

    it.runIf(!isPosix)("a folder whose ACL denies listing it", async () => {
      const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-denied-")));
      execFileSync("icacls", [dir, "/deny", "*S-1-1-0:(RD)"]);
      try {
        const errs: string[] = [];
        const checkAgyAvailability = vi.fn();
        await main(
          ["--cwd", dir],
          {},
          { checkAgyAvailability, stderr: (m) => errs.push(m), stdout: { write: vi.fn() } as never },
        );
        expect(process.exitCode).toBe(2);
        expect(errs.join("\n")).toContain("--cwd: can't open folder");
        expect(checkAgyAvailability).not.toHaveBeenCalled();
      } finally {
        execFileSync("icacls", [dir, "/remove:d", "*S-1-1-0"]);
      }
    });
  });

  it.each([
    [[], {}],
    [["--isolated"], { isolated: true }],
    [["--process-per-session"], { isolated: true }],
    [["--debug", "--no-mouse"], { debug: true, noMouse: true }],
    [["-h"], { help: true }],
    [["--help"], { help: true }],
    [["-v"], { version: true }],
    [["--version"], { version: true }],
    [["--isloated", "x", "--debug"], { debug: true, unknown: ["--isloated"], prompt: "x" }],
    [["--cwd", "x"], { cwd: "x" }],
    [["--cwd=x"], { cwd: "x" }],
    [["--cwd=-x"], { cwd: "-x" }],
    [["--cwd", "./-x"], { cwd: "./-x" }],
    [["--cwd=a b"], { cwd: "a b" }],
    [["--cwd"], { problems: ["option '--cwd' needs a folder"] }],
    [["--cwd", ""], { problems: ["option '--cwd' needs a folder"] }],
    [["--cwd="], { problems: ["option '--cwd' needs a folder"] }],
    [["--cwd", "--debug"], { debug: true, problems: ["option '--cwd' needs a folder"] }],
    [["--cwd", "--bogus"], { unknown: ["--bogus"], problems: ["option '--cwd' needs a folder"] }],
    [["--cwd", "-x"], { unknown: ["-x"], problems: ["option '--cwd' needs a folder"] }],
    [["--cwd", "a", "--cwd", "b"], { cwd: "a", problems: ["option '--cwd' was given more than once"] }],
    [["--cwd", "a", "--cwd=b", "--cwd=c"], { cwd: "a", problems: ["option '--cwd' was given more than once"] }],
    [["--"], {}],
    [["-r", "--", "--literal"], { resume: "", prompt: "--literal" }],
    [
      ["--continue", "--model", "a", "--effort", "high", "--mode", "plan", " hello "],
      { continue: true, modelId: "a", effort: "high", modeId: "plan", prompt: " hello " },
    ],
    [["--debug=1"], { unknown: ["--debug=1"] }],
    [["-hv"], { unknown: ["-hv"] }],
    [["doctor"], { doctor: true }],
    [["doctor", "--help"], { doctor: true, help: true }],
    [["doctor", "--bogus"], { doctor: true, unknown: ["--bogus"] }],
    [["--debug", "doctor"], { debug: true, prompt: "doctor" }],
  ])("parseCliFlags(%j)", (argv, expected) => {
    expect(parseCliFlags(argv)).toEqual({
      doctor: false,
      isolated: false,
      debug: false,
      noMouse: false,
      help: false,
      version: false,
      cwd: undefined,
      problems: [],
      unknown: [],
      ...expected,
    });
  });

  it.each([
    { flag: "--version", code: 0, stdout: /^sgy \d+\.\d+\.\d+/ },
    { flag: "-v", code: 0, stdout: /^sgy \d+\.\d+\.\d+/ },
    { flag: "--help", code: 0, stdout: /Usage: sgy/ },
    { flag: "--isloated", code: 2, stdout: /^$/ },
    { flag: "--cwd=state", extra: ["--help"], code: 0, stdout: /Usage: sgy/ },
    { flag: "--cwd=/no/such", code: 2, stdout: /^$/ },
    { flag: "", code: 2, stdout: /^$/ },
  ])("$flag never loads Ink, React or the ACP SDK", async ({ flag, extra = [], code, stdout }) => {
    const { tmp, env } = makeEnv();
    const argv = flag ? [flag, ...extra] : extra;
    const run = spawnCli(argv, env, CLI_ENTRY, ["--import", IMPORT_TRACE], tmp);
    expect((await run.exited).code).toBe(code);
    expect(run.getStdout()).toMatch(stdout);
    expect(run.getStderr()).not.toContain("IMPORT_TRACE");
  });

  function runNodeProbe(args: string[], timeoutMs = 15_000) {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    trackChild(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        let settled = false;
        const disarm = armProcessKillDeadline(child, {
          timeoutMs,
          signal: "SIGTERM",
          graceKillMs: 500,
          onTimeout: () => {
            if (settled) return;
            settled = true;
            reject(new Error(`Node probe timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          },
        });
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          disarm();
          fn();
        };
        child.once("error", (error) => finish(() => reject(error)));
        child.once("close", (code, signal) => finish(() => resolve({ code, signal, stdout, stderr })));
      },
    );
  }

  it.each([
    { rel: "src/engine/bootstrap.ts", exportName: "bootstrapEngine", expectUi: false },
    { rel: "src/engine/doctor.ts", exportName: "runDoctor", expectUi: false },
    { rel: "src/engine/new-session.ts", exportName: "createSessionWithDefaults", expectUi: false },
    { rel: "src/ui/run-tui.ts", exportName: "runTui", expectUi: true },
  ])("Node import probe for $rel (expectUi=$expectUi)", { timeout: 20_000 }, async ({ rel, exportName, expectUi }) => {
    const moduleUrl = pathToFileURL(path.resolve(__dirname, "../..", rel)).href;
    const run = await runNodeProbe([
      "--import",
      TSX_LOADER,
      "--import",
      IMPORT_TRACE,
      "--input-type=module",
      "-e",
      `const mod = await import(${JSON.stringify(moduleUrl)}); if (typeof mod[${JSON.stringify(exportName)}] !== "function") process.exit(1); process.stdout.write("OK\\n");`,
    ]);
    expect(run.code, `stderr:\n${run.stderr}`).toBe(0);
    expect(run.signal, `stderr:\n${run.stderr}`).toBeNull();
    expect(run.stdout).toBe("OK\n");
    const lines = run.stderr.split("\n").filter(Boolean);
    const tracedPackages = lines.filter((line) => line.startsWith("IMPORT_TRACE "));
    const uiPackages = tracedPackages.filter((line) =>
      /^IMPORT_TRACE (?:ink|react|react-reconciler|scheduler)(?:\/|$)/.test(line),
    );
    const uiModules = lines.filter((line) => line.startsWith("UI_MODULE_TRACE "));
    const reactBuilds = lines.filter((line) => line.startsWith("REACT_BUILD "));
    if (expectUi) {
      for (const pkg of ["ink", "react", "react-reconciler", "scheduler"]) {
        expect(uiPackages).toContain(`IMPORT_TRACE ${pkg}`);
      }
      expect(uiModules.some((line) => line.includes(`/${rel}`))).toBe(true);
      expect(reactBuilds.length).toBeGreaterThan(0);
      return;
    }
    expect(tracedPackages).toEqual([]);
    expect(uiPackages).toEqual([]);
    expect(uiModules).toEqual([]);
    expect(reactBuilds).toEqual([]);
  });

  it("loads the ACP SDK dynamically in parallel with folder resolution rather than before it", {
    timeout: 20_000,
  }, async () => {
    const cliUrl = pathToFileURL(CLI_ENTRY).href;
    const script = [
      'import { registerHooks } from "node:module";',
      'import { PassThrough } from "node:stream";',
      "const events = [];",
      "let sdkRecorded = false;",
      "let releaseFolders;",
      "const foldersGate = new Promise((r) => (releaseFolders = r));",
      "registerHooks({",
      "  resolve(specifier, context, nextResolve) {",
      '    if (!sdkRecorded && specifier.startsWith("@agentclientprotocol/sdk")) {',
      "      sdkRecorded = true;",
      '      events.push("sdk");',
      "      releaseFolders();",
      "    }",
      "    return nextResolve(specifier, context);",
      "  },",
      "});",
      `const { main } = await import(${JSON.stringify(cliUrl)});`,
      "const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });",
      "await main([], {}, {",
      "  stdin: { isTTY: true },",
      "  stdout,",
      "  stderr: () => {},",
      "  detectTerminalBackground: async () => null,",
      "  resolveLaunchFolders: async () => {",
      '    events.push("folders");',
      "    await foldersGate;",
      '    throw new Error("probe-done");',
      "  },",
      "});",
      "if (process.exitCode !== 1) throw new Error(`unexpected exitCode ${process.exitCode}`);",
      "process.exitCode = 0;",
      "process.stdout.write(JSON.stringify(events));",
    ].join("\n");
    const run = await runNodeProbe(["--import", TSX_LOADER, "--input-type=module", "-e", script]);
    expect(run.code, `stderr:\n${run.stderr}`).toBe(0);
    expect(run.signal, `stderr:\n${run.stderr}`).toBeNull();
    expect(JSON.parse(run.stdout)).toEqual(["folders", "sdk"]);
  });

  it.runIf(isPosix).each([
    { name: "true", present: true },
    { name: "false", present: false },
    { name: "sgy-no-such-command-xyz", present: false },
  ])("hasCommand($name) is $present", ({ name, present }) => {
    expect(hasCommand(name, [])).toBe(present);
  });

  it.runIf(process.env.SGY_REQUIRE_PTY === "1")("the POSIX PTY prerequisites are present", () => {
    expect(isPosix && hasCommand("python3")).toBe(true);
  });

  it("xterm-terminal loads under plain Node ESM and tracks UTF-8 chunks, DEC 2026 frames, modes, resize and cell regions", async () => {
    const adapterUrl = pathToFileURL(path.resolve(__dirname, "../../scripts/lib/xterm-terminal.ts")).href;
    const smokeOut = execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { createXtermTerminal } from ${JSON.stringify(adapterUrl)};
const t = createXtermTerminal({ cols: 24, rows: 4 });
await t.write(Buffer.from("\\x1b[?2026hplain node café\\x1b[?2026l", "utf8"));
const s = t.snapshot();
console.log(JSON.stringify({ cols: s.cols, rows: s.rows, line0: s.lines[0], syncFrames: s.syncFrames }));
t.dispose();`,
      ],
      { encoding: "utf8" },
    ).trim();
    expect(JSON.parse(smokeOut)).toEqual({
      cols: 24,
      rows: 4,
      line0: "plain node café",
      syncFrames: 1,
    });

    const term = createXtermTerminal({ cols: 20, rows: 4 });
    try {
      const splitUtf8 = Buffer.from("header\r\ncafé─🚀\r\n0123456789abcdefghij", "utf8");
      const p1 = term.write(splitUtf8.subarray(0, 11));
      const p2 = term.write(splitUtf8.subarray(11, 16));
      const p3 = term.write(splitUtf8.subarray(16));
      await Promise.all([p1, p2, p3]);
      expect(term.readRegion({ top: 1, left: 0, height: 2, width: 10 })).toEqual(["café─🚀", "0123456789"]);

      await term.write(
        `${BEGIN_SYNC_OUTPUT}\u001b[?1049h\u001b[1;1H\u001b[?25l${DISABLE_AUTOWRAP}${ENABLE_SGR_MOUSE}\u001b[?2004halt-body`,
      );
      const mid = term.snapshot();
      expect(mid.bufferType).toBe("alternate");
      expect(mid.cursor.visible).toBe(false);
      expect(mid.modes).toEqual({
        wraparound: false,
        mouseTracking: "drag",
        sgrMouse: true,
        bracketedPaste: true,
        synchronizedOutput: true,
      });
      expect(mid.syncFrames).toBe(0);
      expect(mid.lines[0]).toBe("alt-body");

      await term.write(`${END_SYNC_OUTPUT}\u001b[?2004l${DISABLE_SGR_MOUSE}${ENABLE_AUTOWRAP}\u001b[?25h\u001b[?1049l`);
      await term.resize(30, 6);
      const after = term.snapshot();
      expect(after.cols).toBe(30);
      expect(after.rows).toBe(6);
      expect(after.bufferType).toBe("normal");
      expect(after.cursor.visible).toBe(true);
      expect(after.modes).toEqual({
        wraparound: true,
        mouseTracking: "none",
        sgrMouse: false,
        bracketedPaste: false,
        synchronizedOutput: false,
      });
      expect(after.syncFrames).toBe(1);

      const broken = checkTerminalRestoration(mid, { echo: false, icanon: false, isig: false });
      expect(broken.ok).toBe(false);
      expect(broken.failures).toEqual(
        expect.arrayContaining([
          expect.stringContaining("alternate"),
          expect.stringContaining("cursor"),
          expect.stringContaining("autowrap"),
          expect.stringContaining("mouse tracking"),
          expect.stringContaining("SGR mouse"),
          expect.stringContaining("synchronized output"),
          expect.stringContaining("ECHO"),
          expect.stringContaining("ICANON"),
          expect.stringContaining("ISIG"),
        ]),
      );
      expect(checkTerminalRestoration(after, { echo: true, icanon: true, isig: true })).toEqual({
        ok: true,
        failures: [],
      });
    } finally {
      term.dispose();
    }

    const transient = createXtermTerminal({ cols: 20, rows: 4 });
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const inFlight = transient.write("in-flight-during-dispose");
      await Promise.resolve();
      transient.dispose();
      await expect(inFlight).resolves.toBeUndefined();
      expect(consoleErr).not.toHaveBeenCalled();
    } finally {
      consoleErr.mockRestore();
      transient.dispose();
    }
  });

  it("resolveProjectCliTarget resolves source and dist entries strictly inside the repository", () => {
    const source = resolveProjectCliTarget("source");
    expect(source.entry).toBe(CLI_ENTRY);
    expect(source.nodeArgs).toEqual(["--import", TSX_LOADER]);

    const fakeRepo = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-target-")));
    expect(() => resolveProjectCliTarget("dist", fakeRepo)).toThrow(/npm run build/);

    fs.mkdirSync(path.join(fakeRepo, "dist"), { recursive: true });
    const distFile = path.join(fakeRepo, "dist", "cli.js");
    fs.writeFileSync(distFile, "");
    expect(resolveProjectCliTarget("dist", fakeRepo)).toEqual({
      entry: distFile,
      nodeArgs: [],
    });
  });

  describe.runIf(isPosix && hasCommand("python3"))("POSIX PTY terminal contract", { concurrent: true }, () => {
    it.each([
      ["save", "\r"],
      ["skip", "\u001b"],
    ])("opens setup once across a real %s and relaunch", { timeout: 25_000 }, async (_, key) => {
      const { stateHome, env } = makeEnv();
      const file = path.join(stateHome, "supergravity", "config.json");
      fs.unlinkSync(file);
      const first = spawnCliSession([], env, { cols: 80, rows: 24 });
      try {
        const setupSnap = await first.waitForText("Esc skip", { timeoutMs: 10_000 });
        expect(setupSnap.cols).toBe(80);
        expect(setupSnap.rows).toBe(24);
        expect(setupSnap.text).toContain("Welcome to Supergravity");
        expect(setupSnap.text).toContain("Theme");
        for (const line of setupSnap.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);
        await first.waitForRawMode();

        const finishMark = await first.sendKeys(key);
        await first.waitForText(PROMPT_PLACEHOLDER_RE, { afterMark: finishMark, timeoutMs: 10_000 });
        expect(JSON.parse(fs.readFileSync(file, "utf8")).setupCompleted).toBe(true);

        const helpMark = await first.sendKeys("/help\r");
        const helpSnap = await first.waitForText("Search:", { afterMark: helpMark, timeoutMs: 10_000 });
        expect(helpSnap.text).toContain("Help");
        for (const line of helpSnap.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);

        const closeMark = await first.sendKeys("\u001b");
        const closedSnap = await first.waitForIdle({
          afterMark: closeMark,
          until: (s) => PROMPT_PLACEHOLDER_RE.test(s.text) && !s.text.includes("Search:"),
          timeoutMs: 10_000,
        });
        expect(closedSnap.text).not.toContain("Search:");

        await first.signal("SIGTERM");
        await first.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
      } finally {
        first.dispose();
      }

      const next = spawnCliSession([], env, { cols: 80, rows: 24 });
      try {
        const nextSnap = await waitForCliPrompt(next);
        expect(nextSnap.text).not.toContain("Esc skip");
        await next.signal("SIGTERM");
        await next.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
      } finally {
        next.dispose();
      }
    });

    it("the raw-mode gate opens only once the terminal leaves canonical mode", { timeout: 15_000 }, async () => {
      const { tmp, env } = makeEnv();
      const child = path.join(tmp, "raw-child.mjs");
      fs.writeFileSync(
        child,
        [
          'process.stdout.write("cooked\\n");',
          'process.stdin.once("data", () => { process.stdin.setRawMode(true); });',
        ].join("\n"),
      );
      const proc = spawnCliTty([], env, [], child);
      await vi.waitFor(() => expect(proc.getStdout()).toContain("cooked"), { timeout: 10_000 });
      const opened = proc.waitForRawMode();
      expect(await proc.ping()).toBe("pong");
      proc.child.stdin?.write(`send ${Buffer.from("x\n").toString("hex")}\n`);
      await opened;
      proc.dispose();
    });

    it.each([
      {
        row: "launched in a git subfolder",
        setup: (tmp: string) => {
          const pkg = path.join(tmp, "repo", "pkg");
          fs.mkdirSync(pkg, { recursive: true });
          execFileSync("git", ["init", "-q", path.join(tmp, "repo")], { env: gitEnvFor(tmp), stdio: "ignore" });
          return { argv: [], cwd: pkg, expected: pkg };
        },
      },
      {
        row: "launched in a folder outside any repository",
        setup: (tmp: string) => {
          const plain = path.join(tmp, "plain");
          fs.mkdirSync(plain);
          return { argv: [], cwd: plain, expected: plain };
        },
      },
      {
        row: "--cwd from another folder",
        setup: (tmp: string) => {
          const pkg = path.join(tmp, "repo", "pkg");
          fs.mkdirSync(pkg, { recursive: true });
          execFileSync("git", ["init", "-q", path.join(tmp, "repo")], { env: gitEnvFor(tmp), stdio: "ignore" });
          return { argv: ["--cwd", pkg], cwd: tmp, expected: pkg };
        },
      },
      {
        row: "a relative --cwd",
        setup: (tmp: string) => {
          fs.mkdirSync(path.join(tmp, "repo", "pkg"), { recursive: true });
          execFileSync("git", ["init", "-q", path.join(tmp, "repo")], { env: gitEnvFor(tmp), stdio: "ignore" });
          return { argv: ["--cwd", "pkg"], cwd: path.join(tmp, "repo"), expected: path.join(tmp, "repo", "pkg") };
        },
      },
      {
        row: "a --cwd with a space in the folder name",
        setup: (tmp: string) => {
          const dir = path.join(tmp, "my project");
          fs.mkdirSync(dir);
          return { argv: ["--cwd", dir], cwd: tmp, expected: dir };
        },
      },
      ...(isPosix
        ? [
            {
              row: "a --cwd through a link in repo A to a folder in repo B",
              setup: (tmp: string) => {
                for (const name of ["A", "B"]) {
                  fs.mkdirSync(path.join(tmp, name), { recursive: true });
                  execFileSync("git", ["init", "-q", path.join(tmp, name)], { env: gitEnvFor(tmp), stdio: "ignore" });
                }
                fs.mkdirSync(path.join(tmp, "B", "pkg"));
                fs.symlinkSync(path.join(tmp, "B", "pkg"), path.join(tmp, "A", "linkpkg"), "dir");
                return {
                  argv: ["--cwd", path.join(tmp, "A", "linkpkg")],
                  cwd: tmp,
                  expected: path.join(tmp, "B", "pkg"),
                };
              },
            },
          ]
        : []),
    ])("session/new uses the launch folder: $row", { timeout: 20_000 }, async ({ setup }) => {
      const { tmp: rawTmp, env, recordFile } = makeEnv();
      const tmp = fs.realpathSync(rawTmp);
      const { argv, cwd, expected } = setup(tmp);
      let lastStep = "spawnCliTty";
      const proc = spawnCliTty(
        argv,
        { ...gitEnvFor(tmp, env), FAKE_AGY_RECORD_FILE: recordFile },
        [],
        getBuiltCliEntry(),
        cwd,
      );
      const records = () =>
        (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "")
          .split("\n")
          .filter(Boolean)
          .map(
            (line) => JSON.parse(line) as { event: string; method?: string; params?: { cwd?: string }; cwd?: string },
          );
      try {
        await vi.waitFor(
          () => expect(records().find((r) => r.method === "session/new")?.params?.cwd).toBe(fs.realpathSync(expected)),
          { timeout: 10_000 },
        );
        lastStep = "session/new";
        expect(records().find((r) => r.event === "spawn")?.cwd).toBe(fs.realpathSync(cwd));
        lastStep = "spawn-cwd";
        const typeKeys = (bytes: string) => proc.child.stdin?.write(`send ${Buffer.from(bytes).toString("hex")}\n`);
        await waitForPrompt(proc);
        lastStep = "waitForPrompt(initial)";
        typeKeys("zqx");
        await waitForPrompt(proc, "zqx");
        lastStep = "waitForPrompt(zqx)";
        typeKeys("\u0003");
        typeKeys("\u0003");
        await vi.waitFor(() => expect(proc.getStdout()).toMatch(/Press Ctrl\+C again/), { timeout: 5000 });
        lastStep = "ctrl-c-hint";
        typeKeys("\u0003");
        expect((await proc.exited).code).toBe(EXIT_CODE_SIGINT);
        lastStep = "exit";
      } catch (error) {
        const recorded = records();
        const rpcCount = recorded.filter((r) => r.event === "rpc").length;
        const stdoutTail = stripTerminalControls(proc.getStdout(), { keepLayout: true }).slice(-1024);
        const stderrTail = stripTerminalControls(proc.getStderr(), { keepLayout: true }).slice(-1024);
        throw new Error(
          `${errorMessage(error)}\n[launch-folder diagnostic] lastStep=${lastStep} rpcCount=${rpcCount}\nstdoutTail=${JSON.stringify(stdoutTail)}\nstderrTail=${JSON.stringify(stderrTail)}`,
          { cause: error },
        );
      }
    });

    it.each([
      { nodeEnv: undefined, build: "production" },
      { nodeEnv: "", build: "development" },
      { nodeEnv: "development", build: "development" },
      { nodeEnv: "production", build: "production" },
    ])(
      "NODE_ENV=$nodeEnv runs React's $build build and reaches agy, its probes and git unchanged",
      { timeout: 20_000 },
      async ({ nodeEnv, build }) => {
        const { binDir, recordFile, env } = makeEnv({ SGY_TEST_SENTINEL: "kept" });
        fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "git"));
        if (nodeEnv === undefined) delete env.NODE_ENV;
        else env.NODE_ENV = nodeEnv;
        const proc = spawnCliTty(
          [],
          { ...env, FAKE_AGY_RECORD_FILE: recordFile },
          ["--import", IMPORT_TRACE],
          REACT_BUILD_ENTRY,
        );
        const typeKeys = (bytes: string) => proc.child.stdin?.write(`send ${Buffer.from(bytes).toString("hex")}\n`);
        const records = () =>
          (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; env?: Record<string, unknown> });
        await waitForPrompt(proc);
        await vi.waitFor(
          () => {
            expect(records().map((r) => r.event)).toEqual(expect.arrayContaining(["usage", "spawn", "rpc"]));
          },
          { timeout: 10_000 },
        );
        expect(records().filter((r) => r.event === "help")).toHaveLength(0);
        typeKeys("@");
        await vi.waitFor(() => expect(records().map((r) => r.event)).toContain("git"), {
          timeout: 5000,
        });
        proc.child.kill("SIGTERM");
        expect((await proc.exited).code).toBe(EXIT_CODE_SIGTERM);

        const policy = { AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" };
        const user = { NODE_ENV: nodeEnv ?? null, SGY_TEST_SENTINEL: "kept" };
        for (const event of ["usage", "spawn"]) {
          expect(records().find((r) => r.event === event)?.env).toEqual({ ...user, ...policy });
        }
        expect(records().find((r) => r.event === "git")?.env).toMatchObject(user);

        const line = proc
          .getStderr()
          .split("\n")
          .find((l) => l.startsWith("REACT_BUILD "));
        expect(JSON.parse(line?.slice("REACT_BUILD ".length) ?? "null")).toEqual({
          react: build,
          "react/jsx-runtime": build,
          "react-reconciler": build,
          "react-reconciler/constants": build,
          scheduler: build,
        });
        const out = proc.getStdout();
        const tail = out.slice(out.lastIndexOf(ENABLE_SGR_MOUSE));
        for (const restore of [DISABLE_SGR_MOUSE, ENABLE_AUTOWRAP, "\u001b[?1049l", "\u001b[?25h"]) {
          expect(tail).toContain(restore);
        }
      },
    );

    it("the import trace sees Ink, React and the ACP SDK on a normal start", async () => {
      const { env } = makeEnv();
      const run = spawnCliTty([], { ...env, FAKE_AGY_INIT_VERSION: "1.4.0" }, ["--import", IMPORT_TRACE], CLI_ENTRY);
      expect((await run.exited).code).toBe(1);
      for (const module of ["ink", "react", "@agentclientprotocol/sdk"]) {
        expect(run.getStderr()).toContain(`IMPORT_TRACE ${module}`);
      }
    });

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
          chrome: "standard",
          theme: "auto",
          colorblind: false,
          showHints: true,
          sharedCheckoutWarning: true,
          fileCheckpoints: false,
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
          expect(proc.getStdout()).toContain(ENABLE_SGR_MOUSE);
        },
        { timeout: 8000 },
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
      expect(records.some((r) => r.method === "session/set_config_option" && r.params?.value === "high")).toBe(true);

      const logPath = proc.getStderr().match(/Supergravity debug log: (.+)/)?.[1];
      expect(logPath).toBeTruthy();
      expect(fs.readFileSync(logPath!, "utf8")).toContain("state_migration_warning");
      expect(fs.existsSync(path.join(stateHome, "anti-friction"))).toBe(true);
      expect(fs.existsSync(path.join(stateHome, "supergravity"))).toBe(true);

      expect(proc.getStdout()).toContain(ENABLE_SGR_MOUSE);
      expect(proc.getStdout()).toContain(DISABLE_SGR_MOUSE);
      expect(proc.getStdout()).toContain(ENABLE_AUTOWRAP);
    });

    it("turns on the alternate screen and mouse, and a double Ctrl+C typed in the PTY exits 130 restoring both", {
      timeout: 15_000,
    }, async () => {
      const { recordFile, env } = makeEnv();
      const session = spawnCliSession([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      try {
        await waitForCliPrompt(session);
        await vi.waitFor(
          () => expect(fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "").toContain("session/new"),
          { timeout: 8000 },
        );
        const readySnap = await session.waitForIdle({
          allowStale: true,
          until: (s) => s.bufferType === "alternate" && s.modes.sgrMouse,
          timeoutMs: 8000,
        });
        expect(readySnap.bufferType).toBe("alternate");
        expect(readySnap.modes.sgrMouse).toBe(true);
        expect(session.terminal.sawAltScreen).toBe(true);
        expect(session.terminal.sawMouse).toBe(true);

        const draftMark = await session.sendKeys("zqx");
        await session.waitForText("zqx", {
          afterMark: draftMark,
          region: { top: 20, left: 0, height: 3, width: 80 },
          timeoutMs: 10_000,
        });
        const clearMark = await session.sendKeys("\u0003");
        await session.waitForText(PROMPT_PLACEHOLDER_RE, { afterMark: clearMark, timeoutMs: 5000 });
        const armMark = await session.sendKeys("\u0003");
        await session.waitForText("Press Ctrl+C again", { afterMark: armMark, timeoutMs: 5000 });
        await session.sendKeys("\u0003");
        const report = await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGINT,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
        expect(report.attrs).toEqual({ echo: true, icanon: true, isig: true });
      } finally {
        session.dispose();
      }
    });

    it("a --debug run prints its log path again on the primary screen after a double Ctrl+C", {
      timeout: 15_000,
    }, async () => {
      const { env } = makeEnv();
      const proc = spawnCliTty(["--debug"], env);
      const typeKeys = (bytes: string) => proc.child.stdin?.write(`send ${Buffer.from(bytes).toString("hex")}\n`);
      await waitForPrompt(proc);
      typeKeys("\u0003");
      typeKeys("\u0003");
      expect((await proc.exited).code).toBe(EXIT_CODE_SIGINT);
      const lines = proc.getStderr().match(/Supergravity debug log: \S+debug-\S+\.jsonl/g) ?? [];
      expect(lines).toHaveLength(2);
      expect(proc.getStdout()).toContain("\u001b[?1049l");
    });

    it.each([
      { label: "SIGINT (interrupt)", signal: "SIGINT" as const, code: EXIT_CODE_SIGINT },
      { label: "SIGTERM (terminate)", signal: "SIGTERM" as const, code: EXIT_CODE_SIGTERM },
      { label: "SIGHUP (terminal closed)", signal: "SIGHUP" as const, code: EXIT_CODE_SIGHUP },
    ])("$label exits $code, restores the terminal and stops agy", { timeout: 15_000 }, async ({ signal, code }) => {
      const { recordFile, env } = makeEnv();
      const session = spawnCliSession([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      try {
        await waitForCliPrompt(session);
        const spawned = fs
          .readFileSync(recordFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { event: string; pid?: number })
          .filter((r) => r.event === "spawn" && typeof r.pid === "number")
          .map((r) => r.pid!);
        expect(spawned.length).toBeGreaterThan(0);

        await session.signal(signal);
        const report = await session.assertCleanExit({
          expectedCode: code,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
          checkPids: spawned,
        });
        expect(report.attrs).toEqual({ echo: true, icanon: true, isig: true });
        expect(session.relay.getStderr()).not.toMatch(/sgy: crashed/);
      } finally {
        session.dispose();
      }
    });

    it("TERM=dumb skips alternate screen and mouse through editor return and job suspension", {
      timeout: 30_000,
    }, async () => {
      const { tmp, env } = makeEnv({ TERM: "dumb" });
      const editor = path.join(tmp, "edit.mjs");
      fs.writeFileSync(editor, 'import fs from "node:fs"; fs.writeFileSync(process.argv.at(-1), "edited draft");');
      const session = spawnCliSession(
        [],
        { ...env, VISUAL: `"${process.execPath}" "${editor}"` },
        { jobControl: true },
      );
      try {
        await waitForCliPrompt(session);
        const editMark = await session.sendKeys("\u0007");
        await session.waitForText("edited draft", { afterMark: editMark, timeoutMs: 10_000 });
        await session.waitForRawMode();

        const reports = session.relay.controlCount();
        await session.sendKeys("\u001a");
        await session.relay.report("stopped", reports);
        const stoppedSnap = await session.snapshot();
        const stoppedAttrs = await session.readAttrs();
        expect(checkTerminalRestoration(stoppedSnap, stoppedAttrs, { requireAttrs: true })).toEqual({
          ok: true,
          failures: [],
        });

        const fgMark = { outputBytes: session.outputBytes, syncFrames: stoppedSnap.syncFrames };
        session.fg();
        await session.waitForText("edited draft", { afterMark: fgMark, timeoutMs: 8000 });
        await session.waitForRawMode();

        await session.signal("SIGTERM");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: false,
          expectMouse: false,
          requireAttrs: true,
        });
        expect(session.relay.getStdout()).not.toMatch(/\x1b\[\?(1049|1000|1002|1006)h/);
      } finally {
        session.dispose();
      }
    });

    it("Ctrl+Z under job control stops the whole job (agy too) with the terminal restored; bg changes no terminal mode; fg brings the same screen and draft back at the new size", {
      timeout: 30_000,
    }, async () => {
      const { recordFile, env } = makeEnv();
      const session = spawnCliSession([], { ...env, FAKE_AGY_RECORD_FILE: recordFile }, { jobControl: true });
      try {
        await waitForCliPrompt(session);
        const draftMark = await session.sendKeys("kept draft");
        await session.waitForText("kept draft", { afterMark: draftMark, timeoutMs: 10_000 });
        const agyPid = (
          JSON.parse(
            fs
              .readFileSync(recordFile, "utf8")
              .split("\n")
              .find((l) => l.includes('"spawn"'))!,
          ) as { pid: number }
        ).pid;

        const reports = session.relay.controlCount();
        await session.sendKeys("\u001a");
        await session.relay.report("stopped", reports);
        const stoppedSnap = await session.snapshot();
        const stoppedAttrs = await session.readAttrs();
        expect(checkTerminalRestoration(stoppedSnap, stoppedAttrs, { requireAttrs: true })).toEqual({
          ok: true,
          failures: [],
        });
        expect(stoppedSnap.text).toMatch(/suspended.*fg/);
        expect(execFileSync("ps", ["-o", "stat=", "-p", String(agyPid)], { encoding: "utf8" })).toMatch(/^\s*T/);

        await session.resize(100, 30);
        const bgReports = session.relay.controlCount();
        session.bg();
        await session.relay.report("stopped", bgReports);
        const bgSnap = await session.snapshot();
        expect(bgSnap.bufferType).toBe("normal");
        expect(bgSnap.modes.mouseTracking).toBe("none");
        expect(bgSnap.modes.sgrMouse).toBe(false);
        expect(bgSnap.modes.wraparound).toBe(true);

        const resumeMark = { outputBytes: session.outputBytes, syncFrames: bgSnap.syncFrames };
        const fgReports = session.relay.controlCount();
        session.fg();
        await session.relay.report("continued", fgReports);
        const resumedSnap = await session.waitForIdle({
          afterMark: resumeMark,
          until: (s) =>
            s.cols === 100 &&
            s.rows === 30 &&
            s.bufferType === "alternate" &&
            s.modes.sgrMouse &&
            !s.modes.wraparound &&
            s.text.includes("kept draft") &&
            /─{90}/.test(s.text),
          timeoutMs: 8000,
        });
        expect(resumedSnap.text).not.toMatch(/job control/);

        await session.waitForRawMode();
        const clearMark = await session.sendKeys("\u0003");
        await session.waitForText(PROMPT_PLACEHOLDER_RE, { afterMark: clearMark, timeoutMs: 5000 });
        const armMark = await session.sendKeys("\u0003");
        await session.waitForText("Press Ctrl+C again", { afterMark: armMark, timeoutMs: 5000 });
        await session.sendKeys("\u0003");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGINT,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
          checkPids: [agyPid],
        });
      } finally {
        session.dispose();
      }
    });

    it("Ctrl+G hands a cooked terminal with signal keys off to the editor, which gets every key; agy survives a typed Ctrl+C and the edit comes back", {
      timeout: 30_000,
    }, async () => {
      const { tmp, recordFile, env } = makeEnv();
      const editor = path.join(tmp, "fake-editor.mjs");
      const report = path.join(tmp, "editor-report.json");
      fs.writeFileSync(
        editor,
        `import fs from "node:fs";
import { execFileSync } from "node:child_process";
const report = ${JSON.stringify(report)};
const file = process.argv.at(-1);
const stty = execFileSync("stty", ["-a"], { stdio: ["inherit", "pipe", "pipe"], encoding: "utf8" });
process.stdout.write("EDITOR READY\\n");
let input = "";
process.stdin.on("data", (d) => {
  input += d;
  if (!input.includes("\\n")) return;
  const line = input.slice(0, input.indexOf("\\n"));
  fs.writeFileSync(report, JSON.stringify({ stty, draft: fs.readFileSync(file, "utf8"), line }));
  fs.writeFileSync(file, "edited " + line.replace("\\u0003", "^C"));
  process.exit(0);
});
`,
      );
      const session = spawnCliSession(
        [],
        {
          ...env,
          FAKE_AGY_RECORD_FILE: recordFile,
          FAKE_AGY_HOLD_PROMPT: "1",
          VISUAL: `"${process.execPath}" "${editor}"`,
        },
        { jobControl: true, cols: 80, rows: 24 },
      );
      try {
        session.setStep("wait-initial-prompt");
        await waitForCliPrompt(session);

        session.setStep("submit-held-prompt");
        await session.sendKeys("hold\r");
        await vi.waitFor(() => expect(fs.readFileSync(recordFile, "utf8")).toContain('"session/prompt"'), {
          timeout: 8000,
        });

        session.setStep("type-draft");
        const draftMark = await session.sendKeys("my draft");
        await session.waitForText("my draft", { afterMark: draftMark, timeoutMs: 8000 });
        const agyPid = (
          JSON.parse(
            fs
              .readFileSync(recordFile, "utf8")
              .split("\n")
              .find((l) => l.includes('"spawn"'))!,
          ) as { pid: number }
        ).pid;

        session.setStep("open-editor");
        const editorMark = await session.sendKeys("\u0007");
        session.setStep("wait-editor-ready");
        await session.waitForText("EDITOR READY", { afterMark: editorMark, timeoutMs: 10_000 });

        session.setStep("resize-in-editor");
        await session.resize(100, 30);

        session.setStep("send-ctrl-c-in-editor");
        await session.sendKeys("\u0003");

        session.setStep("release-held-agy");
        process.kill(agyPid, "SIGUSR2");
        await vi.waitFor(() => expect(fs.readFileSync(recordFile, "utf8")).toContain(`"finished","pid":${agyPid}`), {
          timeout: 8000,
        });

        session.setStep("finish-editor");
        const finishMark = await session.sendKeys("hello\r");

        session.setStep("wait-resized-draft-return");
        const returnedSnap = await session.waitForIdle({
          afterMark: finishMark,
          until: (s) =>
            s.cols === 100 &&
            s.rows === 30 &&
            s.bufferType === "alternate" &&
            s.text.includes("edited ^Chello") &&
            s.text.includes("held response") &&
            /─{90}/.test(s.text),
          timeoutMs: 10_000,
        });
        expect(returnedSnap.cols).toBe(100);
        expect(returnedSnap.rows).toBe(30);

        const seen = JSON.parse(fs.readFileSync(report, "utf8")) as { stty: string; draft: string; line: string };
        expect(seen.draft).toBe("my draft");
        expect(seen.line).toBe("\u0003hello");
        expect(seen.stty).toMatch(/(^|\s)-isig(\s|$)/);
        expect(seen.stty).toMatch(/(^|\s)icanon(\s|$)/);
        expect(() => process.kill(agyPid, 0)).not.toThrow();

        session.setStep("wait-raw-mode-restored");
        await session.waitForRawMode();

        session.setStep("clear-draft-ctrl-c");
        const clearMark = await session.sendKeys("\u0003");
        await session.waitForIdle({
          afterMark: clearMark,
          until: (s) => !s.text.includes("edited ^Chello"),
          timeoutMs: 5000,
        });

        session.setStep("arm-exit-ctrl-c");
        const armMark = await session.sendKeys("\u0003");
        await session.waitForText("Press Ctrl+C again", { afterMark: armMark, timeoutMs: 5000 });

        session.setStep("confirm-exit-ctrl-c");
        await session.sendKeys("\u0003");

        session.setStep("assert-clean-exit");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGINT,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
          checkPids: [agyPid],
        });
        const rpcs = fs
          .readFileSync(recordFile, "utf8")
          .split("\n")
          .filter((l) => l.includes('"session/prompt"'));
        expect(rpcs).toHaveLength(1);
      } catch (error) {
        const msg = errorMessage(error);
        if (msg.includes("lastStep=")) throw error;
        throw new Error(await session.formatDiagnostics(`Ctrl+G trace failed: ${msg}`));
      } finally {
        session.dispose();
      }
    });

    it.each([
      ["SIGHUP", EXIT_CODE_SIGHUP],
      ["SIGTERM", EXIT_CODE_SIGTERM],
    ] as const)(
      "%s during Ctrl+G removes the private draft and stops the editor with --no-mouse",
      async (signal, code) => {
        const { tmp, env } = makeEnv();
        const editor = path.join(tmp, "hold-editor.mjs");
        const report = path.join(tmp, "editor.json");
        fs.writeFileSync(
          editor,
          `import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, file: process.argv.at(-1) }));
process.stdin.resume();`,
        );
        const proc = spawnCliTty(["--no-mouse"], { ...env, VISUAL: `"${process.execPath}" "${editor}"` });
        await waitForPrompt(proc);
        proc.child.stdin?.write("send 07\n");
        await vi.waitFor(() => expect(fs.existsSync(report)).toBe(true), { timeout: 5000 });
        const { pid, file } = JSON.parse(fs.readFileSync(report, "utf8")) as { pid: number; file: string };
        try {
          proc.child.kill(signal);
          await vi.waitFor(() => expect(fs.existsSync(path.dirname(file))).toBe(false), { timeout: 5000 });
          await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
          expect((await proc.exited).code).toBe(code);
          expect(proc.getStdout()).not.toContain(ENABLE_SGR_MOUSE);
          expect(proc.getStdout()).toContain("\u001b[?1049l");
        } finally {
          if (isAlive(pid)) process.kill(pid, "SIGKILL");
          fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
      },
    );

    it("Ctrl+Z without job control (an orphaned process group) says so and the app comes straight back", {
      timeout: 20_000,
    }, async () => {
      const { recordFile, env } = makeEnv();
      const proc = spawnCliTty([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
      const typeKeys = (bytes: string) => proc.child.stdin?.write(`send ${Buffer.from(bytes).toString("hex")}\n`);
      await waitForPrompt(proc);
      const mark = proc.getStdout().length;
      typeKeys("\u001a");
      await vi.waitFor(
        () => {
          const after = proc.getStdout().slice(mark);
          expect(stripVTControlCharacters(after)).toMatch(/job control/);
          expect(after).toContain("\u001b[?1049h");
        },
        { timeout: 8000 },
      );
      await proc.waitForRawMode();
      typeKeys("still usable");
      await waitForPrompt(proc, "still usable");
    });

    it("an unhandled rejection shows a banner and keeps the CLI running; SIGTERM then exits 143 restoring the terminal", {
      timeout: 20_000,
    }, async () => {
      const { tmp, recordFile, env } = makeEnv();
      const pidFile = path.join(tmp, "sgy.pid");
      const crashInject = `data:text/javascript,${encodeURIComponent(
        `import fs from "node:fs";
fs.writeFileSync(process.env.SGY_CRASH_PIDFILE, String(process.pid));
process.on("SIGUSR2", () => setImmediate(() => { void Promise.reject(new Error("injected-rejection")); }));`,
      )}`;
      const proc = spawnCliTty([], { ...env, FAKE_AGY_RECORD_FILE: recordFile, SGY_CRASH_PIDFILE: pidFile }, [
        "--import",
        crashInject,
      ]);
      const typeKeys = (bytes: string) => proc.child.stdin?.write(`send ${Buffer.from(bytes).toString("hex")}\n`);
      const records = () => (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "");
      await vi.waitFor(() => expect(records()).toContain("session/new"), { timeout: 8000 });
      await waitForPrompt(proc);
      const cliPid = Number(fs.readFileSync(pidFile, "utf8"));

      process.kill(cliPid, "SIGUSR2");
      await vi.waitFor(() => expect(stripVTControlCharacters(proc.getStdout())).toContain("injected-rejection"), {
        timeout: 8000,
      });
      typeKeys("still alive");
      await waitForPrompt(proc, "still alive");
      typeKeys("\r");
      await vi.waitFor(() => expect(records()).toContain("session/prompt"), { timeout: 8000 });

      process.kill(cliPid, "SIGTERM");
      expect((await proc.exited).code).toBe(EXIT_CODE_SIGTERM);
      expect(proc.getStderr()).not.toMatch(/sgy: crashed/);
      const tail = proc.getStdout().slice(proc.getStdout().lastIndexOf(ENABLE_SGR_MOUSE));
      for (const restore of [DISABLE_SGR_MOUSE, ENABLE_AUTOWRAP, "\u001b[?1049l", "\u001b[?25h"]) {
        expect(tail).toContain(restore);
      }
    });

    it.each([
      { probe: "help", forceExit: true },
      { probe: "usage", forceExit: false },
      { probe: "usage", forceExit: true },
    ])("stops a stubborn $probe probe on SIGINT (second signal: $forceExit)", async ({ probe, forceExit }) => {
      const { recordFile, env } = makeEnv();
      const proc = spawnCliTty([], {
        ...env,
        FAKE_AGY_RECORD_FILE: recordFile,
        FAKE_AGY_HOLD_PROBE: probe,
        ...(probe === "help" ? { FAKE_AGY_INIT_VERSION: "" } : {}),
      });
      const readProbe = (event: string) => {
        const records = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
        return records
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { event: string; probe?: string; pid: number })
          .find((entry) => entry.event === event && entry.probe === probe);
      };
      const { pid } = await vi.waitUntil(() => readProbe("spawn"), { timeout: 8000 });
      proc.child.kill("SIGINT");
      if (forceExit) {
        await vi.waitUntil(() => readProbe("sigterm_ignored"), { timeout: 5000 });
        proc.child.kill("SIGINT");
      }
      expect((await proc.exited).code).toBe(EXIT_CODE_SIGINT);
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 3000 });
    });

    it("supports --no-mouse and escalates SIGTERM to SIGKILL on a hung agy child during shutdown", {
      timeout: 15_000,
    }, async () => {
      const { recordFile, env } = makeEnv();
      const session = spawnCliSession(["--no-mouse"], {
        ...env,
        FAKE_AGY_RECORD_FILE: recordFile,
        FAKE_AGY_IGNORE_SIGTERM: "1",
      });
      try {
        await waitForCliPrompt(session);
        await vi.waitFor(
          () => {
            const text = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
            expect(text).toContain("session/new");
          },
          { timeout: 5000 },
        );
        const spawnRecord = fs
          .readFileSync(recordFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { event: string; pid?: number })
          .find((entry) => entry.event === "spawn");
        expect(spawnRecord?.pid).toBeTypeOf("number");

        await session.signal("SIGTERM");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: false,
          requireAttrs: true,
          checkPids: [spawnRecord!.pid!],
        });
        expect(session.relay.getStdout()).not.toContain(ENABLE_SGR_MOUSE);
        expect(fs.readFileSync(recordFile, "utf8")).toContain("sigterm_ignored");
      } finally {
        session.dispose();
      }
    });

    it("handles rapid PTY shrink/grow resizes with balanced synchronized frames and zero unsynchronized clears", {
      timeout: 15_000,
    }, async () => {
      const { recordFile, env } = makeEnv();
      const proc = spawnCliTty([], {
        ...env,
        FAKE_AGY_RECORD_FILE: recordFile,
      });
      await vi.waitFor(() => expect(proc.getStdout()).toContain("Supergravity"), {
        timeout: 8000,
      });
      await waitForQuietOutput(() => proc.getStdout().length);
      const beforeOffset = proc.getStdout().length;

      for (const [cols, rows] of [
        [100, 30],
        [92, 28],
        [84, 25],
        [76, 22],
        [96, 28],
      ] as const) {
        proc.child.stdin?.write(`resize ${cols} ${rows}\n`);
        await paceResizeStep();
      }
      await vi.waitFor(
        () => {
          const after = proc.getStdout().slice(beforeOffset);
          const begin = after.indexOf(BEGIN_SYNC_OUTPUT);
          expect(begin).toBeGreaterThanOrEqual(0);
          expect(after.indexOf(END_SYNC_OUTPUT, begin)).toBeGreaterThan(begin);
        },
        { timeout: 4000 },
      );
      await waitForQuietOutput(() => proc.getStdout().length);

      const resizeOutput = proc.getStdout().slice(beforeOffset);
      expect(resizeOutput.length).toBeGreaterThan(0);
      expect(resizeOutput).toContain(BEGIN_SYNC_OUTPUT);
      expect(resizeOutput).toContain(END_SYNC_OUTPUT);
      expect(resizeOutput).not.toContain("\u001b[2J");

      const outsideSync = resizeOutput.replace(/\u001b\[\?2026h[\s\S]*?\u001b\[\?2026l/g, "");
      expect(outsideSync).not.toContain(BEGIN_SYNC_OUTPUT);
      expect(outsideSync).not.toContain(END_SYNC_OUTPUT);
      expect(outsideSync).not.toMatch(/\u001b\[[0-2]?[JK]/);

      proc.child.kill("SIGTERM");
      const res = await proc.exited;
      expect(res.code).toBe(EXIT_CODE_SIGTERM);
    });

    it("PtySession waitForText rejects a stale pre-key frame and redacts timeout diagnostics", {
      timeout: 15_000,
    }, async () => {
      const { tmp, env } = makeEnv();
      const secret = "sgy-super-secret-value-9876543210";
      const script = path.join(tmp, "stale-frame.mjs");
      fs.writeFileSync(
        script,
        [
          "process.stdin.setRawMode(true);",
          `process.stdout.write("READY token=" + ${JSON.stringify(secret)} + " sk-abcdef1234567890\\r\\n");`,
          'process.stdin.on("data", (chunk) => {',
          '  const s = chunk.toString("utf8");',
          '  if (s.includes("g")) process.stdout.write("AFTER_KEY READY\\r\\n");',
          '  if (s.includes("q")) { process.stdin.setRawMode(false); process.exit(0); }',
          "});",
        ].join("\n"),
      );

      const session = createPtySession({
        command: process.execPath,
        args: [script],
        env,
        cols: 60,
        rows: 8,
        secrets: [secret],
      });
      trackCleanup(() => session.dispose(), session.relay.exited);
      try {
        const initial = await session.waitForText("READY", { timeoutMs: 5000 });
        expect(initial.lines[0]).toContain("READY");
        await session.waitForRawMode();

        const mark = await session.sendKeys("x");
        let staleErr: Error | undefined;
        try {
          await session.waitForText("READY", { afterMark: mark, timeoutMs: 250, intervalMs: 20 });
        } catch (error) {
          staleErr = error as Error;
        }
        expect(staleErr).toBeInstanceOf(Error);
        expect(staleErr!.message).toContain("size=60x8");
        expect(staleErr!.message).toContain("lastStep=");
        expect(staleErr!.message).not.toContain(secret);
        expect(staleErr!.message).not.toContain("sk-abcdef1234567890");
        expect(staleErr!.message).toContain("[redacted]");

        const nextMark = await session.sendKeys("g");
        const updated = await session.waitForText("READY", { afterMark: nextMark, timeoutMs: 5000 });
        expect(updated.text).toContain("AFTER_KEY READY");

        await session.sendKeys("q");
        const report = await session.assertCleanExit({ expectedCode: 0, requireAttrs: true });
        expect(report.attrs).toEqual({ echo: true, icanon: true, isig: true });
      } finally {
        session.dispose();
      }
    });

    it("PtySession waitForIdle handles DEC 2026 animations, mid-frame blocks, and TERM=dumb output", {
      timeout: 15_000,
    }, async () => {
      const { tmp, env } = makeEnv();
      const animated = path.join(tmp, "animated-sync.mjs");
      fs.writeFileSync(
        animated,
        [
          "process.stdin.setRawMode(true);",
          'process.stdout.write("\\x1b[?2026hMID_FRAME_ONLY");',
          "let tick = 0;",
          "let timer;",
          'process.stdin.on("data", (chunk) => {',
          '  const s = chunk.toString("utf8");',
          '  if (s.includes("c")) {',
          '    process.stdout.write("\\r\\nFRAME_CLOSED\\x1b[?2026l");',
          "    timer = setInterval(() => {",
          "      tick += 1;",
          "      process.stdout.write(`\\x1b[?2026h\\x1b[1;1HSPIN_${tick}\\r\\nTARGET_READY\\x1b[?2026l`);",
          "    }, 30);",
          "  }",
          '  if (s.includes("q")) { clearInterval(timer); process.stdin.setRawMode(false); process.exit(0); }',
          "});",
        ].join("\n"),
      );

      const syncSession = createPtySession({
        command: process.execPath,
        args: [animated],
        env,
        cols: 40,
        rows: 6,
      });
      trackCleanup(() => syncSession.dispose(), syncSession.relay.exited);
      try {
        await expect(syncSession.waitForIdle()).rejects.toThrow(/requires a scenario-specific/);
        await syncSession.waitForRawMode();
        await expect(
          syncSession.waitForIdle({ text: "MID_FRAME_ONLY", timeoutMs: 250, intervalMs: 20, allowStale: true }),
        ).rejects.toThrow(/sync=true/);

        const mark = await syncSession.sendKeys("c");
        const idle = await syncSession.waitForIdle({
          text: "TARGET_READY",
          afterMark: mark,
          quietMs: 500,
          timeoutMs: 5000,
        });
        expect(idle.modes.synchronizedOutput).toBe(false);
        expect(idle.syncFrames).toBeGreaterThan(mark.syncFrames);
        expect(idle.text).toContain("TARGET_READY");

        await syncSession.sendKeys("q");
        await syncSession.assertCleanExit({ expectedCode: 0, requireAttrs: true });
      } finally {
        syncSession.dispose();
      }

      const dumbScript = path.join(tmp, "dumb-output.mjs");
      fs.writeFileSync(
        dumbScript,
        [
          "process.stdin.setRawMode(true);",
          'process.stdout.write("DUMB_READY\\r\\n");',
          'process.stdin.on("data", (chunk) => {',
          '  if (chunk.toString("utf8").includes("q")) { process.stdin.setRawMode(false); process.exit(0); }',
          "});",
        ].join("\n"),
      );
      const dumbSession = createPtySession({
        command: process.execPath,
        args: [dumbScript],
        env: { ...env, TERM: "dumb" },
        cols: 40,
        rows: 6,
      });
      trackCleanup(() => dumbSession.dispose(), dumbSession.relay.exited);
      try {
        const snap = await dumbSession.waitForIdle({ text: "DUMB_READY", quietMs: 100, timeoutMs: 5000 });
        expect(snap.syncFrames).toBe(0);
        expect(snap.text).toContain("DUMB_READY");
        await dumbSession.waitForRawMode();
        await dumbSession.sendKeys("q");
        await dumbSession.assertCleanExit({
          expectedCode: 0,
          expectAltScreen: false,
          expectMouse: false,
          requireAttrs: true,
        });
      } finally {
        dumbSession.dispose();
      }
    });

    it("PtySession synchronizes resize across PTY and xterm and fails assertCleanExit on a broken restore", {
      timeout: 15_000,
    }, async () => {
      const { tmp, env } = makeEnv();
      const resizeAndLeak = path.join(tmp, "resize-leak.mjs");
      fs.writeFileSync(
        resizeAndLeak,
        [
          "process.stdin.setRawMode(true);",
          "const report = () => process.stdout.write(`SIZE=${process.stdout.columns}x${process.stdout.rows}\\r\\n`);",
          'process.stdout.write("\\x1b[?1049h\\x1b[?25l\\x1b[?7l\\x1b[?1000h\\x1b[?1002h\\x1b[?1006h");',
          "report();",
          'process.stdout.on("resize", report);',
          "process.stdin.resume();",
        ].join("\n"),
      );

      const session = createPtySession({
        command: process.execPath,
        args: [resizeAndLeak],
        env,
        cols: 54,
        rows: 14,
      });
      trackCleanup(() => session.dispose(), session.relay.exited);
      try {
        const startSnap = await session.waitForText("SIZE=54x14", { timeoutMs: 5000 });
        expect(startSnap.cols).toBe(54);
        expect(startSnap.rows).toBe(14);
        await session.waitForRawMode();
        expect(await session.readAttrs()).toEqual({ echo: false, icanon: false, isig: false });

        const resizeMark = await session.resize(72, 20);
        const resizedSnap = await session.waitForText("SIZE=72x20", { afterMark: resizeMark, timeoutMs: 5000 });
        expect(resizedSnap.cols).toBe(72);
        expect(resizedSnap.rows).toBe(20);

        await session.signal("SIGKILL");
        let failure: Error | undefined;
        try {
          await session.assertCleanExit({ expectedCode: 0, requireAttrs: true });
        } catch (error) {
          failure = error as Error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(failure!.message).toContain("expected exit code 0");
        expect(failure!.message).toContain("alternate screen");
        expect(failure!.message).toContain("cursor left hidden");
        expect(failure!.message).toContain("autowrap left disabled");
        expect(failure!.message).toContain("mouse tracking left enabled");
        expect(failure!.message).toContain("SGR mouse mode left enabled");
        expect(failure!.message).toContain("ECHO left disabled");
        expect(failure!.message).toContain("ICANON off");
        expect(failure!.message).toContain("ISIG off");
      } finally {
        session.dispose();
      }
    });

    it("Pilot MCP stdio reuses one persistent PTY across calls, isolates stdout strictly to JSON-RPC, survives malformed/oversized/stale frames, and tears down on EOF", {
      timeout: 30_000,
    }, async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const stderr = new PassThrough();
      const rawLines: string[] = [];
      const pendingById = new Map<string | number, (msg: Record<string, unknown>) => void>();
      const nullIdResponses: Array<Record<string, unknown>> = [];
      let outBuf = "";
      let rawStdout = "";

      output.setEncoding("utf8");
      output.on("data", (chunk: string) => {
        rawStdout += chunk;
        outBuf += chunk;
        let nl = outBuf.indexOf("\n");
        while (nl !== -1) {
          const line = outBuf.slice(0, nl).trim();
          outBuf = outBuf.slice(nl + 1);
          if (line.length > 0) {
            rawLines.push(line);
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const id = parsed.id as string | number | null | undefined;
            if (id !== undefined && id !== null && pendingById.has(id)) {
              const resolve = pendingById.get(id)!;
              pendingById.delete(id);
              resolve(parsed);
            } else {
              nullIdResponses.push(parsed);
            }
          }
          nl = outBuf.indexOf("\n");
        }
      });

      const server = startPilotMcpServer({ input, output, stderr, maxMessageBytes: 4096, signals: false });
      let nextId = 1;
      const rpc = (method: string, params?: unknown): Promise<Record<string, unknown>> => {
        const id = nextId++;
        return new Promise((resolve) => {
          pendingById.set(id, resolve);
          input.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`,
          );
        });
      };

      try {
        const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
        expect((init.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("supergravity-pilot");
        input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        expect((await rpc("ping")).result).toEqual({});

        const list = await rpc("tools/list");
        const toolNames = ((list.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
        expect(toolNames).toEqual(
          expect.arrayContaining([
            "launch",
            "send_keys",
            "resize",
            "wait_for_text",
            "wait_for_idle",
            "snapshot",
            "read_debug_log",
            "signal",
            "assert_clean_exit",
            "close_session",
          ]),
        );

        const parseToolResult = <T>(resp: Record<string, unknown>): T => {
          const content = (resp.result as { content: Array<{ text: string }> }).content;
          return JSON.parse(content[0]!.text) as T;
        };

        const launchResp = await rpc("tools/call", { name: "launch", arguments: { cols: 80, rows: 24 } });
        const launched = parseToolResult<{ sessionId: string; stateDir: string; cwd: string }>(launchResp);
        expect(launched.sessionId).toMatch(/^pty_/);
        expect(fs.existsSync(launched.stateDir)).toBe(true);

        await rpc("tools/call", {
          name: "wait_for_text",
          arguments: { sessionId: launched.sessionId, regex: "> +(?:\\/ *commands|\\? for help)", timeoutMs: 10_000 },
        });

        const sendResp = await rpc("tools/call", {
          name: "send_keys",
          arguments: { sessionId: launched.sessionId, text: "mcp-persistent-draft" },
        });
        const sendResult = parseToolResult<{ mark: { outputBytes: number; syncFrames: number } }>(sendResp);

        const waitResp = await rpc("tools/call", {
          name: "wait_for_text",
          arguments: {
            sessionId: launched.sessionId,
            text: "mcp-persistent-draft",
            afterMark: sendResult.mark,
            timeoutMs: 10_000,
          },
        });
        const snap = parseToolResult<{ text: string }>(waitResp);
        expect(snap.text).toContain("mcp-persistent-draft");

        input.write("{not-valid-json\n");
        input.write(`${"x".repeat(5000)}\n`);
        await vi.waitFor(() => expect(nullIdResponses.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
        expect((nullIdResponses[0]!.error as { code: number }).code).toBe(-32700);
        expect((nullIdResponses[1]!.error as { code: number; data?: { code?: string } }).code).toBe(-32600);
        expect((nullIdResponses[1]!.error as { data?: { code?: string } }).data?.code).toBe("FRAME_TOO_LARGE");

        const unknownMethod = await rpc("unknown/method");
        expect((unknownMethod.error as { code: number }).code).toBe(-32601);

        const unknownTool = await rpc("tools/call", { name: "exec_shell", arguments: {} });
        expect((unknownTool.error as { code: number }).code).toBe(-32602);

        const staleUnknown = await rpc("tools/call", { name: "snapshot", arguments: { sessionId: "pty_missing" } });
        expect((staleUnknown.error as { code: number; data?: { code?: string } }).code).toBe(-32000);
        expect((staleUnknown.error as { data?: { code?: string } }).data?.code).toBe("UNKNOWN_SESSION");

        await rpc("tools/call", { name: "signal", arguments: { sessionId: launched.sessionId, signal: "SIGTERM" } });
        const exitResp = await rpc("tools/call", {
          name: "assert_clean_exit",
          arguments: { sessionId: launched.sessionId, expectedCode: EXIT_CODE_SIGTERM, timeoutMs: 10_000 },
        });
        const exitReport = parseToolResult<{ code: number }>(exitResp);
        expect(exitReport.code).toBe(EXIT_CODE_SIGTERM);
        expect(fs.existsSync(launched.stateDir)).toBe(false);
        expect(fs.existsSync(launched.cwd)).toBe(false);

        const staleClosed = await rpc("tools/call", { name: "snapshot", arguments: { sessionId: launched.sessionId } });
        expect((staleClosed.error as { data?: { code?: string } }).data?.code).toBe("SESSION_CLOSED");

        const secondLaunch = parseToolResult<{ sessionId: string; stateDir: string; cwd: string }>(
          await rpc("tools/call", { name: "launch", arguments: { cols: 80, rows: 24 } }),
        );
        expect(fs.existsSync(secondLaunch.stateDir)).toBe(true);
        input.end();
        await server.closed;
        expect(fs.existsSync(secondLaunch.stateDir)).toBe(false);
        expect(fs.existsSync(secondLaunch.cwd)).toBe(false);

        expect(rawStdout).not.toContain("\u001b");
        expect(rawLines.length).toBeGreaterThan(5);
        for (const line of rawLines) {
          const frame = JSON.parse(line) as { jsonrpc?: string };
          expect(frame.jsonrpc).toBe("2.0");
        }
      } finally {
        await server.close();
      }
    });

    it("Pilot Unix-socket daemon shares one persistent PTY across separate connections with 0700/0600 permissions, hardening, and idle expiry", {
      timeout: 30_000,
    }, async () => {
      const daemon = await startPilotDaemon({ maxMessageBytes: 4096, idleTimeoutMs: 60_000, signals: false });
      try {
        expect(Buffer.byteLength(daemon.socketPath, "utf8")).toBeLessThan(100);
        expect(fs.statSync(daemon.socketDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(daemon.socketPath).mode & 0o777).toBe(0o600);

        const occupiedDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgyp-occ-")));
        fs.chmodSync(occupiedDir, 0o700);
        const occupiedPath = path.join(occupiedDir, "taken.sock");
        fs.writeFileSync(occupiedPath, "keep-me");
        await expect(startPilotDaemon({ socketPath: occupiedPath, signals: false })).rejects.toMatchObject({
          name: "PilotSocketError",
          code: "SOCKET_PATH_OCCUPIED",
        });
        expect(fs.readFileSync(occupiedPath, "utf8")).toBe("keep-me");

        const insecureDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgyp-pub-")));
        fs.chmodSync(insecureDir, 0o755);
        await expect(
          startPilotDaemon({ socketPath: path.join(insecureDir, "p.sock"), signals: false }),
        ).rejects.toMatchObject({
          name: "PilotSocketError",
          code: "INSECURE_SOCKET_DIR",
        });

        const launched = await callPilotSocket<{ sessionId: string; stateDir: string; cwd: string }>(
          daemon.socketPath,
          "launch",
          { cols: 80, rows: 24 },
        );
        await callPilotSocket(daemon.socketPath, "wait_for_text", {
          sessionId: launched.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });
        const typed = await callPilotSocket<{ mark: { outputBytes: number; syncFrames: number } }>(
          daemon.socketPath,
          "send_keys",
          { sessionId: launched.sessionId, text: "socket-persisted" },
        );

        const waited = await callPilotSocket<{ text: string }>(daemon.socketPath, "wait_for_text", {
          sessionId: launched.sessionId,
          text: "socket-persisted",
          afterMark: typed.mark,
          timeoutMs: 10_000,
        });
        expect(waited.text).toContain("socket-persisted");

        const resized = await callPilotSocket<{ cols: number; rows: number }>(daemon.socketPath, "resize", {
          sessionId: launched.sessionId,
          cols: 92,
          rows: 26,
        });
        expect(resized).toMatchObject({ cols: 92, rows: 26 });

        const snap = await callPilotSocket<{ cols: number; rows: number; text: string; attrs: unknown }>(
          daemon.socketPath,
          "snapshot",
          { sessionId: launched.sessionId },
        );
        expect(snap.cols).toBe(92);
        expect(snap.rows).toBe(26);
        expect(snap.text).toContain("socket-persisted");
        expect(snap.attrs).toEqual({ echo: false, icanon: false, isig: false });

        const rawResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const received: Array<Record<string, unknown>> = [];
          let buf = "";
          const sock = net.createConnection(daemon.socketPath);
          sock.setEncoding("utf8");
          sock.on("error", reject);
          sock.on("connect", () => {
            sock.write("not-json\n");
            sock.write(`${"a".repeat(5000)}\n`);
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" })}\n`);
          });
          sock.on("data", (chunk: string) => {
            buf += chunk;
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) received.push(JSON.parse(line) as Record<string, unknown>);
              if (received.length >= 3) {
                sock.destroy();
                resolve(received);
                return;
              }
              nl = buf.indexOf("\n");
            }
          });
        });
        expect((rawResponses[0]!.error as { code: number }).code).toBe(-32700);
        expect((rawResponses[1]!.error as { code: number }).code).toBe(-32600);
        expect(rawResponses[2]!.result).toEqual({ ok: true });

        await new Promise<void>((resolve) => {
          const sock = net.createConnection(daemon.socketPath);
          sock.on("connect", () => {
            sock.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "wait_for_text",
                params: { sessionId: launched.sessionId, text: "NEVER_APPEARS", timeoutMs: 500 },
              })}\n`,
            );
            sock.destroy();
            resolve();
          });
        });
        expect(await callPilotSocket(daemon.socketPath, "ping")).toEqual({ ok: true });

        const cliCallOut: string[] = [];
        const cliCallCode = await runPilotCli(["call", "--socket", daemon.socketPath, "--method", "ping"], {
          stdout: { write: (c) => (cliCallOut.push(String(c)), true) },
          stderr: { write: () => true },
          signals: false,
        });
        expect(cliCallCode).toBe(0);
        expect(JSON.parse(cliCallOut.join(""))).toEqual({ ok: true });

        await callPilotSocket(daemon.socketPath, "signal", { sessionId: launched.sessionId, signal: "SIGTERM" });
        const exited = await callPilotSocket<{ code: number }>(daemon.socketPath, "assert_clean_exit", {
          sessionId: launched.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          timeoutMs: 10_000,
        });
        expect(exited.code).toBe(EXIT_CODE_SIGTERM);
        expect(fs.existsSync(launched.stateDir)).toBe(false);

        const socketPath = daemon.socketPath;
        const socketDir = daemon.socketDir;
        await daemon.close();
        expect(fs.existsSync(socketPath)).toBe(false);
        expect(fs.existsSync(socketDir)).toBe(false);
      } finally {
        await daemon.close();
      }

      const shortDaemon = await startPilotDaemon({ idleTimeoutMs: 120, signals: false });
      const shortPath = shortDaemon.socketPath;
      const shortDir = shortDaemon.socketDir;
      await shortDaemon.closed;
      expect(fs.existsSync(shortPath)).toBe(false);
      expect(fs.existsSync(shortDir)).toBe(false);

      const shutdownDaemon = await startPilotDaemon({ idleTimeoutMs: 60_000, signals: false });
      const shutdownPath = shutdownDaemon.socketPath;
      const shutdownDir = shutdownDaemon.socketDir;
      try {
        expect(await callPilotSocket<{ ok: boolean }>(shutdownPath, "shutdown")).toEqual({ ok: true });
        await shutdownDaemon.closed;
        expect(fs.existsSync(shutdownPath)).toBe(false);
        expect(fs.existsSync(shutdownDir)).toBe(false);
      } finally {
        await shutdownDaemon.close();
      }
    });

    it("relay.dispose kills the owned child process group so no orphan CLI or grandchild survives", {
      timeout: 15_000,
    }, async () => {
      const { tmp } = makeEnv();
      const pidFile = path.join(tmp, "group-pids.json");
      const holder = path.join(tmp, "hold-group.mjs");
      fs.writeFileSync(
        holder,
        `import fs from "node:fs";
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }));
process.stdout.write("GROUP_READY\\n");
setInterval(() => {}, 10000);
`,
      );
      const relay = spawnPtyRelay({ command: process.execPath, args: [holder], cols: 80, rows: 24 });
      let pids: { childPid: number; grandchildPid: number } | undefined;
      try {
        await vi.waitFor(
          () => {
            expect(relay.getStdout()).toContain("GROUP_READY");
            expect(relay.getChildPid()).toBeTypeOf("number");
            expect(fs.existsSync(pidFile)).toBe(true);
          },
          { timeout: 10_000 },
        );
        pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { childPid: number; grandchildPid: number };
        expect(relay.getChildPid()).toBe(pids.childPid);
        expect(isAlive(pids.childPid)).toBe(true);
        expect(isAlive(pids.grandchildPid)).toBe(true);

        relay.dispose();
        await relay.exited;
        await vi.waitFor(
          () => {
            expect(isAlive(pids!.childPid)).toBe(false);
            expect(isAlive(pids!.grandchildPid)).toBe(false);
          },
          { timeout: 5_000 },
        );
      } finally {
        relay.dispose();
        if (pids) {
          for (const pid of [pids.childPid, pids.grandchildPid]) {
            if (isAlive(pid)) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
            }
          }
        }
      }
    });

    it("sgy-pilot mcp exits cleanly on SIGTERM even while stdin remains open", { timeout: 15_000 }, async () => {
      const pilotEntry = path.resolve(__dirname, "../../scripts/sgy-pilot.ts");
      const child = spawn(process.execPath, ["--import", TSX_LOADER, pilotEntry, "mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      trackChild(child);
      let stdout = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });

      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      await vi.waitFor(() => expect(stdout).toContain('"id":1'), { timeout: 10_000 });

      child.kill("SIGTERM");
      const result = await withControlDeadline(exited, 5_000, "sgy-pilot mcp hung on SIGTERM with open stdin");
      expect(result).toEqual({ code: 0, signal: null });
    });

    it("PilotDriver supports direct one-shot usage, per-PTY FIFO serialization, cross-session concurrency, and bounded redacted debug log reads without symlink traversal", {
      timeout: 30_000,
    }, async () => {
      const secret = "sgy-pilot-secret-token-1234567890";
      const driver = createPilotDriver({ secrets: [secret] });
      try {
        const [s1, s2] = await Promise.all([
          driver.launch({ cols: 80, rows: 24, debug: true }),
          driver.launch({ cols: 80, rows: 24 }),
        ]);

        expect(s1.stateDir).not.toBe(s2.stateDir);
        expect(s1.cwd).not.toBe(s2.cwd);
        expect(fs.statSync(s1.stateDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(s2.stateDir).mode & 0o777).toBe(0o700);

        await Promise.all([
          driver.waitForText({
            sessionId: s1.sessionId,
            regex: "> +(?:\\/ *commands|\\? for help)",
            timeoutMs: 10_000,
          }),
          driver.waitForText({
            sessionId: s2.sessionId,
            regex: "> +(?:\\/ *commands|\\? for help)",
            timeoutMs: 10_000,
          }),
        ]);

        const [m1, m2] = await Promise.all([
          driver.sendKeys({ sessionId: s1.sessionId, text: "first-" }),
          driver.sendKeys({ sessionId: s1.sessionId, text: "second" }),
        ]);
        expect(m2.outputBytes).toBeGreaterThanOrEqual(m1.outputBytes);
        const s1Snap = await driver.waitForText({
          sessionId: s1.sessionId,
          text: "first-second",
          afterMark: m1.mark,
          timeoutMs: 10_000,
        });
        expect(s1Snap.text).toContain("first-second");

        let s1Settled = false;
        const s1Blocked = driver
          .waitForText({ sessionId: s1.sessionId, text: "NEVER_WILL_MATCH", timeoutMs: 5_000 })
          .catch(() => "aborted")
          .finally(() => {
            s1Settled = true;
          });

        const s2Mark = await driver.sendKeys({ sessionId: s2.sessionId, text: "independent-s2" });
        const s2Snap = await driver.waitForText({
          sessionId: s2.sessionId,
          text: "independent-s2",
          afterMark: s2Mark.mark,
          timeoutMs: 10_000,
        });
        expect(s2Snap.text).toContain("independent-s2");
        expect(s1Settled).toBe(false);

        await driver.closeSession({ sessionId: s1.sessionId });
        expect(await s1Blocked).toBe("aborted");

        const dbg = await driver.launch({ cols: 80, rows: 24, debug: true });
        await driver.waitForText({
          sessionId: dbg.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });
        const logFiles = fs.readdirSync(dbg.stateDir).filter((f) => f.startsWith("debug-") && f.endsWith(".jsonl"));
        expect(logFiles.length).toBeGreaterThan(0);
        const targetLog = path.join(dbg.stateDir, logFiles[0]!);
        fs.appendFileSync(
          targetLog,
          `\n{"msg":"\u001b[31mleak ${secret} Bearer abcdef1234567890 Bearer split\u001b[0msecret9876543210\u001b[0m"}\n`,
        );

        const bounded = await driver.readDebugLog({ sessionId: dbg.sessionId, maxBytes: 128 });
        expect(bounded.bytes).toBeLessThanOrEqual(128);
        expect(bounded.truncated).toBe(true);

        const full = await driver.readDebugLog({ sessionId: dbg.sessionId, maxBytes: 64 * 1024 });
        expect(full.content).not.toContain(secret);
        expect(full.content).not.toContain("abcdef1234567890");
        expect(full.content).not.toContain("splitsecret9876543210");
        expect(full.content).not.toContain("\u001b");
        expect(full.content).toContain("[redacted]");

        const outsideDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-outside-")));
        const outsideFile = path.join(outsideDir, "secret.txt");
        fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_CONTENT");
        fs.symlinkSync(outsideFile, path.join(dbg.stateDir, "debug-9999.jsonl"));
        await expect(driver.readDebugLog({ sessionId: dbg.sessionId })).rejects.toMatchObject({
          name: "PilotError",
          code: "LOG_READ_FAILED",
        });

        await driver.closeSession({ sessionId: dbg.sessionId });
        await driver.closeSession({ sessionId: s2.sessionId });
        expect(fs.existsSync(s1.stateDir)).toBe(false);
        expect(fs.existsSync(s2.stateDir)).toBe(false);
        expect(fs.existsSync(dbg.stateDir)).toBe(false);
      } finally {
        await driver.disposeAll();
      }
    });

    it("PilotDriver enforces idle expiry, cleans up failed startups, reaps ONLY owned hung processes on forced teardown, and runs compiled smoke", {
      timeout: 45_000,
    }, async () => {
      const expiredIds: string[] = [];
      const driver = createPilotDriver({ onSessionExpired: (id) => expiredIds.push(id) });
      try {
        const expiring = await driver.launch({ cols: 80, rows: 24, idleTimeoutMs: 250 });
        expect(fs.existsSync(expiring.stateDir)).toBe(true);
        await vi.waitFor(() => expect(expiredIds).toContain(expiring.sessionId), { timeout: 8_000 });
        expect(fs.existsSync(expiring.stateDir)).toBe(false);
        expect(fs.existsSync(expiring.cwd)).toBe(false);
        await expect(driver.snapshot({ sessionId: expiring.sessionId })).rejects.toMatchObject({
          name: "PilotError",
          code: "SESSION_CLOSED",
        });

        await expect(
          driver.launch({ fakeAgyEnv: { FAKE_AGY_INIT_VERSION: "1.4.0" }, startupTimeoutMs: 5_000 }),
        ).rejects.toMatchObject({ name: "PilotError", code: "STARTUP_FAILED" });
        await expect(
          driver.launch({
            fakeAgyEnv: { FAKE_AGY_INIT_VERSION: "", FAKE_AGY_HOLD_PROBE: "help" },
            startupTimeoutMs: 400,
          }),
        ).rejects.toMatchObject({ name: "PilotError", code: "STARTUP_FAILED" });
        expect(driver.listSessions()).toEqual([]);

        const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
        trackChild(bystander);
        try {
          const hung = await driver.launch({
            cols: 80,
            rows: 24,
            fakeAgyEnv: { FAKE_AGY_IGNORE_SIGTERM: "1" },
          });
          await driver.waitForText({
            sessionId: hung.sessionId,
            regex: "> +(?:\\/ *commands|\\? for help)",
            timeoutMs: 10_000,
          });
          const hungRealCwd = fs.realpathSync(hung.cwd);
          const hungAgyPids = fs
            .readdirSync(os.tmpdir())
            .filter((name) => name.startsWith("sgy-pilot-aux-"))
            .flatMap((name) => {
              const rec = path.join(os.tmpdir(), name, "agy-record.jsonl");
              if (!fs.existsSync(rec)) return [];
              return fs
                .readFileSync(rec, "utf8")
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  try {
                    return JSON.parse(line) as { event?: string; pid?: number; cwd?: string };
                  } catch {
                    return null;
                  }
                })
                .filter((entry): entry is { event: string; pid: number; cwd: string } =>
                  Boolean(
                    entry &&
                      entry.event === "spawn" &&
                      typeof entry.pid === "number" &&
                      typeof entry.cwd === "string" &&
                      fs.existsSync(entry.cwd) &&
                      fs.realpathSync(entry.cwd) === hungRealCwd,
                  ),
                )
                .map((entry) => entry.pid);
            });
          expect(hungAgyPids.length).toBeGreaterThan(0);
          for (const pid of hungAgyPids) {
            expect(isAlive(pid)).toBe(true);
          }

          await driver.closeSession({ sessionId: hung.sessionId });
          for (const pid of hungAgyPids) {
            await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
          }
          expect(fs.existsSync(hung.stateDir)).toBe(false);
          expect(fs.existsSync(hung.cwd)).toBe(false);
          expect(isAlive(bystander.pid!)).toBe(true);
        } finally {
          bystander.kill("SIGKILL");
        }
      } finally {
        await driver.disposeAll();
      }

      const builtTarget = ensureBuiltCli();
      const smokeOut: string[] = [];
      const smokeErr: string[] = [];
      const smokeCode = await runPilotCli(["smoke"], {
        repoRoot: builtTarget.rootDir,
        stdout: { write: (c) => (smokeOut.push(String(c)), true) },
        stderr: { write: (c) => (smokeErr.push(String(c)), true) },
        signals: false,
      });
      expect(smokeErr.join("")).toBe("");
      expect(smokeCode).toBe(0);
      expect(smokeOut.join("")).toContain("PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)");
    });

    it("checks semantic xterm cell regions across 80x24, 54x14, 40x12 shrink/grow, Ctrl+X Ctrl+S chord, and /find transcript search", {
      timeout: 30_000,
    }, async () => {
      const { env } = makeEnv({ FAKE_AGY_PROMPT_REPLY: "chord-reply-token-99" });
      const session = spawnCliSession([], env, { cols: 80, rows: 24 });
      try {
        await waitForCliPrompt(session);

        const draft = "resize-draft-xyz";
        const draftMark = await session.sendKeys(draft);
        const initialSnap = await session.waitForIdle({
          afterMark: draftMark,
          until: (s) => s.cols === 80 && s.rows === 24 && s.text.includes(draft),
          timeoutMs: 10_000,
        });
        await assertSemanticLayoutRegions(session, initialSnap, { cols: 80, rows: 24, draft });

        for (const [cols, rows] of [
          [54, 14],
          [40, 12],
          [80, 24],
        ] as const) {
          const resizeMark = await session.resize(cols, rows);
          const resizedSnap = await session.waitForIdle({
            afterMark: resizeMark,
            until: (s) => {
              const header = s.lines.slice(0, Math.min(4, rows)).join("\n");
              return (
                s.cols === cols &&
                s.rows === rows &&
                s.syncFrames > resizeMark.syncFrames &&
                header.includes("Current chat") &&
                (cols < MASCOT_MIN_COLUMNS || header.includes("Supergravity")) &&
                s.lines
                  .slice(rows - 4, rows - 1)
                  .join("\n")
                  .includes(draft)
              );
            },
            timeoutMs: 10_000,
          });
          await assertSemanticLayoutRegions(session, resizedSnap, { cols, rows, draft });
        }

        const chordMark = await session.sendKeys("\u0018");
        const chordSnap = await session.waitForText("Ctrl+S sends the draft now", {
          afterMark: chordMark,
          region: { top: 20, left: 0, height: 4, width: 80 },
          timeoutMs: 5_000,
        });
        expect(chordSnap.text).toContain("Ctrl+X pressed");

        const sendMark = await session.sendKeys("\u0013");
        const replySnap = await session.waitForText("chord-reply-token-99", {
          afterMark: sendMark,
          region: { top: 1, left: 0, height: 19, width: 80 },
          timeoutMs: 10_000,
        });
        expect(replySnap.text).toContain("chord-reply-token-99");
        const promptAfterSend = await session.readRegion({ top: 20, left: 0, height: 3, width: 80 });
        expect(promptAfterSend.join("\n")).not.toContain(draft);

        const findMark = await session.sendKeys("/find chord-reply-token-99\r");
        const findSnap = await session.waitForText("Find:", {
          afterMark: findMark,
          timeoutMs: 10_000,
        });
        expect(findSnap.text).toContain("chord-reply-token-99");
        expect(findSnap.text).toMatch(/Find:\s*chord-reply-token-99\s+1\/1/);

        const dismissMark = await session.sendKeys("\u001b");
        const dismissedSnap = await session.waitForIdle({
          afterMark: dismissMark,
          until: (s) => PROMPT_PLACEHOLDER_RE.test(s.text) && !s.text.includes("Find:"),
          timeoutMs: 10_000,
        });
        expect(dismissedSnap.text).not.toContain("Find:");

        await session.signal("SIGTERM");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
      } finally {
        session.dispose();
      }
    });

    it("restores the full frame on idle Ctrl+L before and after resize without extra input", {
      timeout: 30_000,
    }, async () => {
      const { env } = makeEnv();
      const rawChunks: string[] = [];
      const session = createPtySession({
        command: process.execPath,
        args: [getBuiltCliEntry()],
        env,
        cols: 80,
        rows: 24,
        onStdoutChunk: (chunk) => rawChunks.push(chunk.toString("utf8")),
      });
      trackCleanup(() => session.dispose(), session.relay.exited);
      try {
        await waitForCliPrompt(session);

        const draft = "idle-redraw-draft";
        const draftMark = await session.sendKeys(draft);
        await session.waitForIdle({
          afterMark: draftMark,
          until: (s) => s.cols === 80 && s.rows === 24 && s.text.includes(draft),
          timeoutMs: 10_000,
        });

        await session.terminal.write("\u001b[1;1HSCRAMBLED-NOISE");
        await session.terminal.drain();
        expect(session.terminal.snapshot().text).toContain("SCRAMBLED-NOISE");
        rawChunks.length = 0;

        const ctrlLMark = await session.sendKeys("\u000c");
        const repainted = await session.waitForIdle({
          afterMark: ctrlLMark,
          until: (s) =>
            s.syncFrames > ctrlLMark.syncFrames &&
            !s.text.includes("SCRAMBLED-NOISE") &&
            s.text.includes("Current chat") &&
            s.text.includes(draft) &&
            s.text.includes("Ctx"),
          timeoutMs: 5_000,
        });
        await assertSemanticLayoutRegions(session, repainted, { cols: 80, rows: 24, draft });
        expect(rawChunks.join("")).not.toContain("\u001b[2J");

        const resizeMark = await session.resize(64, 18);
        await session.waitForIdle({
          afterMark: resizeMark,
          until: (s) =>
            s.cols === 64 &&
            s.rows === 18 &&
            s.syncFrames > resizeMark.syncFrames &&
            s.text.includes("Current chat") &&
            s.text.includes(draft),
          timeoutMs: 10_000,
        });

        await session.terminal.write("\u001b[1;1HSCRAMBLED-RESIZED");
        await session.terminal.drain();
        expect(session.terminal.snapshot().text).toContain("SCRAMBLED-RESIZED");
        rawChunks.length = 0;

        const postResizeMark = await session.sendKeys("\u000c");
        const postResizeRepaint = await session.waitForIdle({
          afterMark: postResizeMark,
          until: (s) =>
            s.syncFrames > postResizeMark.syncFrames &&
            !s.text.includes("SCRAMBLED-RESIZED") &&
            s.cols === 64 &&
            s.rows === 18 &&
            s.text.includes("Current chat") &&
            s.text.includes(draft) &&
            s.text.includes("Ctx"),
          timeoutMs: 5_000,
        });
        await assertSemanticLayoutRegions(session, postResizeRepaint, { cols: 64, rows: 18, draft });
        expect(rawChunks.join("")).not.toContain("\u001b[2J");

        await session.signal("SIGTERM");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
      } finally {
        session.dispose();
      }
    });

    it("dumps transcript to primary screen on /scrollback, returns on one key without forwarding it, and accepts subsequent typing", {
      timeout: 30_000,
    }, async () => {
      const { env } = makeEnv({ FAKE_AGY_PROMPT_REPLY: "scrollback-reply-marker-42" });
      const session = spawnCliSession([], env, { cols: 80, rows: 24 });
      try {
        await waitForCliPrompt(session);

        const promptMark = await session.sendKeys("scrollback-user-prompt-11\r");
        await session.waitForText("scrollback-reply-marker-42", {
          afterMark: promptMark,
          timeoutMs: 10_000,
        });

        const dumpMark = await session.sendKeys("/scrollback\r");
        const primarySnap = await session.waitForIdle({
          afterMark: dumpMark,
          until: (s) =>
            s.bufferType === "normal" &&
            s.text.includes("scrollback-user-prompt-11") &&
            s.text.includes("scrollback-reply-marker-42") &&
            s.text.includes("Scrollback view"),
          timeoutMs: 10_000,
        });
        expect(primarySnap.bufferType).toBe("normal");
        expect(primarySnap.text).toContain("scrollback-user-prompt-11");
        expect(primarySnap.text).toContain("scrollback-reply-marker-42");

        const returnMark = await session.sendKeys("q");
        const returnedSnap = await session.waitForIdle({
          afterMark: returnMark,
          until: (s) =>
            s.bufferType === "alternate" &&
            s.text.includes("scrollback-reply-marker-42") &&
            PROMPT_PLACEHOLDER_RE.test(s.text),
          timeoutMs: 10_000,
        });
        expect(returnedSnap.bufferType).toBe("alternate");

        const typeMark = await session.sendKeys("after-scrollback-typed");
        const typedSnap = await session.waitForText("after-scrollback-typed", {
          afterMark: typeMark,
          timeoutMs: 10_000,
        });
        expect(typedSnap.text).toContain("after-scrollback-typed");
        expect(typedSnap.text).not.toContain("qafter-scrollback-typed");

        await session.signal("SIGTERM");
        await session.assertCleanExit({
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          requireAttrs: true,
        });
      } finally {
        session.dispose();
      }
    });

    it("renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells", {
      timeout: 30_000,
    }, async () => {
      const driver = createPilotDriver();
      try {
        const repoDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-diff-pty-")));
        const gitEnv = {
          ...gitEnvFor(repoDir),
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.test",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.test",
        };
        execFileSync("git", ["init", "-q", repoDir], { env: gitEnv, stdio: "ignore" });
        const tracked = path.join(repoDir, "hello.txt");
        fs.writeFileSync(tracked, "line-before-change\n");
        execFileSync("git", ["-C", repoDir, "add", "hello.txt"], { env: gitEnv, stdio: "ignore" });
        execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "initial"], { env: gitEnv, stdio: "ignore" });
        fs.writeFileSync(tracked, "line-after-diff-token\n");

        const diffSession = await driver.launch({ cwd: repoDir, cols: 80, rows: 24 });
        await driver.waitForText({
          sessionId: diffSession.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });
        const openDiff = await driver.sendKeys({ sessionId: diffSession.sessionId, text: "/diff", keys: ["Enter"] });
        const diffSnap = await driver.waitForText({
          sessionId: diffSession.sessionId,
          text: "line-after-diff-token",
          afterMark: openDiff.mark,
          timeoutMs: 10_000,
        });
        expect(diffSnap.text).toContain("hello.txt");
        for (const line of diffSnap.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);

        await driver.sendKeys({ sessionId: diffSession.sessionId, keys: ["Escape"] });
        await vi.waitFor(
          async () => {
            const afterDiff = await driver.snapshot({ sessionId: diffSession.sessionId });
            expect(afterDiff.text).not.toContain("line-after-diff-token");
            expect(afterDiff.text).not.toContain("Working-tree changes");
            expect(afterDiff.text).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 10_000 },
        );
        await driver.signal({ sessionId: diffSession.sessionId, signal: "SIGTERM" });
        await driver.assertCleanExit({
          sessionId: diffSession.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          checkAttrs: true,
          timeoutMs: 10_000,
        });

        const permSession = await driver.launch({
          cols: 80,
          rows: 24,
          fakeAgyEnv: { FAKE_AGY_REQUEST_PERMISSION: "1" },
        });
        await driver.waitForText({
          sessionId: permSession.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });
        const askPerm = await driver.sendKeys({
          sessionId: permSession.sessionId,
          text: "run cleanup",
          keys: ["Enter"],
        });
        const permSnap = await driver.waitForIdle({
          sessionId: permSession.sessionId,
          text: "Allow once",
          afterMark: askPerm.mark,
          quietMs: 300,
          timeoutMs: 10_000,
        });
        expect(permSnap.text).toContain("Run shell command");
        expect(permSnap.text).toContain("rm -rf /tmp/demo");
        expect(permSnap.text).toContain("Allow once");
        expect(permSnap.text).toContain("Allow always");
        for (const line of permSnap.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);

        await driver.sendKeys({ sessionId: permSession.sessionId, keys: ["Escape"] });
        await vi.waitFor(
          async () => {
            const postDismiss = await driver.snapshot({ sessionId: permSession.sessionId });
            expect(postDismiss.text).not.toContain("Allow once");
            expect(postDismiss.text).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 10_000 },
        );
        await driver.signal({ sessionId: permSession.sessionId, signal: "SIGTERM" });
        await driver.assertCleanExit({
          sessionId: permSession.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          checkAttrs: true,
          timeoutMs: 10_000,
        });
      } finally {
        await driver.disposeAll();
      }
    });

    it("replays a matched fake agy scenario through headless engine (0.8.2) and persistent PTY terminal (0.8.6) with matching RPCs, settings, and reply", {
      timeout: 35_000,
    }, async () => {
      const promptText = "matched-scenario-prompt";
      const replyText = "matched-scenario-reply-42";
      const { tmp, env, recordFile } = makeEnv({ FAKE_AGY_PROMPT_REPLY: replyText });
      const workspace = path.join(tmp, "matched-ws");
      fs.mkdirSync(workspace);

      const engineStart = performance.now();
      const headlessDriver = createSessionDriver({
        cwd: workspace,
        env: { ...env, FAKE_AGY_RECORD_FILE: recordFile },
        settings: { effort: "high", modeId: "plan" },
        signals: false,
      });
      let headlessStartupMs: number;
      let headlessTurnMs: number;
      let headlessOutput: string;
      let headlessSettings: { thoughtLevel?: string; modeId?: string };
      try {
        await headlessDriver.start();
        headlessStartupMs = performance.now() - engineStart;
        const turnStart = performance.now();
        const turn = await headlessDriver.send(promptText);
        headlessTurnMs = performance.now() - turnStart;
        headlessOutput = turn.output;
        const state = headlessDriver.getSession()!;
        headlessSettings = { thoughtLevel: state.thoughtLevel, modeId: state.modeId };
      } finally {
        await headlessDriver.stop();
      }

      const engineRpcs = fs
        .readFileSync(recordFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event?: string; method?: string; params?: Record<string, unknown> })
        .filter((entry) => entry.event === "rpc");

      const pilot = createPilotDriver();
      let terminalStartupMs: number;
      let terminalTurnMs: number;
      let terminalScreenText: string;
      let terminalDebugLog: string;
      try {
        const termStart = performance.now();
        const launched = await pilot.launch({
          cwd: workspace,
          cols: 80,
          rows: 24,
          debug: true,
          fakeAgyEnv: { FAKE_AGY_PROMPT_REPLY: replyText },
        });
        await pilot.waitForText({
          sessionId: launched.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });
        terminalStartupMs = performance.now() - termStart;

        const cycleMode = await pilot.sendKeys({ sessionId: launched.sessionId, keys: ["Shift+Tab"] });
        await pilot.waitForText({
          sessionId: launched.sessionId,
          text: "plan",
          afterMark: cycleMode.mark,
          region: { top: 23, left: 0, height: 1, width: 80 },
          timeoutMs: 5_000,
        });

        const openEffort = await pilot.sendKeys({
          sessionId: launched.sessionId,
          text: "/effort",
          keys: ["Enter"],
        });
        await pilot.waitForText({
          sessionId: launched.sessionId,
          text: "Effort — Gemini 4 Neon",
          afterMark: openEffort.mark,
          timeoutMs: 5_000,
        });
        // Ink can paint the first picker frame before its useInput effect subscribes.
        await pilot.waitForIdle({
          sessionId: launched.sessionId,
          regex: "medium · .*current",
          allowStale: true,
          timeoutMs: 5_000,
        });
        const pickHigh = await pilot.sendKeys({
          sessionId: launched.sessionId,
          keys: ["Right", "Enter"],
        });
        const effortApplied = await pilot.waitForText({
          sessionId: launched.sessionId,
          text: "Gemini 4 Neon · high",
          afterMark: pickHigh.mark,
          region: { top: 0, left: 0, height: 4, width: 80 },
          timeoutMs: 5_000,
        });
        expect(effortApplied.text).not.toContain("Effort —");

        const termTurnStart = performance.now();
        const sendPrompt = await pilot.sendKeys({
          sessionId: launched.sessionId,
          text: promptText,
          keys: ["Enter"],
        });
        const replySnap = await pilot.waitForText({
          sessionId: launched.sessionId,
          text: replyText,
          afterMark: sendPrompt.mark,
          timeoutMs: 10_000,
        });
        terminalTurnMs = performance.now() - termTurnStart;
        terminalScreenText = replySnap.text;

        terminalDebugLog = (await pilot.readDebugLog({ sessionId: launched.sessionId, maxBytes: 128 * 1024 })).content;
        await pilot.signal({ sessionId: launched.sessionId, signal: "SIGTERM" });
        await pilot.assertCleanExit({
          sessionId: launched.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          checkAttrs: true,
          timeoutMs: 10_000,
        });
      } finally {
        await pilot.disposeAll();
      }

      const terminalRpcs = terminalDebugLog
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as {
              direction?: string;
              payload?: { method?: string; params?: Record<string, unknown> };
            };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { direction: "out"; payload: { method: string; params?: Record<string, unknown> } } =>
          Boolean(entry && entry.direction === "out" && typeof entry.payload?.method === "string"),
        )
        .map((entry) => ({ method: entry.payload.method, params: entry.payload.params }));

      const summarizeRpcs = (rpcs: Array<{ method?: string; params?: Record<string, unknown> }>) => ({
        hasInit: rpcs.some((r) => r.method === "initialize"),
        hasSessionNew: rpcs.some((r) => r.method === "session/new"),
        setEffortHigh: rpcs.some(
          (r) =>
            r.method === "session/set_config_option" &&
            r.params?.configId === "thought_level" &&
            r.params?.value === "high",
        ),
        setModePlan: rpcs.some(
          (r) =>
            r.method === "session/set_config_option" && r.params?.configId === "mode" && r.params?.value === "plan",
        ),
        promptSent: rpcs.find((r) => r.method === "session/prompt")?.params?.prompt,
      });

      const expectedSummary = {
        hasInit: true,
        hasSessionNew: true,
        setEffortHigh: true,
        setModePlan: true,
        promptSent: [{ type: "text", text: promptText }],
      };
      expect(summarizeRpcs(engineRpcs)).toEqual(expectedSummary);
      expect(summarizeRpcs(terminalRpcs)).toEqual(expectedSummary);

      expect(headlessSettings).toEqual({ thoughtLevel: "high", modeId: "plan" });
      expect(headlessOutput).toBe(replyText);
      expect(terminalScreenText).toContain(replyText);
      expect(terminalScreenText).toContain("plan");

      const timings = { headlessStartupMs, headlessTurnMs, terminalStartupMs, terminalTurnMs };
      for (const value of Object.values(timings)) {
        expect(Number.isFinite(value) && value >= 0).toBe(true);
      }
    });

    it("exercises persistent PTY pilot through shrink/restore during approval, viewer round trip, Ctrl+X Ctrl+S chord, and session switches with zero duplicate submits or cancellations", {
      timeout: 45_000,
    }, async () => {
      const parseOutboundDebug = (raw: string) =>
        raw
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line) as {
                direction?: string;
                payload?: {
                  id?: string | number;
                  method?: string;
                  params?: Record<string, unknown>;
                  result?: { outcome?: unknown };
                };
              };
            } catch {
              return null;
            }
          })
          .filter((entry): entry is { direction: "out"; payload: NonNullable<NonNullable<typeof entry>["payload"]> } =>
            Boolean(entry && entry.direction === "out" && entry.payload),
          )
          .map((entry) => entry.payload);

      const pilot = createPilotDriver();
      try {
        const permLaunch = await pilot.launch({
          cols: 80,
          rows: 24,
          debug: true,
          fakeAgyEnv: { FAKE_AGY_REQUEST_PERMISSION: "1" },
        });
        await pilot.waitForText({
          sessionId: permLaunch.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });

        const askPerm = await pilot.sendKeys({
          sessionId: permLaunch.sessionId,
          text: "run cleanup",
          keys: ["Enter"],
        });
        await pilot.waitForIdle({
          sessionId: permLaunch.sessionId,
          text: "Allow once",
          afterMark: askPerm.mark,
          quietMs: 300,
          timeoutMs: 10_000,
        });

        const shrinkMark = await pilot.resize({ sessionId: permLaunch.sessionId, cols: 60, rows: 6 });
        await pilot.waitForText({
          sessionId: permLaunch.sessionId,
          text: "too small",
          afterMark: shrinkMark.mark,
          timeoutMs: 10_000,
        });

        await pilot.sendKeys({ sessionId: permLaunch.sessionId, keys: ["Enter", "Escape"] });

        const restoreMark = await pilot.resize({ sessionId: permLaunch.sessionId, cols: 80, rows: 24 });
        await pilot.waitForText({
          sessionId: permLaunch.sessionId,
          text: "Allow once",
          afterMark: restoreMark.mark,
          timeoutMs: 10_000,
        });
        await pilot.waitForIdle({
          sessionId: permLaunch.sessionId,
          allowNoCondition: true,
          allowStale: true,
          quietMs: 300,
          timeoutMs: 5_000,
        });

        await pilot.sendKeys({ sessionId: permLaunch.sessionId, keys: ["Enter"] });
        await vi.waitFor(
          async () => {
            const snap = await pilot.snapshot({ sessionId: permLaunch.sessionId });
            expect(snap.text).not.toContain("Allow once");
            expect(snap.text).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 10_000 },
        );

        const permOutbound = await vi.waitFor(
          async () => {
            const log = await pilot.readDebugLog({ sessionId: permLaunch.sessionId, maxBytes: 128 * 1024 });
            const outbound = parseOutboundDebug(log.content);
            expect(outbound.filter((p) => p.result?.outcome !== undefined)).toHaveLength(1);
            return outbound;
          },
          { timeout: 5_000 },
        );
        await pilot.signal({ sessionId: permLaunch.sessionId, signal: "SIGTERM" });
        await pilot.assertCleanExit({
          sessionId: permLaunch.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          checkAttrs: true,
          timeoutMs: 10_000,
        });

        expect(permOutbound.filter((p) => p.method === "session/prompt")).toHaveLength(1);
        expect(permOutbound.filter((p) => p.method === "session/cancel")).toHaveLength(0);

        const journeyLaunch = await pilot.launch({
          cols: 80,
          rows: 24,
          debug: true,
          fakeAgyEnv: { FAKE_AGY_TOOL_CALL: "1", FAKE_AGY_PROMPT_REPLY: "pilot-viewer-reply-77" },
        });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          regex: "> +(?:\\/ *commands|\\? for help)",
          timeoutMs: 10_000,
        });

        const draftMark = await pilot.sendKeys({ sessionId: journeyLaunch.sessionId, text: "chord-prompt-s1" });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "chord-prompt-s1",
          afterMark: draftMark.mark,
          timeoutMs: 5_000,
        });

        const armChord = await pilot.sendKeys({ sessionId: journeyLaunch.sessionId, text: "\u0018" });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "Ctrl+X pressed",
          afterMark: armChord.mark,
          timeoutMs: 5_000,
        });

        const fireChord = await pilot.sendKeys({ sessionId: journeyLaunch.sessionId, text: "\u0013" });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "pilot-viewer-reply-77",
          afterMark: fireChord.mark,
          timeoutMs: 10_000,
        });

        const openView = await pilot.sendKeys({
          sessionId: journeyLaunch.sessionId,
          text: "/view",
          keys: ["Enter"],
        });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "call 1/1 · completed",
          afterMark: openView.mark,
          timeoutMs: 10_000,
        });

        await pilot.sendKeys({ sessionId: journeyLaunch.sessionId, keys: ["Escape"] });
        await vi.waitFor(
          async () => {
            const snap = await pilot.snapshot({ sessionId: journeyLaunch.sessionId });
            expect(snap.text).not.toContain("call 1/1 · completed");
            expect(snap.text).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 10_000 },
        );

        await pilot.sendKeys({
          sessionId: journeyLaunch.sessionId,
          text: "/new",
          keys: ["Enter"],
        });
        await vi.waitFor(
          async () => {
            const snap = await pilot.snapshot({ sessionId: journeyLaunch.sessionId });
            expect(snap.text).not.toContain("pilot-viewer-reply-77");
            expect(snap.text).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 10_000 },
        );

        const sendSecond = await pilot.sendKeys({
          sessionId: journeyLaunch.sessionId,
          text: "second-session-prompt",
          keys: ["Enter"],
        });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "pilot-viewer-reply-77",
          afterMark: sendSecond.mark,
          timeoutMs: 10_000,
        });

        const openAgents = await pilot.sendKeys({
          sessionId: journeyLaunch.sessionId,
          keys: ["Left"],
        });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "chord-prompt-s1",
          afterMark: openAgents.mark,
          timeoutMs: 10_000,
        });
        const pickFirst = await pilot.sendKeys({
          sessionId: journeyLaunch.sessionId,
          keys: ["Enter"],
        });
        await pilot.waitForText({
          sessionId: journeyLaunch.sessionId,
          text: "chord-prompt-s1",
          afterMark: pickFirst.mark,
          region: { top: 0, left: 0, height: 10, width: 80 },
          timeoutMs: 10_000,
        });

        const journeyDebug = (await pilot.readDebugLog({ sessionId: journeyLaunch.sessionId, maxBytes: 128 * 1024 }))
          .content;
        await pilot.signal({ sessionId: journeyLaunch.sessionId, signal: "SIGTERM" });
        await pilot.assertCleanExit({
          sessionId: journeyLaunch.sessionId,
          expectedCode: EXIT_CODE_SIGTERM,
          expectAltScreen: true,
          expectMouse: true,
          checkAttrs: true,
          timeoutMs: 10_000,
        });

        const journeyOutbound = parseOutboundDebug(journeyDebug);
        const promptTexts = journeyOutbound
          .filter((p) => p.method === "session/prompt")
          .map((p) => (p.params?.prompt as Array<{ text?: string }> | undefined)?.[0]?.text);
        expect(journeyOutbound.filter((p) => p.method === "session/new")).toHaveLength(2);
        expect(promptTexts).toEqual(["chord-prompt-s1", "second-session-prompt"]);
        expect(journeyOutbound.filter((p) => p.method === "session/cancel")).toHaveLength(0);
      } finally {
        await pilot.disposeAll();
      }
    });
  });

  it("Pilot harness rejects non-project targets, unsafe env/signals, handles Windows/python3 smoke gates, and stays outside package.json files", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      files: string[];
    };
    expect(pkg.files.some((entry) => entry.includes("scripts") || entry.includes("sgy-pilot"))).toBe(false);

    const driver = createPilotDriver();
    try {
      await expect(driver.launch({ target: "/bin/sh" as never })).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_TARGET",
      });
      await expect(driver.launch({ command: "/bin/sh" } as never)).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_TARGET",
      });
      await expect(driver.launch({ fakeAgyEnv: { LD_PRELOAD: "/tmp/x.so" } })).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_ENV",
      });
      await expect(driver.launch({ fakeAgyEnv: { NODE_OPTIONS: "--eval=1" } })).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_ENV",
      });
      await expect(driver.launch({ fakeAgyEnv: { FAKE_AGY_RECORD_FILE: "/tmp/hijack" } })).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_ENV",
      });
      await expect(driver.signal({ sessionId: "pty_fake", signal: "SIGSTOP" as never })).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_SIGNAL",
      });
      await expect(driver.readDebugLog({ sessionId: "pty_fake", path: "/etc/passwd" } as never)).rejects.toMatchObject({
        name: "PilotError",
        code: "INVALID_PARAMS",
      });
      expect(new PilotError("UNKNOWN_SESSION", "x").code).toBe("UNKNOWN_SESSION");
      expect(new PilotSocketError("SOCKET_PATH_OCCUPIED", "x").code).toBe("SOCKET_PATH_OCCUPIED");
    } finally {
      await driver.disposeAll();
    }

    const winOut: string[] = [];
    const winCode = await runPilotCli(["smoke"], {
      platform: "win32",
      stdout: { write: (c) => (winOut.push(String(c)), true) },
      stderr: { write: () => true },
      signals: false,
    });
    expect(winCode).toBe(0);
    expect(winOut.join("")).toContain("SKIP sgy-pilot smoke");
    expect(winOut.join("")).toContain("Windows");

    const noPyOut: string[] = [];
    const noPySkip = await runPilotCli(["smoke"], {
      platform: "linux",
      env: { PATH: "" },
      stdout: { write: (c) => (noPyOut.push(String(c)), true) },
      stderr: { write: () => true },
      signals: false,
    });
    expect(noPySkip).toBe(0);
    expect(noPyOut.join("")).toContain("SKIP sgy-pilot smoke");

    const reqErr: string[] = [];
    const noPyFail = await runPilotCli(["smoke"], {
      platform: "linux",
      env: { PATH: "", SGY_REQUIRE_PTY: "1" },
      stdout: { write: () => true },
      stderr: { write: (c) => (reqErr.push(String(c)), true) },
      signals: false,
    });
    expect(noPyFail).toBe(1);
    expect(reqErr.join("")).toContain("SGY_REQUIRE_PTY=1");
  });

  it("overlaps folder resolution with agy initialize, skips healthy help, starts quota after initialize, and skips a redundant or failing defaultEffort", async () => {
    const stateDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-startup-")));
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

    const events: string[] = [];
    let releaseFolders!: () => void;
    const foldersGate = new Promise<void>((r) => (releaseFolders = r));
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => (releaseInit = r));
    const checkHelp = vi.fn(async () => ({ ok: true as const, version: "1.5.25" }));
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
      onSessionNew: (msg, child) => {
        events.push("session/new");
        child.respond(msg.id!, defaultSessionNewPayload("s-ordered"));
      },
    });
    const ordered = main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        checkAgyAvailability: checkHelp,
        resolveWorkspaceRoot: async () => {
          events.push("resolve");
          await foldersGate;
          return wsRoot("/workspace/app");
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
    await vi.waitFor(() => expect(events).toEqual(["resolve", "agy.initialize"]));
    releaseInit();
    await vi.waitFor(() => expect(events).toEqual(["resolve", "agy.initialize", "quota.start"]));
    releaseFolders();
    await ordered;
    expect(events).toEqual(["resolve", "agy.initialize", "quota.start", "session/new"]);
    expect(checkHelp).not.toHaveBeenCalled();

    const runWithDefaults = async (
      defaults: { defaultEffort?: EffortLevel; defaultModel?: string },
      rejectConfig = false,
    ) => {
      saveLocalConfig(
        {
          quotaEnabled: true,
          stickyHeader: true,
          headerSize: "full",
          chrome: "standard",
          theme: "auto",
          colorblind: false,
          showHints: true,
          sharedCheckoutWarning: true,
          fileCheckpoints: false,
          fileIcons: "unicode",
          chatDetail: "detailed",
          defaultMode: "auto",
          ...defaults,
        },
        path.join(stateDir, "supergravity", "config.json"),
      );
      const server = new FakeAgyServer({
        onSetConfigOption: (msg, child) => {
          if (rejectConfig) child.respondError(msg.id!, -32000, "RPC failed");
          else child.respond(msg.id!, {});
        },
      });
      const warnings: Array<string | undefined> = [];
      await main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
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
          render: (node) => {
            warnings.push((node.props as { startupWarning?: string }).startupWarning);
            return fakeRender();
          },
        },
      );
      expect(server.invariantErrors).toEqual([]);
      return {
        warnings,
        configCalls: server.requests.filter((r) => r.method === "session/set_config_option").length,
        setModelCalls: server.requests.filter((r) => r.method === "session/set_model").length,
      };
    };
    expect(await runWithDefaults({ defaultEffort: "medium" })).toEqual({
      warnings: [undefined],
      configCalls: 0,
      setModelCalls: 0,
    });
    expect(await runWithDefaults({ defaultEffort: "high" }, true)).toMatchObject({
      warnings: [expect.stringMatching(/RPC failed|effort/i)],
      configCalls: 1,
    });
    expect(await runWithDefaults({ defaultModel: "gone-model" })).toEqual({
      warnings: [expect.stringMatching(/gone-model.*isn't available/)],
      configCalls: 0,
      setModelCalls: 0,
    });
    expect(slowServer.invariantErrors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("gives the App the project root and the launch folder separately, and opens the first session in the launch folder", async () => {
    const stateDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-folders-")));
    const server = new FakeAgyServer();
    const props: Array<{ workspaceRoot?: string; launchFolder?: string }> = [];
    const fakeRender = () =>
      ({
        unmount: () => {},
        waitUntilExit: async () => 0,
        rerender: () => {},
        cleanup: () => {},
        clear: () => {},
        waitUntilRenderFlush: async () => {},
      }) as never;
    const quota = {
      start: () => {},
      dispose: () => {},
      getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
      subscribe: () => () => {},
    } as unknown as QuotaManager;
    await main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveLaunchFolders: async (dir) => ({
          sessionFolder: absPath(`${dir}/pkg`),
          projectRoot: wsRoot("/workspace/app"),
        }),
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
        quotaManager: quota,
        stderr: () => {},
        stdin: { isTTY: true },
        stdout: fakeTtyStdout(),
        render: (node) => {
          props.push(node.props as { workspaceRoot?: string; launchFolder?: string });
          return fakeRender();
        },
      },
    );
    expect(props).toEqual([
      expect.objectContaining({ workspaceRoot: "/workspace/app", launchFolder: `${process.cwd()}/pkg` }),
    ]);
    expect(server.requests.find((r) => r.method === "session/new")?.params.cwd).toBe(`${process.cwd()}/pkg`);
    expect(server.invariantErrors).toEqual([]);
  });

  it("wires TTY alternate-screen, double Ctrl+C exit 130, quota disposal before client.stop(), and stats.jsonl durability", async () => {
    const stateDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-tty-")));
    const events: string[] = [];
    fs.mkdirSync(path.join(stateDir, "supergravity"));
    fs.writeFileSync(path.join(stateDir, "supergravity", "config.json"), "{}");
    const meta = createLocalSessionMetaStore(path.join(stateDir, "supergravity", "sessions.json"));
    meta.setSessionTitleOverride(sid("s-1"), `evil\u001b]0;pwned\u0007\u001b[?1049h${"x".repeat(200)}`);

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 90,
      rows: 24,
    });
    let written = "";
    stdout.on("data", (c: Buffer) => {
      written += c.toString();
    });
    const backgroundRestored = Promise.withResolvers<void>();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: (raw: boolean) => {
        if (!raw) backgroundRestored.resolve();
        return stdin;
      },
      ref: () => stdin,
      unref: () => stdin,
    });
    stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("\x1b]11;?")) stdin.write("early\x1b]11;rgb:ffff/");
    });
    const server = new FakeAgyServer({
      onSessionPrompt: (msg, child) =>
        child.respond(msg.id!, { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 200 } }),
    });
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
      ["--", "  hi  "],
      { XDG_STATE_HOME: stateDir },
      {
        resolveWorkspaceRoot: async () => {
          await backgroundRestored.promise;
          return wsRoot("/workspace/app");
        },
        createClient: (options) => {
          void backgroundRestored.promise.then(() => stdin.write("ffff/ffff\x07keys"));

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
        localMetaStore: meta,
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

    await vi.waitFor(() => expect(stripVTControlCharacters(written)).toContain("earlykeys"));

    await vi.waitFor(() => expect(loadLocalStats(path.join(stateDir, "supergravity", "stats.jsonl"))).toHaveLength(1));
    expect(server.prompts.map((p) => p.prompt[0]?.text)).toEqual(["  hi  "]);
    stdin.write("\x15");
    await vi.waitFor(() => expect(stdin.readableLength).toBe(0));
    stdin.write("bye");
    stdin.write("\r");
    await vi.waitFor(() => expect(server.prompts.map((p) => p.prompt[0]?.text)).toEqual(["  hi  ", "bye"]));
    stdin.write("\u0003");
    await vi.waitFor(() => expect(stripVTControlCharacters(written)).toMatch(/Press Ctrl\+C again/));
    stdin.write("\u0003");
    await done;

    expect(loadLocalStats(path.join(stateDir, "supergravity", "stats.jsonl"))).toHaveLength(2);

    expect(process.exitCode).toBe(EXIT_CODE_SIGINT);
    expect(written).toContain("\u001b[?1049l");
    expect(written.lastIndexOf("\u001b[?25h")).toBeGreaterThan(written.lastIndexOf("\u001b[?1049l"));
    const afterExit = written.slice(written.lastIndexOf("\u001b[?1049l"));
    expect(afterExit).toContain("sgy -r s-1");
    expect(afterExit).not.toContain("\u001b]");
    expect(afterExit).not.toContain("\u001b[?1049h");
    expect(afterExit).not.toContain("x".repeat(100));
    const altScreen = written.indexOf("\u001b[?1049h");
    const starting = written.indexOf("Starting agy acp");
    expect(starting).toBeGreaterThanOrEqual(0);
    expect(written.lastIndexOf("\r\u001b[2K", altScreen)).toBeGreaterThan(starting);
    expect(events.indexOf("quota.dispose")).toBeLessThan(events.indexOf("client.stop"));
    expect(server.invariantErrors).toEqual([]);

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
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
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
    store2.upsertSession(makeSession({ sessionId: sid("s-x") }));
    store2.beginTurn(sid("s-x"), "hi");
    expect(() =>
      store2.completeTurn(sid("s-x"), "end_turn", {
        inputTokens: 1,
        outputTokens: 2,
      }),
    ).not.toThrow();
    expect(store2.getSession(sid("s-x"))?.status).toBe("done");
    expect(server2.invariantErrors).toEqual([]);
  });

  describe("startup checks, help and colors", () => {
    it.each([
      { nodeEnv: "test", result: "skipped" },
      { nodeEnv: "", result: "skipped" },
      { nodeEnv: undefined, result: "already-loaded" },
    ])(
      "the production React preload with NODE_ENV=$nodeEnv returns $result and leaves the env and module cache alone",
      ({ nodeEnv, result }) => {
        const saved = process.env.NODE_ENV;
        const cacheKeys = Object.keys(createRequire(import.meta.url).cache).length;
        try {
          if (nodeEnv === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = nodeEnv;
          expect(preloadProductionReact()).toBe(result);
          expect(Object.hasOwn(process.env, "NODE_ENV")).toBe(nodeEnv !== undefined);
          expect(process.env.NODE_ENV).toBe(nodeEnv);
          expect(Object.keys(createRequire(import.meta.url).cache)).toHaveLength(cacheKeys);
        } finally {
          if (saved === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = saved;
        }
      },
    );

    it("loads React modules under NODE_ENV=production and rolls back newly cached entries on failure in-process", () => {
      const saved = process.env.NODE_ENV;
      const appRequire = createRequire(import.meta.url);
      const cache = appRequire.cache;
      const inkRequire = createRequire(import.meta.resolve("ink"));
      const reconcilerFile = inkRequire.resolve("react-reconciler");
      const reconcilerRequire = createRequire(reconcilerFile);
      const targets = [
        ...new Set([
          appRequire.resolve("react"),
          appRequire.resolve("react/jsx-runtime"),
          inkRequire.resolve("react"),
          reconcilerFile,
          inkRequire.resolve("react-reconciler/constants.js"),
          reconcilerRequire.resolve("react"),
          reconcilerRequire.resolve("scheduler"),
        ]),
      ];
      const savedLoaded = new Map<string, boolean>();
      const syntheticKey = "__sgy_preload_rollback_sentinel__";
      try {
        delete process.env.NODE_ENV;
        for (const file of targets) {
          const entry = cache[file];
          if (entry) {
            savedLoaded.set(file, entry.loaded);
            entry.loaded = false;
          }
        }
        const loadedFiles: string[] = [];
        const ok = preloadProductionReact((file) => {
          expect(process.env.NODE_ENV).toBe("production");
          loadedFiles.push(file);
        });
        expect(ok).toBe("production");
        expect(loadedFiles).toEqual(targets);
        expect(Object.hasOwn(process.env, "NODE_ENV")).toBe(false);

        const failed = preloadProductionReact(() => {
          cache[syntheticKey] = { loaded: true } as NodeJS.Module;
          throw new Error("simulated react load failure");
        });
        expect(failed).toBe("failed");
        expect(Object.hasOwn(cache, syntheticKey)).toBe(false);
        expect(Object.hasOwn(process.env, "NODE_ENV")).toBe(false);
      } finally {
        delete cache[syntheticKey];
        for (const [file, loaded] of savedLoaded) {
          const entry = cache[file];
          if (entry) entry.loaded = loaded;
        }
        if (saved === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = saved;
      }
    });

    it("a load failure rolls back, so no mixed React build is left and NODE_ENV is gone", { timeout: 30_000 }, () => {
      const env = { ...process.env };
      delete env.NODE_ENV;
      const run = spawnSync(
        process.execPath,
        ["--import", TSX_LOADER, "--import", IMPORT_TRACE, REACT_ROLLBACK_HELPER],
        { env, encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
      const field = (text: string, tag: string) =>
        JSON.parse(
          text
            .split("\n")
            .find((l) => l.startsWith(`${tag} `))
            ?.slice(tag.length + 1) ?? "null",
        );
      expect(field(run.stdout, "PRELOAD")).toEqual({ result: "failed", nodeEnv: null });
      expect(field(run.stderr, "REACT_BUILD")).toEqual({
        react: "development",
        "react/jsx-runtime": "development",
        "react-reconciler": "development",
        "react-reconciler/constants": "development",
        scheduler: "development",
      });
    });

    it.runIf(!isPosix)("Windows: a differently spelled Node_Env counts as set, so the preload is skipped", () => {
      const saved = process.env.NODE_ENV;
      try {
        delete process.env.NODE_ENV;
        process.env.Node_Env = "development";
        expect(preloadProductionReact()).toBe("skipped");
        expect(Object.keys(process.env)).toContain("Node_Env");
        expect(process.env.NODE_ENV).toBe("development");
      } finally {
        delete process.env.Node_Env;
        if (saved !== undefined) process.env.NODE_ENV = saved;
      }
    });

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
      ["an outdated (from initialize)", { FAKE_AGY_INIT_VERSION: "1.4.0" }, "agy --version", 0],
      [
        "an outdated (from fallback help)",
        { FAKE_AGY_INIT_VERSION: "", FAKE_AGY_HELP: "agy 1.4.0\n" },
        "agy --version",
        1,
      ],
      ["a signed-out", { FAKE_AGY_AUTH_ERROR: "1" }, "agy acp --login", 1],
    ] as const)(
      "explains %s agy before the app starts, on every platform",
      async (_name, extra, hint, expectedHelpCalls) => {
        const { binDir, stateHome, recordFile } = makeEnv();
        linkNodeBinaryOnPosix(binDir);
        const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
        const savedEnv = { ...process.env };
        Object.assign(process.env, extra, { [pathKey]: binDir, FAKE_AGY_RECORD_FILE: recordFile });
        const errors: string[] = [];
        const render = vi.fn();
        try {
          await main(
            [],
            { XDG_STATE_HOME: stateHome },
            {
              resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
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
        expect(errors.join("\n").split(hint)).toHaveLength(2);
        const records = (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { event: string; method?: string });
        expect(records.filter((r) => r.event === "help")).toHaveLength(expectedHelpCalls);
        expect(records.filter((r) => r.method === "session/new")).toHaveLength(0);
      },
    );

    it("releases startup stdin when the agy check rejects during OSC 11", async () => {
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
      const availability = Promise.withResolvers<never>();
      const server = new FakeAgyServer({
        onInitialize: (msg, child) => child.respond(msg.id!, { protocolVersion: 1 }),
      });
      const errors: string[] = [];
      await main(
        [],
        {},
        {
          stdin,
          stdout: fakeTtyStdout((chunk) => {
            if (chunk.includes("\x1b]11;?")) {
              stdin.write("keys");
              availability.reject(new Error("startup failed"));
            }
          }),
          createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: () => availability.promise,
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
          stderr: (message) => errors.push(message),
        },
      );
      expect(errors.join("")).toContain("startup failed");
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(stdin.isPaused()).toBe(true);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.read().toString()).toBe("keys");
      expect(server.invariantErrors).toEqual([]);
    });

    it("erases the Starting line when Ctrl+C arrives during the agy check", async () => {
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const { stateHome } = makeEnv();
      let written = "";
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
      stdin.pause();
      const queried = Promise.withResolvers<void>();
      const stdout = fakeTtyStdout((chunk) => {
        written += chunk;
        if (chunk.includes("\x1b]11;?")) queried.resolve();
      });
      const server = new FakeAgyServer({
        onInitialize: () => {},
      });
      const done = main(
        [],
        { XDG_STATE_HOME: stateHome },
        {
          createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: () => new Promise(() => {}),
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
          stdin,
          stdout,
        },
      );
      await queried.promise;
      expect(stdin.setRawMode).toHaveBeenCalledWith(true);
      process.emit("SIGINT", "SIGINT");
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(stdin.isPaused()).toBe(true);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(written.endsWith("\r\u001b[2K")).toBe(true);
      await done;
      expect(exit).toHaveBeenCalledWith(EXIT_CODE_SIGINT);
      expect(server.invariantErrors).toEqual([]);
    });

    it.runIf(isPosix && hasCommand("python3"))(
      "explains a missing or non-executable agy in plain words",
      async () => {
        const hermetic = (setup: (binDir: string) => void) => {
          const { binDir, env } = makeEnv();
          fs.rmSync(path.join(binDir, "agy"));
          setup(binDir);
          return { ...env, PATH: binDir };
        };
        const missing = spawnCliTty(
          [],
          hermetic(() => {}),
        );
        const denied = spawnCliTty(
          [],
          hermetic((binDir) => fs.writeFileSync(path.join(binDir, "agy"), "#!/bin/sh\n", { mode: 0o644 })),
        );
        const codes = await Promise.all([missing, denied].map(async (run) => (await run.exited).code));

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

    it.runIf(isPosix && hasCommand("python3"))(
      "honours NO_COLOR for every color, not only themed ones",
      async () => {
        const { recordFile, env } = makeEnv({ NO_COLOR: "1", COLORTERM: "truecolor" });
        delete env.FORCE_COLOR;
        const proc = spawnCliTty([], { ...env, FAKE_AGY_RECORD_FILE: recordFile });
        await vi.waitFor(
          () => {
            const text = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "";
            expect(text).toContain("session/new");
            expect(proc.getStdout()).toContain("\x1b[?1049h");
            expect(stripVTControlCharacters(proc.getStdout())).toMatch(PROMPT_PLACEHOLDER_RE);
          },
          { timeout: 8000 },
        );
        proc.child.kill("SIGTERM");
        expect((await proc.exited).code).toBe(EXIT_CODE_SIGTERM);
        expect(proc.getStdout()).toContain("\x1b[?1049h");
        expect(proc.getStdout()).not.toMatch(COLOR_SGR);
      },
      15_000,
    );

    it("stops the client when setup fails after it was created", async () => {
      const stateDir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-abort-")));
      const server = new FakeAgyServer();
      const stop = vi.fn();
      const quotaDispose = vi.fn();
      const errors: string[] = [];
      await main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
          createClient: (options) => {
            const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
            const origStop = client.stop.bind(client);
            client.stop = async () => {
              stop();
              await origStop();
            };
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
      expect(stop).toHaveBeenCalledTimes(1);
      expect(quotaDispose).toHaveBeenCalledTimes(1);
      expect(server.invariantErrors).toEqual([]);
    });
  });
});

describe("CLI signals and crash teardown (in-process main)", () => {
  const EVENTS = ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection", "exit"] as const;
  type Listener = (...args: unknown[]) => void;
  const listenersOf = (event: (typeof EVENTS)[number]) => process.listeners(event as "exit") as unknown as Listener[];
  let before = new Map<string, Listener[]>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    before = new Map(EVENTS.map((e) => [e, listenersOf(e)]));
  });
  afterEach(() => {
    for (const e of EVENTS) {
      for (const l of listenersOf(e)) if (!before.get(e)!.includes(l)) process.off(e, l);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.exitCode = undefined;
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const handlerFor = (event: (typeof EVENTS)[number]): Listener => {
    const added = listenersOf(event).filter((l) => !before.get(event)!.includes(l));
    expect(added).toHaveLength(1);
    return added[0]!;
  };

  function startMain(
    stopImpl?: (originalStop: () => Promise<void>) => Promise<void>,
    extra: {
      handlers?: FakeAgyHandlers;
      env?: NodeJS.ProcessEnv;
      checkAgyAvailability?: NonNullable<Parameters<typeof main>[2]>["checkAgyAvailability"];
      onClient?: (options: ConstructorParameters<typeof AcpClient>[0]) => void;
      localHistoryStore?: LocalHistoryStore;
    } = {},
  ) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-signals-"));
    tempDirs.push(stateDir);
    const events: string[] = [];
    const exits: number[] = [];
    const errs: string[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      exits.push(code);
    }) as never);
    const server = new FakeAgyServer(extra.handlers);
    let renders = 0;
    let releaseInk!: () => void;
    const inkExit = new Promise<number>((r) => (releaseInk = () => r(0)));
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let written = "";
    stdout.on("data", (c: Buffer) => (written += c.toString()));
    let firstLaunch: boolean | undefined;
    let channel: InternalErrorChannel | undefined;
    const done = main(
      [],
      { XDG_STATE_HOME: stateDir, ...extra.env },
      {
        checkAgyAvailability: extra.checkAgyAvailability ?? (async () => ({ ok: true, version: "1.5.25" })),
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
        createClient: (options) => {
          extra.onClient?.(options);
          const c = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
          const origStop = c.stop.bind(c);
          c.stop = async () => {
            events.push("client.stop");
            await (stopImpl ? stopImpl(origStop) : origStop());
          };
          return c;
        },
        quotaManager: {
          start() {},
          dispose: () => events.push("quota.dispose"),
          getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        stderr: (m) => errs.push(m),
        ...(extra.localHistoryStore ? { localHistoryStore: extra.localHistoryStore } : {}),
        stdin: { isTTY: true },
        stdout: stdout as unknown as NodeJS.WriteStream,
        render: (element) => {
          renders += 1;
          firstLaunch = (element.props as { firstLaunch: boolean }).firstLaunch;
          channel = (element as { props: { internalErrors?: InternalErrorChannel } }).props.internalErrors;
          return {
            unmount: () => events.push("unmount"),
            waitUntilExit: () => inkExit,
            rerender() {},
            cleanup() {},
            clear() {},
            waitUntilRenderFlush: async () => {},
          } as never;
        },
      },
    );
    const rendered = () => vi.waitFor(() => expect(written).toContain(ENABLE_SGR_MOUSE));
    const terminalRestored = () => {
      const tail = written.slice(written.lastIndexOf(ENABLE_SGR_MOUSE));
      return tail.includes(DISABLE_SGR_MOUSE) && tail.includes(ENABLE_AUTOWRAP);
    };
    const internalErrors = (): InternalErrorChannel => {
      expect(channel).toBeDefined();
      return channel!;
    };
    return {
      done,
      events,
      exits,
      errs,
      server,
      releaseInk,
      rendered,
      terminalRestored,
      internalErrors,
      stdout,
      written: () => written,
      renders: () => renders,
      firstLaunch: () => firstLaunch,
    };
  }

  it.each([
    [null, null, true],
    ["config.json", "{}", false],
    ["config.json", "{broken", false],
    ["config.json", null, false],
    ["history.json", "[]", false],
    ["open-sessions.json", "{}", false],
    ["sessions.json", "{}", false],
    ["stats.jsonl", "{}", false],
  ] as const)("detects first launch before opening stores with %s (%s)", async (name, data, expected) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-first-"));
    tempDirs.push(home);
    const dir = path.join(home, "supergravity");
    fs.mkdirSync(dir);
    if (name && data !== null) fs.writeFileSync(path.join(dir, name), data);
    else if (name) fs.mkdirSync(path.join(dir, name));
    const t = startMain(undefined, { env: { XDG_STATE_HOME: home } });
    await t.rendered();
    t.releaseInk();
    await t.done;
    expect(t.server.invariantErrors).toEqual([]);
    expect(t.firstLaunch()).toBe(expected);
  });

  it("SIGINT restores the terminal, disposes quota before client.stop, exits 130; a second signal forces exit; listeners are removed", async () => {
    const t = startMain();
    await t.rendered();
    const onSigint = handlerFor("SIGINT");
    onSigint("SIGINT");
    expect(t.terminalRestored()).toBe(true);
    onSigint("SIGINT");
    expect(t.exits).toEqual([EXIT_CODE_SIGINT]);
    await vi.waitFor(() => expect(t.exits.slice(0, 2)).toEqual([EXIT_CODE_SIGINT, EXIT_CODE_SIGINT]));
    expect(new Set(t.exits)).toEqual(new Set([EXIT_CODE_SIGINT]));
    expect(t.events.slice(0, 3)).toEqual(["unmount", "quota.dispose", "client.stop"]);

    t.releaseInk();
    await t.done;
    for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
    expect(t.server.invariantErrors).toEqual([]);
  });

  it("SIGHUP tears down like SIGTERM and exits 129, with no resume hint; a write error on the lost terminal does not change the exit code", async () => {
    let releaseStop!: () => void;
    const stopHeld = new Promise<void>((r) => (releaseStop = r));
    let store!: SessionStore;
    const t = startMain(
      async (stop) => {
        await stopHeld;
        await stop();
      },
      { onClient: (options) => (store = options.store) },
    );
    await t.rendered();
    store.beginTurn(sid("s-1"), "hi");
    store.completeTurn(sid("s-1"), "end_turn", {});
    handlerFor("SIGHUP")("SIGHUP");
    expect(t.terminalRestored()).toBe(true);
    expect(() => t.stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }))).not.toThrow();
    t.releaseInk();
    await vi.waitFor(() => expect(t.events.filter((e) => e === "unmount")).toHaveLength(2));
    expect(t.written()).not.toMatch(/resume/);
    releaseStop();
    await vi.waitFor(() => expect(t.exits).toEqual([EXIT_CODE_SIGHUP]));
    expect(t.events.slice(0, 3)).toEqual(["unmount", "quota.dispose", "client.stop"]);
    await t.done;
    for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
    expect(t.server.invariantErrors).toEqual([]);
  });

  it.each([
    { signal: "SIGTERM", code: EXIT_CODE_SIGTERM, held: "rejected by the teardown" },
    { signal: "SIGHUP", code: EXIT_CODE_SIGHUP, held: "rejected by the teardown" },
    { signal: "SIGTERM", code: EXIT_CODE_SIGTERM, held: "answered during the teardown" },
  ] as const)(
    "$signal while session/new is held ($held): one teardown, Starting line erased, no startup error, never mounts",
    async ({ signal, code, held }) => {
      let answerHeld: (() => void) | undefined;
      let created = false;
      let activated = false;
      const t = startMain(
        async (originalStop) => {
          if (held === "answered during the teardown") {
            answerHeld!();
            await vi.waitFor(() => expect(created).toBe(true));
          }
          await originalStop();
        },
        {
          handlers: {
            onSessionNew: (msg, child) => {
              answerHeld = () => child.respond(msg.id!, defaultSessionNewPayload("s-late"));
            },
          },
          onClient: (options) => {
            const upsert = options.store.upsertSession.bind(options.store);
            options.store.upsertSession = (session) => {
              if (session.sessionId === "s-late") created = true;
              return upsert(session);
            };
            const setActive = options.store.setActiveSession.bind(options.store);
            options.store.setActiveSession = (id) => {
              activated = true;
              setActive(id);
            };
          },
        },
      );
      await vi.waitFor(() => expect(answerHeld).toBeDefined());
      expect(t.written()).toContain("Starting agy acp");
      handlerFor(signal)(signal);
      await t.done;
      expect(t.exits).toEqual([code]);
      expect(t.events.filter((e) => e === "client.stop")).toHaveLength(1);
      expect(t.errs).toEqual([]);
      expect(t.renders()).toBe(0);
      const afterStarting = t.written().slice(t.written().indexOf("Starting agy acp"));
      expect(afterStarting).toContain("\r\u001b[2K");
      expect(created).toBe(held === "answered during the teardown");
      expect(activated).toBe(false);
      for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
      expect(t.server.invariantErrors).toEqual([]);
    },
  );

  it("SIGTERM with a hung client.stop exits 143 exactly at the 5 s teardown deadline", async () => {
    const t = startMain(() => new Promise(() => {}));
    await t.rendered();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    handlerFor("SIGTERM")("SIGTERM");
    expect(t.terminalRestored()).toBe(true);
    expect(t.events).toEqual(["unmount", "quota.dispose", "client.stop"]);
    vi.advanceTimersByTime(4999);
    expect(t.exits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.exits).toEqual([EXIT_CODE_SIGTERM]);
    t.releaseInk();
    expect(t.server.invariantErrors).toEqual([]);
  });

  it("bounds state-file exit flushing when a lock is held and still restores the terminal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-flush-"));
    tempDirs.push(dir);
    const histFile = path.join(dir, "history.json");
    const historyStore = createLocalHistoryStore(histFile, () => 1, { retryDelaysMs: [10] });
    const held = tryAcquireFileLock(histFile);
    expect(held.status).toBe("acquired");
    if (held.status !== "acquired") return;

    try {
      historyStore.record("pending-on-exit", "/workspace/app");
      const t = startMain(undefined, { localHistoryStore: historyStore });
      await t.rendered();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      t.releaseInk();
      await vi.advanceTimersByTimeAsync(600);
      await t.done;
      expect(t.terminalRestored()).toBe(true);
      expect(loadPromptHistory(histFile)).toEqual([]);
      for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
      expect(t.server.invariantErrors).toEqual([]);
    } finally {
      held.handle.release();
    }
  });

  it("an uncaught exception restores the terminal, prints the crash and exits 1", async () => {
    const t = startMain();
    await t.rendered();
    handlerFor("uncaughtException")(new Error("kaboom"));
    expect(t.exits).toEqual([1]);
    expect(t.terminalRestored()).toBe(true);
    expect(t.events).toEqual(["unmount", "quota.dispose"]);
    expect(t.errs.join("\n")).toMatch(/sgy: crashed: .*kaboom/);
    t.releaseInk();
    await t.done;
    expect(t.events).not.toContain("client.stop");
    for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
    expect(t.server.invariantErrors).toEqual([]);
  });

  it("an unhandled rejection is reported to the UI and the CLI keeps running", async () => {
    const secret = "synthetic-token-0123456789abcdef";
    let logPath: string | null | undefined;
    const t = startMain(undefined, {
      onClient: ({ debugLogger }) => {
        logPath = debugLogger?.filePath;
        debugLogger?.redact(secret);
      },
    });
    await t.rendered();
    handlerFor("unhandledRejection")("plain-reason");
    expect(t.exits).toEqual([]);
    expect(t.events).toEqual([]);
    expect(t.terminalRestored()).toBe(false);
    const seen: string[][] = [];
    const unsubscribe = t.internalErrors().subscribe((messages) => seen.push([...messages]));
    expect(seen).toEqual([["plain-reason"]]);
    handlerFor("unhandledRejection")(`failed ${secret}`);
    expect(seen.at(-1)).toEqual(["failed [redacted]"]);
    expect(logPath).toBeNull();
    unsubscribe();
    t.releaseInk();
    await t.done;
    expect(t.events).toContain("client.stop");
    expect(t.exits).toEqual([]);
    for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
    expect(t.server.invariantErrors).toEqual([]);
  });

  it.each([true, false])("reports invalid store snapshots only in interactive debug mode (%s)", async (debug) => {
    let store!: SessionStore;
    const t = startMain(undefined, {
      env: { SUPERGRAVITY_DEBUG: debug ? "1" : "0" },
      onClient: (options) => {
        store = options.store;
      },
    });
    await t.rendered();
    const seen: string[] = [];
    t.internalErrors().subscribe((messages) => seen.push(...messages));
    store.setPendingPermission(store.getActiveSessionId()!, {
      sessionId: sid("private-other-id"),
      toolCallId: "private-tool",
      title: "private-title",
      options: [],
    });
    t.releaseInk();
    await t.done;
    expect(t.server.invariantErrors).toEqual([]);
    expect(seen).toHaveLength(debug ? 1 : 0);
    if (debug) {
      const logPath = t.errs.join("\n").match(/Supergravity debug log: (.+)/)?.[1];
      const log = fs.readFileSync(logPath!, "utf8");
      expect(log).toContain("invariant_violation");
      expect(log + seen.join("")).not.toContain("private-");
    }
  });

  it("logs each rejection with debug on, redacted, while the UI sees a repeat once; early ones wait for the logger", async () => {
    const secret = "s3cr3t-token-0123456789abcdef";
    const t = startMain(undefined, {
      env: { SUPERGRAVITY_DEBUG: "1" },
      onClient: (options) => options.debugLogger?.redact(secret),
    });
    expect(listenersOf("unhandledRejection").length).toBe(before.get("unhandledRejection")!.length + 1);
    const onRejection = listenersOf("unhandledRejection").at(-1)!;
    onRejection(new Error("early before the logger"));
    await t.rendered();
    onRejection(new Error(`leaked ${secret}\n    at stack frame`));
    onRejection(new Error(`leaked ${secret}\n    at stack frame`));
    const seen: string[][] = [];
    t.internalErrors().subscribe((messages) => seen.push([...messages]));
    t.releaseInk();
    await t.done;

    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(2);
    expect(seen[0]![0]).toContain("early before the logger");
    expect(seen[0]![1]).toContain("leaked [redacted]");
    expect(seen.flat().join("\n")).not.toContain(secret);
    expect(seen.flat().join("\n")).not.toContain("stack frame");
    const logPath = t.errs.join("\n").match(/Supergravity debug log: (.+)/)?.[1];
    const log = fs.readFileSync(logPath!, "utf8");
    const records = log
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { payload: { event?: string; message?: string; stack?: string } })
      .filter((r) => r.payload.event === "unhandled_rejection");
    expect(records).toHaveLength(3);
    expect(records[0]!.payload.message).toContain("early before the logger");
    expect(records[1]!.payload.stack).toBeTruthy();
    expect(log).not.toContain(secret);
    expect(t.server.invariantErrors).toEqual([]);
  });

  it("removes its rejection handler when agy is unavailable", async () => {
    const t = startMain(undefined, {
      handlers: {
        onInitialize: (msg, child) => child.respondError(msg.id!, -32603, "spawn failed"),
      },
      checkAgyAvailability: async () => ({ ok: false, error: "agy missing" }),
    });
    await t.done;
    expect(t.server.invariantErrors).toEqual([]);
    for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
  });

  it.each([
    {
      row: "createClient throws synchronously",
      stage: "createClient",
      ignoreSigterm: false,
      expectedError: /client factory failed/,
      expectClientStop: false,
      expectChildSpawned: false,
    },
    {
      row: "quotaManager.start throws synchronously",
      stage: "quotaStart",
      ignoreSigterm: false,
      expectedError: /probe setup failed/,
      expectClientStop: true,
      expectChildSpawned: true,
    },
    {
      row: "agy initialize rejects through the injected client",
      stage: "initialize",
      ignoreSigterm: false,
      expectedError: /init boom/,
      expectClientStop: true,
      expectChildSpawned: true,
    },
    {
      row: "agy initialize rejects with a stubborn child that ignores SIGTERM",
      stage: "initialize",
      ignoreSigterm: true,
      expectedError: /init boom/,
      expectClientStop: true,
      expectChildSpawned: true,
    },
    {
      row: "session/new rejects with an auth error through the injected client",
      stage: "sessionNew",
      ignoreSigterm: false,
      expectedError: /agy acp --login/,
      expectClientStop: true,
      expectChildSpawned: true,
    },
  ] as const)(
    "disposes partial initialization without leaving listeners, probes, or child processes when $row",
    async ({ stage, ignoreSigterm, expectedError, expectClientStop, expectChildSpawned }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-partial-"));
      tempDirs.push(stateDir);
      const events: string[] = [];
      const errs: string[] = [];
      let capturedStore: SessionStore | undefined;
      let storeDisposed = false;
      const exitedChildren = new WeakSet<object>();
      const server = new FakeAgyServer({
        onSpawn: (child) => {
          if (ignoreSigterm) child.ignoreSigterm = true;
          child.once("exit", () => exitedChildren.add(child));
        },
        ...(stage === "initialize"
          ? {
              onInitialize: (msg, child) => child.respondError(msg.id!, -32603, "init boom"),
            }
          : {}),
        ...(stage === "sessionNew"
          ? {
              onSessionNew: (msg, child) => child.respondError(msg.id!, -32000, "auth required"),
            }
          : {}),
      });
      const localMetaStore = {
        getAll: () => ({}),
        getSessionMeta: () => undefined,
        setSessionMeta: () => ({}),
        setSessionTitleOverride: () => ({}),
        setSessionColorOverride: () => ({}),
        setSessionAdditionalDirectories: () => ({}),
        setSessionSettings: () => ({}),
        flush: vi.fn(async () => true),
        flushSync: vi.fn(() => true),
        dispose: vi.fn(() => events.push("meta.dispose")),
      } as unknown as LocalSessionMetaStore;
      const openSessionsStore = {
        getForWorkspace: () => [],
        upsert: () => [],
        remove: () => [],
        flush: vi.fn(async () => true),
        flushSync: vi.fn(() => true),
        dispose: vi.fn(() => events.push("open.dispose")),
      } as unknown as LocalOpenSessionsStore;
      const localHistoryStore = {
        list: () => [],
        record: () => {},
        flush: vi.fn(async () => true),
        flushSync: vi.fn(() => true),
        dispose: vi.fn(() => events.push("history.dispose")),
      } as unknown as LocalHistoryStore;
      const statsStore = {
        getTurns: () => [],
        recordTurn: () => {},
        subscribe: () => () => {},
        flushSync: vi.fn(() => events.push("stats.flushSync")),
      } as unknown as LocalStatsStore;
      const quotaDispose = vi.fn(() => events.push("quota.dispose"));
      const clientStopped = vi.fn(() => events.push("client.stopped"));
      const render = vi.fn();

      await main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
          localMetaStore,
          openSessionsStore,
          localHistoryStore,
          statsStore,
          quotaManager: {
            start: () => {
              if (stage === "quotaStart") throw new Error("probe setup failed");
            },
            dispose: quotaDispose,
            getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
            subscribe: () => () => {},
          } as unknown as QuotaManager,
          createClient: (options) => {
            capturedStore = options.store;
            const origDispose = options.store.dispose.bind(options.store);
            options.store.dispose = () => {
              storeDisposed = true;
              origDispose();
            };
            if (stage === "createClient") throw new Error("client factory failed");
            const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
            const origStop = client.stop.bind(client);
            client.stop = async () => {
              clientStopped();
              await origStop();
            };
            const origStopSync = client.stopSync.bind(client);
            client.stopSync = () => {
              clientStopped();
              origStopSync();
            };
            return client;
          },
          stderr: (m) => errs.push(m),
          stdin: { isTTY: true },
          stdout: fakeTtyStdout(),
          render: render as never,
        },
      );

      expect(process.exitCode).toBe(1);
      expect(errs.join("\n")).toMatch(expectedError);
      expect(render).not.toHaveBeenCalled();
      expect(quotaDispose).toHaveBeenCalledTimes(1);
      expect(localMetaStore.dispose).toHaveBeenCalledTimes(1);
      expect(openSessionsStore.dispose).toHaveBeenCalledTimes(1);
      expect(localHistoryStore.dispose).toHaveBeenCalledTimes(1);
      expect(statsStore.flushSync).toHaveBeenCalledTimes(1);
      expect(capturedStore).toBeDefined();
      expect(storeDisposed).toBe(true);
      if (expectClientStop) {
        expect(clientStopped).toHaveBeenCalledTimes(1);
        expect(events.indexOf("quota.dispose")).toBeLessThan(events.indexOf("client.stopped"));
      } else {
        expect(clientStopped).not.toHaveBeenCalled();
      }
      if (expectChildSpawned) {
        expect(server.children.length).toBeGreaterThan(0);
        for (const child of server.children) {
          await vi.waitFor(() =>
            expect(exitedChildren.has(child) || child.exitCode !== null || child.signalCode !== null).toBe(true),
          );
          if (ignoreSigterm) {
            expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
            expect(child.signalCode).toBe("SIGKILL");
          }
        }
      }
      expect(server.invariantErrors).toEqual([]);
      for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
    },
  );

  it.each([
    { stage: "preflight", signal: "SIGINT", code: EXIT_CODE_SIGINT },
    { stage: "initialize", signal: "SIGTERM", code: EXIT_CODE_SIGTERM },
    { stage: "initialize", signal: "SIGHUP", code: EXIT_CODE_SIGHUP },
  ] as const)(
    "$signal during startup ($stage): stops probes and child processes, erases Starting, leaves no listeners, never mounts",
    async ({ stage, signal, code }) => {
      const probeReady = Promise.withResolvers<ChildProcess>();
      let probeChild: ChildProcess | undefined;
      let initArrived!: () => void;
      const initReady = new Promise<void>((r) => (initArrived = r));
      try {
        const t = startMain(undefined, {
          ...(stage === "preflight"
            ? {
                handlers: {
                  onInitialize: (msg, child) => child.respond(msg.id!, { protocolVersion: 1 }),
                },
                checkAgyAvailability: (_spawnFn, opts) =>
                  checkAgyAvailability(
                    (() => {
                      const child = spawn(
                        process.execPath,
                        ["-e", 'process.stdout.write("PROBE_READY\\n"); setInterval(() => {}, 1000);'],
                        { stdio: ["ignore", "pipe", "pipe"] },
                      );
                      probeChild = child;
                      child.stdout?.on("data", (chunk: Buffer) => {
                        if (String(chunk).includes("PROBE_READY")) probeReady.resolve(child);
                      });
                      return child;
                    }) as unknown as typeof spawn,
                    { ...opts, killGraceMs: 30 },
                  ),
              }
            : {
                handlers: {
                  onInitialize: () => {
                    initArrived();
                  },
                },
              }),
        });
        if (stage === "preflight") {
          const spawned = await probeReady.promise;
          expect(t.written()).toContain("Starting agy acp");
          handlerFor(signal)(signal);
          await t.done;
          await vi.waitFor(() => {
            expect(t.exits).toEqual([code]);
            expect(spawned.exitCode !== null || spawned.signalCode !== null).toBe(true);
          });
          if (spawned.pid !== undefined) expect(isAlive(spawned.pid)).toBe(false);
        } else {
          await initReady;
          expect(t.written()).toContain("Starting agy acp");
          handlerFor(signal)(signal);
          await t.done;
          expect(t.exits).toEqual([code]);
        }
        expect(t.errs).toEqual([]);
        expect(t.renders()).toBe(0);
        const afterStarting = t.written().slice(t.written().indexOf("Starting agy acp"));
        expect(afterStarting).toContain("\r\u001b[2K");
        expect(t.events.slice(0, 2)).toEqual(["quota.dispose", "client.stop"]);
        expect(t.server.children.length).toBeGreaterThan(0);
        for (const child of t.server.children) {
          expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        }
        expect(t.server.invariantErrors).toEqual([]);
        for (const e of EVENTS) expect(listenersOf(e)).toEqual(before.get(e));
      } finally {
        if (probeChild && probeChild.exitCode === null && probeChild.signalCode === null) {
          try {
            probeChild.kill("SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.each<{
    name: string;
    argv: string[];
    tty?: boolean;
    cwdThrows?: boolean;
    expectedCode: number | undefined;
    expectOut?: RegExp;
    expectErr?: RegExp;
    deps?: Partial<Parameters<typeof main>[2]>;
  }>([
    {
      name: "--help prints usage and resolved state dir",
      argv: ["--help"],
      expectedCode: undefined,
      expectOut: /Usage: sgy \[options\][\s\S]*supergravity/,
    },
    {
      name: "--version prints sgy semver",
      argv: ["--version"],
      expectedCode: undefined,
      expectOut: /^sgy \d+\.\d+\.\d+\n$/,
    },
    {
      name: "unknown flag exits 2",
      argv: ["--not-a-real-flag"],
      expectedCode: 2,
      expectErr: /sgy:.*--not-a-real-flag/,
    },
    {
      name: "missing --cwd exits 2",
      argv: ["--cwd", "/nonexistent-sgy-inproc-dir"],
      expectedCode: 2,
      expectErr: /sgy:.*--cwd/,
    },
    {
      name: "valid --cwd without TTY exits 2",
      argv: ["--cwd", os.tmpdir()],
      tty: false,
      expectedCode: 2,
      expectErr: /interactive terminal/,
    },
    {
      name: "vanished process.cwd exits 1",
      argv: [],
      tty: true,
      cwdThrows: true,
      expectedCode: 1,
      expectErr: /current folder no longer exists/,
    },
    {
      name: "doctor healthy runs in-process without TTY and falls back when process.cwd throws",
      argv: ["doctor"],
      tty: false,
      cwdThrows: true,
      expectedCode: undefined,
      expectOut: /Supergravity doctor — all required checks passed/,
      deps: {
        runDoctor: async () => ({
          ok: true,
          checks: [{ id: "agy", label: "agy", required: true, status: "ok", detail: "v1.5.25" }],
        }),
      },
    },
    {
      name: "doctor failure sets exitCode 1 in-process",
      argv: ["doctor"],
      tty: false,
      expectedCode: 1,
      expectOut: /Supergravity doctor — required checks failed/,
      deps: {
        runDoctor: async () => ({
          ok: false,
          checks: [{ id: "agy", label: "agy", required: true, status: "fail", detail: "missing" }],
        }),
      },
    },
  ])(
    "in-process main pre-boot path: $name",
    async ({ argv, tty = false, cwdThrows, expectedCode, expectOut, expectErr, deps }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-preboot-"));
      tempDirs.push(stateDir);
      if (cwdThrows) {
        vi.spyOn(process, "cwd").mockImplementation(() => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        });
      }
      const stdout = Object.assign(new PassThrough(), { isTTY: tty, columns: 80, rows: 24 });
      let out = "";
      stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      const errs: string[] = [];
      await main(
        argv,
        { XDG_STATE_HOME: stateDir },
        {
          stdin: { isTTY: tty },
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: (msg) => errs.push(msg),
          ...deps,
        },
      );
      expect(process.exitCode).toBe(expectedCode);
      if (expectOut) expect(out).toMatch(expectOut);
      if (expectErr) expect(errs.join("\n")).toMatch(expectErr);
    },
  );

  it.each([
    {
      name: "auth login guidance passes through verbatim",
      thrown: new Error("Please sign in with `agy acp --login` first"),
      expected: /agy acp --login/,
    },
    {
      name: "generic startup crash is formatted cleanly",
      thrown: new Error("detectTerminalBackground exploded"),
      expected: /detectTerminalBackground exploded/,
    },
  ])("in-process main catch block formats thrown startup failures: $name", async ({ thrown, expected }) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-catch-"));
    tempDirs.push(stateDir);
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    const errs: string[] = [];
    const server = new FakeAgyServer();
    await main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        stdin: { isTTY: true },
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: (msg) => errs.push(msg),
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
        quotaManager: {
          start() {},
          dispose() {},
          getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
        detectTerminalBackground: async () => {
          throw thrown;
        },
      },
    );
    expect(process.exitCode).toBe(1);
    expect(errs.join("\n")).toMatch(expected);
    expect(server.invariantErrors).toEqual([]);
  });

  it("buffers up to five early unhandled rejections before debugLogger initializes and handles early SIGHUP cleanly", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-early-rej-"));
    tempDirs.push(stateDir);
    const exits: number[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      exits.push(code);
    }) as never);
    const server = new FakeAgyServer();
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    const errs: string[] = [];
    const inkExit = Promise.withResolvers<number>();
    const done = main(
      ["--debug"],
      { XDG_STATE_HOME: stateDir },
      {
        stdin: { isTTY: true },
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: (msg) => errs.push(msg),
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
        quotaManager: {
          start() {},
          dispose() {},
          getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        detectTerminalBackground: async () => "dark",
        render: () =>
          ({
            unmount() {},
            waitUntilExit: () => inkExit.promise,
            rerender() {},
            cleanup() {},
            clear() {},
          }) as unknown as ReturnType<typeof inkRender>,
      },
    );

    const rejHandler = handlerFor("unhandledRejection");
    for (let i = 1; i <= 7; i += 1) {
      rejHandler(new Error(`early-boom-${i}`));
    }

    await vi.waitFor(() => expect(errs.some((line) => line.includes("Supergravity debug log:"))).toBe(true));
    rejHandler(new Error("late-boom"));
    inkExit.resolve(0);
    await done;

    const logLine = errs.find((line) => line.includes("Supergravity debug log:"))!;
    const logPath = logLine.slice(logLine.indexOf("Supergravity debug log:") + "Supergravity debug log:".length).trim();
    const logContent = fs.readFileSync(logPath, "utf8");
    expect(logContent).not.toContain("early-boom-1");
    expect(logContent).not.toContain("early-boom-2");
    expect(logContent).toContain("early-boom-3");
    expect(logContent).toContain("early-boom-7");
    expect(logContent).toContain("late-boom");
    expect(server.invariantErrors).toEqual([]);

    const hupServer = new FakeAgyServer({ onInitialize: () => {} });
    const hupOut = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    const hupDone = main(
      [],
      { XDG_STATE_HOME: stateDir },
      {
        stdin: { isTTY: true },
        stdout: hupOut as unknown as NodeJS.WriteStream,
        stderr: () => {},
        createClient: (options) => new AcpClient({ ...options, spawnFn: hupServer.spawnFn, killGraceMs: 30 }),
        quotaManager: {
          start() {},
          dispose() {},
          getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
        detectTerminalBackground: async () => "dark",
      },
    );
    await vi.waitFor(() => expect(listenersOf("SIGHUP").length).toBeGreaterThan(before.get("SIGHUP")!.length));
    handlerFor("SIGHUP")("SIGHUP");
    expect(exits).toEqual([EXIT_CODE_SIGHUP]);
    expect(() => hupOut.emit("error", Object.assign(new Error("EIO"), { code: "EIO" }))).not.toThrow();
    await hupDone;
    expect(hupServer.invariantErrors).toEqual([]);
  });
});

describe("internal error channel", () => {
  it("queues up to five reports before a subscriber, dropping the oldest, and drains them once", () => {
    const channel = createInternalErrorChannel();
    for (let i = 1; i <= 7; i++) channel.report(`r${i}`);
    const seen: string[][] = [];
    const unsubscribe = channel.subscribe((m) => seen.push([...m]));
    expect(seen).toEqual([["r3", "r4", "r5", "r6", "r7"]]);
    channel.report("r8");
    expect(seen.at(-1)).toEqual(["r8"]);
    unsubscribe();
    channel.report("r9");
    expect(seen).toHaveLength(2);
    channel.subscribe((m) => seen.push([...m]));
    expect(seen.at(-1)).toEqual(["r9"]);
  });

  it("shows the message of a structured rejection and keeps its stack out of the banner", () => {
    const reason = { message: "failed\n    at inner", stack: "stack trace" };
    const channel = createInternalErrorChannel();
    const seen: string[] = [];
    channel.subscribe((messages) => seen.push(...messages));
    const report = describeRejection(reason);
    channel.report(report.message);
    expect(seen).toEqual(["failed"]);
    expect(report.stack).toBe(reason.stack);
  });

  it("drops a repeat for five seconds and sanitizes what it shows", () => {
    let now = 1_000;
    const channel = createInternalErrorChannel({ now: () => now });
    const seen: string[] = [];
    channel.subscribe((m) => seen.push(...m));
    channel.report("same");
    channel.report("same");
    now += 4_999;
    channel.report("same");
    now += 1;
    channel.report("same");
    channel.report(`\u001b]52;c;eA==\u0007colored ${"x".repeat(500)}`);
    expect(seen.slice(0, 2)).toEqual(["same", "same"]);
    expect(seen[2]).not.toMatch(/[\u001b\u0007]/);
    expect(seen[2]!.length).toBeLessThanOrEqual(200);
  });

  it.each<[string, unknown, string]>([
    ["an Error", new Error("boom"), "boom"],
    ["a TypeError", new TypeError("bad"), "TypeError: bad"],
    ["a string", "plain", "plain"],
    ["an object", { code: 7 }, '{"code":7}'],
    ["undefined", undefined, "undefined"],
    [
      "a throwing getter",
      {
        get message() {
          throw new Error("x");
        },
      },
      "[object Object]",
    ],
  ])("describes %s as a rejection reason", (_row, reason, message) => {
    expect(describeRejection(reason).message).toBe(message);
  });
});

describe("bootstrapEngine lifecycle", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const makeQuotaStub = (onDispose?: () => void) =>
    ({
      start: vi.fn(),
      dispose: vi.fn(() => onDispose?.()),
      getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
      subscribe: () => () => {},
    }) as unknown as QuotaManager;

  it.each([
    { argv: ["-c"], want: "abc" },
    { argv: ["-r", "abc"], want: "abc" },
    { argv: ["-r", "abc"], excluded: { archived: true }, want: null },
    { argv: ["-r", "abc"], excluded: { archived: true }, prefixOnly: true, want: null },
    { argv: ["-r", "abc"], excluded: { role: "builder" as const }, want: null },
    { argv: ["--resume", "abc-"], want: "abc-old" },
    { argv: ["-r", "ab"], want: null },
    { argv: ["-r", "outside"], want: null },
    { argv: ["-r", "missing"], want: null },
    { argv: ["-r"], want: null },
    { argv: ["-r", "custom"], want: "abc-old" },
    { argv: ["-r", "nested"], want: "other" },
    { argv: ["-r", "failure"], want: null },
  ])("launches $argv using scoped listed recency and saved settings", async ({ argv, want, excluded, prefixOnly }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-launch-"));
    tempDirs.push(dir);
    const root = wsRoot("/repo/root");
    const localMetaStore = createLocalSessionMetaStore(path.join(dir, "meta.json"));
    if (excluded) localMetaStore.setSessionMeta(sid("abc"), excluded);
    localMetaStore.setSessionMeta(sid("abc-old"), { pinned: true, title: "custom" });
    localMetaStore.setSessionMeta(sid("builder"), { role: "builder" });
    localMetaStore.setSessionMeta(sid("archive"), { archived: true });
    const openSessionsStore = createLocalOpenSessionsStore(path.join(dir, "open.json"));
    for (const id of ["stale", "abc", "other"])
      openSessionsStore.upsert(root, {
        sessionId: sid(id),
        cwd: absPath(id === "other" ? "/outside" : "/repo/root/saved"),
        modeId: "plan",
      });
    const server = new FakeAgyServer({
      onSessionList: (msg, child) =>
        child.respond(msg.id!, {
          sessions: (prefixOnly
            ? ["abc-old"]
            : ["outside", "archive", "builder", "other", "abc-old", "abc", "failure", "bad\nid", "outside-old"]
          ).map((sessionId, index) => ({
            sessionId,
            cwd: sessionId === "outside" ? "/other" : sessionId === "other" ? "/repo/root/nested" : "/repo/root",
            updatedAt: index < 3 || index === 7 ? "2026-05-01" : sessionId === "abc-old" ? "2025-01-01" : "2026-01-01",
          })),
        }),
      onSessionLoad: (msg, child) =>
        msg.params?.sessionId === "failure"
          ? child.respondError(msg.id!, -32000, "load refused")
          : child.respond(msg.id!, defaultSessionNewPayload(String(msg.params?.sessionId))),
    });
    const result = await bootstrapEngine(
      parseCliFlags([...argv, "--effort", "invalid", "--mode", "default", "--", " hello "]),
      {
        launchDir: root,
        env: { XDG_STATE_HOME: dir },
        localMetaStore,
        openSessionsStore,
        resolveWorkspaceRoot: async () => root,
        quotaManager: makeQuotaStub(),
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
      },
    );
    if (!result.ok) throw new Error(result.error);
    try {
      const { engine } = result;
      expect(engine.store.getActiveSessionId()).toBe(want);
      expect(engine.startup?.prompt).toBe(" hello ");
      expect(server.requests.some((r) => r.method === "session/new" || r.method === "session/prompt")).toBe(false);
      if (want) {
        expect(engine.startupWarning).toMatch(/invalid/);
        const { formatResumeHint } = await import("../../src/ui/run-tui.js");
        engine.store.appendSystemMessage(sid(want), "saved");
        expect(formatResumeHint(engine.store)).toContain("-r " + want);
        engine.store.setSessionMetaBatch(sid(want), { archived: true });
        expect(formatResumeHint(engine.store)).toBeNull();
        engine.store.setSessionMetaBatch(sid(want), { archived: false });
        expect(formatResumeHint(engine.store)).toContain("-r " + want);
        expect(server.requests.find((r) => r.method === "session/load")?.params.cwd).toBe(
          want === "abc" ? "/repo/root/saved" : want === "other" ? "/repo/root/nested" : "/repo/root",
        );
        expect(
          server.requests.filter((r) => r.method === "session/set_config_option").map((r) => r.params.value),
        ).toEqual(want === "abc" ? ["plan", "default"] : []);
      } else {
        expect(engine.sessionId).toBeUndefined();
        expect(engine.startup).toMatchObject({ filter: argv[1] ?? "" });
        if (prefixOnly) expect(server.requests.some((r) => r.method === "session/load")).toBe(false);
        if (argv[1] === "failure")
          expect(engine.startup).toMatchObject({ error: expect.stringContaining("load refused") });
      }
    } finally {
      await result.engine.stop();
      expect(server.invariantErrors).toEqual([]);
    }
  });
  it.each([
    {
      row: "resolveLaunchFolders separates launchFolder and workspaceRoot",
      useLaunchFolders: true,
      expectedWorkspace: "/repo/root",
      expectedLaunch: "/repo/root/pkg",
    },
    {
      row: "resolveWorkspaceRoot fallback sets both folders to the root",
      useLaunchFolders: false,
      expectedWorkspace: "/repo/root",
      expectedLaunch: "/repo/root",
    },
  ])(
    "$row, redacts diagnostics, and runs idempotent stop()",
    async ({ useLaunchFolders, expectedWorkspace, expectedLaunch }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-boot-"));
      tempDirs.push(stateDir);
      const server = new FakeAgyServer();
      const redacted: string[] = [];
      const quota = makeQuotaStub();
      let stopCalls = 0;

      const result = await bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root/pkg",
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          ...(useLaunchFolders
            ? {
                resolveLaunchFolders: async () => ({
                  sessionFolder: absPath("/repo/root/pkg"),
                  projectRoot: wsRoot("/repo/root"),
                }),
              }
            : { resolveWorkspaceRoot: async () => wsRoot("/repo/root") }),
          quotaManager: quota,
          createClient: (options) => {
            options.debugLogger.redact("secret-bridge-token");
            const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
            const origStop = client.stop.bind(client);
            client.stop = async () => {
              stopCalls += 1;
              await origStop();
            };
            return client;
          },
          diagnostics: {
            onRedact: (secret) => redacted.push(secret),
          },
        },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.engine.workspaceRoot).toBe(expectedWorkspace);
      expect(result.engine.launchFolder).toBe(expectedLaunch);
      expect(result.engine.store.getActiveSession()?.sessionId).toBe(result.engine.sessionId);
      expect(server.requests.find((r) => r.method === "session/new")?.params.cwd).toBe(expectedLaunch);
      expect(redacted).toEqual(["secret-bridge-token"]);

      await Promise.all([result.engine.stop(), result.engine.stop()]);
      result.engine.stopSync();
      expect(stopCalls).toBe(1);
      expect(quota.dispose).toHaveBeenCalledTimes(1);
      expect(server.invariantErrors).toEqual([]);
    },
  );

  it("stopSync() is authoritative when async stop() is held: completes later stop() and prevents flush after dispose", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-sync-"));
    tempDirs.push(stateDir);
    const server = new FakeAgyServer();
    const events: string[] = [];
    const quota = makeQuotaStub(() => events.push("quota.dispose"));
    const metaDispose = vi.fn(() => events.push("meta.dispose"));
    const historyEvents: string[] = [];
    const statsFlushSync = vi.fn(() => events.push("stats.flushSync"));
    let stopCalls = 0;
    let stopSyncCalls = 0;
    const stopHold = Promise.withResolvers<void>();

    const result = await bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        env: { XDG_STATE_HOME: stateDir },
        launchDir: "/repo/root",
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
        quotaManager: quota,
        localMetaStore: {
          getAll: () => ({}),
          getSessionMeta: () => undefined,
          setSessionMeta: () => ({}),
          setSessionTitleOverride: () => ({}),
          setSessionColorOverride: () => ({}),
          setSessionAdditionalDirectories: () => ({}),
          setSessionSettings: () => ({}),
          flush: vi.fn(async () => {
            events.push("meta.flush");
            return true;
          }),
          flushSync: vi.fn(() => {
            events.push("meta.flushSync");
            return true;
          }),
          dispose: metaDispose,
        } as unknown as LocalSessionMetaStore,
        localHistoryStore: {
          list: () => [],
          record: () => {},
          flush: vi.fn(async () => {
            historyEvents.push("flush");
            return true;
          }),
          flushSync: vi.fn(() => {
            historyEvents.push("flushSync");
            return true;
          }),
          dispose: vi.fn(() => {
            historyEvents.push("dispose");
          }),
        } as unknown as LocalHistoryStore,
        statsStore: {
          getTurns: () => [],
          recordTurn: () => {},
          subscribe: () => () => {},
          flushSync: statsFlushSync,
        } as unknown as LocalStatsStore,
        createClient: (options) => {
          const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
          client.stop = async () => {
            stopCalls += 1;
            await stopHold.promise;
          };
          const origStopSync = client.stopSync.bind(client);
          client.stopSync = () => {
            stopSyncCalls += 1;
            events.push("client.stopSync");
            origStopSync();
          };
          return client;
        },
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const firstStop = result.engine.stop();
    result.engine.stopSync();
    result.engine.stopSync();

    await result.engine.stop();
    expect(stopCalls).toBe(1);
    expect(stopSyncCalls).toBe(1);

    stopHold.resolve();
    await firstStop;

    expect(historyEvents).toEqual(["flushSync", "dispose"]);
    expect(quota.dispose).toHaveBeenCalledTimes(1);
    expect(metaDispose).toHaveBeenCalledTimes(1);
    expect(statsFlushSync).toHaveBeenCalledTimes(1);
    for (const child of server.children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("isolates cleanup failures, falls back to client.stopSync when client.stop rejects, and preserves startup errors", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-isolate-"));
    tempDirs.push(stateDir);
    const server = new FakeAgyServer();
    let stopSyncCalls = 0;
    const disposed: string[] = [];

    const result = await bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        env: { XDG_STATE_HOME: stateDir },
        launchDir: "/repo/root",
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(() => {
            disposed.push("quota");
            throw new Error("quota dispose failed");
          }),
          getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        localMetaStore: {
          getAll: () => ({}),
          getSessionMeta: () => undefined,
          setSessionMeta: () => ({}),
          setSessionTitleOverride: () => ({}),
          setSessionColorOverride: () => ({}),
          setSessionAdditionalDirectories: () => ({}),
          setSessionSettings: () => ({}),
          flush: vi.fn(() => {
            throw new Error("sync flush boom");
          }),
          flushSync: vi.fn(() => true),
          dispose: vi.fn(() => {
            disposed.push("meta");
            throw new Error("meta dispose boom");
          }),
        } as unknown as LocalSessionMetaStore,
        openSessionsStore: {
          getForWorkspace: () => [],
          upsert: () => [],
          remove: () => [],
          flush: vi.fn(async () => {
            disposed.push("open.flush");
            return true;
          }),
          flushSync: vi.fn(() => true),
          dispose: vi.fn(() => {
            disposed.push("open");
          }),
        } as unknown as LocalOpenSessionsStore,
        localHistoryStore: {
          list: () => [],
          record: () => {},
          flush: vi.fn(async () => {
            disposed.push("history.flush");
            return true;
          }),
          flushSync: vi.fn(() => true),
          dispose: vi.fn(() => {
            disposed.push("history");
          }),
        } as unknown as LocalHistoryStore,
        statsStore: {
          getTurns: () => [],
          recordTurn: () => {},
          subscribe: () => () => {},
          flushSync: vi.fn(() => {
            disposed.push("stats");
          }),
        } as unknown as LocalStatsStore,
        createClient: (options) => {
          const origStoreDispose = options.store.dispose.bind(options.store);
          options.store.dispose = () => {
            disposed.push("store");
            origStoreDispose();
          };
          const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
          client.stop = async () => {
            throw new Error("client stop rejected before transport shutdown");
          };
          const origStopSync = client.stopSync.bind(client);
          client.stopSync = () => {
            stopSyncCalls += 1;
            disposed.push("client.stopSync");
            origStopSync();
          };
          return client;
        },
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await result.engine.stop();
    result.engine.stopSync();
    expect(stopSyncCalls).toBe(1);
    expect(disposed).toEqual(
      expect.arrayContaining([
        "quota",
        "client.stopSync",
        "open.flush",
        "history.flush",
        "meta",
        "open",
        "history",
        "stats",
        "store",
      ]),
    );
    for (const child of server.children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
    expect(server.invariantErrors).toEqual([]);

    const rollbackDisposed: string[] = [];
    const failServer = new FakeAgyServer({
      onSessionNew: (msg, child) => child.respondError(msg.id!, -32603, "original startup failure"),
    });
    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root",
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
          quotaManager: {
            start: vi.fn(),
            dispose: vi.fn(() => {
              rollbackDisposed.push("quota");
              throw new Error("teardown quota boom");
            }),
            getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
            subscribe: () => () => {},
          } as unknown as QuotaManager,
          localMetaStore: {
            getAll: () => ({}),
            getSessionMeta: () => undefined,
            setSessionMeta: () => ({}),
            setSessionTitleOverride: () => ({}),
            setSessionColorOverride: () => ({}),
            setSessionAdditionalDirectories: () => ({}),
            setSessionSettings: () => ({}),
            flush: vi.fn(async () => true),
            flushSync: vi.fn(() => true),
            dispose: vi.fn(() => {
              rollbackDisposed.push("meta");
              throw new Error("teardown meta boom");
            }),
          } as unknown as LocalSessionMetaStore,
          localHistoryStore: {
            list: () => [],
            record: () => {},
            flush: vi.fn(async () => true),
            flushSync: vi.fn(() => true),
            dispose: vi.fn(() => {
              rollbackDisposed.push("history");
            }),
          } as unknown as LocalHistoryStore,
          createClient: (options) => new AcpClient({ ...options, spawnFn: failServer.spawnFn, killGraceMs: 30 }),
        },
      ),
    ).rejects.toThrow(/original startup failure/);
    expect(rollbackDisposed).toEqual(["quota", "meta", "history"]);
    for (const child of failServer.children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
    expect(failServer.invariantErrors).toEqual([]);
  });

  it.each([
    { stage: "onDebugLogger", expectClientStop: false, expectQuotaDispose: false },
    { stage: "createClient", expectClientStop: true, expectQuotaDispose: true },
    { stage: "quotaStart", expectClientStop: true, expectQuotaDispose: true },
    { stage: "afterSessionNew", expectClientStop: true, expectQuotaDispose: true },
  ] as const)(
    "makes cancellation terminal when aborted at $stage",
    async ({ stage, expectClientStop, expectQuotaDispose }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-abort-stage-"));
      tempDirs.push(stateDir);
      const controller = new AbortController();
      let clientStopCalls = 0;
      let capturedStore: SessionStore | undefined;
      let loggerClosed = false;
      const quotaDispose = vi.fn();
      const quotaStart = vi.fn(() => {
        if (stage === "quotaStart") controller.abort("aborted in quotaStart");
      });
      const server = new FakeAgyServer({
        ...(stage === "afterSessionNew"
          ? {
              onSessionNew: (msg, child) => {
                child.respond(msg.id!, defaultSessionNewPayload("s-aborted"));
                controller.abort("aborted during session/new");
              },
            }
          : {}),
      });
      fs.mkdirSync(path.join(stateDir, "supergravity"), { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, "supergravity", "config.json"),
        JSON.stringify({ defaultModel: "claude-opus-5-5", defaultEffort: "low" }),
      );

      await expect(
        bootstrapEngine(
          { isolated: false, debug: false, cwd: undefined },
          {
            env: { XDG_STATE_HOME: stateDir },
            launchDir: "/repo/root",
            signal: controller.signal,
            checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
            resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
            quotaManager: {
              start: quotaStart,
              dispose: quotaDispose,
              getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
              subscribe: () => () => {},
            } as unknown as QuotaManager,
            createClient: (options) => {
              capturedStore = options.store;
              if (stage === "createClient") controller.abort("aborted in createClient");
              const client = new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 });
              const origStop = client.stop.bind(client);
              client.stop = async () => {
                clientStopCalls += 1;
                await origStop();
              };
              return client;
            },
            diagnostics: {
              onDebugLogger: (logger) => {
                const origClose = logger.close.bind(logger);
                logger.close = () => {
                  loggerClosed = true;
                  origClose();
                };
                if (stage === "onDebugLogger") controller.abort("aborted in onDebugLogger");
              },
            },
          },
        ),
      ).rejects.toThrow();

      expect(loggerClosed).toBe(true);
      expect(quotaDispose).toHaveBeenCalledTimes(expectQuotaDispose ? 1 : 0);
      expect(clientStopCalls).toBe(expectClientStop ? 1 : 0);
      if (stage === "onDebugLogger" || stage === "createClient") {
        expect(server.requests).toEqual([]);
        expect(server.children).toHaveLength(0);
      } else if (stage === "quotaStart") {
        expect(server.requests.map((r) => r.method)).toEqual(["initialize"]);
        expect(capturedStore?.getActiveSession()).toBeNull();
        for (const child of server.children) {
          expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        }
      } else {
        expect(server.requests.map((r) => r.method)).toEqual(["initialize", "session/new"]);
        expect(capturedStore?.getActiveSession()).toBeNull();
        for (const child of server.children) {
          expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        }
      }
      expect(server.invariantErrors).toEqual([]);
    },
  );

  it("aborts cleanly via AbortSignal before start and while session/new is held, leaving no probes or children", async () => {
    const preAborted = new AbortController();
    preAborted.abort("already stopped");
    const check = vi.fn();
    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          signal: preAborted.signal,
          checkAgyAvailability: check,
          resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
        },
      ),
    ).rejects.toThrow("already stopped");
    expect(check).not.toHaveBeenCalled();

    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-abort-"));
    tempDirs.push(stateDir);
    const controller = new AbortController();
    const quota = makeQuotaStub();
    let sessionNewArrived!: () => void;
    const sessionNewReady = new Promise<void>((r) => (sessionNewArrived = r));
    const server = new FakeAgyServer({
      onSessionNew: () => {
        sessionNewArrived();
      },
    });
    const booting = bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        env: { XDG_STATE_HOME: stateDir },
        launchDir: "/repo/root",
        signal: controller.signal,
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
        quotaManager: quota,
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
      },
    );
    await sessionNewReady;
    controller.abort();
    await expect(booting).rejects.toThrow();
    expect(quota.dispose).toHaveBeenCalledTimes(1);
    expect(server.children.length).toBeGreaterThan(0);
    for (const child of server.children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("aborts held fallback help and folder probes directly and cancels sibling branches on failure", async () => {
    const spawned: ChildProcess[] = [];
    const spawnHeldNode = (onReady: (child: ChildProcess) => void): typeof spawn =>
      (() => {
        const child = spawn(
          process.execPath,
          ["-e", 'process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        spawned.push(child);
        child.stdout?.on("data", (chunk: Buffer) => {
          if (String(chunk).includes("READY")) onReady(child);
        });
        return child;
      }) as unknown as typeof spawn;

    const missingVersionServer = () =>
      new FakeAgyServer({
        onInitialize: (msg, child) => child.respond(msg.id!, { protocolVersion: 1 }),
      });

    try {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-probe-"));
      tempDirs.push(stateDir);
      const controller = new AbortController();
      const probeReady = Promise.withResolvers<ChildProcess>();
      let folderAborted = false;
      const server1 = missingVersionServer();
      const booting = bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root",
          signal: controller.signal,
          quotaManager: makeQuotaStub(),
          createClient: (options) => new AcpClient({ ...options, spawnFn: server1.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: (_s, opts) =>
            checkAgyAvailability(
              spawnHeldNode((c) => probeReady.resolve(c)),
              { ...opts, killGraceMs: 30 },
            ),
          resolveLaunchFolders: (_dir, opts) =>
            new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener(
                "abort",
                () => {
                  folderAborted = true;
                  reject(new Error("folders aborted"));
                },
                { once: true },
              );
            }),
        },
      );
      const probeChild = await probeReady.promise;
      controller.abort("cancel preflight");
      await expect(booting).rejects.toThrow("cancel preflight");
      expect(probeChild.exitCode !== null || probeChild.signalCode !== null).toBe(true);
      if (probeChild.pid !== undefined) expect(isAlive(probeChild.pid)).toBe(false);
      expect(folderAborted).toBe(true);
      expect(server1.invariantErrors).toEqual([]);

      const gitStopped = vi.fn();
      let siblingAborted = false;
      const server2 = missingVersionServer();
      const unavailable = await bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root",
          quotaManager: makeQuotaStub(),
          createClient: (options) => new AcpClient({ ...options, spawnFn: server2.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: async () => ({ ok: false, error: "agy missing" }),
          resolveLaunchFolders: (_dir, opts) => {
            opts?.onTermination?.({
              stop: async () => {
                gitStopped();
              },
              stopSync: () => {
                gitStopped();
              },
            });
            return new Promise(() => {
              opts?.signal?.addEventListener(
                "abort",
                () => {
                  siblingAborted = true;
                },
                { once: true },
              );
            });
          },
        },
      );
      expect(unavailable).toEqual({ ok: false, error: "agy missing" });
      expect(siblingAborted).toBe(true);
      expect(gitStopped).toHaveBeenCalledTimes(1);
      expect(server2.invariantErrors).toEqual([]);

      const probeReady2 = Promise.withResolvers<ChildProcess>();
      const folderFail = Promise.withResolvers<never>();
      const server3 = missingVersionServer();
      const failing = bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root",
          quotaManager: makeQuotaStub(),
          createClient: (options) => new AcpClient({ ...options, spawnFn: server3.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: (_s, opts) =>
            checkAgyAvailability(
              spawnHeldNode((c) => probeReady2.resolve(c)),
              { ...opts, killGraceMs: 30 },
            ),
          resolveLaunchFolders: () => folderFail.promise,
        },
      );
      const probeChild2 = await probeReady2.promise;
      folderFail.reject(new Error("folder lookup boom"));
      await expect(failing).rejects.toThrow("folder lookup boom");
      expect(probeChild2.exitCode !== null || probeChild2.signalCode !== null).toBe(true);
      if (probeChild2.pid !== undefined) expect(isAlive(probeChild2.pid)).toBe(false);
      expect(server3.invariantErrors).toEqual([]);
    } finally {
      for (const child of spawned) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }
    }
  });

  it("validates initialize version, skips healthy help, and runs fallback help once only on missing/malformed version or init failure", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-version-"));
    tempDirs.push(stateDir);

    const runCase = async (options: {
      initVersion?: string;
      initError?: { code: number; message: string };
      helpResult?: Awaited<ReturnType<typeof checkAgyAvailability>>;
    }) => {
      const checkHelp = vi.fn(async () => options.helpResult ?? { ok: true as const, version: "1.5.25" });
      const server = new FakeAgyServer({
        onInitialize: (msg, child) => {
          if (options.initError) {
            child.respondError(msg.id!, options.initError.code, options.initError.message);
          } else {
            child.respond(msg.id!, {
              protocolVersion: 1,
              ...(options.initVersion !== undefined
                ? { agentInfo: { name: "agy", version: options.initVersion } }
                : {}),
              agentCapabilities: { loadSession: true },
            });
          }
        },
      });
      let result: Awaited<ReturnType<typeof bootstrapEngine>> | undefined;
      let thrown: unknown;
      try {
        result = await bootstrapEngine(
          { isolated: false, debug: false, cwd: undefined },
          {
            env: { XDG_STATE_HOME: stateDir },
            launchDir: "/repo/root",
            resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
            quotaManager: makeQuotaStub(),
            checkAgyAvailability: checkHelp,
            createClient: (opts) => new AcpClient({ ...opts, spawnFn: server.spawnFn, killGraceMs: 30 }),
          },
        );
        if (result.ok) await result.engine.stop();
      } catch (err) {
        thrown = err;
      }
      expect(server.invariantErrors).toEqual([]);
      return {
        result,
        thrown,
        helpCalls: checkHelp.mock.calls.length,
        methods: server.requests.map((r) => r.method),
      };
    };

    const healthy = await runCase({ initVersion: "1.5.25" });
    expect(healthy.helpCalls).toBe(0);
    expect(healthy.result?.ok).toBe(true);
    if (healthy.result?.ok) expect(healthy.result.engine.agyVersion).toBe("1.5.25");

    const tooOld = await runCase({ initVersion: "1.4.0" });
    expect(tooOld.helpCalls).toBe(0);
    expect(tooOld.methods).toEqual(["initialize"]);
    expect(tooOld.result).toEqual({
      ok: false,
      error: expect.stringMatching(/Found agy v1\.4\.0[\s\S]*1\.5\.0/),
    });

    const malformedVersionOk = await runCase({
      initVersion: "dev",
      helpResult: { ok: true, version: "1.5.26" },
    });
    expect(malformedVersionOk.helpCalls).toBe(1);
    expect(malformedVersionOk.result?.ok).toBe(true);
    if (malformedVersionOk.result?.ok) expect(malformedVersionOk.result.engine.agyVersion).toBe("1.5.26");

    const versionlessHelpOk = await runCase({
      initVersion: undefined,
      helpResult: { ok: true },
    });
    expect(versionlessHelpOk.helpCalls).toBe(1);
    expect(versionlessHelpOk.result?.ok).toBe(true);
    if (versionlessHelpOk.result?.ok) expect(versionlessHelpOk.result.engine.agyVersion).toBeUndefined();

    const missingVersionHelpTooOld = await runCase({
      initVersion: undefined,
      helpResult: { ok: false, error: "Found agy v1.4.0" },
    });
    expect(missingVersionHelpTooOld.helpCalls).toBe(1);
    expect(missingVersionHelpTooOld.methods).toEqual(["initialize"]);
    expect(missingVersionHelpTooOld.result).toEqual({ ok: false, error: "Found agy v1.4.0" });

    const initFailedHelpFails = await runCase({
      initError: { code: -32603, message: "init crash" },
      helpResult: { ok: false, error: "agy missing on PATH" },
    });
    expect(initFailedHelpFails.helpCalls).toBe(1);
    expect(initFailedHelpFails.result).toEqual({ ok: false, error: "agy missing on PATH" });

    const initFailedHelpOk = await runCase({
      initError: { code: -32000, message: "Authentication required" },
      helpResult: { ok: true, version: "1.5.25" },
    });
    expect(initFailedHelpOk.helpCalls).toBe(1);
    expect(initFailedHelpOk.result).toBeUndefined();
    expect(String(initFailedHelpOk.thrown)).toContain("agy acp --login");

    // Never retry help when aborted during client.start()
    const abortController = new AbortController();
    const checkOnAbort = vi.fn(async () => ({ ok: true as const, version: "1.5.25" }));
    const heldInitServer = new FakeAgyServer({
      onInitialize: () => {
        abortController.abort("stop during init");
      },
    });
    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { XDG_STATE_HOME: stateDir },
          launchDir: "/repo/root",
          signal: abortController.signal,
          resolveWorkspaceRoot: async () => wsRoot("/repo/root"),
          quotaManager: makeQuotaStub(),
          checkAgyAvailability: checkOnAbort,
          createClient: (opts) => new AcpClient({ ...opts, spawnFn: heldInitServer.spawnFn, killGraceMs: 30 }),
        },
      ),
    ).rejects.toThrow("stop during init");
    expect(checkOnAbort).not.toHaveBeenCalled();
    expect(heldInitServer.invariantErrors).toEqual([]);
  });

  it("constructs default QuotaManager with resolved initialize/fallback version and blocks usage below 1.5.22", {
    timeout: 20_000,
  }, async () => {
    const runWithFakeBinary = async (extraEnv: Record<string, string>) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-engine-quota-ver-"));
      tempDirs.push(tmp);
      const binDir = path.join(tmp, "bin");
      const stateHome = path.join(tmp, "state");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(stateHome, { recursive: true });
      installFakeAgyBinary(binDir);
      const recordFile = path.join(tmp, "agy-record.jsonl");
      const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ""}`,
        XDG_STATE_HOME: stateHome,
        LOCALAPPDATA: stateHome,
        FAKE_AGY_RECORD_FILE: recordFile,
        ...extraEnv,
      };
      const result = await bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env,
          launchDir: tmp,
          resolveWorkspaceRoot: async () => wsRoot(tmp),
        },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      try {
        await result.engine.quotaManager.waitForProbes?.();
        const records = (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8") : "")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { event: string });
        return {
          agyVersion: result.engine.agyVersion,
          quotaState: result.engine.quotaManager.getState(),
          helpCount: records.filter((r) => r.event === "help").length,
          usageCount: records.filter((r) => r.event === "usage").length,
        };
      } finally {
        await result.engine.stop();
      }
    };

    const healthy = await runWithFakeBinary({ FAKE_AGY_INIT_VERSION: "1.5.25" });
    expect(healthy.agyVersion).toBe("1.5.25");
    expect(healthy.helpCount).toBe(0);
    expect(healthy.usageCount).toBe(1);

    const belowQuota = await runWithFakeBinary({ FAKE_AGY_INIT_VERSION: "1.5.21" });
    expect(belowQuota.agyVersion).toBe("1.5.21");
    expect(belowQuota.helpCount).toBe(0);
    expect(belowQuota.usageCount).toBe(0);
    expect(belowQuota.quotaState.error).toBe("too_old");

    const fallback = await runWithFakeBinary({ FAKE_AGY_INIT_VERSION: "", FAKE_AGY_HELP: "agy 1.5.25\n" });
    expect(fallback.agyVersion).toBe("1.5.25");
    expect(fallback.helpCount).toBe(1);
    expect(fallback.usageCount).toBe(1);

    for (const malformed of ["1.5.25oops", "1.5.25.4", "1.4.0\u001b[31m"]) {
      const routed = await runWithFakeBinary({
        FAKE_AGY_INIT_VERSION: malformed,
        FAKE_AGY_HELP: "agy 1.5.25\n",
      });
      expect(routed.agyVersion).toBe("1.5.25");
      expect(routed.helpCount).toBe(1);
    }

    const ansiTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-boot-ansi-"));
    tempDirs.push(ansiTmp);
    const ansiStateHome = path.join(ansiTmp, "state");
    fs.mkdirSync(ansiStateHome, { recursive: true });
    const ansiRejected = await bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        env: { ...process.env, XDG_STATE_HOME: ansiStateHome, LOCALAPPDATA: ansiStateHome },
        launchDir: ansiTmp,
        resolveWorkspaceRoot: async () => wsRoot(ansiTmp),
        createClient: ({ store }) =>
          ({
            start: async () => {
              store.setAgentInfo({
                version: "1.4.0\u001b[31m",
                authMethods: [],
                canLogout: false,
                sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
              });
            },
            createSession: async () => {
              throw new Error("should not create session");
            },
            stop: async () => {},
            stopSync: () => {},
          }) as never,
        checkAgyAvailability: async () => ({ ok: false, error: "Found \u001b[31magy v1.4.0\u001b[0m" }),
      },
    );
    expect(ansiRejected.ok).toBe(false);
    if (!ansiRejected.ok) {
      expect(ansiRejected.error).toContain("agy v1.4.0");
      expect(ansiRejected.error).not.toContain("\u001b");
    }
  });

  it("covers cwd resolution, migration warnings, auto-compact, bridge diagnostics, versionless fallback, folder failures, and abort reasons", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-boot-branches-"));
    tempDirs.push(tmp);
    const cwdDir = path.join(tmp, "target");
    const stateHome = path.join(tmp, "state");
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.mkdirSync(path.join(stateHome, "anti-friction"), { recursive: true });
    fs.mkdirSync(path.join(stateHome, "supergravity"), { recursive: true });
    fs.writeFileSync(
      path.join(stateHome, "supergravity", "config.json"),
      JSON.stringify({ autoCompactOverride: "600k", quotaEnabled: false }),
      "utf8",
    );

    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: path.join(tmp, "does-not-exist") },
        { env: { ...process.env, XDG_STATE_HOME: stateHome, LOCALAPPDATA: stateHome } },
      ),
    ).rejects.toThrow();

    const bridgeEvents: unknown[] = [];
    const seenOptions: Array<{ autoCompactOverride?: string }> = [];
    const okRes = await bootstrapEngine(
      { isolated: false, debug: true, cwd: cwdDir },
      {
        env: { ...process.env, XDG_STATE_HOME: stateHome, LOCALAPPDATA: stateHome },
        resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
        checkAgyAvailability: async () => ({ ok: true }),
        diagnostics: {
          onBridgeEvent: (ev) => bridgeEvents.push(ev),
        },
        createClient: ({ store, debugLogger, autoCompactOverride }) => {
          seenOptions.push({ ...(autoCompactOverride ? { autoCompactOverride: autoCompactOverride.normalized } : {}) });
          return {
            start: async () => {
              debugLogger?.log("mcp", { kind: "probe" });
              store.setAgentInfo({
                authMethods: [],
                canLogout: false,
                sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
              });
            },
            createSession: async (folder: string) => {
              const id = sid("s-branches");
              store.upsertSession({
                sessionId: id,
                cwd: absPath(folder),
                additionalDirectories: [],
                status: "idle",
                modelId: "gemini-4-neon",
                availableModels: [],
                modeId: "default",
                availableModes: [],
                thoughtLevel: "medium",
                availableThoughtLevels: [],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                taskSteps: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return id;
            },
            stop: async () => {},
            stopSync: () => {},
          } as never;
        },
      },
    );
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) throw new Error(okRes.error);
    expect(okRes.engine.agyVersion).toBeUndefined();
    expect(okRes.engine.launchAutoCompact?.normalized).toBe("600K");
    expect(seenOptions[0]?.autoCompactOverride).toBe("600K");
    expect(bridgeEvents).toEqual([{ kind: "probe" }]);
    const debugLogPath = okRes.engine.debugLogger.filePath;
    await okRes.engine.stop();
    okRes.engine.stopSync();
    okRes.engine.stopSync();
    if (debugLogPath) {
      expect(fs.readFileSync(debugLogPath, "utf8")).toContain("state_migration_warning");
    }

    const noEnvStateDir = path.join(tmp, "no-env-state");
    fs.mkdirSync(noEnvStateDir, { recursive: true });
    const noEnvRes = await bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        launchDir: cwdDir,
        resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
        checkAgyAvailability: async () => ({ ok: true }),
        localConfigStore: createLocalConfigStore(path.join(noEnvStateDir, "config.json")),
        localMetaStore: createLocalSessionMetaStore(path.join(noEnvStateDir, "sessions.json")),
        openSessionsStore: createLocalOpenSessionsStore(path.join(noEnvStateDir, "open-sessions.json")),
        localHistoryStore: createLocalHistoryStore(path.join(noEnvStateDir, "history.json")),
        statsStore: createLocalStatsStore(path.join(noEnvStateDir, "stats.jsonl")),
        quotaManager: makeQuotaStub(),
        createClient: ({ store }) =>
          ({
            start: async () => {
              store.setAgentInfo({
                authMethods: [],
                canLogout: false,
                sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
              });
            },
            createSession: async (folder: string) => {
              const id = sid("s-no-env");
              store.upsertSession({
                sessionId: id,
                cwd: absPath(folder),
                additionalDirectories: [],
                status: "idle",
                modelId: "gemini-4-neon",
                availableModels: [],
                modeId: "default",
                availableModes: [],
                thoughtLevel: "medium",
                availableThoughtLevels: [],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                taskSteps: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return id;
            },
            stop: async () => {},
            stopSync: () => {},
          }) as never,
      },
    );
    expect(noEnvRes.ok).toBe(true);
    if (!noEnvRes.ok) throw new Error(noEnvRes.error);
    await noEnvRes.engine.stop();

    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { ...process.env, XDG_STATE_HOME: stateHome, LOCALAPPDATA: stateHome },
          launchDir: cwdDir,
          resolveLaunchFolders: async () => {
            throw new Error("folder exploded");
          },
          createClient: () =>
            ({
              start: async () => {
                await Promise.resolve();
              },
              createSession: async () => sid("never"),
              stop: async () => {},
              stopSync: () => {},
            }) as never,
        },
      ),
    ).rejects.toThrow("folder exploded");

    const nonStringAbort = new AbortController();
    nonStringAbort.abort(42);
    await expect(
      bootstrapEngine(
        { isolated: false, debug: false, cwd: undefined },
        {
          env: { ...process.env, XDG_STATE_HOME: stateHome, LOCALAPPDATA: stateHome },
          launchDir: cwdDir,
          signal: nonStringAbort.signal,
        },
      ),
    ).rejects.toThrow("Engine bootstrap aborted");

    let stopDuringBoot: (() => void) | undefined;
    const heldStart = new Promise<void>(() => {});
    const stoppingBoot = bootstrapEngine(
      { isolated: false, debug: false, cwd: undefined },
      {
        env: { ...process.env, XDG_STATE_HOME: stateHome, LOCALAPPDATA: stateHome },
        launchDir: cwdDir,
        resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
        diagnostics: {
          onTeardownReady: (handle) => {
            stopDuringBoot = () => handle.stopSync();
          },
        },
        createClient: () =>
          ({
            start: () => {
              queueMicrotask(() => stopDuringBoot?.());
              return heldStart;
            },
            createSession: async () => sid("never"),
            stop: async () => {},
            stopSync: () => {},
          }) as never,
      },
    );
    await expect(stoppingBoot).rejects.toThrow("Engine bootstrap aborted");
  });
});

describe.concurrent("bounded session driver with fake agy on PATH", () => {
  function makeFakeAgyEnv(extra: Record<string, string | undefined> = {}) {
    const tmp = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-driver-e2e-")));
    const binDir = path.join(tmp, "bin");
    const outerStateHome = path.join(tmp, "outer-state");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(outerStateHome, "anti-friction"), { recursive: true });
    fs.writeFileSync(path.join(outerStateHome, "anti-friction", "sentinel.txt"), "do-not-migrate");
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`);
    } else {
      fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
    }
    const existingPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const recordFile = path.join(tmp, "agy-record.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [existingPathKey]: `${binDir}${path.delimiter}${process.env[existingPathKey] ?? ""}`,
      XDG_STATE_HOME: outerStateHome,
      FAKE_AGY_RECORD_FILE: recordFile,
      ...extra,
    };
    return { tmp, outerStateHome, recordFile, env };
  }

  function recordedPids(recordFile: string): number[] {
    if (!fs.existsSync(recordFile)) return [];
    const pids: number[] = [];
    for (const line of fs.readFileSync(recordFile, "utf8").split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line) as { event?: string; pid?: number };
      if (entry.event === "spawn" && typeof entry.pid === "number") pids.push(entry.pid);
    }
    return pids;
  }

  it("starts in an isolated temp state home and disposable workspace, sends, resumes after restart, and cleans up", {
    timeout: 30_000,
  }, async () => {
    const { outerStateHome, recordFile, env } = makeFakeAgyEnv({
      FAKE_AGY_PROMPT_REPLY: "pong from fake agy",
    });
    const driver = createSessionDriver({
      env,
      debug: true,
      settings: { modelId: "gemini-4-neon", effort: "high", modeId: "plan" },
      signals: false,
    });

    const started = await driver.start();
    const isolation = driver.isolation!;
    expect(isolation.stateHome).not.toBe(outerStateHome);
    expect(isolation.workspaceDir).not.toBe(isolation.stateHome);
    expect(isolation.workspaceDir.startsWith(isolation.stateHome)).toBe(false);
    expect(fs.existsSync(isolation.stateDir)).toBe(true);
    expect(fs.existsSync(isolation.workspaceDir)).toBe(true);
    expect(fs.existsSync(path.join(outerStateHome, "anti-friction", "sentinel.txt"))).toBe(true);
    expect(fs.existsSync(path.join(outerStateHome, "supergravity"))).toBe(false);
    expect(driver.engine?.debugLogger.filePath?.startsWith(isolation.stateDir)).toBe(true);

    const turn = await driver.send("ping");
    expect(turn.parentReleased).toBe(true);
    expect(turn.status).toBe("done");
    expect(turn.output).toBe("pong from fake agy");
    const outputEvent = await driver.waitFor("output");
    expect(outputEvent.text).toContain("pong from fake agy");

    const firstSessionId = started.sessionId;
    const restarted = await driver.restart();
    expect(restarted.stateHome).toBe(isolation.stateHome);
    const resumed = await driver.resume(firstSessionId);
    expect(resumed.sessionId).toBe(firstSessionId);
    expect(driver.sessionId).toBe(firstSessionId);

    const pids = recordedPids(recordFile);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    await driver.stop();

    for (const pid of pids) {
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
    }
    expect(fs.existsSync(isolation.stateHome)).toBe(false);
    expect(fs.existsSync(isolation.workspaceDir)).toBe(false);
  });

  it("accepts explicit --cwd through the shared resolver and preserves the caller directory on stop", {
    timeout: 30_000,
  }, async () => {
    const { tmp, env } = makeFakeAgyEnv();
    const explicitDir = path.join(tmp, "explicit-workspace");
    fs.mkdirSync(explicitDir);

    const driver = createSessionDriver({
      cwd: explicitDir,
      env,
      signals: false,
    });
    const started = await driver.start();
    const expectedReal = fs.realpathSync(explicitDir);
    expect(started.launchFolder).toBe(expectedReal);
    expect(driver.isolation?.ownsWorkspace).toBe(false);

    await driver.stop();
    expect(fs.existsSync(explicitDir)).toBe(true);
    expect(fs.existsSync(driver.isolation!.stateHome)).toBe(false);
  });

  it.each<{
    name: string;
    extraEnv?: Record<string, string>;
    cwd?: (tmp: string) => string;
    startupTimeoutMs?: number;
    expectedCode: string;
  }>([
    {
      name: "invalid --cwd",
      cwd: (tmp) => path.join(tmp, "does-not-exist"),
      expectedCode: "INVALID_CWD",
    },
    {
      name: "outdated agy on PATH",
      extraEnv: { FAKE_AGY_INIT_VERSION: "1.4.0" },
      expectedCode: "STARTUP_FAILED",
    },
    {
      name: "agy initialize auth error",
      extraEnv: { FAKE_AGY_AUTH_ERROR: "1" },
      expectedCode: "STARTUP_FAILED",
    },
    {
      name: "startup timeout with held availability probe",
      extraEnv: { FAKE_AGY_INIT_VERSION: "", FAKE_AGY_HOLD_PROBE: "help" },
      startupTimeoutMs: 150,
      expectedCode: "STARTUP_TIMEOUT",
    },
  ])(
    "fails early and cleans up on $name",
    { timeout: 30_000 },
    async ({ extraEnv, cwd, startupTimeoutMs, expectedCode }) => {
      const { tmp, recordFile, env } = makeFakeAgyEnv(extraEnv);
      const driver = createSessionDriver({
        ...(cwd ? { cwd: cwd(tmp) } : {}),
        env,
        signals: false,
        bounds: {
          ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
          shutdownTimeoutMs: 2_000,
        },
      });

      const err = await driver.start().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SessionDriverError);
      expect((err as SessionDriverError).code).toBe(expectedCode);

      for (const pid of recordedPids(recordFile)) {
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
      }
      if (driver.isolation) {
        expect(fs.existsSync(driver.isolation.stateHome)).toBe(false);
        if (driver.isolation.ownsWorkspace) {
          expect(fs.existsSync(driver.isolation.workspaceDir)).toBe(false);
        }
      }
    },
  );

  it.each<{
    name: string;
    extraEnv?: Record<string, string>;
    settings: { modelId?: string; effort?: string; modeId?: string };
  }>([
    { name: "unadvertised model", settings: { modelId: "unknown-model-999" } },
    { name: "unadvertised mode", settings: { modeId: "super-auto" } },
    {
      name: "RPC-rejected thought_level",
      extraEnv: { FAKE_AGY_REJECT_SETTING: "thought_level" },
      settings: { effort: "high" },
    },
  ])("rejects $name and tears down cleanly", { timeout: 30_000 }, async ({ extraEnv, settings }) => {
    const { recordFile, env } = makeFakeAgyEnv(extraEnv);
    const driver = createSessionDriver({
      env,
      settings,
      signals: false,
    });

    const err = await driver.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionDriverError);
    expect((err as SessionDriverError).code).toBe("SETTINGS_REJECTED");

    for (const pid of recordedPids(recordFile)) {
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
    }
    expect(fs.existsSync(driver.isolation!.stateHome)).toBe(false);
    expect(fs.existsSync(driver.isolation!.workspaceDir)).toBe(false);
  });

  it("cancels a held turn and tears down on signal or broken stdout", { timeout: 30_000 }, async () => {
    const env1 = makeFakeAgyEnv({ FAKE_AGY_HOLD_PROMPT: "1" });
    const driver1 = createSessionDriver({ env: env1.env, signals: false });
    await driver1.start();
    const pendingTurn = driver1.send("hold until cancelled");
    await driver1.waitFor("turn_started");
    await driver1.cancel();
    const cancelledResult = await pendingTurn;
    expect(cancelledResult.status).toBe("interrupted");
    await driver1.stop();
    for (const pid of recordedPids(env1.recordFile)) {
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
    }

    const env2 = makeFakeAgyEnv();
    const fakeStdout = new PassThrough();
    const driver2 = createSessionDriver({
      env: env2.env,
      signals: false,
      outputStream: fakeStdout,
    });
    await driver2.start();
    const iso2 = driver2.isolation!;
    const stoppedWait = driver2.waitFor("stopped");
    fakeStdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    const stoppedEvent = await stoppedWait;
    expect(stoppedEvent.reason).toBe("broken_stdout");
    for (const pid of recordedPids(env2.recordFile)) {
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
    }
    expect(fs.existsSync(iso2.stateHome)).toBe(false);
    expect(fs.existsSync(iso2.workspaceDir)).toBe(false);
  });
});

describe.concurrent("headless runner command (scripts/headless-runner.ts)", () => {
  const HEADLESS_ENTRY = path.resolve(__dirname, "../../scripts/headless-runner.ts");
  const REPO_ROOT = path.resolve(__dirname, "../..");

  function makeFakeAgyEnv(extra: Record<string, string | undefined> = {}) {
    const tmp = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-headless-e2e-")));
    const binDir = path.join(tmp, "bin");
    const outerStateHome = path.join(tmp, "outer-state");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(outerStateHome, { recursive: true });
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`);
    } else {
      fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
    }
    const existingPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const recordFile = path.join(tmp, "agy-record.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [existingPathKey]: `${binDir}${path.delimiter}${process.env[existingPathKey] ?? ""}`,
      XDG_STATE_HOME: outerStateHome,
      FAKE_AGY_RECORD_FILE: recordFile,
      ...extra,
    };
    return { tmp, recordFile, env };
  }

  function runHeadlessProc(
    args: string[],
    env: NodeJS.ProcessEnv,
    viaNpm = false,
  ): Promise<{ status: number | null; stdout: Buffer; stderr: Buffer }> {
    const cmd = viaNpm ? (process.platform === "win32" ? "npm.cmd" : "npm") : process.execPath;
    const spawnArgs = viaNpm
      ? ["--silent", "run", "headless", "--", ...args]
      : ["--import", TSX_LOADER, HEADLESS_ENTRY, ...args];
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, spawnArgs, {
        cwd: REPO_ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        ...(viaNpm && process.platform === "win32" ? { shell: true } : {}),
      });
      trackChild(child);
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      const disarm = armProcessKillDeadline(child, { timeoutMs: 25_000, signal: "SIGKILL" });
      child.stdout?.on("data", (chunk: Buffer) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stderr?.on("data", (chunk: Buffer) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.once("error", (error) => {
        disarm();
        reject(error);
      });
      child.once("close", (status) => {
        disarm();
        resolve({ status, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks) });
      });
    });
  }

  function readRecords(recordFile: string) {
    if (!fs.existsSync(recordFile)) return [];
    return fs
      .readFileSync(recordFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as { event: string; pid?: number; method?: string; params?: Record<string, unknown> },
      );
  }

  it("keeps headless runner out of the npm package and leaves both installed binaries TTY-only", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[];
      bin?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.headless).toBe("tsx scripts/headless-runner.ts");
    expect(pkg.bin).toEqual({
      sgy: "dist/cli.js",
      "supergravity-cli": "dist/cli.js",
    });
    expect(pkg.files?.some((entry) => entry.includes("scripts") || entry.includes("headless"))).toBe(false);

    const { env } = makeFakeAgyEnv();
    const cliRun = spawnSync(process.execPath, ["--import", TSX_LOADER, CLI_ENTRY, "-p", "ping", "--json"], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(cliRun.status).toBe(2);
    expect(cliRun.stderr).toMatch(/unknown option/i);
  });

  it("runs `npm --silent run headless -- -p ping --json` with --cwd, --model, --effort, --mode and --orchestrator", {
    timeout: 30_000,
  }, async () => {
    const { tmp, recordFile, env } = makeFakeAgyEnv({
      FAKE_AGY_PROMPT_REPLY: "pong over npm headless",
      FAKE_AGY_USAGE: "1",
      FAKE_AGY_TOOL_CALL: "1",
      FAKE_AGY_OVERSIZED_TOOL_CALL: "1",
      FAKE_AGY_STDERR_WARNING: "agy stderr advisory warning",
    });
    const workspace = path.join(tmp, "work");
    fs.mkdirSync(workspace);

    const res = await runHeadlessProc(
      [
        "-p",
        "ping",
        "--json",
        "--cwd",
        workspace,
        "--model",
        "claude-opus-5-5",
        "--effort",
        "high",
        "--mode",
        "plan",
        "--orchestrator",
      ],
      env,
      true,
    );

    expect(res.status).toBe(0);
    const stdoutText = res.stdout.toString("utf8");
    const stderrText = res.stderr.toString("utf8");
    expect(stdoutText).not.toContain("sk-fake-secret-value-1234567890");
    expect(stdoutText).not.toContain("secret-bearer-token-9999999999");
    expect(stderrText).not.toContain("sk-fake-secret-value-1234567890");

    const events = parseNdjsonEvents(stdoutText);
    let prevSeq = 0;
    for (const ev of events) {
      expect(ev.v).toBe(1);
      expect(ev.seq).toBe(prevSeq + 1);
      prevSeq = ev.seq;
    }
    const results = events.filter((e): e is HeadlessResultEvent => e.type === "result");
    expect(results).toHaveLength(1);
    expect(events.at(-1)).toBe(results[0]);
    expect(results[0]).toMatchObject({
      ok: true,
      exitCode: 0,
      outcome: "success",
      output: "pong over npm headless",
      settings: { modelId: "claude-opus-5-5", effort: "high", modeId: "plan", role: "planner" },
    });
    expect(events.some((e) => e.type === "startup")).toBe(true);
    expect(events.some((e) => e.type === "settings" && e.status === "applied")).toBe(true);
    const smallToolEvent = events.find((e) => e.type === "tool_call" && e.toolCallId === "tc-fake-1");
    expect(smallToolEvent).toMatchObject({
      type: "tool_call",
      toolCallId: "tc-fake-1",
      input: expect.objectContaining({ url: "https://example.test/api" }),
    });
    const hugeToolEvent = events.find((e) => e.type === "tool_call" && e.toolCallId === "tc-fake-huge");
    expect(hugeToolEvent).toMatchObject({
      type: "tool_call",
      toolCallId: "tc-fake-huge",
      inputOmitted: true,
    });
    expect(hugeToolEvent && "input" in hugeToolEvent).toBe(false);
    expect(events.some((e) => e.type === "usage")).toBe(true);

    const records = readRecords(recordFile);
    const initRpc = records.find((r) => r.method === "initialize");
    expect(initRpc?.params?.clientCapabilities).toEqual({});
    const newRpc = records.find((r) => r.method === "session/new");
    expect(newRpc?.params?.cwd).toBe(fs.realpathSync(workspace));
    expect(Array.isArray(newRpc?.params?.mcpServers)).toBe(true);
    expect((newRpc?.params?.mcpServers as unknown[]).length).toBe(1);
    const mcpEnv =
      (newRpc?.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>)[0]?.env ?? [];
    const token = mcpEnv.find((entry) => entry.name === "SUPERGRAVITY_MCP_TOKEN")?.value ?? "";
    expect(token.length).toBeGreaterThanOrEqual(16);
    expect(stdoutText).not.toContain(token);
    expect(stderrText).not.toContain(token);

    expect(records.some((r) => r.method === "session/set_model" && r.params?.modelId === "claude-opus-5-5")).toBe(true);
    expect(
      records.some(
        (r) =>
          r.method === "session/set_config_option" &&
          r.params?.configId === "thought_level" &&
          r.params?.value === "high",
      ),
    ).toBe(true);
    expect(
      records.some(
        (r) => r.method === "session/set_config_option" && r.params?.configId === "mode" && r.params?.value === "plan",
      ),
    ).toBe(true);
    const promptRpc = records.find((r) => r.method === "session/prompt");
    expect(promptRpc?.params?.prompt).toEqual([{ type: "text", text: "ping" }]);

    for (const r of records) {
      if (r.event === "spawn" && typeof r.pid === "number") {
        await vi.waitFor(() => expect(isAlive(r.pid!)).toBe(false), { timeout: 5_000 });
      }
    }
  });

  it("parses NDJSON cleanly in order with stderr warnings and split multi-byte UTF-8 output", {
    timeout: 30_000,
  }, async () => {
    const { env } = makeFakeAgyEnv({
      FAKE_AGY_SPLIT_UTF8: "1",
      FAKE_AGY_PROMPT_REPLY: "héllo 🚀 世界",
      FAKE_AGY_STDERR_WARNING: "warning: noisy stderr from agy",
    });

    const res = await runHeadlessProc(["-p", "utf8 check", "--json"], env);
    expect(res.status).toBe(0);
    const stdoutText = res.stdout.toString("utf8");
    expect(stdoutText).not.toContain("\uFFFD");
    expect(stdoutText).not.toContain("noisy stderr from agy");

    const events = parseNdjsonEvents(stdoutText);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, idx) => idx + 1));
    const final = events.at(-1) as HeadlessResultEvent;
    expect(final).toMatchObject({
      v: 1,
      type: "result",
      ok: true,
      exitCode: 0,
      output: "héllo 🚀 世界",
    });
  });

  it("drains >128 KiB of post-init child stderr over a real OS pipe before completing a turn", {
    timeout: 15_000,
  }, async () => {
    const { env } = makeFakeAgyEnv({
      FAKE_AGY_POST_INIT_STDERR_BYTES: String(160 * 1024),
      FAKE_AGY_PROMPT_REPLY: "post-init stderr drained",
    });

    const res = await runHeadlessProc(["-p", "drain real stderr", "--json"], env);
    expect(res.status).toBe(0);
    const events = parseNdjsonEvents(res.stdout.toString("utf8"));
    const final = events.at(-1) as HeadlessResultEvent;
    expect(final).toMatchObject({
      v: 1,
      type: "result",
      ok: true,
      exitCode: 0,
      output: "post-init stderr drained",
    });
  });

  it.each<{
    name: string;
    args: string[];
    extraEnv?: Record<string, string>;
    expectedExit: number;
    expectPromptText?: string;
    expectNoPrompt?: boolean;
  }>([
    {
      name: "path exception (/etc/hosts explain) reaches agy unchanged",
      args: ["-p", "/etc/hosts explain", "--json"],
      extraEnv: { FAKE_AGY_ECHO_PROMPT: "1" },
      expectedExit: 0,
      expectPromptText: "/etc/hosts explain",
    },
    {
      name: "advertised slash command reaches agy unchanged",
      args: ["-p", "/compact keep details", "--json"],
      extraEnv: { FAKE_AGY_COMMANDS: "compact", FAKE_AGY_ECHO_PROMPT: "1" },
      expectedExit: 0,
      expectPromptText: "/compact keep details",
    },
    {
      name: "unadvertised slash command stays out of ACP",
      args: ["-p", "/not-advertised", "--json"],
      extraEnv: { FAKE_AGY_COMMANDS: "compact" },
      expectedExit: 1,
      expectNoPrompt: true,
    },
    {
      name: "local ! command stays out of ACP",
      args: ["-p", "!echo blocked", "--json"],
      expectedExit: 1,
      expectNoPrompt: true,
    },
    {
      name: "rejected setting override exits 2 before prompt",
      args: ["-p", "ping", "--json", "--mode", "plan"],
      extraEnv: { FAKE_AGY_REJECT_SETTING: "mode" },
      expectedExit: 2,
      expectNoPrompt: true,
    },
    {
      name: "invalid invocation exits 2 with result event",
      args: ["--json", "--unknown-flag"],
      expectedExit: 2,
      expectNoPrompt: true,
    },
  ])(
    "subprocess outcome: $name",
    { timeout: 30_000 },
    async ({ args, extraEnv, expectedExit, expectPromptText, expectNoPrompt }) => {
      const { recordFile, env } = makeFakeAgyEnv(extraEnv);
      const res = await runHeadlessProc(args, env);
      expect(res.status).toBe(expectedExit);

      const events = parseNdjsonEvents(res.stdout.toString("utf8"));
      const final = events.at(-1) as HeadlessResultEvent;
      expect(final.type).toBe("result");
      expect(final.exitCode).toBe(expectedExit);

      const records = readRecords(recordFile);
      const prompts = records.filter((r) => r.method === "session/prompt");
      if (expectNoPrompt) {
        expect(prompts).toEqual([]);
      } else if (expectPromptText !== undefined) {
        expect(prompts).toHaveLength(1);
        expect(prompts[0]?.params?.prompt).toEqual([{ type: "text", text: expectPromptText }]);
        expect(final.output).toBe(expectPromptText);
      }
    },
  );

  it.each<{
    name: string;
    args: string[];
    extraEnv: Record<string, string>;
    expectedExit: 0 | 1 | 2 | 3;
    expectedOutcome: HeadlessResultEvent["outcome"];
    expectedBlockedBy?: "permission" | "question";
    expectedStopReason?: string;
    expectCancelledPerm?: boolean;
  }>([
    {
      name: "exit 0: defaults from auto to non-auto-approving default mode and completes cleanly",
      args: ["-p", "clean check", "--json"],
      extraEnv: {
        FAKE_AGY_MODES: "auto,default,plan",
        FAKE_AGY_INITIAL_MODE: "auto",
        FAKE_AGY_PROMPT_REPLY: "clean reply",
      },
      expectedExit: 0,
      expectedOutcome: "success",
      expectedStopReason: "end_turn",
    },
    {
      name: "exit 1: failed error stopReason is never masked as success",
      args: ["-p", "fail stop", "--json"],
      extraEnv: { FAKE_AGY_STOP_REASON: "error" },
      expectedExit: 1,
      expectedOutcome: "runtime_error",
      expectedStopReason: "error",
    },
    {
      name: "exit 1: refusal stopReason is never masked as success",
      args: ["-p", "refuse stop", "--json"],
      extraEnv: { FAKE_AGY_STOP_REASON: "refusal" },
      expectedExit: 1,
      expectedOutcome: "runtime_error",
      expectedStopReason: "refusal",
    },
    {
      name: "exit 2: stops before prompt when only auto-approving modes are advertised",
      args: ["-p", "blocked preflight", "--json"],
      extraEnv: { FAKE_AGY_MODES: "auto,accept-edits", FAKE_AGY_INITIAL_MODE: "auto" },
      expectedExit: 2,
      expectedOutcome: "preflight_failed",
    },
    {
      name: "exit 3: blocked permission followed by teardown cancellation preserves original cause",
      args: ["-p", "needs approval", "--json"],
      extraEnv: { FAKE_AGY_REQUEST_PERMISSION: "hold" },
      expectedExit: 3,
      expectedOutcome: "blocked_input",
      expectedBlockedBy: "permission",
      expectedStopReason: "cancelled",
      expectCancelledPerm: true,
    },
    {
      name: "exit 3: waiting_input after end_turn reports blocked question input and stops",
      args: ["-p", "asks question", "--json"],
      extraEnv: { FAKE_AGY_ASK_QUESTION: "1" },
      expectedExit: 3,
      expectedOutcome: "blocked_input",
      expectedBlockedBy: "question",
    },
  ])(
    "exit criteria at command boundary: $name",
    { timeout: 30_000 },
    async ({
      args,
      extraEnv,
      expectedExit,
      expectedOutcome,
      expectedBlockedBy,
      expectedStopReason,
      expectCancelledPerm,
    }) => {
      const { recordFile, env } = makeFakeAgyEnv(extraEnv);
      const res = await runHeadlessProc(args, env);
      expect(res.status).toBe(expectedExit);

      const events = parseNdjsonEvents(res.stdout.toString("utf8"));
      const final = events.at(-1) as HeadlessResultEvent;
      expect(final).toMatchObject({
        v: 1,
        type: "result",
        ok: expectedExit === 0,
        exitCode: expectedExit,
        outcome: expectedOutcome,
        ...(expectedBlockedBy ? { blockedBy: expectedBlockedBy } : {}),
        ...(expectedStopReason ? { stopReason: expectedStopReason } : {}),
      });
      if (expectedExit === 0) {
        expect(final.outstandingChildTaskIds).toEqual([]);
        expect(final.settings?.modeId).toBe("default");
      } else {
        expect(final.error).toBeTruthy();
      }

      const records = readRecords(recordFile);
      if (expectCancelledPerm) {
        const permReply = records.find(
          (r) => r.event === "client_response" && (r as { id?: string }).id === "perm-1",
        ) as { result?: unknown } | undefined;
        expect(permReply?.result).toEqual({ outcome: { outcome: "cancelled" } });
        const replyIndex = records.findIndex((r) => r === permReply);
        const cancelIndex = records.findIndex((r) => r.method === "session/cancel");
        expect(cancelIndex).toBeGreaterThan(replyIndex);
      }
      for (const r of records) {
        if (r.event === "spawn" && typeof r.pid === "number") {
          await vi.waitFor(() => expect(isAlive(r.pid!)).toBe(false), { timeout: 5_000 });
        }
      }
    },
  );

  it("captures the same clean-turn scenario result in-process and at the command boundary, and persists/reopens with same settings and folder", {
    timeout: 30_000,
  }, async () => {
    const { tmp, env } = makeFakeAgyEnv({
      FAKE_AGY_PROMPT_REPLY: "parity response",
      FAKE_AGY_USAGE: "1",
    });
    const workspace = path.join(tmp, "parity-ws");
    fs.mkdirSync(workspace);
    const args = [
      "-p",
      "parity ping",
      "--json",
      "--cwd",
      workspace,
      "--model",
      "claude-opus-5-5",
      "--effort",
      "low",
      "--mode",
      "plan",
    ];

    const procRes = await runHeadlessProc(args, env);
    expect(procRes.status).toBe(0);
    const procEvents = parseNdjsonEvents(procRes.stdout.toString("utf8"));
    const procFinal = procEvents.at(-1) as HeadlessResultEvent;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c: Buffer | string) => stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")));
    stderr.on("data", (c: Buffer | string) => stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")));
    const server = new FakeAgyServer({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parity response" } },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 1200, size: 200000 },
        });
        child.respond(msg.id!, {
          stopReason: "end_turn",
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        });
      },
    });
    const inProcExit = await runHeadless(args, {
      stdout,
      stderr,
      signals: false,
      bootstrapDeps: {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(),
          getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as unknown as QuotaManager,
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
      },
    });
    expect(inProcExit).toBe(0);
    expect(server.invariantErrors).toEqual([]);
    const inProcEvents = parseNdjsonEvents(Buffer.concat(stdoutChunks).toString("utf8"));
    const inProcFinal = inProcEvents.at(-1) as HeadlessResultEvent;

    const normalize = (r: HeadlessResultEvent) => ({
      v: r.v,
      type: r.type,
      ok: r.ok,
      exitCode: r.exitCode,
      outcome: r.outcome,
      status: r.status,
      stopReason: r.stopReason,
      output: r.output,
      outputTruncated: r.outputTruncated,
      settings: r.settings,
      usage: r.usage,
      outstandingChildTaskIds: r.outstandingChildTaskIds,
    });
    expect(normalize(procFinal)).toEqual(normalize(inProcFinal));

    const d1 = createSessionDriver({
      cwd: workspace,
      env: { ...env, FAKE_AGY_SESSION_PREFIX: "s-run1" },
      preserveStateOnStop: true,
      settings: { modelId: "claude-opus-5-5", effort: "low", modeId: "plan" },
      signals: false,
    });
    const started1 = await d1.start();
    const persistedStateHome = trackTempDir(started1.stateHome);
    await d1.send("persist me");
    await d1.stop({ keepState: true, keepWorkspace: true });

    const d2 = createSessionDriver({
      cwd: workspace,
      stateHome: persistedStateHome,
      env: { ...env, FAKE_AGY_SESSION_PREFIX: "s-run2" },
      signals: false,
    });
    const started2 = await d2.start();
    expect(started2.launchFolder).toBe(started1.launchFolder);
    const resumed = await d2.resume(started1.sessionId);
    expect(resumed.cwd).toBe(started1.launchFolder);
    const reopened = d2.getSession(started1.sessionId)!;
    expect(reopened.modelId).toBe("claude-opus-5-5");
    expect(reopened.thoughtLevel).toBe("low");
    expect(reopened.modeId).toBe("plan");
    await d2.stop();
  });
});

describe("sgy doctor", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it("reports healthy, unknown-version, advisory-only, and required-failure diagnostics without creating state or leaking controls", async () => {
    const base = makeTempDir("sgy-doc-");
    const missingStateHome = path.join(base, "xdg-new");

    const healthy = await runDoctor({
      env: { XDG_STATE_HOME: missingStateHome, TERM: "xterm-256color", COLORTERM: "truecolor", TMUX: "/tmp/t,1,0" },
      platform: "linux",
      cwd: base,
      checkAgy: async () => ({ ok: true, version: "1.5.25" }),
      runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
      findExecutable: (cmd) => (cmd === "xclip" || cmd === "vi" ? `/usr/bin/${cmd}` : null),
    });
    expect(healthy.ok).toBe(true);
    expect(fs.existsSync(missingStateHome)).toBe(false);
    const formatted = formatDoctorReport(healthy);
    expect(formatted).toContain("v1.5.25 (auth not verified by doctor)");
    expect(formatted).toContain("truecolor=yes");
    expect(formatted).toContain("tmux=yes");

    const advisoryOnly = await runDoctor({
      env: { XDG_STATE_HOME: missingStateHome, TERM: "dumb", VISUAL: "missing-editor --wait" },
      platform: "linux",
      cwd: base,
      checkAgy: async () => ({ ok: true }),
      runGit: async () => ({ ok: false, reason: "missing-git", stderr: "" }),
      findExecutable: () => null,
    });
    expect(advisoryOnly.ok).toBe(true);
    expect(advisoryOnly.checks.find((c) => c.id === "agy")?.status).toBe("warn");
    expect(advisoryOnly.checks.find((c) => c.id === "agy")?.detail).toContain("version unknown");
    expect(advisoryOnly.checks.find((c) => c.id === "git")?.status).toBe("warn");
    expect(advisoryOnly.checks.find((c) => c.id === "clipboard")?.status).toBe("warn");
    expect(advisoryOnly.checks.find((c) => c.id === "editor")?.status).toBe("warn");
    expect(advisoryOnly.checks.find((c) => c.id === "terminal")?.status).toBe("warn");

    const fileAsState = path.join(base, "not-a-dir");
    fs.writeFileSync(fileAsState, "x");
    const requiredFailed = await runDoctor({
      env: { XDG_STATE_HOME: fileAsState, TERM: "xterm-256color" },
      platform: "linux",
      cwd: base,
      checkAgy: async () => ({ ok: false, error: "bad \u001b]52;c;xx\u0007 version" }),
      runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
      findExecutable: () => "/usr/bin/vi",
    });
    expect(requiredFailed.ok).toBe(false);
    expect(requiredFailed.checks.find((c) => c.id === "agy")?.status).toBe("fail");
    expect(requiredFailed.checks.find((c) => c.id === "agy")?.detail).not.toContain("\u001b");
    expect(requiredFailed.checks.find((c) => c.id === "state_dir")?.status).toBe("fail");
  });

  it("formats summaries and checks state dir edge cases, platforms, git failure reasons, and truncation", async () => {
    const base = makeTempDir("sgy-doc-edge-");
    const longErr = "x".repeat(260);
    const existingDir = path.join(base, "existing");
    fs.mkdirSync(existingDir, { recursive: true });
    const fileAncestor = path.join(base, "blocker");
    fs.writeFileSync(fileAncestor, "x");
    const nestedUnderFile = path.join(fileAncestor, "nested", "state");

    const waylandReport = await runDoctor({
      env: { XDG_STATE_HOME: existingDir, WAYLAND_DISPLAY: "wayland-0", TERM: "xterm-256color" },
      platform: "linux",
      checkAgy: async () => ({ ok: true, version: "1.5.25" }),
      runGit: async () => ({ ok: false, reason: "timeout", stderr: "" }),
      findExecutable: (cmd) => (cmd === "wl-copy" || cmd === "vi" ? `/usr/bin/${cmd}` : null),
    });
    expect(waylandReport.ok).toBe(true);
    expect(waylandReport.checks.find((c) => c.id === "clipboard")?.detail).toContain("wl-copy");
    expect(waylandReport.checks.find((c) => c.id === "git")?.detail).toContain("timeout");
    expect(formatDoctorSummary(waylandReport)).toContain("Doctor ok with warnings:");

    const darwinReport = await runDoctor({
      env: { XDG_STATE_HOME: existingDir, TERM: "xterm-256color" },
      platform: "darwin",
      cwd: base,
      checkAgy: async () => ({ ok: true, version: "1.5.25" }),
      runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
      findExecutable: (cmd) => (cmd === "pbcopy" || cmd === "vi" ? `/usr/bin/${cmd}` : null),
    });
    expect(darwinReport.ok).toBe(true);
    expect(darwinReport.checks.find((c) => c.id === "clipboard")?.detail).toContain("pbcopy");
    expect(formatDoctorSummary(darwinReport)).toContain("Doctor ok · agy v1.5.25");

    const winReport = await runDoctor({
      env: { LOCALAPPDATA: base, TERM: "xterm-256color" },
      platform: "win32",
      cwd: base,
      checkAgy: async () => ({ ok: false, error: longErr }),
      runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
      findExecutable: (cmd) => (cmd === "powershell.exe" ? "C:\\Windows\\System32\\powershell.exe" : null),
      resolveStateDir: () => nestedUnderFile,
    });
    expect(winReport.ok).toBe(false);
    const agyDetail = winReport.checks.find((c) => c.id === "agy")?.detail ?? "";
    expect(agyDetail.endsWith("…")).toBe(true);
    expect(Array.from(agyDetail).length).toBe(200);
    expect(winReport.checks.find((c) => c.id === "state_dir")?.status).toBe("fail");
    expect(formatDoctorSummary(winReport)).toContain("Doctor failed:");
  });

  it.runIf(isPosix)("reports unwritable POSIX state directories and parents in doctor", async () => {
    if (process.getuid?.() === 0) return;
    const base = makeTempDir("sgy-doctor-ro-");
    const roDir = path.join(base, "readonly");
    fs.mkdirSync(roDir, { mode: 0o555 });
    try {
      const roReport = await runDoctor({
        env: { XDG_STATE_HOME: roDir, TERM: "xterm-256color" },
        platform: "linux",
        cwd: base,
        checkAgy: async () => ({ ok: true, version: "1.5.25" }),
        runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
        findExecutable: () => "/usr/bin/vi",
      });
      expect(roReport.ok).toBe(false);
      expect(roReport.checks.find((c) => c.id === "state_dir")?.status).toBe("fail");
      const childOfRo = path.join(roDir, "missing-child");
      const roParentReport = await runDoctor({
        env: { XDG_STATE_HOME: childOfRo, TERM: "xterm-256color" },
        platform: "linux",
        cwd: base,
        checkAgy: async () => ({ ok: true, version: "1.5.25" }),
        runGit: async () => ({ ok: true, stdout: Buffer.from("git version 2.47.0\n") }),
        findExecutable: () => "/usr/bin/vi",
      });
      expect(roParentReport.ok).toBe(false);
      expect(roParentReport.checks.find((c) => c.id === "state_dir")?.detail).toContain("parent");
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  });

  it.runIf(isPosix)("finds executables on a native POSIX PATH", () => {
    const base = makeTempDir("sgy-find-exec-");
    const binDir = path.join(base, "bin");
    const subDir = path.join(binDir, "folder");
    fs.mkdirSync(subDir, { recursive: true });
    const tool = path.join(binDir, "mytool");
    fs.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    const noExec = path.join(binDir, "plain");
    fs.writeFileSync(noExec, "hi", { mode: 0o644 });

    expect(findExecutableOnPath("   ", { PATH: binDir }, "linux")).toBeNull();
    expect(findExecutableOnPath("folder", { PATH: binDir }, "linux")).toBeNull();
    expect(findExecutableOnPath(tool, { PATH: "" }, "linux")).toBe(tool);
    expect(findExecutableOnPath("mytool", { PATH: ` : "${binDir}" ` }, "linux")).toBe(tool);
    expect(findExecutableOnPath("missing", { PATH: binDir }, "linux")).toBeNull();
    if (process.getuid?.() !== 0) {
      expect(findExecutableOnPath("plain", { PATH: binDir }, "linux")).toBeNull();
    }
  });

  it("finds executables with Windows PATH and PATHEXT rules", () =>
    withPlatform("win32", () => {
      const statSpy = vi.spyOn(fs, "statSync").mockImplementation((target) => {
        const s = String(target);
        if (s === "C:\\bin\\tool.CMD") {
          return { isFile: () => true } as fs.Stats;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });
      try {
        expect(findExecutableOnPath("tool", { path: "C:\\bin", pathext: "invalid;.CMD" }, "win32")).toBe(
          "C:\\bin\\tool.CMD",
        );
        expect(findExecutableOnPath("tool.CMD", { path: "C:\\bin", pathext: "" }, "win32")).toBe("C:\\bin\\tool.CMD");
        expect(findExecutableOnPath("nope", { path: "C:\\bin", pathext: "none" }, "win32")).toBeNull();
      } finally {
        statSpy.mockRestore();
      }
    }));

  it("runs sgy doctor in a non-TTY piped shell with zero Ink/React imports and exit codes 0 and 1", {
    timeout: 20_000,
  }, () => {
    const base = makeTempDir("sgy-doc-cli-");
    const binDir = path.join(base, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    writeFakeDoctorAgy(binDir);
    const stateHome = path.join(base, "state-home");
    const runSubprocess = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, ["--import", TSX_LOADER, "--import", IMPORT_TRACE, CLI_ENTRY, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          XDG_STATE_HOME: stateHome,
          TERM: "xterm-256color",
          ...extraEnv,
        },
        timeout: 15_000,
      });

    const okRun = runSubprocess(["doctor"], {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    expect(okRun.status, `stderr:\n${okRun.stderr}`).toBe(0);
    expect(okRun.stdout).toContain("Supergravity doctor — all required checks passed");
    expect(okRun.stdout).toContain("v1.5.25 (auth not verified by doctor)");
    expect(fs.existsSync(stateHome)).toBe(false);
    expect(okRun.stderr).not.toMatch(/IMPORT_TRACE (?:ink|react|react-reconciler|scheduler)/);
    expect(okRun.stderr).not.toContain("src/ui/App.tsx");
    expect(okRun.stderr).not.toContain("src/ui/run-tui.ts");

    const failRun = runSubprocess(["doctor"], {
      PATH: path.join(base, "empty-bin"),
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stdout).toContain("Supergravity doctor — required checks failed");
    expect(failRun.stderr).not.toMatch(/IMPORT_TRACE (?:ink|react|react-reconciler|scheduler)/);

    const helpRun = runSubprocess(["doctor", "--help"]);
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain("sgy doctor");

    const badArgRun = runSubprocess(["doctor", "--bogus"]);
    expect(badArgRun.status).toBe(2);
    expect(badArgRun.stderr).toContain("unknown option");
  });
});
