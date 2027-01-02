import { createAsyncLock, orderByLpt, runDag, runWithConcurrency } from "../../scripts/lib/async-pool.js";
import { buildAgyProbeReceipt, probeRemoteSummary } from "../../scripts/probe-agy.js";
import { buildOrchestratorEvalReceipt, runOrchestratorEval } from "../../scripts/eval-orchestrator.js";
import { runHeadless } from "../../scripts/headless-runner.js";
import { runCheckGuardrailsCli } from "../../scripts/check-guardrails-diff.js";
import { parseGuardrailOverrides, runGuardrailsDiffCheck } from "../../scripts/lib/guardrails-diff.js";
import {
  createReceipt,
  findReceiptLeaks,
  formatReceiptBlock,
  parseReviewReceipts,
  type ReceiptV1,
  upsertReviewReceipts,
  validateReviewReceiptsDiff,
} from "../../scripts/lib/receipts.js";
import { evaluateRouteSatisfaction, planVerificationRoutes } from "../../scripts/lib/verify-routes.js";
import {
  computeCanonicalInputHash,
  computeCommittedTreeHash,
  computeWorkingTreeHash,
  sha256Hex,
  WorkingTreeHashError,
} from "../../scripts/lib/working-tree-hash.js";
import { defaultCommandRunner, runVerifyLive, type CommandExecutionResult } from "../../scripts/verify-live.js";
import { runPilotCli } from "../../scripts/sgy-pilot.js";
import { type ChildProcess, type spawn, execFile, execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import { traverseFast, VISITOR_KEYS, type Node } from "@babel/types";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkAgyAvailability,
  isWindowsAbsoluteDir,
  markWrappedChild,
  resolveAgySpawn,
  runAgyCommand,
  terminateChildProcess,
  type AgyAvailabilityResult,
  type AgyCommandOptions,
  type AgyCommandResult,
} from "../../src/acp/agy-command.js";
import { AgyTransport, teardownChildAndConnection } from "../../src/acp/transport.js";
import { createDebugLogger, isDebugEnabled, type DebugDirection } from "../../src/acp/debug-log.js";
import { createRemoteControl, parseRemoteControlStatus } from "../../src/acp/remote-control.js";
import {
  filterSessionsByRoot,
  isResolvedPathUnderRoot,
  isUnderRoot,
  resolveLaunchFolders,
  resolveWorkspaceRoot,
} from "../../src/acp/workspace.js";
import { compareSemver, extractVersion } from "../../src/util/semver.js";
import {
  OUTPUT_HEAD_BYTES,
  OUTPUT_TAIL_BYTES,
  OutputWindow,
  resolveLocalShell,
  startLocalCommand,
} from "../../src/input/local-shell.js";
import { expectedAgyCommand, gitEnvFor, hasCommand, isPosix, withPlatform } from "../helpers/env.js";
import { ensureBuiltCli } from "../helpers/built-cli.js";
import { GIT_OVERRIDE_ROWS, gitOverrideArea } from "../helpers/git-override-rows.js";

vi.mock(import("node:child_process"), { spy: true });

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function syncPosixExecutableBit(filePath: string): void {
  if (isPosix) fs.chmodSync(filePath, 0o755);
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killCalls.push(signal);
    return true;
  }
}

type SpawnCall = { cmd: string; args: readonly string[]; opts: { env?: NodeJS.ProcessEnv; windowsHide?: boolean } };

function recordingSpawn(child: FakeChild, error?: Error) {
  const calls: SpawnCall[] = [];
  const spawnImpl = ((cmd: string, args: readonly string[], opts: SpawnCall["opts"]) => {
    calls.push({ cmd, args, opts });
    if (error) throw error;
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  return { calls, spawnImpl };
}

const tmpDirs: string[] = [];
function tmpDir(prefix: string, parent = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.mocked(execFile).mockReset();
  vi.mocked(execFileSync).mockReset();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("runAgyCommand", () => {
  const ENOENT = new Error("ENOENT");
  const BOOM = new Error("boom");
  it.each<{
    name: string;
    throws?: Error;
    output: AgyCommandOptions["output"];
    act: (child: FakeChild, run: { abort(): void }) => void;
    expected: AgyCommandResult;
    kills: NodeJS.Signals[];
  }>([
    {
      name: "exit 0 with stdout",
      output: { maxBytes: 1024, onOverflow: "fail" },
      act: (c) => {
        c.stdout.write("hello");
        c.emit("close", 0, null);
      },
      expected: { kind: "exit", code: 0, signal: null, stdout: "hello", stderr: "" },
      kills: [],
    },
    {
      name: "non-zero exit with stderr",
      output: { maxBytes: 1024, onOverflow: "fail" },
      act: (c) => {
        c.stderr.write("bad flag");
        c.emit("close", 2, null);
      },
      expected: { kind: "exit", code: 2, signal: null, stdout: "", stderr: "bad flag" },
      kills: [],
    },
    {
      name: "killed by a signal",
      output: { maxBytes: 1024, onOverflow: "fail" },
      act: (c) => c.emit("close", null, "SIGKILL"),
      expected: { kind: "exit", code: null, signal: "SIGKILL", stdout: "", stderr: "" },
      kills: [],
    },
    {
      name: "stdout over the cap with onOverflow fail",
      output: { maxBytes: 4, onOverflow: "fail" },
      act: (c) => c.stdout.write("12345"),
      expected: { kind: "overflow" },
      kills: ["SIGTERM"],
    },
    {
      name: "stderr over the cap with onOverflow fail",
      output: { maxBytes: 4, onOverflow: "fail" },
      act: (c) => c.stderr.write("12345"),
      expected: { kind: "overflow" },
      kills: ["SIGTERM"],
    },
    {
      name: "onOverflow tail keeps the last maxBytes of each stream",
      output: { maxBytes: 4, onOverflow: "tail" },
      act: (c) => {
        c.stdout.write("abcdefgh");
        c.stderr.write("zzxyz");
        c.emit("close", 0, null);
      },
      expected: { kind: "exit", code: 0, signal: null, stdout: "efgh", stderr: "zxyz" },
      kills: [],
    },
    {
      name: "onOverflow tail trims across chunks",
      output: { maxBytes: 4, onOverflow: "tail" },
      act: (c) => {
        c.stdout.write("ab");
        c.stdout.write("cde");
        c.stdout.write("f");
        c.emit("close", 0, null);
      },
      expected: { kind: "exit", code: 0, signal: null, stdout: "cdef", stderr: "" },
      kills: [],
    },
    {
      name: "onOverflow tail with maxBytes 0 keeps nothing",
      output: { maxBytes: 0, onOverflow: "tail" },
      act: (c) => {
        c.stdout.write("abc");
        c.stderr.write("def");
        c.emit("close", 0, null);
      },
      expected: { kind: "exit", code: 0, signal: null, stdout: "", stderr: "" },
      kills: [],
    },
    {
      name: "spawn throwing",
      throws: BOOM,
      output: { maxBytes: 4, onOverflow: "tail" },
      act: () => {},
      expected: { kind: "spawn_error", error: BOOM },
      kills: [],
    },
    {
      name: "child error event",
      output: { maxBytes: 4, onOverflow: "tail" },
      act: (c) => c.emit("error", ENOENT),
      expected: { kind: "spawn_error", error: ENOENT },
      kills: [],
    },
    {
      name: "abort",
      output: { maxBytes: 64, onOverflow: "tail" },
      act: (_c, run) => run.abort(),
      expected: { kind: "spawn_error", error: new Error("aborted") },
      kills: ["SIGTERM"],
    },
  ])("$name", async ({ throws, output, act, expected, kills }) => {
    const child = new FakeChild();
    const { calls, spawnImpl } = recordingSpawn(child, throws);
    const run = runAgyCommand(["usage", "--json"], { output, spawnImpl });
    act(child, run);
    await expect(run.promise).resolves.toEqual(expected);
    expect(calls).toEqual([
      {
        cmd: expectedAgyCommand,
        args: ["usage", "--json"],
        opts: expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }),
      },
    ]);
    run.abort();
    expect(child.killCalls).toEqual(kills);
    if (kills.length > 0) {
      child.emit("exit", null, "SIGTERM");
      await vi.waitFor(() => expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true), { interval: 1 });
    }
  });

  it.each([
    { exitsInGrace: false, kills: ["SIGTERM", "SIGKILL"] },
    { exitsInGrace: true, kills: ["SIGTERM"] },
  ])(
    "times out with SIGTERM, then SIGKILL after the grace period (exits in grace: $exitsInGrace)",
    async ({ exitsInGrace, kills }) => {
      vi.useFakeTimers();
      const child = new FakeChild();
      const { promise } = runAgyCommand(["x"], {
        timeoutMs: 100,
        killGraceMs: 50,
        output: { maxBytes: 1024, onOverflow: "fail" },
        spawnImpl: recordingSpawn(child).spawnImpl,
      });
      await vi.advanceTimersByTimeAsync(99);
      expect(child.killCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toEqual({ kind: "timeout" });
      expect(child.killCalls).toEqual(["SIGTERM"]);
      if (exitsInGrace) child.emit("close", null, "SIGTERM");
      await vi.advanceTimersByTimeAsync(100);
      expect(child.killCalls).toEqual(kills);
    },
  );

  it("preserves multi-byte UTF-8 characters split across pipe chunks", async () => {
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl: recordingSpawn(child).spawnImpl,
    });
    const emoji = Buffer.from("🚀ok", "utf8");
    child.stdout.write(emoji.subarray(0, 2));
    child.stdout.write(emoji.subarray(2));
    child.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ kind: "exit", stdout: "🚀ok" });
  });

  it("drains both pipes after process exit within the command deadline", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const payload = "x".repeat(1024 * 1024);
    const { promise } = runAgyCommand(["usage", "--json"], {
      timeoutMs: 5_000,
      output: { maxBytes: 2 * 1024 * 1024, onOverflow: "fail" },
      spawnImpl: recordingSpawn(child).spawnImpl,
    });
    child.stdout.write("{");
    child.emit("exit", 0, null);
    for (let offset = 0; offset < payload.length; offset += 128 * 1024) {
      await vi.advanceTimersByTimeAsync(200);
      child.stdout.write(payload.slice(offset, offset + 128 * 1024));
    }
    child.stdout.end();
    child.stderr.end("late warning");
    child.emit("close", 0, null);
    const result = await promise;
    expect(result).toMatchObject({ kind: "exit", stderr: "late warning" });
    expect(result.kind === "exit" && result.stdout.length).toBe(payload.length + 1);
  });

  it.each([undefined, 30_000])(
    "returns the exit result when inherited pipes stay open (timeout %s)",
    async (timeoutMs) => {
      vi.useFakeTimers();
      const child = new FakeChild();
      const run = runAgyCommand(["remote-control", "start"], {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        output: { maxBytes: 1024, onOverflow: "fail" },
        spawnImpl: recordingSpawn(child).spawnImpl,
      });
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(200);
      child.stderr.write("started\n");
      await vi.advanceTimersByTimeAsync(200);
      child.stdout.write("active\n");
      await vi.advanceTimersByTimeAsync(1_000);
      run.abort();
      await expect(run.promise).resolves.toMatchObject({
        kind: "exit",
        code: 0,
        stdout: "active\n",
        stderr: "started\n",
      });
      expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
      expect(child.killCalls).toEqual([]);
    },
  );
});

describe("Windows termination", () => {
  type TaskkillCallback = (error: Error | null, stdout: string, stderr: string) => void;
  const TASKKILL = ["taskkill", ["/PID", "1234", "/T", "/F"], expect.any(Object), expect.any(Function)];

  it.each<{ name: string; wrapped: boolean; taskkill: "ok" | "fails" | "throws"; calls: number; kills: string[] }>([
    {
      name: "wrapped batch shim: waits for taskkill /T /F and sends no signal",
      wrapped: true,
      taskkill: "ok",
      calls: 1,
      kills: [],
    },
    {
      name: "wrapped batch shim: taskkill error falls back to SIGTERM, then SIGKILL",
      wrapped: true,
      taskkill: "fails",
      calls: 1,
      kills: ["SIGTERM", "SIGKILL"],
    },
    {
      name: "wrapped batch shim: taskkill that cannot start falls back to SIGTERM, then SIGKILL",
      wrapped: true,
      taskkill: "throws",
      calls: 1,
      kills: ["SIGTERM", "SIGKILL"],
    },
    {
      name: "plain exe: SIGTERM, then taskkill /T /F after the grace period",
      wrapped: false,
      taskkill: "ok",
      calls: 1,
      kills: ["SIGTERM"],
    },
    {
      name: "plain exe: SIGTERM, then SIGKILL when taskkill fails after the grace period",
      wrapped: false,
      taskkill: "fails",
      calls: 1,
      kills: ["SIGTERM", "SIGKILL"],
    },
  ])("terminateChildProcess $name", async ({ wrapped, taskkill, calls, kills }) => {
    vi.useFakeTimers();
    const callbacks: TaskkillCallback[] = [];
    const exec = vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      if (taskkill === "throws") throw new Error("spawn taskkill ENOENT");
      callbacks.push(args[3] as TaskkillCallback);
      return {} as ChildProcess;
    }) as unknown as typeof execFile);
    const fake = Object.assign(new FakeChild(), { pid: 1234 });
    const child = fake as unknown as ChildProcess;
    if (wrapped) markWrappedChild(child);
    const done = vi.fn();
    const { pending } = withPlatform("win32", () => ({ pending: terminateChildProcess(child, 50) }));
    void pending.then(done);
    const answerTaskkill = async () => {
      for (const cb of callbacks.splice(0)) cb(taskkill === "ok" ? null : new Error("Access denied"), "", "");
      await vi.advanceTimersByTimeAsync(0);
    };

    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    await answerTaskkill();
    await vi.advanceTimersByTimeAsync(50);
    await answerTaskkill();
    expect(done).toHaveBeenCalledTimes(1);
    expect(fake.killCalls).toEqual(kills);
    expect(exec.mock.calls).toEqual(Array.from({ length: calls }, () => TASKKILL));
  });

  it.each<{
    name: string;
    platform: NodeJS.Platform;
    wrapped: boolean;
    taskkillThrows: boolean;
    taskkill: boolean;
    kills: string[];
  }>([
    {
      name: "POSIX with a simulated wrapper signals the child directly",
      platform: "linux",
      wrapped: true,
      taskkillThrows: false,
      taskkill: false,
      kills: ["SIGTERM"],
    },
    {
      name: "Windows wrapper is ended with taskkill /T /F and no signal",
      platform: "win32",
      wrapped: true,
      taskkillThrows: false,
      taskkill: true,
      kills: [],
    },
    {
      name: "Windows wrapper falls back to SIGTERM when taskkill throws",
      platform: "win32",
      wrapped: true,
      taskkillThrows: true,
      taskkill: true,
      kills: ["SIGTERM"],
    },
    {
      name: "Windows unwrapped child is signalled without taskkill",
      platform: "win32",
      wrapped: false,
      taskkillThrows: false,
      taskkill: false,
      kills: ["SIGTERM"],
    },
  ])("transport teardown: $name", ({ platform, wrapped, taskkillThrows, taskkill, kills }) => {
    const execSync = vi.mocked(execFileSync).mockImplementation(() => {
      if (taskkillThrows) throw new Error("taskkill failed");
      return Buffer.alloc(0);
    });
    const child = Object.assign(new FakeChild(), { pid: 4321 });
    withPlatform(platform, () => teardownChildAndConnection(child as unknown as ChildProcess, null, { wrapped }));
    expect(execSync.mock.calls).toEqual(
      taskkill ? [["taskkill", ["/PID", "4321", "/T", "/F"], expect.objectContaining({ windowsHide: true })]] : [],
    );
    expect(child.killCalls).toEqual(kills);
  });
});

describe("resolveAgySpawn (Windows absolute PATH lookup)", () => {
  function fakeWindowsFiles(files: readonly string[]): string[] {
    const probes: string[] = [];
    const realStat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const name = String(target);
      probes.push(name);
      if (files.includes(name)) return { isFile: () => true } as fs.Stats;
      return (realStat as (...args: unknown[]) => fs.Stats)(target, ...rest);
    }) as typeof fs.statSync);
    return probes;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["C:\\tools", true],
    ["c:/tools", true],
    ["\\\\server\\share", true],
    ["//server/share/bin", true],
    ["C:tools", false],
    ["\\tools", false],
    ["/tools", false],
    [".", false],
    ["..", false],
    [".\\bin", false],
    ["bin", false],
    ["", false],
    ["\\\\server", false],
    ["\\\\?\\C:\\tools", false],
    ["\\\\.\\pipe", false],
  ])("classifies the PATH entry %j as absolute: %s", (entry, expected) => {
    expect(isWindowsAbsoluteDir(entry)).toBe(expected);
  });

  it.each([
    ["a shim path with %", "C:\\%build%", ["acp"]],
    ["a shim path with !", "C:\\bang!dir", ["acp"]],
    ...["a&calc", "a|b", "%PATH%", "a^b", "a>b", "a<b", "a!b", 'a"b', "a\rb", "a\nb", "a\0b"].map((bad) => [
      `argument ${JSON.stringify(bad)}`,
      "C:\\bin",
      ["remote-control", "start", "--name", bad],
    ]),
  ] as Array<[string, string, string[]]>)(
    "rejects a batch shim call with cmd.exe metacharacters: %s",
    (_name, dir, args) => {
      fakeWindowsFiles([`${dir}\\agy.cmd`]);
      expect(() => resolveAgySpawn(args, { platform: "win32", env: { PATH: dir } })).toThrow(/cmd\.exe/);
    },
  );

  const RELATIVE_ENTRIES = ["", '""', ".", "..", "bin", "C:rel", "\\rooted", "/rooted"];
  it.each<{
    name: string;
    platform: NodeJS.Platform;
    files: string[];
    env: NodeJS.ProcessEnv;
    args: string[];
    expected: unknown;
  }>([
    {
      name: "POSIX spawns agy directly with args untouched",
      platform: "linux",
      files: [],
      env: { PATH: "/usr/bin" },
      args: ["acp"],
      expected: { cmd: "agy", args: ["acp"], wrapped: false, windowsHide: false },
    },
    {
      name: "agy.exe wins over agy.cmd and the Path key is case-insensitive",
      platform: "win32",
      files: ["C:\\sgy\\agy.cmd", "C:\\sgy\\agy.exe"],
      env: { Path: "C:\\sgy" },
      args: ["usage", "--json"],
      expected: { cmd: "C:\\sgy\\agy.exe", args: ["usage", "--json"], wrapped: false, windowsHide: true },
    },
    {
      name: "agy.cmd runs through ComSpec /d /s /c with a quoted command line",
      platform: "win32",
      files: ["C:\\sgy\\agy.cmd"],
      env: { Path: "C:\\sgy", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      args: ["acp"],
      expected: {
        cmd: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", '""C:\\sgy\\agy.cmd" "acp""'],
        wrapped: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    },
    {
      name: "agy.bat without ComSpec uses cmd.exe",
      platform: "win32",
      files: ["C:\\sgy\\agy.bat"],
      env: { PATH: "C:\\sgy" },
      args: ["acp"],
      expected: {
        cmd: "cmd.exe",
        args: ["/d", "/s", "/c", '""C:\\sgy\\agy.bat" "acp""'],
        wrapped: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    },
    {
      name: "relative, empty, quoted and rooted entries are skipped for a later absolute hit",
      platform: "win32",
      files: [...RELATIVE_ENTRIES.map((dir) => path.win32.join(dir.replace(/"/g, ""), "agy.exe")), "C:\\abs\\agy.exe"],
      env: { PATH: [...RELATIVE_ENTRIES, ' "C:\\abs" '].join(";") },
      args: ["acp"],
      expected: { cmd: "C:\\abs\\agy.exe", args: ["acp"], wrapped: false, windowsHide: true },
    },
    {
      name: "a UNC share is searched",
      platform: "win32",
      files: ["\\\\srv\\share\\bin\\agy.exe"],
      env: { PATH: "\\\\srv\\share\\bin" },
      args: ["acp"],
      expected: { cmd: "\\\\srv\\share\\bin\\agy.exe", args: ["acp"], wrapped: false, windowsHide: true },
    },
  ])("$name", ({ platform, files, env, args, expected }) => {
    const probes = fakeWindowsFiles(files);
    expect(resolveAgySpawn(args, { platform, env })).toEqual(expected);
    expect(probes.every((probe) => isWindowsAbsoluteDir(probe))).toBe(true);
  });

  it("a miss throws ENOENT with a PATH diagnostic instead of spawning a bare agy", () => {
    const probes = fakeWindowsFiles(RELATIVE_ENTRIES.map((dir) => path.win32.join(dir, "agy.exe")));
    let error: unknown;
    try {
      resolveAgySpawn(["acp"], { platform: "win32", env: { PATH: [...RELATIVE_ENTRIES, "C:\\empty"].join(";") } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "ENOENT", message: expect.stringMatching(/absolute PATH folder/) });
    expect(probes).toEqual(["C:\\empty\\agy.exe", "C:\\empty\\agy.com", "C:\\empty\\agy.cmd", "C:\\empty\\agy.bat"]);
  });

  it("a real shim behind a relative PATH entry is never used", () => {
    const shimDir = tmpDir("sgy-win-rel-", process.cwd());
    fs.writeFileSync(path.join(shimDir, "agy.exe"), "");
    const relative = path.relative(process.cwd(), shimDir);
    expect(() => resolveAgySpawn(["acp"], { platform: "win32", env: { PATH: relative } })).toThrow(/absolute PATH/);
  });

  it.runIf(!isPosix)("finds a real shim in an absolute folder after a relative one", () => {
    const relDir = tmpDir("sgy-win-rel-", process.cwd());
    const absDir = tmpDir("sgy-win-abs-");
    fs.writeFileSync(path.join(relDir, "agy.exe"), "");
    fs.writeFileSync(path.join(absDir, "agy.cmd"), "@echo off\r\n");
    const resolved = resolveAgySpawn(["acp"], {
      platform: "win32",
      env: { PATH: `${path.relative(process.cwd(), relDir)};${absDir}` },
    });
    expect(resolved).toMatchObject({
      wrapped: true,
      args: ["/d", "/s", "/c", `""${path.join(absDir, "agy.cmd")}" "acp""`],
    });
  });

  function startTransport(spawnImpl: typeof spawn, env: NodeJS.ProcessEnv) {
    return new AgyTransport().spawnAndInitialize({
      isolated: false,
      spawnFn: spawnImpl,
      debugLogger: createDebugLogger({ enabled: false }),
      appVersion: "0.1.0",
      onSessionUpdate: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      onUnexpectedExit: () => {},
      isStopped: () => true,
      env,
      autoCompactOverride: "140000",
      platform: "win32",
    });
  }

  it("wires resolveAgySpawn into runAgyCommand and AgyTransport.spawnAndInitialize", async () => {
    const cmdPath = "C:\\sgy\\agy.cmd";
    fakeWindowsFiles([cmdPath]);

    const child = new FakeChild();
    const { calls, spawnImpl } = recordingSpawn(child);
    const { promise } = runAgyCommand(["usage", "--json"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      env: { Path: "C:\\sgy", ComSpec: "C:\\cmd.exe", browser: "true", agy_cli_disable_auto_update: "false" },
      platform: "win32",
      spawnImpl,
    });
    child.emit("close", 0, null);
    await promise;
    expect(calls[0]?.cmd).toBe("C:\\cmd.exe");
    expect(calls[0]?.args).toEqual(["/d", "/s", "/c", `""${cmdPath}" "usage" "--json""`]);
    expect(calls[0]?.opts).toMatchObject({ windowsHide: true, windowsVerbatimArguments: true });

    const unsafe = await runAgyCommand(["remote-control", "start", "--name", "x&calc"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      env: { Path: "C:\\sgy" },
      platform: "win32",
      spawnImpl,
    }).promise;
    expect(unsafe).toMatchObject({ kind: "spawn_error" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.opts.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(calls[0]?.opts.env?.BROWSER).toBe("false");
    expect(calls[0]?.opts.env).not.toHaveProperty("browser");
    expect(calls[0]?.opts.env).not.toHaveProperty("agy_cli_disable_auto_update");

    const transport = recordingSpawn(new FakeChild());
    await expect(
      startTransport(transport.spawnImpl, {
        Path: "C:\\sgy",
        ComSpec: "C:\\cmd.exe",
        Browser: "true",
        agy_cli_auto_compact_override: "90000",
      }),
    ).rejects.toThrow();
    expect(transport.calls[0]?.cmd).toBe("C:\\cmd.exe");
    expect(transport.calls[0]?.args).toEqual(["/d", "/s", "/c", `""${cmdPath}" "acp""`]);
    expect(transport.calls[0]?.opts.windowsHide).toBe(true);
    expect(transport.calls[0]?.opts.env).toEqual({
      Path: "C:\\sgy",
      ComSpec: "C:\\cmd.exe",
      BROWSER: "false",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_CLI_AUTO_COMPACT_OVERRIDE: "140000",
    });
  });

  it("a Windows miss never spawns: runAgyCommand reports ENOENT and the transport fails startup with the diagnostic", async () => {
    fakeWindowsFiles([]);
    const { calls, spawnImpl } = recordingSpawn(new FakeChild());
    const result = await runAgyCommand(["usage", "--json"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      env: { PATH: ".;C:\\empty" },
      platform: "win32",
      spawnImpl,
    }).promise;
    expect(result).toMatchObject({ kind: "spawn_error", error: { code: "ENOENT" } });
    await expect(startTransport(spawnImpl, { PATH: ".;C:\\empty" })).rejects.toThrow(/absolute PATH folder/);
    expect(calls).toEqual([]);
  });
});

describe("semver & checkAgyAvailability policy", () => {
  it("compareSemver returns null for unparseable versions so version gates fail closed", () => {
    expect(compareSemver("not-a-version", "1.5.0")).toBeNull();
    expect(compareSemver("01.5.25", "1.5.0")).toBeNull();
    expect(compareSemver("1.5.25-01", "1.5.0")).toBeNull();
    expect(compareSemver("1.5.0-rc.1", "1.5.0")).toBeLessThan(0);
    expect(compareSemver("1.5.25", "1.5.0")).toBeGreaterThan(0);
  });

  it("extractVersion ignores unrelated numbers before the labelled agy version", () => {
    expect(extractVersion("Protocol 0.9.1 compatible\nagy 1.5.25\nUsage: agy acp")).toBe("1.5.25");
    expect(extractVersion("Protocol version: 0.9.1\nagy 1.5.25\nUsage: agy acp")).toBe("1.5.25");
    expect(extractVersion("Protocol version: 0.9.1\nUsage: agy acp")).toBeUndefined();
    expect(extractVersion("Antigravity CLI version: 1.6.0")).toBe("1.6.0");
    expect(extractVersion("version: 1.5.25")).toBe("1.5.25");
    expect(extractVersion("Antigravity CLI v1.6.0")).toBe("1.6.0");
    expect(extractVersion("agy acp --help\nagy 1.5.25\n")).toBe("1.5.25");
    expect(extractVersion("agy 1.5.0-rc.1\nUsage: agy acp")).toBe("1.5.0-rc.1");
    expect(extractVersion("agy 1.5.22-rc.1\nUsage: agy acp")).toBe("1.5.22-rc.1");
    expect(extractVersion("agy 1.5.25.4\nUsage: agy acp")).toBeUndefined();
    expect(extractVersion("example: --since 1.2.3")).toBeUndefined();
  });

  const close =
    (stdout: string, stderr: string, code: number | null, signal: NodeJS.Signals | null = null) =>
    (child: FakeChild) => {
      child.stdout.write(stdout);
      child.stderr.write(stderr);
      child.emit("close", code, signal);
    };

  it.each<{
    name: string;
    act?: (child: FakeChild) => void;
    spawnThrows?: boolean;
    hang?: boolean;
    expected: AgyAvailabilityResult;
  }>([
    {
      name: "agy >= 1.5.0 is ok with its version",
      act: close("agy 1.5.25\n", "", 0),
      expected: { ok: true, version: "1.5.25" },
    },
    {
      name: "agy 1.5.0 prerelease is rejected as too old",
      act: close("agy 1.5.0-rc.1\nUsage: agy acp\n", "", 0),
      expected: { ok: false, error: expect.stringMatching(/v1\.5\.0-rc\.1.*1\.5\.0/) },
    },
    {
      name: "agy 1.5.22 prerelease preserves its prerelease suffix for downstream gates",
      act: close("agy 1.5.22-rc.1\nUsage: agy acp\n", "", 0),
      expected: { ok: true, version: "1.5.22-rc.1" },
    },
    {
      name: "agy malformed four-segment version does not pass as 1.5.25",
      act: close("agy 1.5.25.4\nUsage: agy acp\n", "", 0),
      expected: { ok: true },
    },
    {
      name: "an unparseable version is ok without a version",
      act: close("no version here\n", "", 0),
      expected: { ok: true },
    },
    {
      name: "agy < 1.5.0 fails",
      act: close("agy 1.4.0\n", "", 0),
      expected: { ok: false, error: expect.stringMatching(/v1\.4\.0.*1\.5\.0/) },
    },
    {
      name: "only the last 4 KiB of output is read",
      act: close(`agy 1.4.0\n${"x".repeat(5000)}`, "", 0),
      expected: { ok: true },
    },
    {
      name: "a non-zero exit reports stderr",
      act: close("", "boom on stderr", 2),
      expected: { ok: false, error: expect.stringMatching(/failed \(boom on stderr\)/) },
    },
    {
      name: "a signal is reported",
      act: close("", "", null, "SIGKILL"),
      expected: { ok: false, error: expect.stringMatching(/failed \(signal SIGKILL\)/) },
    },
    {
      name: "a bare exit code is reported",
      act: close("", "", 3),
      expected: { ok: false, error: expect.stringMatching(/failed \(exit code 3\)/) },
    },
    {
      name: "spawn throwing cannot launch agy",
      spawnThrows: true,
      expected: { ok: false, error: expect.stringMatching(/could not be started: spawn EACCES/) },
    },
    {
      name: "ENOENT means agy is not on PATH",
      act: (child) => child.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" })),
      expected: { ok: false, error: expect.stringMatching(/not found on PATH/) },
    },
    {
      name: "a hang times out after 10 s",
      hang: true,
      expected: { ok: false, error: expect.stringMatching(/did not complete/) },
    },
  ])("checkAgyAvailability: $name", async ({ act, spawnThrows, hang, expected }) => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { calls, spawnImpl } = recordingSpawn(child, spawnThrows ? new Error("spawn EACCES") : undefined);
    let settled = false;
    const pending = checkAgyAvailability(spawnImpl).finally(() => (settled = true));
    expect(calls).toEqual([
      {
        cmd: expect.stringMatching(/(^|[\\/])agy(\.exe)?$/),
        args: ["acp", "--help"],
        opts: expect.objectContaining({
          env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" }),
        }),
      },
    ]);
    act?.(child);
    if (hang) {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(child.killCalls).toEqual(["SIGTERM"]);
      expect(settled).toBe(false);
      child.emit("exit", null, "SIGTERM");
    }
    await expect(pending).resolves.toEqual(expected);
  });
});

const INACTIVE = `Daemon status: inactive
Check logs with: journalctl --user -u antigravity-cli-daemon.service -n 50
Instance name: not assigned yet; the daemon generates one on its first start.
`;
const ACTIVE = "Daemon status: active\nInstance name: laptop\n";

function exit(stdout: string, code = 0, stderr = ""): AgyCommandResult {
  return { kind: "exit", code, signal: null, stdout, stderr };
}

function fakeRun(results: AgyCommandResult[]) {
  const calls: Array<{ args: string[]; opts: { env?: NodeJS.ProcessEnv } }> = [];
  const run = ((args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ args: [...args], opts });
    return { promise: Promise.resolve(results.shift() ?? exit("")), abort() {} };
  }) as unknown as typeof runAgyCommand;
  return { run, calls };
}

type Rc = ReturnType<typeof createRemoteControl>;

describe("parseRemoteControlStatus", () => {
  it.each([
    ["the inactive sample", INACTIVE, { state: "inactive", checkedAt: 5 }],
    ["active with an instance name", ACTIVE, { state: "active", instanceName: "laptop", checkedAt: 5 }],
    ["running", "Daemon status: running", { state: "active", checkedAt: 5 }],
    ["stopped", "Daemon status: stopped", { state: "inactive", checkedAt: 5 }],
    ["an unknown daemon word", "Daemon status: weird", { state: "unknown", checkedAt: 5 }],
    ["garbage", "???", { state: "unknown", checkedAt: 5 }],
  ])("parses %s", (_name, stdout, expected) => {
    expect(parseRemoteControlStatus(stdout, 5)).toEqual(expected);
  });
});

describe("createRemoteControl", () => {
  it.each(["foo&calc", "-h", "--help", "my machine", "a|b", "%X%", "x".repeat(65)])(
    "rejects the instance name %j without running agy",
    async (name) => {
      const { run, calls } = fakeRun([]);
      await expect(createRemoteControl({ run }).start({ name })).rejects.toThrow(/name/i);
      expect(calls).toHaveLength(0);
    },
  );

  it.each<{ name: string; act: (rc: Rc) => Promise<unknown>; status: string; args: string[][]; state: string }>([
    {
      name: "start with a name and --session",
      act: (rc) => rc.start({ name: "laptop", session: true }),
      status: ACTIVE,
      args: [
        ["remote-control", "start", "--name", "laptop", "--session"],
        ["remote-control", "status"],
      ],
      state: "active",
    },
    {
      name: "start with an allowlisted dotted name",
      act: (rc) => rc.start({ name: "Dev-Box_1.local" }),
      status: ACTIVE,
      args: [
        ["remote-control", "start", "--name", "Dev-Box_1.local"],
        ["remote-control", "status"],
      ],
      state: "active",
    },
    {
      name: "start without options",
      act: (rc) => rc.start({}),
      status: ACTIVE,
      args: [
        ["remote-control", "start"],
        ["remote-control", "status"],
      ],
      state: "active",
    },
    {
      name: "stop",
      act: (rc) => rc.stop(),
      status: INACTIVE,
      args: [
        ["remote-control", "stop"],
        ["remote-control", "status"],
      ],
      state: "inactive",
    },
  ])("$name runs its flags, then status", async ({ act, status, args, state }) => {
    const { run, calls } = fakeRun([exit(""), exit(status)]);
    const rc = createRemoteControl({ run, now: () => 9 });
    const result = await act(rc);
    expect(calls.map((c) => c.args)).toEqual(args);
    expect(result).toMatchObject({ state, checkedAt: 9 });
    expect(rc.getLast()).toEqual(result);
  });

  it.each<[string, AgyCommandResult, RegExp | null]>([
    ["a status", exit(INACTIVE), null],
    ["a timeout", { kind: "timeout" }, /timed out/],
    ["an overflow", { kind: "overflow" }, /too large/],
    ["a spawn error", { kind: "spawn_error", error: new Error("spawn agy ENOENT") }, /^spawn agy ENOENT$/],
    ["a non-Error spawn error", { kind: "spawn_error", error: "weird" }, /Failed to run agy/],
    ["a failed exit with stderr", exit("ignored", 1, "status failed\nsecond line"), /^status failed$/],
    ["a failed exit with stdout only", exit("only stdout\n", 1), /^only stdout$/],
    ["a failed exit with no output", exit("", 2), /exited with code 2/],
  ])("status() runs with the policy env and limits and maps %s", async (_name, result, error) => {
    const { run, calls } = fakeRun([result]);
    const pending = createRemoteControl({ run }).status();
    if (error) await expect(pending).rejects.toThrow(error);
    else await expect(pending).resolves.toMatchObject({ state: "inactive" });
    expect(calls[0]?.opts).toMatchObject({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" },
      timeoutMs: 30_000,
      output: { maxBytes: 64 * 1024, onOverflow: "fail" },
    });
  });

  it("rejects a concurrent call as busy, then frees up", async () => {
    let release!: (r: AgyCommandResult) => void;
    const pending = new Promise<AgyCommandResult>((r) => (release = r));
    const run = (() => ({ promise: pending, abort() {} })) as unknown as typeof runAgyCommand;
    const rc = createRemoteControl({ run });
    const first = rc.status();
    await expect(rc.stop()).rejects.toThrow("Remote control is busy");
    release(exit(INACTIVE));
    await first;
    await expect(rc.status()).resolves.toMatchObject({ state: "inactive" });
  });

  it("notifies subscribers and refreshIfStale throttles", async () => {
    let t = 1000;
    const { run, calls } = fakeRun([exit(INACTIVE), exit(ACTIVE), exit(ACTIVE)]);
    const rc = createRemoteControl({ run, now: () => t });
    const fn = vi.fn();
    const unsubscribe = rc.subscribe(fn);
    await rc.refreshIfStale(30_000);
    await rc.refreshIfStale(30_000);
    expect(calls).toHaveLength(1);
    t += 31_000;
    await rc.refreshIfStale(30_000);
    expect(calls).toHaveLength(2);
    expect(fn).toHaveBeenCalledTimes(2);
    unsubscribe();
    t += 31_000;
    await rc.refreshIfStale(30_000);
    expect(calls).toHaveLength(3);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (rc: Rc) => Promise<unknown>]>([
    ["start", (rc) => rc.start({})],
    ["stop", (rc) => rc.stop()],
  ])(
    "%s turns an active state unknown and notifies subscribers when the follow-up status fails",
    async (_name, act) => {
      const { run } = fakeRun([exit(ACTIVE), exit(""), exit("", 1, "status failed")]);
      const rc = createRemoteControl({ run, now: () => 42 });
      await rc.status();
      expect(rc.getLast()?.state).toBe("active");
      const fn = vi.fn();
      rc.subscribe(fn);
      await expect(act(rc)).rejects.toThrow("status failed");
      expect(rc.getLast()).toEqual({ state: "unknown", checkedAt: 42 });
      expect(fn).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, AgyCommandResult, boolean]>([
    ["the aborted command rejects", { kind: "spawn_error", error: new Error("aborted") }, false],
    ["a late success publishes nothing", exit(ACTIVE), true],
  ])("dispose() aborts an in-flight command and guards later calls: %s", async (_name, late, resolves) => {
    const abort = vi.fn();
    let resolveCmd!: (r: AgyCommandResult) => void;
    let runs = 0;
    const run = (() => {
      runs += 1;
      return { promise: new Promise<AgyCommandResult>((r) => (resolveCmd = r)), abort };
    }) as unknown as typeof runAgyCommand;
    const rc = createRemoteControl({ run });
    const fn = vi.fn();
    rc.subscribe(fn);
    const pending = rc.status();
    rc.dispose();
    rc.dispose();
    expect(abort).toHaveBeenCalledTimes(1);
    resolveCmd(late);
    if (resolves) await expect(pending).resolves.toMatchObject({ state: "active" });
    else await expect(pending).rejects.toThrow("aborted");
    expect(rc.getLast()).toBeNull();
    expect(fn).not.toHaveBeenCalled();
    await expect(rc.status()).rejects.toThrow(/disposed/);
    await rc.refreshIfStale(0);
    expect(runs).toBe(1);
  });
});

describe("debug-log", () => {
  it("flushes every buffered frame, in order, before synchronous shutdown returns", async () => {
    const target = path.join(tmpDir("sgy-debug-close-"), "debug.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: target });
    logger.log("out", { id: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const writeSync = vi.spyOn(fs, "writeSync");
    for (let id = 1; id <= 50; id += 1) logger.log("in", { id });
    expect(writeSync).not.toHaveBeenCalled();
    logger.close();
    writeSync.mockRestore();
    const frames = fs
      .readFileSync(target, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(frames.map((frame) => frame.payload.id)).toEqual(Array.from({ length: 51 }, (_, id) => id));
    expect(frames[0]).toMatchObject({ direction: "out" });
  });

  it("suppresses a write error during synchronous shutdown", () => {
    const logger = createDebugLogger({
      enabled: true,
      filePath: path.join(tmpDir("sgy-debug-failure-"), "debug.jsonl"),
    });
    logger.log("in", { id: 1 });
    const write = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    try {
      expect(() => logger.close()).not.toThrow();
    } finally {
      write.mockRestore();
    }
  });

  it.each<[string[], NodeJS.ProcessEnv, boolean]>([
    [[], {}, false],
    [["--debug"], {}, true],
    [[], { SUPERGRAVITY_DEBUG: "1" }, true],
    [[], { ANTI_FRICTION_DEBUG: "1" }, true],
  ])("isDebugEnabled(%j, %j) is %s", (argv, env, expected) => {
    expect(isDebugEnabled(argv, env)).toBe(expected);
  });

  it.runIf(isPosix)(
    "writes nothing when disabled; when enabled, defaults to the XDG state dir (0700) with a 0600 file and ignores log after close",
    () => {
      const stateHome = tmpDir("af-state-");
      const disabledTarget = path.join(stateHome, "disabled.jsonl");
      const disabled = createDebugLogger({ enabled: false, filePath: disabledTarget });
      disabled.log("out", { method: "initialize" });
      disabled.close();
      expect(disabled.filePath).toBeNull();
      expect(fs.existsSync(disabledTarget)).toBe(false);

      const logger = createDebugLogger({ enabled: true, env: { XDG_STATE_HOME: stateHome } });
      const generatedPath = logger.filePath!;
      expect(path.dirname(generatedPath)).toBe(path.join(stateHome, "supergravity"));
      expect(fs.statSync(path.dirname(generatedPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(generatedPath).mode & 0o777).toBe(0o600);
      logger.log("out", { method: "session/new" });
      logger.close();
      logger.close();
      logger.log("in", { ignored: true });
      const lines = fs.readFileSync(generatedPath, "utf8").trim().split("\n");
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({ direction: "out", payload: { method: "session/new" } }),
      ]);
    },
  );

  describe.runIf(isPosix)("refuses to reuse an existing path (O_EXCL)", () => {
    it.each<[NodeJS.Platform, "file" | "symlink"]>([
      ["linux", "file"],
      ["linux", "symlink"],
      ["win32", "file"],
      ["win32", "symlink"],
    ])("on %s: an existing %s", (platform, kind) => {
      const dir = tmpDir("af-excl-");
      const existing = path.join(dir, "existing.jsonl");
      const target = path.join(dir, "target");
      if (kind === "file") {
        fs.writeFileSync(existing, "");
        fs.chmodSync(existing, 0o644);
      } else {
        fs.symlinkSync(target, existing);
      }
      expect(() => withPlatform(platform, () => createDebugLogger({ enabled: true, filePath: existing }))).toThrow(
        /EEXIST/,
      );
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.lstatSync(existing).isSymbolicLink() || (fs.statSync(existing).mode & 0o777) === 0o644).toBe(true);
      const fresh = path.join(dir, "fresh.jsonl");
      withPlatform(platform, () => createDebugLogger({ enabled: true, filePath: fresh })).close();
      expect(fs.existsSync(fresh)).toBe(true);
    });
  });

  describe("bounded parts", () => {
    const readFrames = (file: string) =>
      fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    it.each([
      { rotations: 1, frames: 7 },
      { rotations: 2, frames: 12 },
    ])("rotates $rotations time(s), keeping the newest frames and at most two parts", ({ rotations, frames }) => {
      const dir = tmpDir("sgy-debug-rotate-");
      const target = path.join(dir, "debug.jsonl");
      const logger = createDebugLogger({ enabled: true, filePath: target, maxPartBytes: 1024 });
      const token = "cafe".repeat(16);
      logger.redact(token);
      for (let id = 0; id < frames; id += 1) logger.log("in", { id, pad: "x".repeat(120), secret: token });
      logger.close();
      const older = path.join(dir, "debug.1.jsonl");
      expect(fs.readdirSync(dir).sort()).toEqual(["debug.1.jsonl", "debug.jsonl"]);
      expect(logger.survivingPaths()).toEqual([target, older]);
      const current = readFrames(target);
      expect(current[0]).toMatchObject({ event: "debug_log_rotated", part: rotations + 1 });
      expect(current.at(-1)).toMatchObject({ payload: { id: frames - 1 } });
      for (const file of [target, older]) {
        expect(fs.statSync(file).size).toBeLessThanOrEqual(1024);
        expect(fs.readFileSync(file, "utf8")).not.toContain(token);
      }
    });

    it.runIf(isPosix)("keeps rotated debug log parts mode 0600 on POSIX", () => {
      const dir = tmpDir("sgy-debug-rotate-mode-");
      const target = path.join(dir, "debug.jsonl");
      const logger = createDebugLogger({ enabled: true, filePath: target, maxPartBytes: 1024 });
      for (let id = 0; id < 7; id += 1) logger.log("in", { id, pad: "x".repeat(120) });
      logger.close();
      for (const file of [target, path.join(dir, "debug.1.jsonl")]) {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    });

    it("splits one multibyte flush across three parts by bytes, and omits a frame larger than a part", () => {
      const dir = tmpDir("sgy-debug-bytes-");
      const target = path.join(dir, "debug.jsonl");
      const logger = createDebugLogger({ enabled: true, filePath: target, maxPartBytes: 1024 });
      for (let id = 0; id < 3; id += 1) logger.log("in", { id, text: "é".repeat(300) });
      logger.log("in", { id: "huge", text: "é".repeat(2000) });
      logger.log("in", { id: "after" });
      logger.close();
      const older = readFrames(path.join(dir, "debug.1.jsonl"));
      const current = readFrames(target);
      expect(older.map((f) => (f.payload as { id?: unknown } | undefined)?.id)).toEqual([undefined, 1]);
      expect(current).toEqual([
        expect.objectContaining({ event: "debug_log_rotated", part: 3 }),
        expect.objectContaining({ payload: expect.objectContaining({ id: 2 }) }),
        expect.objectContaining({ event: "debug_record_omitted", bytes: expect.any(Number) }),
        expect.objectContaining({ payload: { id: "after" } }),
      ]);
      expect((current[2]!.bytes as number) > 4000).toBe(true);
      for (const file of [target, path.join(dir, "debug.1.jsonl")]) {
        expect(fs.statSync(file).size).toBeLessThanOrEqual(1024);
      }
    });

    it.runIf(isPosix).each(["file", "symlink"])("leaves an unrelated older %s alone", (kind) => {
      const dir = tmpDir("sgy-debug-planted-");
      const target = path.join(dir, "debug.jsonl");
      const outside = path.join(dir, "outside.txt");
      fs.writeFileSync(outside, "keep");
      const older = path.join(dir, "debug.1.jsonl");
      if (kind === "symlink") fs.symlinkSync(outside, older);
      else fs.writeFileSync(older, "keep");
      const logger = createDebugLogger({ enabled: true, filePath: target, maxPartBytes: 512 });
      for (let id = 0; id < 6; id += 1) logger.log("in", { id, pad: "x".repeat(120) });
      logger.close();
      expect(fs.readFileSync(outside, "utf8")).toBe("keep");
      expect(fs.readFileSync(older, "utf8")).toBe("keep");
      expect(logger.survivingPaths()).toEqual([target]);
      expect(readFrames(target)[0]).toMatchObject({ payload: { id: 0 } });
    });
  });

  it.runIf(isPosix)("prunes old debug runs to the newest five, protecting recent, live and current runs", () => {
    const dir = tmpDir("sgy-debug-prune-");
    const now = Date.parse("2026-12-12T12:00:00.000Z");
    const stampAt = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString().replace(/[:.]/g, "-");
    const seed = (name: string, ageMinutes: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, "{}\n");
      const when = (now - ageMinutes * 60_000) / 1000;
      fs.utimesSync(file, when, when);
      return name;
    };
    const old = Array.from({ length: 7 }, (_, i) => `debug-${stampAt((i + 2) * 1440)}-${100 + i}`);
    for (const [i, run] of old.entries()) {
      seed(`${run}.jsonl`, (i + 2) * 1440);
      if (i >= 4) seed(`${run}.1.jsonl`, (i + 2) * 1440);
    }
    const recent = `debug-${stampAt(20_000)}-300`;
    seed(`${recent}.1.jsonl`, 20_000);
    seed(`${recent}.jsonl`, 10);
    const live = `debug-${stampAt(30_000)}-400`;
    seed(`${live}.jsonl`, 30_000);
    const untouched = [seed("debug-notes.jsonl", 50_000), seed(`debug-${stampAt(40_000)}-1.json`, 40_000)];
    fs.symlinkSync(path.join(dir, "debug-notes.jsonl"), path.join(dir, `debug-${stampAt(45_000)}-500.jsonl`));
    fs.mkdirSync(path.join(dir, `debug-${stampAt(46_000)}-600.jsonl`));

    const disabled = createDebugLogger({ enabled: false, filePath: path.join(dir, "unused.jsonl"), now: () => now });
    disabled.close();
    expect(fs.readdirSync(dir)).toHaveLength(7 + 3 + 2 + 1 + 2 + 2);

    const current = path.join(dir, `debug-${stampAt(0)}-200.jsonl`);
    const logger = createDebugLogger({
      enabled: true,
      filePath: current,
      now: () => now,
      isPidAlive: (pid) => pid === 400,
    });
    logger.close();
    const left = new Set(fs.readdirSync(dir));
    for (const run of old.slice(0, 4)) expect(left.has(`${run}.jsonl`)).toBe(true);
    for (const run of old.slice(4)) {
      expect(left.has(`${run}.jsonl`)).toBe(false);
      expect(left.has(`${run}.1.jsonl`)).toBe(false);
    }
    expect(left.has(path.basename(current))).toBe(true);
    expect(left.has(`${recent}.jsonl`) && left.has(`${recent}.1.jsonl`)).toBe(true);
    expect(left.has(`${live}.jsonl`)).toBe(true);
    for (const name of untouched) expect(left.has(name)).toBe(true);
    expect(fs.lstatSync(path.join(dir, `debug-${stampAt(45_000)}-500.jsonl`)).isSymbolicLink()).toBe(true);
    expect(fs.statSync(path.join(dir, `debug-${stampAt(46_000)}-600.jsonl`)).isDirectory()).toBe(true);
  });

  it.each<[string, DebugDirection, Record<string, unknown>]>([
    ["session/new", "out", { method: "session/new", params: { cwd: "/w", mcpServers: [] as unknown[] } }],
    [
      "session/load",
      "out",
      { method: "session/load", params: { sessionId: "s-1", cwd: "/w", mcpServers: [] as unknown[] } },
    ],
    [
      "session/resume",
      "out",
      { method: "session/resume", params: { sessionId: "s-1", cwd: "/w", mcpServers: [] as unknown[] } },
    ],
    ["an echoed frame", "in", { id: 7, result: { echo: { mcpServers: [] as unknown[] } } }],
  ])("never writes the orchestrator bridge token: %s (%s)", (_row, direction, payload) => {
    const target = path.join(tmpDir("sgy-redact-token-"), "debug.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: target });
    const token = "f00d".repeat(16);
    const env = [
      { name: "SUPERGRAVITY_MCP_PORT", value: "4242" },
      { name: "SUPERGRAVITY_MCP_TOKEN", value: token },
      { name: "SUPERGRAVITY_PARENT_SESSION_ID", value: "slot-1" },
    ];
    const servers = { name: "supergravity-orchestrator", command: "node", args: ["shim.js"], env };
    const holder = (payload.params ?? (payload.result as { echo: Record<string, unknown> }).echo) as {
      mcpServers: unknown[];
    };
    holder.mcpServers.push(servers);
    logger.log(direction, payload);
    logger.close();
    const written = fs.readFileSync(target, "utf8");
    expect(written).not.toContain(token);
    const logged = JSON.stringify(JSON.parse(written).payload);
    expect(logged).toContain('{"name":"SUPERGRAVITY_MCP_TOKEN","value":"[redacted]"}');
    expect(logged).toContain('{"name":"SUPERGRAVITY_MCP_PORT","value":"4242"}');
    expect(logged).toContain('{"name":"SUPERGRAVITY_PARENT_SESSION_ID","value":"slot-1"}');
    expect(env[1]!.value).toBe(token);
  });

  it.each<[string, DebugDirection, (token: string) => Record<string, unknown>]>([
    [
      "a stringified ACP error",
      "in",
      (token) => ({
        id: 3,
        error: {
          code: -32602,
          message: `bad mcpServers: ${JSON.stringify([{ name: "SUPERGRAVITY_MCP_TOKEN", value: token }])}`,
        },
      }),
    ],
    [
      "an error data string",
      "in",
      (token) => ({ id: 4, error: { code: -32603, message: "x", data: `env SUPERGRAVITY_MCP_TOKEN=${token}` } }),
    ],
    [
      "MCP initialize metadata",
      "mcp",
      (token) => ({
        event: "initialize",
        connection: 1,
        id: "s",
        clientInfo: { name: token },
        capabilities: { x: [token] },
      }),
    ],
    ["a key named after the token", "in", (token) => ({ id: 5, result: { [token]: true } })],
    [
      "a frame without the env name",
      "out",
      (token) => ({ method: "session/prompt", params: { prompt: [{ type: "text", text: `t=${token}` }] } }),
    ],
  ])("scrubs a registered secret wherever it appears: %s (%s)", (_row, direction, build) => {
    const target = path.join(tmpDir("sgy-redact-secret-"), "debug.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: target });
    const token = "beef".repeat(16);
    logger.redact(token);
    const payload = build(token);
    const before = JSON.stringify(payload);
    logger.log(direction, payload);
    logger.close();
    const written = fs.readFileSync(target, "utf8");
    expect(written).not.toContain(token);
    expect(written).toContain("[redacted]");
    expect(() => JSON.parse(written)).not.toThrow();
    expect(JSON.stringify(payload)).toBe(before);
  });

  it("elides base64 image data in outgoing prompts without mutating the input", () => {
    const target = path.join(tmpDir("af-redact-"), "debug.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: target });
    const data = "AAAA".repeat(1000);
    const payload = {
      method: "session/prompt",
      params: { prompt: [{ type: "image", mimeType: "image/png", data }] },
    };
    logger.log("out", payload);
    logger.close();
    const written = fs.readFileSync(target, "utf8");
    expect(written).toContain("[4000 chars base64 omitted]");
    expect(written).not.toContain(data);
    expect(payload.params.prompt[0]!.data).toBe(data);
  });
});

describe("mcp probe", () => {
  const TSX_LOADER = pathToFileURL(path.join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const HEX_TOKEN = /[0-9a-f]{64}/;

  const leakyShimPreload = (colored = false): string => {
    const file = path.join(tmpDir("sgy-probe-leak-"), "leak.mjs");
    fs.writeFileSync(
      file,
      [
        "const token = process.env.SUPERGRAVITY_MCP_TOKEN;",
        "if (token) {",
        colored ? '  const value = token.slice(0, 32) + "\\u001b[31m" + token.slice(32);' : "  const value = token;",
        "  process.stdout.write(`not json ${value} \\u001b]0;title\\u0007\\n`);",
        "  process.stderr.write(`env token=${value} \\u001b[31mred\\u001b[0m\\n`, () => process.exit(3));",
        "}",
      ].join("\n"),
    );
    return pathToFileURL(file).href;
  };

  const runProbe = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ["--import", TSX_LOADER, path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--src"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_DEBUG: undefined, NODE_OPTIONS: undefined, ...env },
      encoding: "utf8",
      timeout: 30_000,
    });

  it.each([
    { row: "NODE_DEBUG=child_process", env: () => ({ NODE_DEBUG: "child_process" }), status: 2, says: "NODE_DEBUG" },
    {
      row: "a shim that writes its token and fails",
      env: () => ({ NODE_OPTIONS: `--import=${leakyShimPreload()}` }),
      status: 1,
      says: "[redacted]",
    },
    {
      row: "terminal controls inside the token",
      env: () => ({ NODE_OPTIONS: `--import=${leakyShimPreload(true)}` }),
      status: 1,
      says: "[redacted]",
    },
  ])("never prints the token or raw control characters: $row", ({ env, status, says }) => {
    const result = runProbe(env());
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(status);
    expect(HEX_TOKEN.test(output)).toBe(false);
    expect(output).toContain(says);
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
  });

  it("discovers delegate_task, task_status, and task_cancel via the real shim in --src mode and from an installed --root", () => {
    const srcResult = runProbe({});
    expect(srcResult.status).toBe(0);
    expect(srcResult.stdout).toContain("ok   tools/list (delegate_task, task_status, task_cancel)");
    expect(srcResult.stdout).toContain("PASS");

    const installedRoot = tmpDir("sgy-probe-installed-root-");
    fs.writeFileSync(path.join(installedRoot, "package.json"), JSON.stringify({ type: "module" }));
    fs.cpSync(ensureBuiltCli().distDir, path.join(installedRoot, "dist"), { recursive: true });

    const installedResult = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", installedRoot],
      {
        cwd: installedRoot,
        env: { ...process.env, NODE_DEBUG: undefined, NODE_OPTIONS: undefined },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(installedResult.status).toBe(0);
    expect(installedResult.stdout).toContain(path.join(installedRoot, "dist", "acp", "mcp-shim.js"));
    expect(installedResult.stdout).toContain("ok   tools/list (delegate_task, task_status, task_cancel)");
    expect(installedResult.stdout).toContain("PASS");

    const badArg = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_DEBUG: undefined, NODE_OPTIONS: undefined },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(badArg.status).toBe(2);
    expect(badArg.stdout).toContain("--root requires a directory path");
  });

  it.runIf(hasCommand("git"))(
    "emits offline-valid built receipts with real gitHead and workingTreeHash, isolates --src receipts, and fails closed without git context",
    async () => {
      const builtDist = ensureBuiltCli().distDir;

      const cleanGitEnv = (root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
        ...gitEnvFor(root),
        NODE_DEBUG: undefined,
        NODE_OPTIONS: undefined,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        ...extra,
      });

      const git = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
        const res = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
        return res.stdout.trim();
      };

      const repoRoot = tmpDir("sgy-probe-receipt-repo-");
      const repoEnv = cleanGitEnv(repoRoot);
      git(repoRoot, repoEnv, "init", "-b", "master");
      fs.writeFileSync(path.join(repoRoot, ".gitignore"), "dist/\n");
      fs.writeFileSync(
        path.join(repoRoot, "package.json"),
        JSON.stringify({ name: "supergravity-cli", version: "0.8.7", type: "module" }),
      );
      git(repoRoot, repoEnv, "add", "-A");
      git(repoRoot, repoEnv, "commit", "-m", "initial");
      const expectedHead = git(repoRoot, repoEnv, "rev-parse", "HEAD");
      const expectedTreeHash = (await computeWorkingTreeHash(repoRoot, { env: repoEnv })).hash;

      const missingDistResult = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", repoRoot, "--receipt"],
        { cwd: repoRoot, env: repoEnv, encoding: "utf8", timeout: 30_000 },
      );
      expect(missingDistResult.status).toBe(1);
      const missingDistReceipt = JSON.parse(missingDistResult.stdout.trim()) as ReceiptV1;
      expect(missingDistReceipt.schemaVersion).toBe(1);
      expect(missingDistReceipt.scenarioId).toBe("mcp-probe");
      expect(missingDistReceipt.command).toBe("npm run probe:mcp");
      expect(missingDistReceipt.status).toBe("fail");
      expect(missingDistReceipt.exitCode).toBe(1);
      expect(missingDistReceipt.gitHead).toBe(expectedHead);
      expect(missingDistReceipt.workingTreeHash).toBe(expectedTreeHash);
      expect(missingDistReceipt.result).toMatchObject({ reusedFromOfflineVerify: false });
      expect(
        (missingDistReceipt.result as { lines: string[] }).lines.some((line) => line.startsWith("FAIL load:")),
      ).toBe(true);
      expect(findReceiptLeaks(missingDistReceipt)).toEqual([]);
      expect(
        validateReviewReceiptsDiff({
          reviewFiles: [
            {
              relPath: "docs/workflow/reviews/0.8.7.md",
              baseContent: null,
              targetContent: formatReceiptBlock(missingDistReceipt),
            },
          ],
          currentWorkingTreeHash: expectedTreeHash,
        }).ok,
      ).toBe(true);

      fs.cpSync(builtDist, path.join(repoRoot, "dist"), { recursive: true });

      const builtResult = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", repoRoot, "--receipt"],
        { cwd: repoRoot, env: repoEnv, encoding: "utf8", timeout: 30_000 },
      );
      expect(builtResult.status).toBe(0);
      const builtReceipt = JSON.parse(builtResult.stdout.trim()) as ReceiptV1;
      expect(builtReceipt.schemaVersion).toBe(1);
      expect(builtReceipt.milestone).toBe("0.8.7");
      expect(builtReceipt.scenarioId).toBe("mcp-probe");
      expect(builtReceipt.command).toBe("npm run probe:mcp");
      expect(builtReceipt.status).toBe("pass");
      expect(builtReceipt.exitCode).toBe(0);
      expect(builtReceipt.gitHead).toBe(expectedHead);
      expect(builtReceipt.workingTreeHash).toBe(expectedTreeHash);
      expect(builtReceipt.workingTreeHash).not.toBe("0".repeat(64));
      expect(builtReceipt.result).toMatchObject({
        reusedFromOfflineVerify: false,
        lines: expect.arrayContaining([
          "ok   connect",
          "ok   tools/list (delegate_task, task_status, task_cancel)",
          expect.stringContaining("PASS"),
        ]),
      });
      expect(findReceiptLeaks(builtReceipt)).toEqual([]);
      const builtValidation = validateReviewReceiptsDiff({
        reviewFiles: [
          {
            relPath: "docs/workflow/reviews/0.8.7.md",
            baseContent: null,
            targetContent: formatReceiptBlock(builtReceipt),
          },
        ],
        currentWorkingTreeHash: expectedTreeHash,
      });
      expect(builtValidation.ok).toBe(true);
      expect(builtValidation.findings).toEqual([]);
      expect(
        evaluateRouteSatisfaction({
          requiredScenarios: ["mcp-probe"],
          freshReceipts: builtValidation.freshReceipts.map((entry) => entry.receipt),
          historicalReceipts: [],
          currentWorkingTreeHash: expectedTreeHash,
        }).ok,
      ).toBe(true);

      const malformedShim = path.join(repoRoot, "dist/malformed.mjs");
      fs.writeFileSync(
        malformedShim,
        `const stringify = JSON.stringify;
        JSON.stringify = (message, ...args) => {
          if (message?.jsonrpc === "2.0" && message.id === 2 && Array.isArray(message.result?.tools)) {
            return stringify({ ...message, result: { tools: [null] } });
          }
          return stringify(message, ...args);
        };`,
      );
      const malformedResult = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", repoRoot, "--receipt"],
        {
          cwd: repoRoot,
          env: cleanGitEnv(repoRoot, { NODE_OPTIONS: `--import=${pathToFileURL(malformedShim).href}` }),
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(malformedResult.status).toBe(1);
      expect(JSON.parse(malformedResult.stdout)).toMatchObject({
        status: "fail",
        exitCode: 1,
        result: { lines: expect.arrayContaining([expect.stringMatching(/^FAIL /)]) },
      });

      const leakyResult = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", repoRoot, "--receipt"],
        {
          cwd: repoRoot,
          env: cleanGitEnv(repoRoot, { NODE_OPTIONS: `--import=${leakyShimPreload(true)}` }),
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(leakyResult.status).toBe(1);
      const leakyReceipt = JSON.parse(leakyResult.stdout.trim()) as ReceiptV1;
      expect(leakyReceipt.status).toBe("fail");
      expect(leakyReceipt.exitCode).toBe(1);
      expect(findReceiptLeaks(leakyReceipt)).toEqual([]);
      expect(HEX_TOKEN.test(JSON.stringify(leakyReceipt.result))).toBe(false);
      expect(HEX_TOKEN.test(leakyResult.stderr)).toBe(false);
      expect(`${leakyResult.stdout}${leakyResult.stderr}`).not.toContain("\u001b");
      expect(`${leakyResult.stdout}${leakyResult.stderr}`).not.toContain("\u0007");

      const srcReceiptRun = spawnSync(
        process.execPath,
        ["--import", TSX_LOADER, path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--src", "--receipt"],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, NODE_DEBUG: undefined, NODE_OPTIONS: undefined },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(srcReceiptRun.status).toBe(0);
      const srcReceipt = JSON.parse(srcReceiptRun.stdout.trim()) as ReceiptV1;
      const repoHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
      const repoTreeHash = (await computeWorkingTreeHash(REPO_ROOT)).hash;
      expect(srcReceipt.scenarioId).toBe("mcp-probe-src");
      expect(srcReceipt.command).toBe("node --import tsx scripts/mcp-probe.mjs --src");
      expect(srcReceipt.status).toBe("pass");
      expect(srcReceipt.exitCode).toBe(0);
      expect(srcReceipt.gitHead).toBe(repoHead);
      expect(srcReceipt.workingTreeHash).toBe(repoTreeHash);
      expect(findReceiptLeaks(srcReceipt)).toEqual([]);
      const srcValidation = validateReviewReceiptsDiff({
        reviewFiles: [
          {
            relPath: `docs/workflow/reviews/${srcReceipt.milestone}.md`,
            baseContent: null,
            targetContent: formatReceiptBlock(srcReceipt),
          },
        ],
        currentWorkingTreeHash: repoTreeHash,
      });
      expect(srcValidation.ok).toBe(true);
      const srcRoute = evaluateRouteSatisfaction({
        requiredScenarios: ["mcp-probe"],
        freshReceipts: srcValidation.freshReceipts.map((entry) => entry.receipt),
        historicalReceipts: [],
        currentWorkingTreeHash: repoTreeHash,
      });
      expect(srcRoute.ok).toBe(false);
      expect(srcRoute.entries[0]?.state).toBe("missing");

      const nonGitRoot = tmpDir("sgy-probe-nongit-receipt-");
      fs.writeFileSync(path.join(nonGitRoot, "package.json"), JSON.stringify({ type: "module" }));
      fs.cpSync(builtDist, path.join(nonGitRoot, "dist"), { recursive: true });
      const nonGitReceipt = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", nonGitRoot, "--receipt"],
        { cwd: nonGitRoot, env: cleanGitEnv(nonGitRoot), encoding: "utf8", timeout: 30_000 },
      );
      expect(nonGitReceipt.status).toBe(1);
      expect(nonGitReceipt.stdout.trim()).toBe("");
      expect(nonGitReceipt.stderr).toContain("FAIL receipt:");

      const unbornRoot = tmpDir("sgy-probe-unborn-receipt-");
      const unbornEnv = cleanGitEnv(unbornRoot);
      git(unbornRoot, unbornEnv, "init", "-b", "master");
      fs.writeFileSync(path.join(unbornRoot, ".gitignore"), "dist/\n");
      fs.writeFileSync(
        path.join(unbornRoot, "package.json"),
        JSON.stringify({ name: "supergravity-cli", version: "0.8.7", type: "module" }),
      );
      fs.cpSync(builtDist, path.join(unbornRoot, "dist"), { recursive: true });
      const unbornReceipt = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root", unbornRoot, "--receipt"],
        { cwd: unbornRoot, env: unbornEnv, encoding: "utf8", timeout: 30_000 },
      );
      expect(unbornReceipt.status).toBe(1);
      expect(unbornReceipt.stdout.trim()).toBe("");
      expect(unbornReceipt.stderr).toContain("FAIL receipt:");
    },
    60_000,
  );
});

function insideGitCheckout(dir: string): boolean {
  if (process.env.GIT_DIR) return true;
  for (let current = fs.realpathSync(dir); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    if (path.dirname(current) === current) return false;
  }
}

describe("workspace root & filtering", () => {
  it.runIf(hasCommand("git"))(
    "resolves the toplevel with real git for a .git file and falls back to cwd when git fails",
    async () => {
      const tmp = fs.realpathSync.native(tmpDir("af-repo-"));
      vi.stubEnv("GIT_CEILING_DIRECTORIES", gitEnvFor(tmp).GIT_CEILING_DIRECTORIES);
      vi.stubEnv("GIT_DIR", undefined);
      vi.stubEnv("GIT_WORK_TREE", undefined);
      const store = path.join(tmp, "store");
      execFileSync("git", ["init", "-q", store], { env: gitEnvFor(tmp), stdio: "ignore" });

      const linked = path.join(tmp, "linked");
      fs.mkdirSync(path.join(linked, "docs", "deep"), { recursive: true });
      fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${path.join(store, ".git")}\n`);
      expect(await resolveWorkspaceRoot(path.join(linked, "docs", "deep"))).toBe(linked);

      const broken = path.join(tmp, "broken");
      fs.mkdirSync(path.join(broken, "sub"), { recursive: true });
      fs.writeFileSync(path.join(broken, ".git"), `gitdir: ${path.join(tmp, "missing")}\n`);
      expect(await resolveWorkspaceRoot(path.join(broken, "sub"))).toBe(path.join(broken, "sub"));

      expect(await resolveWorkspaceRoot()).toBe(await resolveWorkspaceRoot(process.cwd()));
    },
  );

  it.runIf(!insideGitCheckout(os.tmpdir()))("falls back to the real cwd outside any repository", async () => {
    const nonGit = tmpDir("af-nongit-");
    expect(await resolveWorkspaceRoot(nonGit)).toBe(fs.realpathSync(nonGit));
  });

  it.runIf(isPosix)("aborts a held git lookup and terminates the git child process", async () => {
    const tmp = fs.realpathSync.native(tmpDir("sgy-git-abort-"));
    const binDir = path.join(tmp, "bin");
    const repoDir = path.join(tmp, "linked");
    const pidFile = path.join(tmp, "git.pid");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".git"), "gitdir: /nonexistent\n");
    const fakeGit = path.join(binDir, "git");
    fs.writeFileSync(
      fakeGit,
      `#!/bin/sh\necho $$ > "${pidFile}"\nexec "${process.execPath}" -e "setInterval(() => {}, 1000)"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    vi.stubEnv("GIT_DIR", undefined);
    vi.stubEnv("GIT_WORK_TREE", undefined);

    const controller = new AbortController();
    let handle: { stop(): Promise<void>; stopSync(): void } | undefined;
    const lookup = resolveLaunchFolders(repoDir, undefined, {
      signal: controller.signal,
      killGraceMs: 30,
      onTermination: (h) => {
        handle = h;
      },
    });

    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true));
    const gitPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(gitPid) && gitPid > 0).toBe(true);

    controller.abort();
    await expect(lookup).rejects.toThrow();
    await handle?.stop();
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(gitPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    });
  });

  describe("resolveLaunchFolders: the session folder and the project root", () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        env: gitEnvFor(cwd),
        stdio: "ignore",
      });
    const area = () => {
      const tmp = fs.realpathSync.native(tmpDir("sgy-launch-"));
      vi.stubEnv("GIT_CEILING_DIRECTORIES", gitEnvFor(path.join(tmp, "x")).GIT_CEILING_DIRECTORIES);
      vi.stubEnv("GIT_DIR", undefined);
      vi.stubEnv("GIT_WORK_TREE", undefined);
      return tmp;
    };
    const repoWithCommit = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q");
      git(dir, "commit", "-q", "--allow-empty", "-m", "x");
      return dir;
    };
    const expectContained = (folders: { sessionFolder: string; projectRoot: string }) =>
      expect(isResolvedPathUnderRoot(folders.sessionFolder, folders.projectRoot)).toBe(true);

    it.each([
      {
        row: "a git subfolder",
        setup: (tmp: string) => {
          const repo = repoWithCommit(path.join(tmp, "repo"));
          fs.mkdirSync(path.join(repo, "pkg", "api"), { recursive: true });
          return { dir: path.join(repo, "pkg", "api"), root: repo };
        },
      },
      {
        row: "a folder that is not in a repository",
        setup: (tmp: string) => {
          fs.mkdirSync(path.join(tmp, "plain", "sub"), { recursive: true });
          return { dir: path.join(tmp, "plain", "sub"), root: path.join(tmp, "plain", "sub") };
        },
      },
      {
        row: "a linked worktree whose .git is a file",
        setup: (tmp: string) => {
          const main = repoWithCommit(path.join(tmp, "main"));
          const wt = path.join(tmp, "wt");
          git(main, "worktree", "add", "-q", wt, "-b", "side");
          fs.mkdirSync(path.join(wt, "pkg"), { recursive: true });
          return { dir: path.join(wt, "pkg"), root: wt };
        },
      },
    ])("$row", async ({ setup }) => {
      const { dir, root } = setup(area());
      const folders = await resolveLaunchFolders(dir);
      expect(folders).toEqual({ sessionFolder: dir, projectRoot: root });
      expectContained(folders);
    });

    it.runIf(isPosix).each([
      { row: "a link in repo A to a subfolder of repo B", linked: "main", root: "B" },
      { row: "a link in repo A to a subfolder of a linked worktree of B", linked: "worktree", root: "wt" },
    ])("$row is grouped under the target's repository", async ({ linked, root }) => {
      const tmp = area();
      const a = repoWithCommit(path.join(tmp, "A"));
      const b = repoWithCommit(path.join(tmp, "B"));
      const wt = path.join(tmp, "wt");
      git(b, "worktree", "add", "-q", wt, "-b", "side");
      const target = path.join(linked === "main" ? b : wt, "pkg");
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, path.join(a, "linkpkg"), "dir");
      const folders = await resolveLaunchFolders(path.join(a, "linkpkg"));
      expect(folders).toEqual({
        sessionFolder: target,
        projectRoot: root === "B" ? b : wt,
      });
      expectContained(folders);
    });

    it.runIf(hasCommand("git")).each(GIT_OVERRIDE_ROWS)(
      "groups the folder under the work tree only when it contains the folder: $row",
      async ({ setup }) => {
        const { sessionFolder, projectRoot } = setup(gitOverrideArea(() => tmpDir("sgy-launch-override-")));
        expect(await resolveLaunchFolders(sessionFolder)).toEqual({ sessionFolder, projectRoot });
      },
    );

    it.each([
      { row: "work tree elsewhere than the folder", session: "src", workTree: "tests", root: "src" },
      { row: "work tree that contains the folder", session: "tests/inner", workTree: "tests", root: "tests" },
    ])("inherited GIT_DIR with GIT_WORK_TREE ($row)", async ({ session, workTree, root }) => {
      const tmp = area();
      const repo = repoWithCommit(path.join(tmp, "repo"));
      for (const dir of ["src", "tests/inner"]) fs.mkdirSync(path.join(repo, dir), { recursive: true });
      vi.stubEnv("GIT_DIR", path.join(repo, ".git"));
      vi.stubEnv("GIT_WORK_TREE", path.join(repo, workTree));
      const folders = await resolveLaunchFolders(path.join(repo, session));
      expect(folders).toEqual({
        sessionFolder: path.join(repo, session),
        projectRoot: path.join(repo, root),
      });
      expectContained(folders);
    });
  });

  describe("session filtering by root", () => {
    let real = "";
    let link = "";
    beforeAll(() => {
      real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-real-")));
      fs.mkdirSync(path.join(real, "sub"));
      link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-link-")), "ws");
      fs.symlinkSync(real, link, isPosix ? "dir" : "junction");
    });
    afterAll(() => {
      fs.rmSync(real, { recursive: true, force: true });
      fs.rmSync(path.dirname(link), { recursive: true, force: true });
    });

    it.each<[string, () => [cwd: string, root: string], boolean]>([
      ["the exact root", () => ["/proj/Supergravity-cli", "/proj/Supergravity-cli"], true],
      ["a nested path", () => ["/proj/Supergravity-cli/src", "/proj/Supergravity-cli"], true],
      ["a sibling with the same prefix", () => ["/proj/Supergravity-cli-other", "/proj/Supergravity-cli"], false],
      ["the parent", () => ["/proj", "/proj/Supergravity-cli"], false],
      [
        "a dot-prefixed child under a root with a trailing slash",
        () => ["/proj/Supergravity-cli/..foo", "/proj/Supergravity-cli/"],
        true,
      ],
      ["a cwd with a trailing slash", () => ["/proj/Supergravity-cli/", "/proj/Supergravity-cli"], true],
      ["a symlinked cwd under its real root", () => [path.join(link, "sub"), real], true],
      ["the real root under a symlinked root", () => [real, link], true],
      ["a missing sibling of the symlink", () => [path.join(path.dirname(link), "missing"), real], false],
    ])("%s", (_name, paths, expected) => {
      const [cwd, root] = paths();
      expect(isUnderRoot(cwd, root)).toBe(expected);
      const session = { id: "s1", cwd, title: "Root" };
      const filtered = filterSessionsByRoot([session, { id: "s2", cwd: "/elsewhere/x", title: "Other" }], root);
      expect(filtered).toEqual(expected ? [session] : []);
      expect(filtered[0] ?? session).toBe(session);
    });

    it.each([
      ["c:\\proj\\src", "C:\\proj", true],
      ["C:\\proj", "c:\\proj", true],
      ["c:\\proj-other", "C:\\proj", false],
    ])("on Windows %s under %s is %s (drive letters case-insensitive)", (cwd, root, expected) => {
      expect(isResolvedPathUnderRoot(cwd, root, "win32")).toBe(expected);
    });
  });
});

const JSX_EXT_RE = /\.[jt]sx$/;

type ScopeEntry<T> = {
  value: T;
  ownerNode: Node;
  fnDepth: number;
  regionId: number;
  isParam: boolean;
  isRestParam: boolean;
  reassigned: boolean;
  initialized: boolean;
  mutatedBeforeInit?: boolean;
  maybeResolveLazy?: () => void;
  constString?: string | null;
  restMutated?: boolean;
};

type LexicalScope<T> = {
  kind: "function" | "block";
  ownerNode: Node;
  fnDepth: number;
  regionId: number;
  bindings: Map<string, ScopeEntry<T>>;
  fnDecls?: Map<string, Extract<Node, { type: "FunctionDeclaration" }>>;
};

function lookupScopeEntry<T>(scopes: readonly LexicalScope<T>[], name: string): ScopeEntry<T> | undefined {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const entry = scopes[i]!.bindings.get(name);
    if (entry !== undefined) {
      entry.maybeResolveLazy?.();
      return entry;
    }
  }
  return undefined;
}

function unwrapExpr(node: Node | null | undefined): Node | undefined {
  let current = node ?? undefined;
  while (
    current &&
    (current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSNonNullExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function evalStaticString<T = unknown>(
  node: Node | null | undefined,
  scopes?: readonly LexicalScope<T>[],
): string | null {
  const inner = unwrapExpr(node);
  if (!inner) return null;
  if (inner.type === "StringLiteral") return inner.value;
  if (inner.type === "Identifier" && scopes) {
    const entry = lookupScopeEntry(scopes, inner.name);
    return entry && !entry.reassigned && typeof entry.constString === "string" ? entry.constString : null;
  }
  if (inner.type === "TemplateLiteral") {
    if (inner.expressions.length === 0) return inner.quasis[0]?.value.cooked ?? null;
    let result = "";
    for (let i = 0; i < inner.quasis.length; i += 1) {
      const cooked = inner.quasis[i]?.value.cooked;
      if (cooked === null || cooked === undefined) return null;
      result += cooked;
      if (i < inner.expressions.length) {
        const part = evalStaticString(inner.expressions[i], scopes);
        if (part === null) return null;
        result += part;
      }
    }
    return result;
  }
  if (inner.type === "BinaryExpression" && inner.operator === "+") {
    const left = evalStaticString(inner.left, scopes);
    const right = evalStaticString(inner.right, scopes);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function memberPropName<T = unknown>(
  node: Node,
  computed: boolean,
  scopes?: readonly LexicalScope<T>[],
): string | null {
  if (!computed) {
    if (node.type === "Identifier") return node.name;
    if (node.type === "StringLiteral") return node.value;
    if (node.type === "NumericLiteral") return String(node.value);
    return null;
  }
  const str = evalStaticString(node, scopes);
  if (str !== null) return str;
  const inner = unwrapExpr(node);
  if (inner?.type === "NumericLiteral") return String(inner.value);
  return null;
}

function parseFileAst(text: string, rel: string) {
  return parse(text, {
    sourceFilename: rel,
    sourceType: "unambiguous",
    createImportExpressions: true,
    plugins: JSX_EXT_RE.test(rel) ? ["typescript", "jsx"] : ["typescript"],
  });
}

describe("policy static checks over src/", () => {
  const SRC = path.join(REPO_ROOT, "src");
  const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
  const JSX_FILE_RE = /\.[jt]sx$/;

  function selectSourceFiles(relPaths: readonly string[]): string[] {
    return relPaths.map((rel) => rel.split(path.sep).join("/")).filter((rel) => SOURCE_FILE_RE.test(rel));
  }

  const topDirs = fs
    .readdirSync(SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const files = selectSourceFiles(
    fs
      .readdirSync(SRC, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(SRC, path.join(entry.parentPath, entry.name))),
  ).map((rel) => ({ rel, text: fs.readFileSync(path.join(SRC, rel), "utf8") }));

  const DIR_LAYER: ReadonlyMap<string, number> = new Map([
    ["ui", 3],
    ["mascot", 3],
    ["engine", 2],
    ["acp", 1],
    ["store", 1],
    ["git", 1],
    ["input", 1],
    ["types", 1],
    ["domain", 0],
    ["util", 0],
  ]);
  const ROOT_LAYER: ReadonlyMap<string, number> = new Map([
    ["cli", 4],
    ["react-runtime", 3],
    ["cli-args", 0],
  ]);
  const UI_RUNTIME_PACKAGE = /^(?:react|ink|react-reconciler|scheduler)(?:\/|$)/;

  type ExtractedSpecifier = { kind: "static"; specifier: string } | { kind: "dynamic"; callee: string };

  function staticString(node: Node | undefined): string | null {
    switch (node?.type) {
      case "StringLiteral":
        return node.value;
      case "TemplateLiteral":
        return node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? null) : null;
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSNonNullExpression":
        return staticString(node.expression);
      case "BinaryExpression": {
        if (node.operator !== "+") return null;
        const left = staticString(node.left);
        const right = staticString(node.right);
        return left !== null && right !== null ? left + right : null;
      }
      default:
        return null;
    }
  }

  function extractModuleSpecifiers(text: string, rel: string): ExtractedSpecifier[] {
    const ast = parse(text, {
      sourceFilename: rel,
      sourceType: "unambiguous",
      createImportExpressions: true,
      plugins: JSX_FILE_RE.test(rel) ? ["typescript", "jsx"] : ["typescript"],
    });
    const specs: ExtractedSpecifier[] = [];
    const record = (specifier: string) => specs.push({ kind: "static", specifier });
    const recordCall = (callee: string, argument: Node | undefined) => {
      const specifier = staticString(argument);
      if (specifier === null) specs.push({ kind: "dynamic", callee });
      else record(specifier);
    };
    let usesJsx = false;
    traverseFast(ast, (node) => {
      switch (node.type) {
        case "ImportDeclaration":
        case "ExportAllDeclaration":
        case "ExportNamedDeclaration":
          if (node.source) record(node.source.value);
          break;
        case "TSImportType":
          record(node.argument.value);
          break;
        case "TSExternalModuleReference":
          record(node.expression.value);
          break;
        case "ImportExpression":
          recordCall("import", node.source);
          break;
        case "CallExpression":
        case "OptionalCallExpression": {
          const { callee } = node;
          if (callee.type === "Identifier" && callee.name === "require") {
            recordCall("require", node.arguments[0]);
          } else if (
            callee.type === "MemberExpression" &&
            callee.object.type === "MetaProperty" &&
            callee.object.meta.name === "import" &&
            (callee.computed
              ? staticString(callee.property) === "resolve"
              : callee.property.type === "Identifier" && callee.property.name === "resolve")
          ) {
            recordCall("import.meta.resolve", node.arguments[0]);
          }
          break;
        }
        case "JSXElement":
        case "JSXFragment":
          usesJsx = true;
          break;
      }
    });
    if (usesJsx) record("react/jsx-runtime");
    return specs;
  }

  function classifySourceFile(rel: string): number | undefined {
    const slash = rel.indexOf("/");
    if (slash === -1) return rel.endsWith(".ts") ? ROOT_LAYER.get(rel.slice(0, -3)) : undefined;
    return DIR_LAYER.get(rel.slice(0, slash));
  }

  function classifyTarget(target: string): number | undefined {
    const slash = target.indexOf("/");
    if (slash === -1) return ROOT_LAYER.get(target.replace(SOURCE_FILE_RE, ""));
    return DIR_LAYER.get(target.slice(0, slash));
  }

  function findLayerViolations(
    entries: readonly { rel: string; text: string }[],
    dirs: readonly string[] = [],
  ): string[] {
    const violations: string[] = [];
    for (const dir of dirs) {
      if (!DIR_LAYER.has(dir)) violations.push(`unknown source directory: ${dir}`);
    }
    for (const { rel, text } of entries) {
      const from = classifySourceFile(rel);
      if (from === undefined) {
        violations.push(rel.includes("/") ? `unknown source directory: ${rel}` : `unknown root file: ${rel}`);
        continue;
      }
      for (const extracted of extractModuleSpecifiers(text, rel)) {
        if (extracted.kind === "dynamic") {
          violations.push(`${rel} -> <dynamic ${extracted.callee}> (unclassifiable dynamic import)`);
          continue;
        }
        const spec = extracted.specifier;
        if (spec.startsWith(".")) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
          if (target === "." || target === ".." || target.startsWith("../")) {
            violations.push(`${rel} -> ${spec} (escapes src/)`);
            continue;
          }
          const to = classifyTarget(target);
          if (to === undefined) {
            violations.push(`${rel} -> ${target} (unknown target)`);
          } else if (to > from) {
            violations.push(`${rel} -> ${target} (level ${from} -> ${to})`);
          }
        } else if (from < 3 && UI_RUNTIME_PACKAGE.test(spec)) {
          violations.push(`${rel} -> ${spec} (UI/React package below level 3)`);
        }
      }
    }
    return violations;
  }

  it("selects all JS/TS source extensions including .cts, .cjs, and .jsx while skipping non-source files", () => {
    expect(
      selectSourceFiles([
        "cli.ts",
        "ui/App.tsx",
        "util/a.mts",
        "stray.cts",
        "stray.cjs",
        "stray.jsx",
        "util/b.mjs",
        "util/c.js",
        "README.md",
        "data.json",
      ]),
    ).toEqual(["cli.ts", "ui/App.tsx", "util/a.mts", "stray.cts", "stray.cjs", "stray.jsx", "util/b.mjs", "util/c.js"]);
  });

  it("keeps every src file under 1000 lines, keeps the layering, and never names ~/.gemini or a keyring", () => {
    expect(files.length).toBeGreaterThan(50);
    const tooLong = files
      .map(({ rel, text }) => ({ rel, lines: text.replace(/\n$/, "").split("\n").length }))
      .filter(({ lines }) => lines >= 1000);
    expect(tooLong).toEqual([]);

    expect(findLayerViolations(files, topDirs)).toEqual([]);

    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const forbidden = files.filter(({ text }) =>
      /\.gemini\b|keytar|keyring|libsecret|secret-tool|find-generic-password/i.test(code(text)),
    );
    expect(forbidden.map(({ rel }) => rel)).toEqual([]);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    dirs?: string[];
    expected: string[];
  }>([
    {
      name: "rejects an unknown source directory on disk",
      entries: [],
      dirs: ["experimental"],
      expected: ["unknown source directory: experimental"],
    },
    {
      name: "rejects a file inside an unknown source directory",
      entries: [{ rel: "experimental/foo.ts", text: "export const x = 1;" }],
      expected: ["unknown source directory: experimental/foo.ts"],
    },
    {
      name: "rejects an unknown root source file",
      entries: [{ rel: "helper.ts", text: "export const x = 1;" }],
      expected: ["unknown root file: helper.ts"],
    },
    {
      name: "rejects upward static, type, re-export and dynamic imports across levels",
      entries: [
        { rel: "util/a.ts", text: 'import { x } from "../acp/client.js";' },
        { rel: "domain/models.ts", text: 'import type { S } from "../store/session-store.js";' },
        { rel: "acp/client.ts", text: 'export { bootstrapEngine } from "../engine/bootstrap.js";' },
        { rel: "store/session-store.ts", text: 'export type { AppProps } from "../ui/App.js";' },
        { rel: "types/acp.ts", text: 'export * from "../mascot/ModelArt.js";' },
        { rel: "input/clipboard.ts", text: 'type T = import("../ui/theme.js").Theme;' },
        { rel: "engine/bootstrap.ts", text: 'const m = await import(/* ui */ "../ui/App.js");' },
        { rel: "engine/runner.ts", text: "const m = await import(`../mascot/ModelArt.js`);" },
      ],
      expected: [
        "util/a.ts -> acp/client.js (level 0 -> 1)",
        "domain/models.ts -> store/session-store.js (level 0 -> 1)",
        "acp/client.ts -> engine/bootstrap.js (level 1 -> 2)",
        "store/session-store.ts -> ui/App.js (level 1 -> 3)",
        "types/acp.ts -> mascot/ModelArt.js (level 1 -> 3)",
        "input/clipboard.ts -> ui/theme.js (level 1 -> 3)",
        "engine/bootstrap.ts -> ui/App.js (level 2 -> 3)",
        "engine/runner.ts -> mascot/ModelArt.js (level 2 -> 3)",
      ],
    },
    {
      name: "blocks attempts to reach UI through cli.ts from engine, lower layers, and ui",
      entries: [
        { rel: "engine/bootstrap.ts", text: 'import { main } from "../cli.js";' },
        { rel: "acp/client.ts", text: 'const c = await import("../cli.js");' },
        { rel: "ui/App.tsx", text: 'export * as cli from "../cli.js";' },
      ],
      expected: [
        "engine/bootstrap.ts -> cli.js (level 2 -> 4)",
        "acp/client.ts -> cli.js (level 1 -> 4)",
        "ui/App.tsx -> cli.js (level 3 -> 4)",
      ],
    },
    {
      name: "keeps cli-args.ts UI-free and light (Level 0)",
      entries: [
        {
          rel: "cli-args.ts",
          text: 'import "./ui/App.js";\nimport { x } from "./acp/client.js";\nimport React from "react";',
        },
      ],
      expected: [
        "cli-args.ts -> ui/App.js (level 0 -> 3)",
        "cli-args.ts -> acp/client.js (level 0 -> 1)",
        "cli-args.ts -> react (UI/React package below level 3)",
      ],
    },
    {
      name: "keeps react-runtime.ts and React/Ink packages out of engine and lower layers",
      entries: [
        {
          rel: "engine/bootstrap.ts",
          text: 'import { preloadProductionReact } from "../react-runtime.js";\nimport { render } from "ink";\nimport "react/jsx-runtime";\nconst r = import.meta.resolve("ink");',
        },
        { rel: "acp/client.ts", text: 'const r = require("../react-runtime.js");' },
      ],
      expected: [
        "engine/bootstrap.ts -> react-runtime.js (level 2 -> 3)",
        "engine/bootstrap.ts -> ink (UI/React package below level 3)",
        "engine/bootstrap.ts -> react/jsx-runtime (UI/React package below level 3)",
        "engine/bootstrap.ts -> ink (UI/React package below level 3)",
        "acp/client.ts -> react-runtime.js (level 1 -> 3)",
      ],
    },
    {
      name: "catches upward imports after arrow-function regexes, parenthesized/concatenated dynamic imports, and unclassifiable dynamic paths",
      entries: [
        {
          rel: "engine/regex.ts",
          text: 'const matches = (s: string) => /\'/.test(s);\nexport type { AppProps } from "../ui/App.js";',
        },
        {
          rel: "engine/if-regex.ts",
          text: 'if (ok) /\'/.test(s);\nimport { App } from "../ui/App.js";',
        },
        {
          rel: "engine/template-regex.ts",
          text: 'const t = `${/\'/.test(s)}`;\nexport type { AppProps } from "../ui/App.js";',
        },
        {
          rel: "engine/parens.ts",
          text: 'const m = await import(("../cli.js"));\nconst n = await import("../ui/" + "App.js");',
        },
        {
          rel: "engine/interpolated.ts",
          text: "const m = await import(`../ui/${name}.js`);\nconst r = require(dynamicPath);",
        },
        {
          rel: "ui/JsxImport.tsx",
          text: 'export const View = () => {\n  const label = <Text>Don\'t break parsing</Text>;\n  return <Box>{() => import("../cli.js")}</Box>;\n};',
        },
      ],
      expected: [
        "engine/regex.ts -> ui/App.js (level 2 -> 3)",
        "engine/if-regex.ts -> ui/App.js (level 2 -> 3)",
        "engine/template-regex.ts -> ui/App.js (level 2 -> 3)",
        "engine/parens.ts -> cli.js (level 2 -> 4)",
        "engine/parens.ts -> ui/App.js (level 2 -> 3)",
        "engine/interpolated.ts -> <dynamic import> (unclassifiable dynamic import)",
        "engine/interpolated.ts -> <dynamic require> (unclassifiable dynamic import)",
        "ui/JsxImport.tsx -> cli.js (level 3 -> 4)",
      ],
    },
    {
      name: "catches implicit JSX runtime imports even in modules outside the bootstrap import graph",
      entries: [
        { rel: "engine/view.tsx", text: "export const Example = () => <></>;" },
        { rel: "store/view.jsx", text: "export const Example = () => <Box />;" },
        { rel: "engine/generic.tsx", text: "const id = <T,>(value: T) => value; const label = '<Box />';" },
      ],
      expected: [
        "engine/view.tsx -> react/jsx-runtime (UI/React package below level 3)",
        "store/view.jsx -> react/jsx-runtime (UI/React package below level 3)",
      ],
    },
    {
      name: "classifies decoded specifiers in erased types, static imports and lazy calls",
      entries: [
        { rel: "engine/types.ts", text: String.raw`export type { AppProps } from "\u002e./ui/App.js";` },
        { rel: "engine/static.ts", text: String.raw`import "re\x61ct";` },
        { rel: "engine/lazy.ts", text: "const lazy = () => import(`..\\u002fui/App.js`);" },
        { rel: "engine/inline.ts", text: String.raw`type T = import("\u{2e}./ui/App.js").AppProps;` },
        { rel: "engine/assert.ts", text: 'const lazy = () => import("./" as const + "../ui/App.js");' },
        { rel: "engine/ok.ts", text: String.raw`import type { CliFlags } from "\u002e./cli-args.js";` },
      ],
      expected: [
        "engine/types.ts -> ui/App.js (level 2 -> 3)",
        "engine/static.ts -> react (UI/React package below level 3)",
        "engine/lazy.ts -> ui/App.js (level 2 -> 3)",
        "engine/inline.ts -> ui/App.js (level 2 -> 3)",
        "engine/assert.ts -> ui/App.js (level 2 -> 3)",
      ],
    },
    {
      name: "rejects Object.prototype inherited names and unknown root source extensions",
      entries: [
        { rel: "constructor.ts", text: 'import React from "react";' },
        { rel: "toString/new.ts", text: 'import React from "react";' },
        { rel: "util/target.ts", text: 'import "../constructor.js";\nimport "../toString/a.js";' },
        { rel: "stray.cts", text: "export const a = 1;" },
        { rel: "stray.cjs", text: "module.exports = 1;" },
        { rel: "stray.jsx", text: "export const View = () => <div />;" },
        { rel: "engine/up.cjs", text: 'const m = require("../ui/App.js");' },
      ],
      dirs: ["toString", "constructor"],
      expected: [
        "unknown source directory: toString",
        "unknown source directory: constructor",
        "unknown root file: constructor.ts",
        "unknown source directory: toString/new.ts",
        "util/target.ts -> constructor.js (unknown target)",
        "util/target.ts -> toString/a.js (unknown target)",
        "unknown root file: stray.cts",
        "unknown root file: stray.cjs",
        "unknown root file: stray.jsx",
        "engine/up.cjs -> ui/App.js (level 2 -> 3)",
      ],
    },
    {
      name: "allows valid same-level and downward imports, regexes, JSX text, comments, and strings",
      entries: [
        {
          rel: "cli.ts",
          text: 'import React from "react";\nimport { render } from "ink";\nimport { App } from "./ui/App.js";\nimport { boot } from "./engine/bootstrap.js";\nimport { parseCliFlags } from "./cli-args.js";\nimport { preloadProductionReact } from "./react-runtime.js";',
        },
        {
          rel: "mascot/ModelArt.tsx",
          text: 'import { useTheme } from "../ui/theme.js";\nimport React from "react";\nconst id = <T,>(x: T) => x;\nexport const Art = () => <Text>Don\'t import from "../cli.js"</Text>;',
        },
        {
          rel: "engine/bootstrap.ts",
          text: 'import { AcpClient } from "../acp/client.js";\nimport { SessionStore } from "../store/session-store.js";\nimport type { CliFlags } from "../cli-args.js";\nconst matches = (s: string) => /\'/.test(s);\nconst ratio = 10 / 2;\n// import "../ui/App.js"\n/* export * from "../cli.js" */\nconst note = \'import("../ui/App.js")\';',
        },
        { rel: "types/acp.ts", text: 'import type { CheckoutInfo } from "../acp/git-checkout.js";' },
        { rel: "cli-args.ts", text: 'import { stripTerminalControls } from "./util/terminal-text.js";' },
        { rel: "react-runtime.ts", text: 'const p = import.meta.resolve("ink");' },
      ],
      expected: [],
    },
  ])("layer checker: $name", ({ entries, dirs, expected }) => {
    expect(findLayerViolations(entries, dirs)).toEqual(expected);
  });

  it("keeps overlay key hints in KeyHints.tsx and shortcuts.ts", () => {
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const WORD_KEY = "(?:Enter|Esc|Tab|Space|PgUp(?:\\/PgDn)?|Ctrl\\+[A-Z])";
    const ARROW_KEY = "(?:↑\\/?↓|←\\/?→)";
    const MANUAL_HINT_RE = new RegExp(
      `·\\s*(?:${WORD_KEY}\\b|${ARROW_KEY})|(?:\\b${WORD_KEY}|${ARROW_KEY})\\s+[^"'\\n\`·]+·`,
    );
    const ALLOWED = new Set(["ui/KeyHints.tsx", "ui/shortcuts.ts"]);
    const offenders = files
      .filter(({ rel }) => rel.startsWith("ui/") && !ALLOWED.has(rel))
      .filter(({ text }) => MANUAL_HINT_RE.test(code(text)))
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  const BRANDED_ID_TYPES = new Set([
    "SessionId",
    "PlannerSessionId",
    "BuilderSessionId",
    "TaskId",
    "SlotId",
    "AbsolutePath",
    "WorkspaceRoot",
  ]);
  const BRAND_CONSTRUCTOR_FILES = new Set(["domain/ids.ts"]);

  function findUncheckedBrandCasts(entries: readonly { rel: string; text: string }[]): string[] {
    const violations: string[] = [];
    for (const { rel, text } of entries) {
      if (BRAND_CONSTRUCTOR_FILES.has(rel)) continue;
      const ast = parse(text, {
        sourceFilename: rel,
        sourceType: "unambiguous",
        createImportExpressions: true,
        plugins: JSX_FILE_RE.test(rel) ? ["typescript", "jsx"] : ["typescript"],
      });
      const brandNames = new Set(BRANDED_ID_TYPES);
      const idNamespaces = new Set<string>();
      for (const stmt of ast.program.body) {
        if (stmt.type !== "ImportDeclaration") continue;
        for (const spec of stmt.specifiers) {
          if (spec.type === "ImportSpecifier") {
            const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            if (BRANDED_ID_TYPES.has(imported)) {
              brandNames.add(spec.local.name);
            }
          } else if (
            spec.type === "ImportNamespaceSpecifier" &&
            /(?:^|\/)ids(?:\.[cm]?[jt]s)?$/.test(stmt.source.value)
          ) {
            idNamespaces.add(spec.local.name);
          }
        }
      }
      const typeNameText = (node: Node): string | null => {
        if (node.type === "Identifier") return node.name;
        if (node.type === "TSQualifiedName") {
          const left = typeNameText(node.left);
          return left ? `${left}.${node.right.name}` : null;
        }
        return null;
      };
      const referencedBrand = (typeNode: Node): string | null => {
        let hit: string | null = null;
        traverseFast(typeNode, (inner) => {
          if (hit !== null || inner.type !== "TSTypeReference") return;
          const name = typeNameText(inner.typeName);
          if (!name) return;
          if (brandNames.has(name)) {
            hit = name;
            return;
          }
          const dot = name.indexOf(".");
          if (dot !== -1 && idNamespaces.has(name.slice(0, dot)) && BRANDED_ID_TYPES.has(name.slice(dot + 1))) {
            hit = name;
          }
        });
        return hit;
      };
      traverseFast(ast, (node) => {
        if (node.type !== "TSAsExpression" && node.type !== "TSTypeAssertion") return;
        const brand = referencedBrand(node.typeAnnotation);
        if (brand !== null) {
          violations.push(`${rel} -> unchecked cast to ${brand}`);
        }
      });
    }
    return violations;
  }

  it("rejects unchecked brand casts outside src/domain/ids.ts", () => {
    expect(findUncheckedBrandCasts(files)).toEqual([]);
  });

  const INPUT_ADAPTER_REL = "ui/input-adapter.ts";
  const RAW_STDIN_UI_ALLOWLIST = new Set([
    INPUT_ADAPTER_REL,
    "ui/mouse-events.ts",
    "ui/scrollback.ts",
    "ui/use-external-editor.ts",
    "ui/terminal-background.ts",
  ]);
  const BANNED_INK_INPUT_HOOKS = new Set(["useInput", "usePaste"]);
  const STDIN_LISTENER_METHODS = new Set(["on", "addListener", "once", "prependListener", "prependOnceListener"]);
  const STDIN_NAME_RE = /(?:^stdin$|stdin$)/i;

  function isInkModule(specifier: string | null): boolean {
    return specifier === "ink" || Boolean(specifier?.startsWith("ink/"));
  }

  function isStdinReceiver(node: Node | null | undefined, stdinAliases?: ReadonlySet<string>): boolean {
    const current = unwrapExpr(node);
    if (!current) return false;
    if (current.type === "Identifier") {
      return STDIN_NAME_RE.test(current.name) || Boolean(stdinAliases?.has(current.name));
    }
    if (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") {
      const prop = memberPropName(current.property, current.computed);
      return prop !== null && STDIN_NAME_RE.test(prop);
    }
    return false;
  }

  function collectStdinAliasesFromPattern(pattern: Node | null | undefined, aliases: Set<string>): boolean {
    if (!pattern || pattern.type !== "ObjectPattern") return false;
    let added = false;
    for (const prop of pattern.properties) {
      if (prop.type !== "ObjectProperty") continue;
      const key = memberPropName(prop.key, prop.computed);
      if (!key || !STDIN_NAME_RE.test(key)) continue;
      const target = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
      if (target.type === "Identifier" && !aliases.has(target.name)) {
        aliases.add(target.name);
        added = true;
      }
    }
    return added;
  }

  function collectStdinAliases(ast: Node): Set<string> {
    const aliases = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      traverseFast(ast, (node) => {
        if (node.type === "VariableDeclarator") {
          if (collectStdinAliasesFromPattern(node.id, aliases)) changed = true;
          if (node.id.type === "Identifier" && isStdinReceiver(node.init, aliases) && !aliases.has(node.id.name)) {
            aliases.add(node.id.name);
            changed = true;
          }
        } else if (node.type === "AssignmentExpression") {
          if (collectStdinAliasesFromPattern(node.left, aliases)) changed = true;
          if (node.left.type === "Identifier" && isStdinReceiver(node.right, aliases) && !aliases.has(node.left.name)) {
            aliases.add(node.left.name);
            changed = true;
          }
        }
      });
    }
    return aliases;
  }

  function findDirectInputAdapterBypasses(entries: ReadonlyArray<{ rel: string; text: string }>): string[] {
    const violations: string[] = [];
    for (const { rel, text } of entries) {
      const ast = parseFileAst(text, rel);

      if (rel !== INPUT_ADAPTER_REL) {
        traverseFast(ast, (node) => {
          if (node.type === "ImportDeclaration" && isInkModule(node.source.value) && node.importKind !== "type") {
            for (const spec of node.specifiers) {
              if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
                const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
                if (BANNED_INK_INPUT_HOOKS.has(imported)) {
                  violations.push(`${rel} -> direct ${imported} import from "${node.source.value}"`);
                }
              } else if (spec.type === "ImportNamespaceSpecifier") {
                violations.push(`${rel} -> namespace import from "${node.source.value}"`);
              }
            }
          } else if (
            node.type === "ExportNamedDeclaration" &&
            isInkModule(node.source?.value ?? null) &&
            node.exportKind !== "type"
          ) {
            for (const spec of node.specifiers) {
              if (spec.type === "ExportSpecifier" && spec.exportKind !== "type") {
                const local = spec.local.name;
                if (BANNED_INK_INPUT_HOOKS.has(local)) {
                  violations.push(`${rel} -> direct ${local} re-export from "${node.source!.value}"`);
                }
              } else if (spec.type === "ExportNamespaceSpecifier") {
                violations.push(`${rel} -> wildcard re-export from "${node.source!.value}"`);
              }
            }
          } else if (
            node.type === "ExportAllDeclaration" &&
            isInkModule(node.source.value) &&
            node.exportKind !== "type"
          ) {
            violations.push(`${rel} -> wildcard re-export from "${node.source.value}"`);
          } else if (node.type === "ImportExpression") {
            const source = evalStaticString(node.source);
            if (isInkModule(source)) {
              violations.push(`${rel} -> dynamic import from "${source}"`);
            }
          }
        });
      }

      if (rel.startsWith("ui/") && !RAW_STDIN_UI_ALLOWLIST.has(rel)) {
        const stdinAliases = collectStdinAliases(ast);
        traverseFast(ast, (node) => {
          if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
          const callee = unwrapExpr(node.callee);
          if (!callee || (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression")) return;
          const prop = memberPropName(callee.property, callee.computed);
          if (!prop || !STDIN_LISTENER_METHODS.has(prop)) return;
          if (!isStdinReceiver(callee.object, stdinAliases)) return;
          if (evalStaticString(node.arguments[0]) === "data") {
            violations.push(`${rel} -> direct stdin.${prop}("data") listener`);
          }
        });
      }
    }
    return violations;
  }

  it("bans direct Ink useInput/usePaste and raw stdin data listeners outside src/ui/input-adapter.ts", () => {
    expect(findDirectInputAdapterBypasses(files)).toEqual([]);
  });

  function isNullishOnRejected(node: Node | undefined): boolean {
    const inner = unwrapExpr(node);
    if (!inner) return true;
    return (
      inner.type === "NullLiteral" ||
      (inner.type === "Identifier" && inner.name === "undefined") ||
      (inner.type === "UnaryExpression" && inner.operator === "void")
    );
  }

  function findUnsafeVoidPromises(entries: ReadonlyArray<{ rel: string; text: string }>): string[] {
    const violations: string[] = [];
    for (const { rel, text } of entries) {
      const ast = parseFileAst(text, rel);
      traverseFast(ast, (node) => {
        if (node.type !== "UnaryExpression" || node.operator !== "void") return;
        const target = unwrapExpr(node.argument);
        if (!target || (target.type !== "CallExpression" && target.type !== "OptionalCallExpression")) return;
        const callee = unwrapExpr(target.callee);
        if (!callee || (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression")) return;
        const prop = memberPropName(callee.property, callee.computed);
        if (prop === "finally") {
          violations.push(`${rel} -> void <expr>.finally(...)`);
        } else if (prop === "then") {
          if (target.arguments.length < 2 || isNullishOnRejected(target.arguments[1])) {
            violations.push(`${rel} -> single-argument void <expr>.then(...)`);
          }
        }
      });
    }
    return violations;
  }

  it("bans void .finally() and single-argument void .then() across src/", () => {
    expect(findUnsafeVoidPromises(files)).toEqual([]);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects void .finally() and single-argument or undefined-rejected void .then()",
      entries: [
        {
          rel: "ui/bad-async.ts",
          text: [
            "export function run(p: Promise<void>) {",
            "  void p.finally(() => {});",
            "  void p[`finally`](() => {});",
            "  void p.then(() => {});",
            "  void p.then(() => {}, undefined);",
            "  void p.then(() => {}, null);",
            "  void p.then(() => {}, void 0);",
            "  void (p.then(() => {}));",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/bad-async.ts -> void <expr>.finally(...)",
        "ui/bad-async.ts -> void <expr>.finally(...)",
        "ui/bad-async.ts -> single-argument void <expr>.then(...)",
        "ui/bad-async.ts -> single-argument void <expr>.then(...)",
        "ui/bad-async.ts -> single-argument void <expr>.then(...)",
        "ui/bad-async.ts -> single-argument void <expr>.then(...)",
        "ui/bad-async.ts -> single-argument void <expr>.then(...)",
      ],
    },
    {
      name: "allows two-argument void .then(ok, err), void .catch(), and awaited/returned .finally()",
      entries: [
        {
          rel: "ui/good-async.ts",
          text: [
            "export function run(p: Promise<void>) {",
            "  void p.then(() => {}, () => {});",
            "  void p.then(() => {}).catch(() => {});",
            "  void p.catch(() => {});",
            "  void p.finally(() => {}).catch(() => {});",
            "  return p.finally(() => {});",
            "}",
          ].join("\n"),
        },
      ],
      expected: [],
    },
  ])("void promise policy: $name", ({ entries, expected }) => {
    expect(findUnsafeVoidPromises(entries)).toEqual(expected);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects direct useInput/usePaste imports, aliases, re-exports, namespace reads, and raw stdin data listeners in ui/",
      entries: [
        {
          rel: "ui/BadModal.tsx",
          text: [
            'import { Box, useInput, usePaste as paste } from "ink";',
            "export function BadModal() { useInput(() => {}); paste(() => {}); return <Box />; }",
          ].join("\n"),
        },
        {
          rel: "ui/BadNs.ts",
          text: [
            'import * as Ink from "ink";',
            'export { useInput } from "ink";',
            'export * from "ink";',
            'export * as InkBarrel from "ink";',
            "const { usePaste } = Ink;",
            'export async function load() { return [usePaste, await import("ink"), await import(`ink`)]; }',
          ].join("\n"),
        },
        {
          rel: "ui/BadRaw.ts",
          text: [
            "export function attach(stdin: NodeJS.ReadableStream, io: { stdin: NodeJS.ReadableStream }) {",
            '  stdin.on("data", () => {});',
            '  stdin.addListener("data", () => {});',
            "  io.stdin?.on?.(`data`, () => {});",
            '  const { stdin: input } = io; input.on("data", () => {});',
            '  const raw = process.stdin; raw.on("data", () => {});',
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/BadModal.tsx -> direct useInput import from "ink"',
        'ui/BadModal.tsx -> direct usePaste import from "ink"',
        'ui/BadNs.ts -> namespace import from "ink"',
        'ui/BadNs.ts -> direct useInput re-export from "ink"',
        'ui/BadNs.ts -> wildcard re-export from "ink"',
        'ui/BadNs.ts -> wildcard re-export from "ink"',
        'ui/BadNs.ts -> dynamic import from "ink"',
        'ui/BadNs.ts -> dynamic import from "ink"',
        'ui/BadRaw.ts -> direct stdin.on("data") listener',
        'ui/BadRaw.ts -> direct stdin.addListener("data") listener',
        'ui/BadRaw.ts -> direct stdin.on("data") listener',
        'ui/BadRaw.ts -> direct stdin.on("data") listener',
        'ui/BadRaw.ts -> direct stdin.on("data") listener',
      ],
    },
    {
      name: "allows input-adapter.ts, allowlisted terminal-IO files, type-only Key/namespace imports, and non-data listeners",
      entries: [
        {
          rel: "ui/input-adapter.ts",
          text: [
            'import { useInput, usePaste, useStdin } from "ink";',
            'export function ok() { const { stdin } = useStdin(); stdin.on("data", () => {}); useInput(() => {}); usePaste(() => {}); }',
          ].join("\n"),
        },
        {
          rel: "ui/mouse-events.ts",
          text: 'export function sub(stdin: NodeJS.EventEmitter) { stdin.on("data", () => {}); }',
        },
        {
          rel: "ui/GoodModal.tsx",
          text: [
            'import type * as InkTypes from "ink";',
            'import { Box, type Key } from "ink";',
            'import { useSafeInput } from "./input-adapter.js";',
            "export type _Ink = InkTypes.Key;",
            'export function GoodModal(stdin: NodeJS.ReadableStream) { stdin.on("end", () => {}); useSafeInput((_i, _k: Key) => {}, { onPaste: "ignore" }); return <Box />; }',
          ].join("\n"),
        },
        {
          rel: "acp/mcp-shim.ts",
          text: 'export function shim(io: { stdin: NodeJS.ReadableStream }) { io.stdin.on("data", () => {}); }',
        },
      ],
      expected: [],
    },
  ])("input adapter policy: $name", ({ entries, expected }) => {
    expect(findDirectInputAdapterBypasses(entries)).toEqual(expected);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects direct as-casts, double casts, angle-bracket casts, and compound brand casts",
      entries: [
        {
          rel: "acp/bad.ts",
          text: 'import type { SessionId, WorkspaceRoot } from "../domain/ids.js";\nconst a = "x" as SessionId;\nconst b = ("/w" as unknown) as WorkspaceRoot;',
        },
        {
          rel: "store/bad.ts",
          text: 'import type { TaskId, SlotId, AbsolutePath } from "../domain/ids.js";\nconst t = <TaskId>"t-1";\nconst s = "slot" as SlotId | null;\nconst p = ["/a"] as AbsolutePath[];',
        },
        {
          rel: "engine/bad.ts",
          text: 'import type { PlannerSessionId, BuilderSessionId } from "../domain/ids.js";\nconst p = ({ id: "p" }) as { id: PlannerSessionId };\nconst b = "b" as BuilderSessionId;',
        },
      ],
      expected: [
        "acp/bad.ts -> unchecked cast to SessionId",
        "acp/bad.ts -> unchecked cast to WorkspaceRoot",
        "store/bad.ts -> unchecked cast to TaskId",
        "store/bad.ts -> unchecked cast to SlotId",
        "store/bad.ts -> unchecked cast to AbsolutePath",
        "engine/bad.ts -> unchecked cast to PlannerSessionId",
        "engine/bad.ts -> unchecked cast to BuilderSessionId",
      ],
    },
    {
      name: "rejects aliased and namespace type-only imports used in brand casts",
      entries: [
        {
          rel: "acp/alias.ts",
          text: 'import type { SessionId as Sid, AbsolutePath as Abs } from "../domain/ids.js";\nconst a = "x" as Sid;\nconst b = "/p" as Abs;',
        },
        {
          rel: "acp/ns.ts",
          text: 'import type * as Ids from "../domain/ids.js";\nconst a = "x" as Ids.PlannerSessionId;',
        },
      ],
      expected: [
        "acp/alias.ts -> unchecked cast to Sid",
        "acp/alias.ts -> unchecked cast to Abs",
        "acp/ns.ts -> unchecked cast to Ids.PlannerSessionId",
      ],
    },
    {
      name: "allows brand casts inside src/domain/ids.ts and legal type-only imports, annotations, satisfies, comments and strings",
      entries: [
        { rel: "domain/ids.ts", text: "export const mk = (x: string) => x as SessionId;" },
        {
          rel: "acp/ok.ts",
          text: [
            'import type { SessionId, PlannerSessionId, WorkspaceRoot } from "../domain/ids.js";',
            'import type { TaskId as Tid } from "../domain/ids.js";',
            '// "raw" as SessionId',
            "/* raw as unknown as WorkspaceRoot */",
            'const text = "raw as SessionId";',
            'const tpl = `${"raw"} as TaskId`;',
            "export function pass(id: SessionId, task: Tid, root: WorkspaceRoot): SessionId {",
            "  const checked = id satisfies SessionId;",
            "  const err = ({} as NodeJS.ErrnoException).code;",
            "  return checked;",
            "}",
            "export type Pair = { planner: PlannerSessionId; root: WorkspaceRoot };",
          ].join("\n"),
        },
      ],
      expected: [],
    },
  ])("brand cast checker: $name", ({ entries, expected }) => {
    expect(findUncheckedBrandCasts(entries)).toEqual(expected);
  });

  it("rejects a deliberately bad ID in a negative typecheck fixture", () => {
    const dir = tmpDir("sgy-tsc-neg-");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const idsPath = path.join(REPO_ROOT, "src/domain/ids.ts");
    const badFixture = path.join(dir, "bad.ts");
    const goodFixture = path.join(dir, "good.ts");
    fs.writeFileSync(
      badFixture,
      `import type { SessionId } from "@ids";\nexport function take(id: SessionId): string { return id; }\ntake("raw-string-id");\n`,
    );
    fs.writeFileSync(
      goodFixture,
      `import { requireSessionId, type SessionId } from "@ids";\nexport function take(id: SessionId): string { return id; }\ntake(requireSessionId("ok-id"));\n`,
    );
    const tscJs = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    const runTsc = (file: string) => {
      const cfg = path.join(dir, `tsconfig.${path.basename(file)}.json`);
      fs.writeFileSync(
        cfg,
        JSON.stringify({
          compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUncheckedIndexedAccess: true,
            skipLibCheck: true,
            paths: { "@ids": [idsPath] },
            typeRoots: [path.join(REPO_ROOT, "node_modules/@types")],
            types: ["node"],
          },
          include: [file],
        }),
      );
      return spawnSync(process.execPath, [tscJs, "--noEmit", "-p", cfg], { encoding: "utf8", cwd: REPO_ROOT });
    };
    const badResult = runTsc(badFixture);
    expect(badResult.error).toBeUndefined();
    expect(badResult.status).not.toBe(0);
    expect(`${badResult.stdout}\n${badResult.stderr}`).toMatch(/TS2345/);
    const goodResult = runTsc(goodFixture);
    expect(goodResult.error).toBeUndefined();
    expect(goodResult.status).toBe(0);
  });
});

describe("policy static checks over tests/ and biome.json", () => {
  const TESTS_DIR = path.join(REPO_ROOT, "tests");
  const SCRIPTS_DIR = path.join(REPO_ROOT, "scripts");
  const SRC_DIR = path.join(REPO_ROOT, "src");
  const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
  function readTreeFiles(rootDir: string, prefix = ""): Array<{ rel: string; text: string }> {
    return fs
      .readdirSync(rootDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(rootDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .filter((rel) => CODE_FILE_RE.test(rel))
      .sort()
      .map((rel) => ({
        rel: prefix ? `${prefix}/${rel}` : rel,
        text: fs.readFileSync(path.join(rootDir, rel), "utf8"),
      }));
  }

  function readBiomeRootFiles(): Array<{ rel: string; text: string }> {
    const biomeConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "biome.json"), "utf8")) as {
      files?: { includes?: unknown };
    };
    const includes = Array.isArray(biomeConfig.files?.includes) ? biomeConfig.files.includes : [];
    const results: Array<{ rel: string; text: string }> = [];
    for (const pattern of includes) {
      if (typeof pattern !== "string" || pattern.startsWith("!") || pattern.includes("*") || pattern.includes("/")) {
        continue;
      }
      if (!CODE_FILE_RE.test(pattern)) continue;
      const abs = path.join(REPO_ROOT, pattern);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        results.push({ rel: pattern, text: fs.readFileSync(abs, "utf8") });
      }
    }
    return results.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  const testFiles = readTreeFiles(TESTS_DIR);
  const allCodeFiles = [
    ...readTreeFiles(SRC_DIR, "src"),
    ...readTreeFiles(TESTS_DIR, "tests"),
    ...readTreeFiles(SCRIPTS_DIR, "scripts"),
    ...readBiomeRootFiles(),
  ];

  function lookupScopeFnDecl<T>(
    scopes: readonly LexicalScope<T>[],
    name: string,
  ): Extract<Node, { type: "FunctionDeclaration" }> | undefined {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const scope = scopes[i]!;
      if (scope.fnDecls?.has(name)) return scope.fnDecls.get(name);
      if (scope.bindings.has(name)) return undefined;
    }
    return undefined;
  }

  function lookupScopeBinding<T>(scopes: readonly LexicalScope<T>[], name: string): T | undefined {
    return lookupScopeEntry(scopes, name)?.value;
  }

  function collectPatternNames(pattern: Node | null | undefined, out: string[]): void {
    if (!pattern) return;
    if (pattern.type === "Identifier") {
      out.push(pattern.name);
      return;
    }
    if (pattern.type === "TSParameterProperty") {
      collectPatternNames(pattern.parameter, out);
      return;
    }
    if (pattern.type === "AssignmentPattern") {
      collectPatternNames(pattern.left, out);
      return;
    }
    if (pattern.type === "RestElement") {
      collectPatternNames(pattern.argument, out);
      return;
    }
    if (pattern.type === "ObjectPattern") {
      for (const prop of pattern.properties) {
        collectPatternNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
      }
      return;
    }
    if (pattern.type === "ArrayPattern") {
      for (const elem of pattern.elements) {
        collectPatternNames(elem, out);
      }
    }
  }

  type StaticMemberTarget = {
    rootName: string;
    path: string[];
    computedKeys: Node[];
  };

  function extractStaticMemberTarget<T = unknown>(
    node: Node | null | undefined,
    scopes?: readonly LexicalScope<T>[],
  ): StaticMemberTarget | null {
    const inner = unwrapExpr(node);
    if (!inner || inner.type !== "MemberExpression") return null;
    const path: string[] = [];
    const computedKeys: Node[] = [];
    let current: Node | undefined = inner;
    while (current && current.type === "MemberExpression") {
      const prop = memberPropName(current.property, current.computed, scopes);
      if (prop === null) return null;
      path.push(prop);
      if (current.computed) computedKeys.push(current.property);
      current = unwrapExpr(current.object);
    }
    if (!current || current.type !== "Identifier") return null;
    path.reverse();
    computedKeys.reverse();
    return { rootName: current.name, path, computedKeys };
  }

  function defineScopeBinding<T>(
    scopes: readonly LexicalScope<T>[],
    name: string,
    value: T,
    hoisted = false,
    currentRegionId = 0,
    mergeBindings?: (prev: T, next: T) => T,
    paramKind?: "param" | "restParam",
    lazy = false,
    constString?: string,
    hasMutatedCell?: (value: T) => boolean,
  ): void {
    let targetScope = scopes[scopes.length - 1]!;
    if (hoisted) {
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        if (scopes[i]!.kind === "function") {
          targetScope = scopes[i]!;
          break;
        }
      }
    }
    const existing = targetScope.bindings.get(name);
    if (existing !== undefined) {
      if (lazy) {
        if (!existing.initialized && !existing.mutatedBeforeInit) {
          existing.value = value;
          if (constString !== undefined) existing.constString = constString;
        }
        return;
      }
      if (existing.initialized) {
        existing.reassigned = true;
        existing.constString = undefined;
      } else {
        existing.constString = constString;
      }
      if (targetScope.regionId !== currentRegionId && mergeBindings) {
        existing.value = mergeBindings(existing.value, value);
      } else if (
        !existing.initialized &&
        (existing.mutatedBeforeInit || hasMutatedCell?.(existing.value)) &&
        mergeBindings
      ) {
        existing.value = mergeBindings(existing.value, value);
      } else {
        existing.value = value;
      }
      existing.initialized = true;
      existing.maybeResolveLazy = undefined;
      return;
    }
    targetScope.bindings.set(name, {
      value,
      ownerNode: targetScope.ownerNode,
      fnDepth: targetScope.fnDepth,
      regionId: targetScope.regionId,
      isParam: paramKind !== undefined,
      isRestParam: paramKind === "restParam",
      reassigned: false,
      initialized: !lazy,
      ...(constString !== undefined ? { constString } : {}),
    });
  }

  function markPatternReassigned<T>(scopes: readonly LexicalScope<T>[], pattern: Node | null | undefined): void {
    if (!pattern) return;
    const inner = unwrapExpr(pattern);
    if (!inner) return;
    if (inner.type === "Identifier") {
      const entry = lookupScopeEntry(scopes, inner.name);
      if (entry) {
        entry.reassigned = true;
        entry.constString = undefined;
      }
      return;
    }
    if (inner.type === "AssignmentPattern") {
      markPatternReassigned(scopes, inner.left);
      return;
    }
    if (inner.type === "RestElement") {
      markPatternReassigned(scopes, inner.argument);
      return;
    }
    if (inner.type === "ObjectPattern") {
      for (const prop of inner.properties) {
        markPatternReassigned(scopes, prop.type === "RestElement" ? prop.argument : prop.value);
      }
      return;
    }
    if (inner.type === "ArrayPattern") {
      for (const elem of inner.elements) {
        markPatternReassigned(scopes, elem);
      }
    }
  }

  function assignScopeBinding<T>(
    scopes: readonly LexicalScope<T>[],
    name: string,
    value: T,
    isSensitive: (value: T) => boolean,
    mergeBindings: (prev: T, next: T) => T,
    currentRegionId: number,
  ): void {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const scope = scopes[i]!;
      const entry = scope.bindings.get(name);
      if (entry !== undefined) {
        entry.maybeResolveLazy?.();
        entry.reassigned = true;
        entry.constString = undefined;
        if (!entry.initialized) entry.mutatedBeforeInit = true;
        const crossesBoundary = scope.regionId !== currentRegionId;
        entry.value = crossesBoundary ? mergeBindings(entry.value, value) : value;
        return;
      }
    }
    if (isSensitive(value)) {
      const top = scopes[scopes.length - 1]!;
      top.bindings.set(name, {
        value,
        ownerNode: top.ownerNode,
        fnDepth: top.fnDepth,
        regionId: top.regionId,
        isParam: false,
        isRestParam: false,
        reassigned: true,
        initialized: true,
      });
    }
  }

  const UNKNOWN_REGION_ID = -1;
  const MAX_ARRAY_OFFSET_SPAN = 64;

  interface ObjectCell<B> {
    props: Map<string, B>;
    spreadBases: B[];
    excludedProps: Set<string>;
    arrayLengthMin?: number;
    arrayLengthMax?: number;
    createdRegionId: number;
    mutated?: boolean;
  }

  interface ObjectShape<B> {
    kind: "object";
    label: string;
    cells: readonly ObjectCell<B>[];
    mayBeExternal?: boolean;
    externalDefined?: boolean;
    externalNonNullish?: boolean;
  }

  function createBindingOps<B extends { kind: string }>(spec: {
    otherBinding: B;
    safeNonNullish: B;
    makeOther: (defined: boolean, nonNullish: boolean) => B;
    makeObject: (obj: ObjectShape<B>) => B;
    makeFn: (label: string, returns: B) => B;
    asObject: (value: B) => ObjectShape<B> | null;
    asFn: (value: B) => { label: string; returns: B } | null;
    asOther: (value: B) => { defined?: boolean; nonNullish?: boolean } | null;
    isContainer: (value: B) => boolean;
    resolveContainerProperty: (value: B, prop: string) => B | null;
    renameBinding: (value: B, label: string) => B;
  }) {
    const createCell = (
      regionId: number,
      init?: {
        props?: Map<string, B>;
        spreadBases?: B[];
        excludedProps?: Set<string>;
        arrayLengthMin?: number;
        arrayLengthMax?: number;
      },
    ): ObjectCell<B> => ({
      props: init?.props ?? new Map(),
      spreadBases: init?.spreadBases ?? [],
      excludedProps: init?.excludedProps ?? new Set(),
      ...(init?.arrayLengthMin !== undefined ? { arrayLengthMin: init.arrayLengthMin } : {}),
      ...(init?.arrayLengthMax !== undefined ? { arrayLengthMax: init.arrayLengthMax } : {}),
      createdRegionId: regionId,
    });

    const isSensitive = (value: B, visited?: Set<ObjectCell<B>>): boolean => {
      if (spec.asOther(value)) return false;
      const obj = spec.asObject(value);
      if (obj) {
        const seen = visited ?? new Set<ObjectCell<B>>();
        for (const cell of obj.cells) {
          if (seen.has(cell)) continue;
          seen.add(cell);
          if (cell.spreadBases.length > 0) return true;
          for (const v of cell.props.values()) {
            if (isSensitive(v, seen)) return true;
          }
        }
        return false;
      }
      const fn = spec.asFn(value);
      if (fn) return isSensitive(fn.returns, visited);
      return true;
    };

    const hasMutatedCell = (value: B, visited?: Set<ObjectCell<B>>): boolean => {
      const obj = spec.asObject(value);
      if (!obj) return false;
      const seen = visited ?? new Set<ObjectCell<B>>();
      for (const cell of obj.cells) {
        if (seen.has(cell)) continue;
        seen.add(cell);
        if (cell.mutated) return true;
        for (const v of cell.props.values()) {
          if (hasMutatedCell(v, seen)) return true;
        }
      }
      return false;
    };

    const isDefined = (value: B): boolean => {
      const other = spec.asOther(value);
      if (other) return Boolean(other.defined);
      const obj = spec.asObject(value);
      if (obj?.mayBeExternal) return Boolean(obj.externalDefined);
      return true;
    };

    const isNonNullish = (value: B): boolean => {
      const other = spec.asOther(value);
      if (other) return Boolean(other.nonNullish);
      const obj = spec.asObject(value);
      if (obj?.mayBeExternal) return Boolean(obj.externalNonNullish);
      return true;
    };

    const resolveCellProperty = (cell: ObjectCell<B>, prop: string, label: string): B | null => {
      const member = cell.props.get(prop);
      if (member) return spec.renameBinding(member, `${label}.${prop}`);
      if (cell.excludedProps.has(prop)) return null;
      for (let i = cell.spreadBases.length - 1; i >= 0; i -= 1) {
        const resolved = resolveProperty(cell.spreadBases[i]!, prop);
        if (resolved) return spec.renameBinding(resolved, `${label}.${prop}`);
      }
      return null;
    };

    const resolveProperty = (value: B, prop: string): B | null => {
      const obj = spec.asObject(value);
      if (obj) {
        if (obj.cells.length === 0) return null;
        if (obj.cells.length === 1 && !obj.mayBeExternal) {
          return resolveCellProperty(obj.cells[0]!, prop, obj.label);
        }
        let acc: B | null = null;
        for (const cell of obj.cells) {
          const resolved = resolveCellProperty(cell, prop, obj.label) ?? spec.otherBinding;
          acc = acc === null ? resolved : mergeBindings(acc, resolved);
        }
        if (obj.mayBeExternal) {
          acc = acc === null ? spec.otherBinding : mergeBindings(acc, spec.otherBinding);
        }
        if (!acc || (spec.asOther(acc) !== null && !isDefined(acc))) return null;
        return spec.renameBinding(acc, `${obj.label}.${prop}`);
      }
      return spec.resolveContainerProperty(value, prop);
    };

    const mergeObjectShapes = (a: ObjectShape<B>, b: ObjectShape<B>): B => {
      const cells: ObjectCell<B>[] = [];
      for (const cell of a.cells) {
        if (!cells.includes(cell)) cells.push(cell);
      }
      for (const cell of b.cells) {
        if (!cells.includes(cell)) cells.push(cell);
      }
      const mayBeExternal = Boolean(a.mayBeExternal || b.mayBeExternal);
      const aDefined = a.mayBeExternal ? Boolean(a.externalDefined) : true;
      const bDefined = b.mayBeExternal ? Boolean(b.externalDefined) : true;
      const aNonNullish = a.mayBeExternal ? Boolean(a.externalNonNullish) : true;
      const bNonNullish = b.mayBeExternal ? Boolean(b.externalNonNullish) : true;
      return spec.makeObject({
        kind: "object",
        label: a.label || b.label || "object",
        cells,
        ...(mayBeExternal
          ? {
              mayBeExternal: true,
              externalDefined: aDefined && bDefined,
              externalNonNullish: aNonNullish && bNonNullish,
            }
          : {}),
      });
    };

    const mergeObjectWithExternal = (obj: ObjectShape<B>, ext: B): B =>
      spec.makeObject({
        kind: "object",
        label: obj.label,
        cells: obj.cells,
        mayBeExternal: true,
        externalDefined: (obj.mayBeExternal ? Boolean(obj.externalDefined) : true) && isDefined(ext),
        externalNonNullish: (obj.mayBeExternal ? Boolean(obj.externalNonNullish) : true) && isNonNullish(ext),
      });

    const containerToShape = (value: B, label = "object"): ObjectShape<B> => ({
      kind: "object",
      label,
      cells: [createCell(UNKNOWN_REGION_ID, { spreadBases: [value] })],
    });

    const mergeBindings = (prev: B, next: B): B => {
      if (prev === next) return prev;
      const prevObj = spec.asObject(prev);
      const nextObj = spec.asObject(next);

      if (prevObj && nextObj) return mergeObjectShapes(prevObj, nextObj);

      const prevOther = spec.asOther(prev);
      const nextOther = spec.asOther(next);
      if (prevObj && nextOther) return mergeObjectWithExternal(prevObj, next);
      if (nextObj && prevOther) return mergeObjectWithExternal(nextObj, prev);

      if (prevOther && nextOther) {
        if (!isDefined(prev) || !isDefined(next)) return spec.otherBinding;
        return spec.makeOther(true, isNonNullish(prev) && isNonNullish(next));
      }

      const prevSens = isSensitive(prev);
      const nextSens = isSensitive(next);

      if (spec.isContainer(prev) && !nextSens && !nextObj) return prev;
      if (spec.isContainer(next) && !prevSens && !prevObj) return next;

      const prevIsObjLike = prevObj !== null || spec.isContainer(prev);
      const nextIsObjLike = nextObj !== null || spec.isContainer(next);
      if (prevIsObjLike && nextIsObjLike) {
        return mergeObjectShapes(
          prevObj ?? containerToShape(prev, nextObj?.label ?? "object"),
          nextObj ?? containerToShape(next, prevObj?.label ?? "object"),
        );
      }

      const prevFn = spec.asFn(prev);
      const nextFn = spec.asFn(next);
      if (prevFn && nextFn) {
        return spec.makeFn(prevFn.label, mergeBindings(prevFn.returns, nextFn.returns));
      }
      if (prevSens && !nextSens) return prev;
      if (nextSens && !prevSens) return next;
      return prev;
    };

    const getArrayLengthRange = (obj: ObjectShape<B>): { min: number; max: number | undefined } | null => {
      if (obj.mayBeExternal || obj.cells.length === 0) return null;
      let min = Number.POSITIVE_INFINITY;
      let max = 0;
      let hasUnbounded = false;
      for (const cell of obj.cells) {
        if (cell.arrayLengthMin === undefined) return null;
        if (cell.arrayLengthMin < min) min = cell.arrayLengthMin;
        if (cell.arrayLengthMax === undefined) {
          hasUnbounded = true;
        } else if (cell.arrayLengthMax > max) {
          max = cell.arrayLengthMax;
        }
      }
      return { min, max: hasUnbounded ? undefined : max };
    };

    const collectNumericIndices = (obj: ObjectShape<B>): number[] => {
      const indices = new Set<number>();
      for (const cell of obj.cells) {
        for (const k of cell.props.keys()) {
          const n = Number(k);
          if (Number.isInteger(n) && n >= 0 && String(n) === k) {
            indices.add(n);
          }
        }
      }
      return [...indices];
    };

    const writeProperty = (
      target: B,
      propPath: readonly string[],
      value: B,
      operator: string,
      crossesBoundary: boolean,
      rootLabel: string,
      regionId: number = UNKNOWN_REGION_ID,
    ): B => {
      const writeAt = (current: B, pathIndex: number, label: string, weakAbove: boolean): B => {
        const prop = propPath[pathIndex]!;
        const obj = spec.asObject(current);
        let targetObj: ObjectShape<B>;
        let resultBinding: B;
        if (obj) {
          targetObj = obj;
          resultBinding = current;
        } else {
          const freshCell = createCell(regionId, {
            ...(spec.isContainer(current) ? { spreadBases: [current] } : {}),
          });
          targetObj = { kind: "object", label, cells: [freshCell] };
          resultBinding = spec.makeObject(targetObj);
        }

        const shapeIsWeak = weakAbove || targetObj.cells.length !== 1 || Boolean(targetObj.mayBeExternal);

        for (const cell of targetObj.cells) {
          const cellIsWeak = shapeIsWeak || cell.createdRegionId !== regionId;

          if (pathIndex < propPath.length - 1) {
            const child = resolveCellProperty(cell, prop, label) ?? spec.otherBinding;
            const updatedChild = writeAt(child, pathIndex + 1, `${label}.${prop}`, cellIsWeak);
            cell.mutated = true;
            if (updatedChild !== child) {
              const nextChild = cellIsWeak ? mergeBindings(child, updatedChild) : updatedChild;
              cell.props.set(prop, nextChild);
              cell.excludedProps.delete(prop);
            }
          } else {
            const prevVal = resolveCellProperty(cell, prop, label) ?? spec.otherBinding;
            let nextVal: B;
            let skipWrite = false;
            if (operator === "=") {
              nextVal = cellIsWeak ? mergeBindings(prevVal, value) : value;
            } else if (operator === "??=") {
              if (!isSensitive(prevVal) && isNonNullish(prevVal)) {
                skipWrite = true;
                nextVal = prevVal;
              } else {
                nextVal =
                  cellIsWeak || isSensitive(prevVal) || isDefined(prevVal) ? mergeBindings(prevVal, value) : value;
              }
            } else {
              nextVal = mergeBindings(prevVal, value);
            }

            if (!skipWrite) {
              cell.mutated = true;
              if (isSensitive(nextVal) || isDefined(nextVal) || spec.asObject(nextVal) !== null) {
                cell.props.set(prop, nextVal);
                cell.excludedProps.delete(prop);
              } else {
                cell.props.delete(prop);
                if (cell.spreadBases.length > 0) {
                  cell.excludedProps.add(prop);
                }
              }
            }
          }

          if (cell.arrayLengthMin !== undefined) {
            if (prop === "length") {
              cell.arrayLengthMin = undefined;
              cell.arrayLengthMax = undefined;
            } else {
              const idx = Number(prop);
              if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
                if (!cellIsWeak) {
                  cell.arrayLengthMin = Math.max(cell.arrayLengthMin, idx + 1);
                }
                if (cell.arrayLengthMax !== undefined) {
                  cell.arrayLengthMax = Math.max(cell.arrayLengthMax, idx + 1);
                }
              }
            }
          }
        }

        return resultBinding;
      };

      return writeAt(target, 0, rootLabel, crossesBoundary);
    };

    const resolveObjectRest = (
      value: B | null,
      excludedKeys: ReadonlySet<string>,
      hasDynamicExcluded: boolean,
      regionId: number = UNKNOWN_REGION_ID,
    ): B => {
      if (!value) {
        return spec.makeObject({
          kind: "object",
          label: "rest",
          cells: [createCell(regionId)],
        });
      }
      const obj = spec.asObject(value);
      if (obj) {
        const props = new Map<string, B>();
        const allKeys = new Set<string>();
        const spreadBases: B[] = [];
        for (const cell of obj.cells) {
          for (const k of cell.props.keys()) allKeys.add(k);
          for (const base of cell.spreadBases) {
            if (!spreadBases.includes(base)) spreadBases.push(base);
          }
        }
        for (const k of allKeys) {
          if (excludedKeys.has(k)) continue;
          const resolved = resolveProperty(value, k);
          if (!resolved) continue;
          if (hasDynamicExcluded && !isSensitive(resolved)) continue;
          if (isSensitive(resolved) || isDefined(resolved) || spec.asObject(resolved) !== null) {
            props.set(k, resolved);
          }
        }
        const excludedProps = new Set<string>();
        if (spreadBases.length > 0) {
          if (!obj.mayBeExternal && obj.cells.length > 0) {
            for (const k of obj.cells[0]!.excludedProps) {
              if (obj.cells.every((cell) => cell.excludedProps.has(k))) excludedProps.add(k);
            }
          }
          for (const k of excludedKeys) excludedProps.add(k);
        }
        return spec.makeObject({
          kind: "object",
          label: obj.label,
          cells: [createCell(regionId, { props, spreadBases, excludedProps })],
        });
      }
      if (spec.isContainer(value)) {
        return spec.makeObject({
          kind: "object",
          label: "rest",
          cells: [createCell(regionId, { spreadBases: [value], excludedProps: new Set(excludedKeys) })],
        });
      }
      return spec.makeObject({
        kind: "object",
        label: "rest",
        cells: [createCell(regionId)],
      });
    };

    const resolveArrayRest = (value: B | null, startIndex: number, regionId: number = UNKNOWN_REGION_ID): B => {
      const props = new Map<string, B>();
      let arrayLengthMin: number | undefined;
      let arrayLengthMax: number | undefined;
      const obj = value ? spec.asObject(value) : null;
      if (obj && value) {
        for (const n of collectNumericIndices(obj)) {
          if (n < startIndex) continue;
          const resolved = resolveProperty(value, String(n));
          if (resolved && (isSensitive(resolved) || isDefined(resolved) || spec.asObject(resolved) !== null)) {
            props.set(String(n - startIndex), resolved);
          }
        }
        const range = getArrayLengthRange(obj);
        if (range !== null) {
          arrayLengthMin = Math.max(0, range.min - startIndex);
          arrayLengthMax = range.max !== undefined ? Math.max(0, range.max - startIndex) : undefined;
        }
      }
      return spec.makeObject({
        kind: "object",
        label: "array",
        cells: [createCell(regionId, { props, arrayLengthMin, arrayLengthMax })],
      });
    };

    const classifyCompositeExpr = (
      inner: Node,
      classify: (n: Node | null | undefined) => B | null,
      regionId: number = UNKNOWN_REGION_ID,
      scopes?: readonly LexicalScope<B>[],
    ): B | null | undefined => {
      if (inner.type === "ObjectExpression") {
        const props = new Map<string, B>();
        const spreadBases: B[] = [];
        const excludedProps = new Set<string>();
        for (const prop of inner.properties) {
          if (prop.type === "ObjectProperty") {
            const key = memberPropName(prop.key, prop.computed, scopes);
            if (!key) continue;
            const val = classify(prop.value);
            if (val && (isSensitive(val) || isDefined(val) || spec.asObject(val) !== null)) {
              props.set(key, val);
              excludedProps.delete(key);
            } else {
              props.delete(key);
              if (spreadBases.length > 0) excludedProps.add(key);
            }
          } else if (prop.type === "ObjectMethod") {
            const key = memberPropName(prop.key, prop.computed, scopes);
            if (!key) continue;
            if (prop.kind === "method") {
              props.set(key, spec.safeNonNullish);
              excludedProps.delete(key);
            } else {
              props.delete(key);
              if (spreadBases.length > 0) excludedProps.add(key);
            }
          } else if (prop.type === "SpreadElement") {
            const spreadClass = classify(prop.argument);
            const spreadObj = spreadClass ? spec.asObject(spreadClass) : null;
            if (spreadObj && spreadClass) {
              const isSingleExact = spreadObj.cells.length === 1 && !spreadObj.mayBeExternal;
              if (isSingleExact) {
                const cell = spreadObj.cells[0]!;
                for (const k of [...props.keys()]) {
                  const fromSpread = resolveCellProperty(cell, k, spreadObj.label);
                  if (fromSpread) {
                    props.set(k, fromSpread);
                    excludedProps.delete(k);
                  }
                }
                for (const [k, v] of cell.props) {
                  props.set(k, v);
                  excludedProps.delete(k);
                }
                if (cell.spreadBases.length > 0) {
                  if (spreadBases.length === 0) {
                    for (const k of cell.excludedProps) {
                      if (!props.has(k)) excludedProps.add(k);
                    }
                  } else {
                    for (const k of [...excludedProps]) {
                      if (!cell.excludedProps.has(k)) excludedProps.delete(k);
                    }
                  }
                  for (const base of cell.spreadBases) {
                    if (!spreadBases.includes(base)) spreadBases.push(base);
                  }
                }
              } else {
                const allKeys = new Set<string>(props.keys());
                const newBases: B[] = [];
                for (const cell of spreadObj.cells) {
                  for (const k of cell.props.keys()) allKeys.add(k);
                  for (const base of cell.spreadBases) {
                    if (!newBases.includes(base)) newBases.push(base);
                  }
                }
                for (const k of allKeys) {
                  const existingVal = props.get(k);
                  const spreadVal = resolveProperty(spreadClass, k);
                  if (existingVal !== undefined) {
                    const definitelyProvided =
                      !spreadObj.mayBeExternal &&
                      spreadObj.cells.length > 0 &&
                      spreadObj.cells.every((cell) => resolveCellProperty(cell, k, spreadObj.label) !== null);
                    if (definitelyProvided && spreadVal) {
                      props.set(k, spreadVal);
                      excludedProps.delete(k);
                    } else if (spreadVal) {
                      props.set(k, mergeBindings(existingVal, spreadVal));
                      excludedProps.delete(k);
                    } else if (spreadObj.mayBeExternal && !isSensitive(existingVal)) {
                      props.delete(k);
                    }
                  } else if (
                    spreadVal &&
                    (isSensitive(spreadVal) || isDefined(spreadVal) || spec.asObject(spreadVal) !== null)
                  ) {
                    props.set(k, spreadVal);
                    excludedProps.delete(k);
                  }
                }
                if (newBases.length > 0) {
                  const allHaveExcluded = (k: string) =>
                    !spreadObj.mayBeExternal &&
                    spreadObj.cells.length > 0 &&
                    spreadObj.cells.every((cell) => cell.excludedProps.has(k));
                  if (spreadBases.length === 0) {
                    for (const k of spreadObj.cells[0]?.excludedProps ?? []) {
                      if (!props.has(k) && allHaveExcluded(k)) excludedProps.add(k);
                    }
                  } else {
                    for (const k of [...excludedProps]) {
                      if (!allHaveExcluded(k)) excludedProps.delete(k);
                    }
                  }
                  for (const base of newBases) {
                    if (!spreadBases.includes(base)) spreadBases.push(base);
                  }
                }
              }
            } else if (spreadClass && spec.isContainer(spreadClass)) {
              if (!spreadBases.includes(spreadClass)) spreadBases.push(spreadClass);
              excludedProps.clear();
              for (const [k, existingVal] of props) {
                if (!isSensitive(existingVal)) {
                  const fromSpread = resolveProperty(spreadClass, k);
                  if (fromSpread && isSensitive(fromSpread)) props.delete(k);
                }
              }
            } else {
              for (const [k, existingVal] of props) {
                if (!isSensitive(existingVal)) props.delete(k);
              }
            }
          }
        }
        return spec.makeObject({
          kind: "object",
          label: "object",
          cells: [createCell(regionId, { props, spreadBases, excludedProps })],
        });
      }
      if (inner.type === "ArrayExpression") {
        const props = new Map<string, B>();
        let curMin = 0;
        let curMax: number | undefined = 0;

        const writeOffset = (offset: number, val: B | null, exact: boolean) => {
          const key = String(offset);
          if (exact) {
            if (val && (isSensitive(val) || isDefined(val) || spec.asObject(val) !== null)) {
              props.set(key, val);
            } else {
              props.delete(key);
            }
            return;
          }
          const prev = props.get(key) ?? spec.otherBinding;
          const merged = mergeBindings(prev, val ?? spec.otherBinding);
          if (isSensitive(merged) || isDefined(merged) || spec.asObject(merged) !== null) {
            props.set(key, merged);
          } else {
            props.delete(key);
          }
        };

        const writeFeasibleEndpoints = (baseOffset: number, val: B | null) => {
          if (!val || (!isSensitive(val) && spec.asObject(val) === null)) return;
          writeOffset(curMin + baseOffset, val, false);
          if (curMax !== undefined && curMax !== curMin) {
            writeOffset(curMax + baseOffset, val, false);
          }
        };

        for (const elem of inner.elements) {
          if (!elem) {
            if (curMax !== undefined) {
              if (curMin !== curMax) {
                if (curMax - curMin <= MAX_ARRAY_OFFSET_SPAN) {
                  for (let off = curMin; off <= curMax; off += 1) {
                    writeOffset(off, null, false);
                  }
                } else {
                  writeOffset(curMin, null, false);
                  writeOffset(curMax, null, false);
                }
              }
              curMax += 1;
            }
            curMin += 1;
            continue;
          }
          if (elem.type === "SpreadElement") {
            const spreadClass = classify(elem.argument);
            const spreadObj = spreadClass ? spec.asObject(spreadClass) : null;
            if (spreadObj && spreadClass) {
              const range = getArrayLengthRange(spreadObj);
              const numericIndices = collectNumericIndices(spreadObj);
              if (curMax !== undefined && curMax - curMin <= MAX_ARRAY_OFFSET_SPAN) {
                const exactOffset = curMin === curMax;
                for (const n of numericIndices) {
                  const v = resolveProperty(spreadClass, String(n));
                  if (!v) continue;
                  for (let off = curMin; off <= curMax; off += 1) {
                    writeOffset(off + n, v, exactOffset);
                  }
                }
              } else {
                for (const n of numericIndices) {
                  const v = resolveProperty(spreadClass, String(n));
                  if (!v) continue;
                  writeFeasibleEndpoints(n, v);
                }
              }
              if (range !== null) {
                curMin += range.min;
                if (curMax !== undefined && range.max !== undefined) {
                  curMax += range.max;
                } else {
                  curMax = undefined;
                }
              } else {
                curMax = undefined;
              }
            } else {
              curMax = undefined;
            }
            continue;
          }
          const val = classify(elem);
          if (curMax !== undefined && curMax - curMin <= MAX_ARRAY_OFFSET_SPAN) {
            const exactOffset = curMin === curMax;
            for (let off = curMin; off <= curMax; off += 1) {
              writeOffset(off, val, exactOffset);
            }
            curMax += 1;
          } else {
            writeFeasibleEndpoints(0, val);
            if (curMax !== undefined) curMax += 1;
          }
          curMin += 1;
        }
        return spec.makeObject({
          kind: "object",
          label: "array",
          cells: [createCell(regionId, { props, arrayLengthMin: curMin, arrayLengthMax: curMax })],
        });
      }
      if (inner.type === "AssignmentExpression") {
        if (inner.operator === "=") return classify(inner.right);
        if (inner.operator === "??=") {
          const left = classify(inner.left);
          if (left && (isSensitive(left) || isNonNullish(left))) return left;
          return classify(inner.right);
        }
        if (inner.operator === "||=" || inner.operator === "&&=") {
          const left = classify(inner.left) ?? spec.otherBinding;
          const right = classify(inner.right) ?? spec.otherBinding;
          const merged = mergeBindings(left, right);
          return isSensitive(merged) || spec.asObject(merged) !== null ? merged : null;
        }
        return undefined;
      }
      if (inner.type === "LogicalExpression") {
        const left = classify(inner.left);
        if (inner.operator === "??") {
          if (left && (isSensitive(left) || isNonNullish(left))) return left;
          return classify(inner.right);
        }
        const right = classify(inner.right);
        const merged = mergeBindings(left ?? spec.otherBinding, right ?? spec.otherBinding);
        return isSensitive(merged) || spec.asObject(merged) !== null ? merged : null;
      }
      if (inner.type === "ConditionalExpression") {
        const cons = classify(inner.consequent) ?? spec.otherBinding;
        const alt = classify(inner.alternate) ?? spec.otherBinding;
        const merged = mergeBindings(cons, alt);
        return isSensitive(merged) || isDefined(merged) || spec.asObject(merged) !== null ? merged : null;
      }
      return undefined;
    };

    return {
      isSensitive,
      hasMutatedCell,
      isDefined,
      isNonNullish,
      resolveProperty,
      mergeBindings,
      writeProperty,
      resolveObjectRest,
      resolveArrayRest,
      classifyCompositeExpr,
    };
  }

  function classifySafeLiteralOrFn(node: Node): { defined: boolean; nonNullish: boolean } | null {
    if (node.type === "NullLiteral") return { defined: true, nonNullish: false };
    if (
      node.type === "StringLiteral" ||
      node.type === "NumericLiteral" ||
      node.type === "BooleanLiteral" ||
      node.type === "BigIntLiteral" ||
      node.type === "RegExpLiteral" ||
      node.type === "TemplateLiteral" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "ClassExpression" ||
      node.type === "NewExpression"
    ) {
      return { defined: true, nonNullish: true };
    }
    if (node.type === "UnaryExpression" && node.operator !== "void") {
      return { defined: true, nonNullish: true };
    }
    return null;
  }

  type PatternBindMode =
    | { kind: "define"; hoisted: boolean; paramKind?: "param" | "restParam"; lazy?: boolean; constString?: string }
    | { kind: "assign"; operator: string };

  function walkScopedAst<T>(
    program: Node,
    hooks: {
      otherBinding: T;
      safeNonNullish: T;
      isSensitive: (value: T) => boolean;
      hasMutatedCell?: (value: T) => boolean;
      isDefined: (value: T) => boolean;
      isNonNullish: (value: T) => boolean;
      mergeBindings: (prev: T, next: T) => T;
      classifyExpr: (
        node: Node | null | undefined,
        scopes: readonly LexicalScope<T>[],
        resolveFnReturn: (fnNode: Node) => T | null,
        regionId?: number,
      ) => T | null;
      resolveProperty: (value: T, propName: string) => T | null;
      writeProperty: (
        target: T,
        propPath: readonly string[],
        value: T,
        operator: string,
        crossesBoundary: boolean,
        rootLabel: string,
        regionId?: number,
      ) => T;
      resolveObjectRest: (
        value: T | null,
        excludedKeys: ReadonlySet<string>,
        hasDynamicExcluded: boolean,
        regionId?: number,
      ) => T;
      resolveArrayRest: (value: T | null, startIndex: number, regionId?: number) => T;
      renameBinding: (value: T, name: string) => T;
      makeFnBinding?: (name: string, returns: T) => T;
      bindImport: (node: Extract<Node, { type: "ImportDeclaration" }>, scopes: LexicalScope<T>[]) => void;
      onEnter?: (node: Node, scopes: LexicalScope<T>[], resolveFnReturn: (fnNode: Node) => T | null) => void;
      onExit?: (node: Node, scopes: LexicalScope<T>[]) => void;
    },
  ): void {
    let scopes: LexicalScope<T>[] = [];
    const functionStack: Array<{ node: Node; returnValue: T | null }> = [];
    const fnReturnBindings = new WeakMap<Node, T | null>();
    const resolvingFns = new WeakSet<Node>();
    const resolvedLazyDecls = new WeakSet<Node>();
    const resolvingLazyDecls = new WeakSet<Node>();
    let lazyResolvingScope: LexicalScope<T> | null = null;
    let lazyResolvingOrder = -1;
    let suppressHooks = false;
    let fnDepth = 0;
    let regionId = 0;
    let nextRegionId = 0;

    const pushScope = (kind: "function" | "block", ownerNode: Node) => {
      scopes.push({ kind, ownerNode, fnDepth, regionId, bindings: new Map() });
    };

    const walkBranch = (node: Node | null | undefined): void => {
      if (!node) return;
      const prevRegionId = regionId;
      regionId = ++nextRegionId;
      try {
        walk(node);
      } finally {
        regionId = prevRegionId;
      }
    };

    const resolveFnReturn = (fnNode: Node): T | null => {
      if (fnReturnBindings.has(fnNode)) return fnReturnBindings.get(fnNode) ?? null;
      if (
        (fnNode.type !== "FunctionDeclaration" &&
          fnNode.type !== "FunctionExpression" &&
          fnNode.type !== "ArrowFunctionExpression") ||
        resolvingFns.has(fnNode)
      ) {
        return null;
      }
      resolvingFns.add(fnNode);
      const prevSuppress = suppressHooks;
      suppressHooks = true;
      try {
        walk(fnNode);
      } finally {
        suppressHooks = prevSuppress;
        resolvingFns.delete(fnNode);
      }
      return fnReturnBindings.get(fnNode) ?? null;
    };

    const resolveLazyConstDecl = (
      decl: Extract<Node, { type: "VariableDeclarator" }>,
      targetScope: LexicalScope<T>,
      scopeSnapshot: readonly LexicalScope<T>[],
      declFnDepth: number,
      declRegionId: number,
      declOrder: number,
    ): void => {
      if (resolvedLazyDecls.has(decl) || resolvingLazyDecls.has(decl)) return;
      resolvingLazyDecls.add(decl);
      const prevScopes = scopes;
      const prevFnDepth = fnDepth;
      const prevRegionId = regionId;
      const prevSuppress = suppressHooks;
      const prevLazyScope = lazyResolvingScope;
      const prevLazyOrder = lazyResolvingOrder;
      scopes = [...scopeSnapshot];
      fnDepth = declFnDepth;
      regionId = declRegionId;
      suppressHooks = true;
      lazyResolvingScope = targetScope;
      lazyResolvingOrder = declOrder;
      try {
        const initClass = hooks.classifyExpr(decl.init, scopes, resolveFnReturn, regionId);
        const constString = decl.id.type === "Identifier" ? evalStaticString(decl.init, scopes) : null;
        bindOrAssignPattern(decl.id, initClass, {
          kind: "define",
          hoisted: false,
          lazy: true,
          ...(constString !== null ? { constString } : {}),
        });
        resolvedLazyDecls.add(decl);
      } finally {
        scopes = prevScopes;
        fnDepth = prevFnDepth;
        regionId = prevRegionId;
        suppressHooks = prevSuppress;
        lazyResolvingScope = prevLazyScope;
        lazyResolvingOrder = prevLazyOrder;
        resolvingLazyDecls.delete(decl);
      }
    };

    const prebindVarDecls = (node: Node | null | undefined, fnScope: LexicalScope<T>): void => {
      if (!node) return;
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression" ||
        node.type === "ObjectMethod" ||
        node.type === "ClassMethod" ||
        node.type === "ClassDeclaration" ||
        node.type === "ClassExpression"
      ) {
        return;
      }
      if (node.type === "VariableDeclaration") {
        if (node.kind === "var") {
          const names: string[] = [];
          for (const decl of node.declarations) collectPatternNames(decl.id, names);
          for (const name of names) {
            if (!fnScope.bindings.has(name)) {
              fnScope.bindings.set(name, {
                value: hooks.otherBinding,
                ownerNode: fnScope.ownerNode,
                fnDepth: fnScope.fnDepth,
                regionId: fnScope.regionId,
                isParam: false,
                isRestParam: false,
                reassigned: false,
                initialized: false,
              });
            }
          }
        }
        return;
      }
      if (node.type === "Program" || node.type === "BlockStatement") {
        for (const stmt of node.body) prebindVarDecls(stmt, fnScope);
        return;
      }
      if (node.type === "ExportNamedDeclaration") {
        prebindVarDecls(node.declaration, fnScope);
        return;
      }
      if (node.type === "IfStatement") {
        prebindVarDecls(node.consequent, fnScope);
        prebindVarDecls(node.alternate, fnScope);
        return;
      }
      if (node.type === "ForStatement") {
        prebindVarDecls(node.init, fnScope);
        prebindVarDecls(node.body, fnScope);
        return;
      }
      if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
        prebindVarDecls(node.left, fnScope);
        prebindVarDecls(node.body, fnScope);
        return;
      }
      if (
        node.type === "WhileStatement" ||
        node.type === "DoWhileStatement" ||
        node.type === "LabeledStatement" ||
        node.type === "WithStatement"
      ) {
        prebindVarDecls(node.body, fnScope);
        return;
      }
      if (node.type === "SwitchStatement") {
        for (const c of node.cases) {
          for (const stmt of c.consequent) prebindVarDecls(stmt, fnScope);
        }
        return;
      }
      if (node.type === "TryStatement") {
        prebindVarDecls(node.block, fnScope);
        prebindVarDecls(node.handler?.body, fnScope);
        prebindVarDecls(node.finalizer, fnScope);
      }
    };

    const prebindStatements = (stmts: readonly Node[]) => {
      const currentScope = scopes[scopes.length - 1]!;
      const scopeSnapshot = scopes.slice();
      const declFnDepth = fnDepth;
      const declRegionId = regionId;
      let declOrder = 0;

      const prebindDecl = (stmt: Node) => {
        if (stmt.type === "ImportDeclaration") {
          hooks.bindImport(stmt, scopes);
          return;
        }
        if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
          defineScopeBinding(scopes, stmt.id.name, hooks.safeNonNullish);
          if (!currentScope.fnDecls) currentScope.fnDecls = new Map();
          currentScope.fnDecls.set(stmt.id.name, stmt);
          return;
        }
        if (stmt.type === "ClassDeclaration" && stmt.id?.name) {
          defineScopeBinding(scopes, stmt.id.name, hooks.safeNonNullish);
          return;
        }
        if (stmt.type === "VariableDeclaration" && stmt.kind !== "var") {
          const isConst = stmt.kind === "const";
          for (const decl of stmt.declarations) {
            const order = declOrder;
            declOrder += 1;
            const names: string[] = [];
            collectPatternNames(decl.id, names);
            const maybeResolveLazy = isConst
              ? () => {
                  if (
                    !resolvedLazyDecls.has(decl) &&
                    !resolvingLazyDecls.has(decl) &&
                    (fnDepth > declFnDepth || (lazyResolvingScope === currentScope && order < lazyResolvingOrder))
                  ) {
                    resolveLazyConstDecl(decl, currentScope, scopeSnapshot, declFnDepth, declRegionId, order);
                  }
                }
              : undefined;
            for (const name of names) {
              if (!currentScope.bindings.has(name)) {
                currentScope.bindings.set(name, {
                  value: hooks.otherBinding,
                  ownerNode: currentScope.ownerNode,
                  fnDepth: currentScope.fnDepth,
                  regionId: currentScope.regionId,
                  isParam: false,
                  isRestParam: false,
                  reassigned: false,
                  initialized: false,
                  ...(maybeResolveLazy ? { maybeResolveLazy } : {}),
                });
              }
            }
          }
        }
      };

      for (const stmt of stmts) {
        if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
          prebindDecl(stmt.declaration);
        } else if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration) {
          prebindDecl(stmt.declaration);
        } else {
          prebindDecl(stmt);
        }
      }
    };

    const bindOrAssignPattern = (pattern: Node | null | undefined, value: T | null, mode: PatternBindMode): void => {
      if (!pattern) return;
      const isLazyMode = mode.kind === "define" && Boolean(mode.lazy);
      if (pattern.type === "TSParameterProperty") {
        bindOrAssignPattern(pattern.parameter, value, mode);
        return;
      }
      if (pattern.type === "Identifier") {
        const next = value ? hooks.renameBinding(value, pattern.name) : hooks.otherBinding;
        if (mode.kind === "define") {
          defineScopeBinding(
            scopes,
            pattern.name,
            next,
            mode.hoisted,
            regionId,
            hooks.mergeBindings,
            mode.paramKind,
            mode.lazy,
            mode.constString,
            hooks.hasMutatedCell,
          );
        } else if (mode.operator === "=") {
          assignScopeBinding(scopes, pattern.name, next, hooks.isSensitive, hooks.mergeBindings, regionId);
        } else if (mode.operator === "??=") {
          const entry = lookupScopeEntry(scopes, pattern.name);
          if (entry) {
            entry.reassigned = true;
            entry.constString = undefined;
          }
          if (entry && !hooks.isSensitive(entry.value) && hooks.isNonNullish(entry.value)) {
            return;
          }
          if (hooks.isSensitive(next)) {
            const merged = entry && hooks.isSensitive(entry.value) ? hooks.mergeBindings(entry.value, next) : next;
            assignScopeBinding(scopes, pattern.name, merged, hooks.isSensitive, hooks.mergeBindings, regionId);
          }
        } else {
          const entry = lookupScopeEntry(scopes, pattern.name);
          if (entry) {
            entry.reassigned = true;
            entry.constString = undefined;
          }
          if (hooks.isSensitive(next)) {
            const merged = entry ? hooks.mergeBindings(entry.value, next) : next;
            assignScopeBinding(scopes, pattern.name, merged, hooks.isSensitive, hooks.mergeBindings, regionId);
          }
        }
        return;
      }
      if (pattern.type === "AssignmentPattern") {
        if (!isLazyMode) walkBranch(pattern.right);
        const fallback =
          value && (hooks.isSensitive(value) || hooks.isDefined(value))
            ? value
            : hooks.classifyExpr(pattern.right, scopes, resolveFnReturn, regionId);
        const childMode =
          mode.kind === "define" && mode.paramKind
            ? { kind: "define" as const, hoisted: mode.hoisted, ...(mode.lazy ? { lazy: true } : {}) }
            : mode;
        bindOrAssignPattern(pattern.left, fallback, childMode);
        return;
      }
      if (pattern.type === "ObjectPattern") {
        const childMode =
          mode.kind === "define" && mode.paramKind
            ? { kind: "define" as const, hoisted: mode.hoisted, ...(mode.lazy ? { lazy: true } : {}) }
            : mode;
        const excludedKeys = new Set<string>();
        let hasDynamicExcluded = false;
        for (const prop of pattern.properties) {
          if (prop.type === "RestElement") continue;
          const propName = memberPropName(prop.key, prop.computed, scopes);
          if (propName !== null) excludedKeys.add(propName);
          else hasDynamicExcluded = true;
        }
        for (const prop of pattern.properties) {
          if (prop.type === "RestElement") {
            const restBinding = hooks.resolveObjectRest(value, excludedKeys, hasDynamicExcluded, regionId);
            bindOrAssignPattern(prop.argument, restBinding, childMode);
            continue;
          }
          if (prop.computed && !isLazyMode) walk(prop.key);
          const propName = memberPropName(prop.key, prop.computed, scopes);
          const propBinding = propName && value ? hooks.resolveProperty(value, propName) : null;
          bindOrAssignPattern(prop.value, propBinding, childMode);
        }
        return;
      }
      if (pattern.type === "ArrayPattern") {
        const childMode =
          mode.kind === "define" && mode.paramKind
            ? { kind: "define" as const, hoisted: mode.hoisted, ...(mode.lazy ? { lazy: true } : {}) }
            : mode;
        for (let i = 0; i < pattern.elements.length; i += 1) {
          const elem = pattern.elements[i];
          if (!elem) continue;
          if (elem.type === "RestElement") {
            const restBinding = hooks.resolveArrayRest(value, i, regionId);
            bindOrAssignPattern(elem.argument, restBinding, childMode);
            continue;
          }
          const elemBinding = value ? hooks.resolveProperty(value, String(i)) : null;
          bindOrAssignPattern(elem, elemBinding, childMode);
        }
        return;
      }
      if (pattern.type === "RestElement") {
        const restMode =
          mode.kind === "define" && mode.paramKind === "param"
            ? { kind: "define" as const, hoisted: mode.hoisted, paramKind: "restParam" as const }
            : mode;
        bindOrAssignPattern(pattern.argument, null, restMode);
        return;
      }
      if (mode.kind === "assign") {
        const memberTarget = extractStaticMemberTarget(pattern, scopes);
        if (memberTarget) {
          for (const keyNode of memberTarget.computedKeys) walk(keyNode);
          const entry = lookupScopeEntry(scopes, memberTarget.rootName);
          if (entry) {
            if (!entry.initialized) entry.mutatedBeforeInit = true;
            const crossesBoundary = entry.regionId !== regionId;
            entry.value = hooks.writeProperty(
              entry.value,
              memberTarget.path,
              value ?? hooks.otherBinding,
              mode.operator,
              crossesBoundary,
              memberTarget.rootName,
              regionId,
            );
          }
          return;
        }
        walk(pattern);
      }
    };

    const walkChildren = (node: Node, skipKeys?: ReadonlySet<string>) => {
      const keys = VISITOR_KEYS[node.type] ?? [];
      for (const key of keys) {
        if (skipKeys?.has(key)) continue;
        const child = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === "object" && typeof (item as { type?: unknown }).type === "string") {
              walk(item as Node);
            }
          }
        } else if (child && typeof child === "object" && typeof (child as { type?: unknown }).type === "string") {
          walk(child as Node);
        }
      }
    };

    const walk = (node: Node | null | undefined): void => {
      if (!node) return;
      if (node.type === "Program") {
        pushScope("function", node);
        prebindVarDecls(node, scopes[scopes.length - 1]!);
        prebindStatements(node.body);
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walkChildren(node);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        scopes.pop();
        return;
      }
      if (node.type === "BlockStatement") {
        pushScope("block", node);
        prebindStatements(node.body);
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walkChildren(node);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        scopes.pop();
        return;
      }
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression" ||
        node.type === "ObjectMethod" ||
        node.type === "ClassMethod"
      ) {
        if ((node.type === "ObjectMethod" || node.type === "ClassMethod") && node.computed) {
          walk(node.key);
        }
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        fnDepth += 1;
        const prevRegionId = regionId;
        regionId = ++nextRegionId;
        pushScope("function", node);
        const fnScope = scopes[scopes.length - 1]!;
        const fnFrame = { node, returnValue: null as T | null };
        functionStack.push(fnFrame);
        if (node.type === "FunctionExpression" && node.id?.name) {
          defineScopeBinding(scopes, node.id.name, hooks.safeNonNullish);
        }
        for (const param of node.params) {
          bindOrAssignPattern(param, null, { kind: "define", hoisted: false, paramKind: "param" });
        }
        if (node.body.type === "BlockStatement") {
          prebindVarDecls(node.body, fnScope);
        }
        if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement") {
          walk(node.body);
          fnFrame.returnValue = hooks.classifyExpr(node.body, scopes, resolveFnReturn, regionId);
        } else {
          walkChildren(node, new Set(["id", "params", "key"]));
        }
        functionStack.pop();
        scopes.pop();
        regionId = prevRegionId;
        fnDepth -= 1;
        if (fnFrame.returnValue && (hooks.isSensitive(fnFrame.returnValue) || hooks.isDefined(fnFrame.returnValue))) {
          fnReturnBindings.set(node, fnFrame.returnValue);
          if (
            node.type === "FunctionDeclaration" &&
            node.id?.name &&
            hooks.makeFnBinding &&
            hooks.isSensitive(fnFrame.returnValue)
          ) {
            const fnBinding = hooks.makeFnBinding(node.id.name, fnFrame.returnValue);
            const fnEntry = scopes[scopes.length - 1]?.bindings.get(node.id.name);
            if (fnEntry) {
              fnEntry.value = fnBinding;
            } else {
              defineScopeBinding(scopes, node.id.name, fnBinding);
            }
          }
        } else if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
          fnReturnBindings.set(node, null);
        }
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "ReturnStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walkChildren(node);
        const currentFn = functionStack[functionStack.length - 1];
        if (currentFn && node.argument) {
          const retClass = hooks.classifyExpr(node.argument, scopes, resolveFnReturn, regionId) ?? hooks.otherBinding;
          currentFn.returnValue = currentFn.returnValue
            ? hooks.mergeBindings(currentFn.returnValue, retClass)
            : retClass;
        }
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "IfStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.test);
        walkBranch(node.consequent);
        walkBranch(node.alternate);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "ConditionalExpression") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.test);
        walkBranch(node.consequent);
        walkBranch(node.alternate);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "LogicalExpression") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.left);
        walkBranch(node.right);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "SwitchCase") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.test);
        const prevRegionId = regionId;
        regionId = ++nextRegionId;
        try {
          for (const stmt of node.consequent) walk(stmt);
        } finally {
          regionId = prevRegionId;
        }
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "TryStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walkBranch(node.block);
        walkBranch(node.handler);
        walk(node.finalizer);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "CatchClause") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        pushScope("block", node);
        if (node.param) {
          bindOrAssignPattern(node.param, null, { kind: "define", hoisted: false });
        }
        walkChildren(node, new Set(["param"]));
        scopes.pop();
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "ForStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        pushScope("block", node);
        walk(node.init);
        walk(node.test);
        walkBranch(node.update);
        walkBranch(node.body);
        scopes.pop();
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        pushScope("block", node);
        if (node.left.type !== "VariableDeclaration") {
          markPatternReassigned(scopes, node.left);
        }
        walk(node.left);
        walk(node.right);
        walkBranch(node.body);
        scopes.pop();
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "WhileStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.test);
        walkBranch(node.body);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "DoWhileStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walkBranch(node.body);
        walk(node.test);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "SwitchStatement") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        walk(node.discriminant);
        pushScope("block", node);
        prebindStatements(node.cases.flatMap((c) => c.consequent));
        walkChildren(node, new Set(["discriminant"]));
        scopes.pop();
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "VariableDeclaration") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        const hoisted = node.kind === "var";
        const isConst = node.kind === "const";
        for (const decl of node.declarations) {
          if (!suppressHooks) hooks.onEnter?.(decl, scopes, resolveFnReturn);
          walk(decl.init);
          const initClass = hooks.classifyExpr(decl.init, scopes, resolveFnReturn, regionId);
          const constString = isConst && decl.id.type === "Identifier" ? evalStaticString(decl.init, scopes) : null;
          bindOrAssignPattern(decl.id, initClass, {
            kind: "define",
            hoisted,
            ...(constString !== null ? { constString } : {}),
          });
          if (!suppressHooks) hooks.onExit?.(decl, scopes);
        }
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "AssignmentExpression") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        if (node.operator === "=" || node.operator === "??=" || node.operator === "||=" || node.operator === "&&=") {
          if (node.operator === "=") {
            walk(node.right);
          } else {
            walkBranch(node.right);
          }
          const rhsClass = hooks.classifyExpr(node.right, scopes, resolveFnReturn, regionId);
          bindOrAssignPattern(node.left, rhsClass, { kind: "assign", operator: node.operator });
        } else {
          markPatternReassigned(scopes, node.left);
          walkChildren(node);
        }
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }
      if (node.type === "UpdateExpression") {
        if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
        markPatternReassigned(scopes, node.argument);
        walkChildren(node);
        if (!suppressHooks) hooks.onExit?.(node, scopes);
        return;
      }

      if (!suppressHooks) hooks.onEnter?.(node, scopes, resolveFnReturn);
      walkChildren(node);
      if (!suppressHooks) hooks.onExit?.(node, scopes);
    };

    walk(program);
  }

  const INK_MOCK_TARGETS = /^(?:ink|ink-testing-library)(?:\/|$)/;
  const MOCK_MODULES = new Set(["vitest", "@jest/globals"]);
  const MOCK_HOSTS = new Set(["vi", "vitest", "jest"]);
  const MOCK_MODULE_METHODS = new Set([
    "mock",
    "doMock",
    "setMock",
    "importMock",
    "createMockFromModule",
    "genMockFromModule",
  ]);
  const MOCK_DOUBLE_METHODS = new Set(["fn", "spyOn"]);
  const GLOBAL_HOSTS = new Set(["globalThis", "global", "window", "self"]);

  type MockBinding =
    | { kind: "namespace"; label: string }
    | { kind: "host"; label: string }
    | { kind: "method"; label: string; method: string }
    | ObjectShape<MockBinding>
    | { kind: "fn"; label: string; returns: MockBinding }
    | { kind: "other"; defined?: boolean; nonNullish?: boolean };

  function extractModuleSource<T = unknown>(
    node: Node | null | undefined,
    valid: (specifier: string) => boolean,
    scopes?: readonly LexicalScope<T>[],
  ): string | null {
    const inner = unwrapExpr(node);
    if (!inner) return null;
    if (inner.type === "AwaitExpression") {
      const awaited = unwrapExpr(inner.argument);
      if (awaited?.type === "ImportExpression") {
        const src = evalStaticString(awaited.source, scopes);
        return src !== null && valid(src) ? src : null;
      }
    }
    if (inner.type === "CallExpression" && inner.callee.type === "Identifier" && inner.callee.name === "require") {
      const src = evalStaticString(inner.arguments[0], scopes);
      return src !== null && valid(src) ? src : null;
    }
    return null;
  }

  function findInkMockViolations(entries: readonly { rel: string; text: string }[]): string[] {
    const violations: string[] = [];
    const otherBinding: MockBinding = { kind: "other" };
    const safeNonNullish: MockBinding = { kind: "other", defined: true, nonNullish: true };

    const renameMockBinding = (value: MockBinding, label: string): MockBinding => {
      if (value.kind === "other") return value;
      return { ...value, label };
    };

    const mockOps = createBindingOps<MockBinding>({
      otherBinding,
      safeNonNullish,
      makeOther: (defined, nonNullish) => ({ kind: "other", defined, nonNullish }),
      makeObject: (obj) => obj,
      makeFn: (label, returns) => ({ kind: "fn", label, returns }),
      asObject: (value) => (value.kind === "object" ? value : null),
      asFn: (value) => (value.kind === "fn" ? value : null),
      asOther: (value) => (value.kind === "other" ? value : null),
      isContainer: (value) => value.kind === "host" || value.kind === "namespace",
      resolveContainerProperty: (value, prop) => {
        if (value.kind === "namespace") {
          if (prop === "default") return { kind: "namespace", label: `${value.label}.default` };
          if (MOCK_HOSTS.has(prop)) return { kind: "host", label: `${value.label}.${prop}` };
          return null;
        }
        if (value.kind === "host") {
          if (MOCK_MODULE_METHODS.has(prop)) {
            return { kind: "method", label: `${value.label}.${prop}`, method: prop };
          }
          return null;
        }
        return null;
      },
      renameBinding: renameMockBinding,
    });

    for (const { rel, text } of entries) {
      const ast = parseFileAst(text, rel);

      const classifyExpr = (
        node: Node | null | undefined,
        scopes: readonly LexicalScope<MockBinding>[],
        resolveFnReturn: (fnNode: Node) => MockBinding | null,
        regionId: number = UNKNOWN_REGION_ID,
      ): MockBinding | null => {
        const inner = unwrapExpr(node);
        if (!inner) return null;
        const dynamicMod = extractModuleSource(inner, (s) => MOCK_MODULES.has(s), scopes);
        if (dynamicMod !== null) {
          const label =
            inner.type === "AwaitExpression"
              ? `import(${JSON.stringify(dynamicMod)})`
              : `require(${JSON.stringify(dynamicMod)})`;
          return { kind: "namespace", label };
        }
        if (inner.type === "AwaitExpression") {
          const awaited = unwrapExpr(inner.argument);
          if (awaited && (awaited.type === "CallExpression" || awaited.type === "OptionalCallExpression")) {
            return classifyExpr(awaited, scopes, resolveFnReturn, regionId);
          }
          return null;
        }
        if (inner.type === "Identifier") {
          const bound = lookupScopeBinding(scopes, inner.name);
          if (bound) return bound;
          if (MOCK_HOSTS.has(inner.name)) return { kind: "host", label: inner.name };
          return null;
        }
        if (inner.type === "MemberExpression" || inner.type === "OptionalMemberExpression") {
          const prop = memberPropName(inner.property, inner.computed, scopes);
          if (!prop) return null;
          const obj = unwrapExpr(inner.object);
          const objClass = classifyExpr(obj, scopes, resolveFnReturn, regionId);
          if (objClass) return mockOps.resolveProperty(objClass, prop);
          if (
            obj?.type === "Identifier" &&
            GLOBAL_HOSTS.has(obj.name) &&
            lookupScopeBinding(scopes, obj.name) === undefined &&
            MOCK_HOSTS.has(prop)
          ) {
            return { kind: "host", label: `${obj.name}.${prop}` };
          }
          return null;
        }
        if (inner.type === "CallExpression" || inner.type === "OptionalCallExpression") {
          const callee = unwrapExpr(inner.callee);
          if (callee && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")) {
            const prop = memberPropName(callee.property, callee.computed, scopes);
            if (prop === "hoisted" && classifyExpr(callee.object, scopes, resolveFnReturn, regionId)?.kind === "host") {
              const callback = unwrapExpr(inner.arguments[0]);
              if (!callback) return null;
              const recorded = resolveFnReturn(callback);
              if (recorded) return recorded;
              const cbClass = classifyExpr(callback, scopes, resolveFnReturn, regionId);
              if (cbClass?.kind === "fn") return cbClass.returns;
              if (callback.type === "Identifier") {
                const fnDecl = lookupScopeFnDecl(scopes, callback.name);
                if (fnDecl) return resolveFnReturn(fnDecl);
              }
              return null;
            }
            if (
              prop &&
              MOCK_DOUBLE_METHODS.has(prop) &&
              classifyExpr(callee.object, scopes, resolveFnReturn, regionId)?.kind === "host"
            ) {
              return safeNonNullish;
            }
          }
          return null;
        }
        if (inner.type === "ArrowFunctionExpression" || inner.type === "FunctionExpression") {
          const recorded = resolveFnReturn(inner);
          return recorded && mockOps.isSensitive(recorded)
            ? { kind: "fn", label: "fn", returns: recorded }
            : safeNonNullish;
        }
        const composite = mockOps.classifyCompositeExpr(
          inner,
          (n) => classifyExpr(n, scopes, resolveFnReturn, regionId),
          regionId,
          scopes,
        );
        if (composite !== undefined) return composite;
        const safeVal = classifySafeLiteralOrFn(inner);
        if (safeVal) return { kind: "other", ...safeVal };
        return null;
      };

      walkScopedAst<MockBinding>(ast.program, {
        otherBinding,
        safeNonNullish,
        isSensitive: mockOps.isSensitive,
        hasMutatedCell: mockOps.hasMutatedCell,
        isDefined: mockOps.isDefined,
        isNonNullish: mockOps.isNonNullish,
        mergeBindings: mockOps.mergeBindings,
        classifyExpr,
        resolveProperty: mockOps.resolveProperty,
        writeProperty: mockOps.writeProperty,
        resolveObjectRest: mockOps.resolveObjectRest,
        resolveArrayRest: mockOps.resolveArrayRest,
        renameBinding: renameMockBinding,
        makeFnBinding: (name, returns) => ({ kind: "fn", label: name, returns }),
        bindImport(stmt, scopes) {
          const isMockModule = MOCK_MODULES.has(stmt.source.value);
          for (const spec of stmt.specifiers) {
            if (!isMockModule) {
              defineScopeBinding(scopes, spec.local.name, otherBinding);
              continue;
            }
            if (spec.type === "ImportSpecifier") {
              const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
              defineScopeBinding(
                scopes,
                spec.local.name,
                imported === "default"
                  ? { kind: "namespace", label: spec.local.name }
                  : MOCK_HOSTS.has(imported)
                    ? { kind: "host", label: spec.local.name }
                    : otherBinding,
              );
            } else {
              defineScopeBinding(scopes, spec.local.name, { kind: "namespace", label: spec.local.name });
            }
          }
        },
        onEnter(node, scopes, resolveFnReturn) {
          if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
          const calleeClass = classifyExpr(node.callee, scopes, resolveFnReturn);
          if (calleeClass?.kind !== "method") return;
          const firstArg = unwrapExpr(node.arguments[0]);
          if (!firstArg) return;
          const specifier =
            firstArg.type === "ImportExpression"
              ? evalStaticString(firstArg.source, scopes)
              : evalStaticString(firstArg, scopes);
          if (specifier !== null && INK_MOCK_TARGETS.test(specifier)) {
            violations.push(`${rel} -> ${calleeClass.label}(${JSON.stringify(specifier)})`);
          }
        },
      });
    }
    return violations;
  }

  const SPAWNED_FIXTURE_FILES = new Set([
    "helpers/fake-agy-bin.mjs",
    "helpers/import-trace.mjs",
    "helpers/react-rollback.mjs",
  ]);
  const ALLOWED_TIMER_HELPERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ["helpers/ui.ts", new Set(["pressEsc", "waitForFrame", "renderTty"])],
    ["helpers/env.ts", new Set(["armProcessKillDeadline"])],
  ]);
  const TIMER_CALL_NAMES = new Set(["setTimeout", "setInterval"]);
  const TIMER_CORE_MODULE_RE = /^(?:node:)?timers$/;
  const TIMER_PROMISES_MODULE_RE = /^(?:node:)?timers\/promises$/;
  const TIMER_MODULE_RE = /^(?:node:)?timers(?:\/promises)?$/;
  const SPY_IMPL_METHODS = new Set(["mockImplementation", "mockImplementationOnce"]);
  const SAFE_REST_ARRAY_METHODS = new Set([
    "at",
    "concat",
    "entries",
    "flat",
    "includes",
    "indexOf",
    "join",
    "keys",
    "lastIndexOf",
    "slice",
    "toLocaleString",
    "toReversed",
    "toSorted",
    "toSpliced",
    "toString",
    "values",
    "with",
  ]);

  type TimerBinding =
    | { kind: "globalHost"; label: string }
    | { kind: "timersMod"; label: string }
    | { kind: "timersPromisesMod"; label: string }
    | { kind: "scheduler"; label: string }
    | { kind: "timer"; label: string; timerName: string; source: "global" | "savedGlobal" | "module" }
    | { kind: "mockNs"; label: string }
    | { kind: "mockHost"; label: string }
    | ObjectShape<TimerBinding>
    | { kind: "fn"; label: string; returns: TimerBinding }
    | { kind: "other"; defined?: boolean; nonNullish?: boolean };

  type ForwardingSpyInfo = {
    timerName: string;
  };

  function isFunctionLikeNode(node: Node): boolean {
    return (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" ||
      node.type === "ClassMethod"
    );
  }

  function extractTimerSpyCallback(
    node: Node,
    scopes: readonly LexicalScope<TimerBinding>[],
    classifyTimerExpr: (
      node: Node | null | undefined,
      scopes: readonly LexicalScope<TimerBinding>[],
    ) => TimerBinding | null,
  ): { callback: Node; info: ForwardingSpyInfo } | null {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return null;
    const callee = unwrapExpr(node.callee);
    if (!callee || (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression")) return null;
    const method = memberPropName(callee.property, callee.computed, scopes);
    if (!method || !SPY_IMPL_METHODS.has(method)) return null;
    const spyCall = unwrapExpr(callee.object);
    if (!spyCall || (spyCall.type !== "CallExpression" && spyCall.type !== "OptionalCallExpression")) return null;
    const spyCallee = unwrapExpr(spyCall.callee);
    if (!spyCallee || (spyCallee.type !== "MemberExpression" && spyCallee.type !== "OptionalMemberExpression")) {
      return null;
    }
    if (memberPropName(spyCallee.property, spyCallee.computed, scopes) !== "spyOn") return null;
    if (classifyTimerExpr(spyCallee.object, scopes)?.kind !== "mockHost") return null;
    if (classifyTimerExpr(spyCall.arguments[0], scopes)?.kind !== "globalHost") return null;
    const propName = evalStaticString(spyCall.arguments[1], scopes);
    if (propName === null || !TIMER_CALL_NAMES.has(propName)) return null;
    const callback = unwrapExpr(node.arguments[0]);
    if (!callback || (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression")) {
      return null;
    }
    return { callback, info: { timerName: propName } };
  }

  function markRestParamMutated(node: Node | null | undefined, scopes: readonly LexicalScope<TimerBinding>[]): void {
    const inner = unwrapExpr(node);
    if (!inner || inner.type !== "Identifier") return;
    const entry = lookupScopeEntry(scopes, inner.name);
    if (entry?.isRestParam) entry.restMutated = true;
  }

  function markRestParamTargetMutated(
    target: Node | null | undefined,
    scopes: readonly LexicalScope<TimerBinding>[],
  ): void {
    const inner = unwrapExpr(target);
    if (!inner) return;
    if (inner.type === "MemberExpression" || inner.type === "OptionalMemberExpression") {
      let root: Node | undefined = unwrapExpr(inner.object);
      while (root && (root.type === "MemberExpression" || root.type === "OptionalMemberExpression")) {
        root = unwrapExpr(root.object);
      }
      markRestParamMutated(root, scopes);
      return;
    }
    if (inner.type === "AssignmentPattern") {
      markRestParamTargetMutated(inner.left, scopes);
      return;
    }
    if (inner.type === "RestElement") {
      markRestParamTargetMutated(inner.argument, scopes);
      return;
    }
    if (inner.type === "ObjectPattern") {
      for (const prop of inner.properties) {
        markRestParamTargetMutated(prop.type === "RestElement" ? prop.argument : prop.value, scopes);
      }
      return;
    }
    if (inner.type === "ArrayPattern") {
      for (const elem of inner.elements) {
        markRestParamTargetMutated(elem, scopes);
      }
    }
  }

  function createForwardingSpyExemption(
    node: Extract<Node, { type: "CallExpression" | "OptionalCallExpression" }>,
    calleeClass: Extract<TimerBinding, { kind: "timer" }>,
    currentFn: Node | undefined,
    scopes: readonly LexicalScope<TimerBinding>[],
    spyCallbacks: WeakMap<Node, ForwardingSpyInfo>,
  ): (() => boolean) | null {
    if (!currentFn) return null;
    if (currentFn.type !== "ArrowFunctionExpression" && currentFn.type !== "FunctionExpression") return null;
    const spyInfo = spyCallbacks.get(currentFn);
    if (!spyInfo) return null;
    const callee = unwrapExpr(node.callee);
    if (!callee || callee.type !== "Identifier") return null;
    if (calleeClass.source !== "savedGlobal" || calleeClass.timerName !== spyInfo.timerName) return null;
    const currentFnScope = scopes.findLast((scope) => scope.kind === "function");
    if (!currentFnScope || currentFnScope.ownerNode !== currentFn) return null;
    const calleeEntry = lookupScopeEntry(scopes, callee.name);
    if (!calleeEntry || calleeEntry.fnDepth >= currentFnScope.fnDepth) return null;
    const params = currentFn.params;
    if (params.length === 0 || node.arguments.length !== params.length) return null;
    const argEntries: ScopeEntry<TimerBinding>[] = [];
    const restArgEntries: ScopeEntry<TimerBinding>[] = [];
    for (let i = 0; i < params.length; i += 1) {
      const param = params[i]!;
      const arg = node.arguments[i]!;
      if (param.type === "RestElement") {
        if (param.argument.type !== "Identifier" || arg.type !== "SpreadElement") return null;
        const spreadArg = unwrapExpr(arg.argument);
        if (!spreadArg || spreadArg.type !== "Identifier" || spreadArg.name !== param.argument.name) return null;
        const entry = lookupScopeEntry(scopes, spreadArg.name);
        if (!entry || entry.ownerNode !== currentFn || !entry.isRestParam) return null;
        argEntries.push(entry);
        restArgEntries.push(entry);
      } else if (param.type === "Identifier") {
        if (arg.type === "SpreadElement") return null;
        const plainArg = unwrapExpr(arg);
        if (!plainArg || plainArg.type !== "Identifier" || plainArg.name !== param.name) return null;
        const entry = lookupScopeEntry(scopes, plainArg.name);
        if (!entry || entry.ownerNode !== currentFn || !entry.isParam || entry.isRestParam) return null;
        argEntries.push(entry);
      } else {
        return null;
      }
    }
    return () =>
      !calleeEntry.reassigned &&
      argEntries.every((entry) => !entry.reassigned) &&
      restArgEntries.every((entry) => !entry.restMutated);
  }

  function findDirectSleepViolations(entries: readonly { rel: string; text: string }[]): string[] {
    const violations: string[] = [];
    const otherBinding: TimerBinding = { kind: "other" };
    const safeNonNullish: TimerBinding = { kind: "other", defined: true, nonNullish: true };

    const renameTimerBinding = (value: TimerBinding, label: string): TimerBinding => {
      if (value.kind === "other") return value;
      if (value.kind === "timer") {
        return {
          ...value,
          label,
          source: value.source === "global" ? "savedGlobal" : value.source,
        };
      }
      return { ...value, label };
    };

    const timerOps = createBindingOps<TimerBinding>({
      otherBinding,
      safeNonNullish,
      makeOther: (defined, nonNullish) => ({ kind: "other", defined, nonNullish }),
      makeObject: (obj) => obj,
      makeFn: (label, returns) => ({ kind: "fn", label, returns }),
      asObject: (value) => (value.kind === "object" ? value : null),
      asFn: (value) => (value.kind === "fn" ? value : null),
      asOther: (value) => (value.kind === "other" ? value : null),
      isContainer: (value) =>
        value.kind === "globalHost" ||
        value.kind === "timersMod" ||
        value.kind === "timersPromisesMod" ||
        value.kind === "scheduler" ||
        value.kind === "mockNs" ||
        value.kind === "mockHost",
      resolveContainerProperty: (value, prop) => {
        if (value.kind === "globalHost") {
          if (TIMER_CALL_NAMES.has(prop)) {
            return { kind: "timer", label: `${value.label}.${prop}`, timerName: prop, source: "global" };
          }
          if (GLOBAL_HOSTS.has(prop)) return { kind: "globalHost", label: `${value.label}.${prop}` };
          return null;
        }
        if (value.kind === "timersMod") {
          if (prop === "default") return { kind: "timersMod", label: `${value.label}.default` };
          if (prop === "promises") return { kind: "timersPromisesMod", label: `${value.label}.promises` };
          if (TIMER_CALL_NAMES.has(prop)) {
            return { kind: "timer", label: `${value.label}.${prop}`, timerName: prop, source: "module" };
          }
          return null;
        }
        if (value.kind === "timersPromisesMod") {
          if (prop === "default") return { kind: "timersPromisesMod", label: `${value.label}.default` };
          if (prop === "scheduler") return { kind: "scheduler", label: `${value.label}.scheduler` };
          if (TIMER_CALL_NAMES.has(prop)) {
            return { kind: "timer", label: `${value.label}.${prop}`, timerName: prop, source: "module" };
          }
          return null;
        }
        if (value.kind === "scheduler") {
          if (prop === "wait") {
            return { kind: "timer", label: `${value.label}.wait`, timerName: "wait", source: "module" };
          }
          return null;
        }
        if (value.kind === "mockNs") {
          if (prop === "default") return { kind: "mockNs", label: `${value.label}.default` };
          if (MOCK_HOSTS.has(prop)) return { kind: "mockHost", label: `${value.label}.${prop}` };
          return null;
        }
        return null;
      },
      renameBinding: renameTimerBinding,
    });

    for (const { rel, text } of entries) {
      if (SPAWNED_FIXTURE_FILES.has(rel)) continue;
      const allowedFns = ALLOWED_TIMER_HELPERS.get(rel);
      const ast = parseFileAst(text, rel);
      const enclosingFunctions: string[] = [];
      const pushedFnNodes = new WeakSet<Node>();
      const fnNodeStack: Node[] = [];
      const spyCallbacks = new WeakMap<Node, ForwardingSpyInfo>();
      const pendingViolations: Array<{ message: string; isExempt?: () => boolean }> = [];

      const classifyTimerExpr = (
        node: Node | null | undefined,
        scopes: readonly LexicalScope<TimerBinding>[],
        resolveFnReturn: (fnNode: Node) => TimerBinding | null,
        regionId: number = UNKNOWN_REGION_ID,
      ): TimerBinding | null => {
        const inner = unwrapExpr(node);
        if (!inner) return null;
        const dynamicMod = extractModuleSource(inner, (s) => TIMER_MODULE_RE.test(s), scopes);
        if (dynamicMod !== null) {
          return {
            kind: TIMER_PROMISES_MODULE_RE.test(dynamicMod) ? "timersPromisesMod" : "timersMod",
            label: inner.type === "AwaitExpression" ? "import(timers)" : "require(timers)",
          };
        }
        const dynamicMockMod = extractModuleSource(inner, (s) => MOCK_MODULES.has(s), scopes);
        if (dynamicMockMod !== null) {
          return { kind: "mockNs", label: dynamicMockMod };
        }
        if (inner.type === "AwaitExpression") {
          const awaited = unwrapExpr(inner.argument);
          if (awaited && (awaited.type === "CallExpression" || awaited.type === "OptionalCallExpression")) {
            return classifyTimerExpr(awaited, scopes, resolveFnReturn, regionId);
          }
          return null;
        }
        if (inner.type === "Identifier") {
          const bound = lookupScopeBinding(scopes, inner.name);
          if (bound) return bound;
          if (TIMER_CALL_NAMES.has(inner.name)) {
            return { kind: "timer", label: inner.name, timerName: inner.name, source: "global" };
          }
          if (GLOBAL_HOSTS.has(inner.name)) return { kind: "globalHost", label: inner.name };
          if (MOCK_HOSTS.has(inner.name)) return { kind: "mockHost", label: inner.name };
          return null;
        }
        if (inner.type === "MemberExpression" || inner.type === "OptionalMemberExpression") {
          const prop = memberPropName(inner.property, inner.computed, scopes);
          if (!prop) return null;
          const objClass = classifyTimerExpr(inner.object, scopes, resolveFnReturn, regionId);
          return objClass ? timerOps.resolveProperty(objClass, prop) : null;
        }
        if (inner.type === "CallExpression" || inner.type === "OptionalCallExpression") {
          const callee = unwrapExpr(inner.callee);
          if (callee && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")) {
            const prop = memberPropName(callee.property, callee.computed, scopes);
            if (
              prop === "hoisted" &&
              classifyTimerExpr(callee.object, scopes, resolveFnReturn, regionId)?.kind === "mockHost"
            ) {
              const callback = unwrapExpr(inner.arguments[0]);
              if (!callback) return null;
              const recorded = resolveFnReturn(callback);
              if (recorded) return recorded;
              const cbClass = classifyTimerExpr(callback, scopes, resolveFnReturn, regionId);
              if (cbClass?.kind === "fn") return cbClass.returns;
              if (callback.type === "Identifier") {
                const fnDecl = lookupScopeFnDecl(scopes, callback.name);
                if (fnDecl) return resolveFnReturn(fnDecl);
              }
              return null;
            }
            if (
              prop &&
              MOCK_DOUBLE_METHODS.has(prop) &&
              classifyTimerExpr(callee.object, scopes, resolveFnReturn, regionId)?.kind === "mockHost"
            ) {
              return safeNonNullish;
            }
          }
          return null;
        }
        if (inner.type === "ArrowFunctionExpression" || inner.type === "FunctionExpression") {
          const recorded = resolveFnReturn(inner);
          return recorded && timerOps.isSensitive(recorded)
            ? { kind: "fn", label: "fn", returns: recorded }
            : safeNonNullish;
        }
        const composite = timerOps.classifyCompositeExpr(
          inner,
          (n) => classifyTimerExpr(n, scopes, resolveFnReturn, regionId),
          regionId,
          scopes,
        );
        if (composite !== undefined) return composite;
        const safeVal = classifySafeLiteralOrFn(inner);
        if (safeVal) return { kind: "other", ...safeVal };
        return null;
      };

      walkScopedAst<TimerBinding>(ast.program, {
        otherBinding,
        safeNonNullish,
        isSensitive: timerOps.isSensitive,
        hasMutatedCell: timerOps.hasMutatedCell,
        isDefined: timerOps.isDefined,
        isNonNullish: timerOps.isNonNullish,
        mergeBindings: timerOps.mergeBindings,
        classifyExpr: classifyTimerExpr,
        resolveProperty: timerOps.resolveProperty,
        writeProperty: timerOps.writeProperty,
        resolveObjectRest: timerOps.resolveObjectRest,
        resolveArrayRest: timerOps.resolveArrayRest,
        renameBinding: renameTimerBinding,
        makeFnBinding: (name, returns) => ({ kind: "fn", label: name, returns }),
        bindImport(stmt, scopes) {
          const isTimersCore = TIMER_CORE_MODULE_RE.test(stmt.source.value);
          const isTimersPromises = TIMER_PROMISES_MODULE_RE.test(stmt.source.value);
          const isMockModule = MOCK_MODULES.has(stmt.source.value);
          for (const spec of stmt.specifiers) {
            if (!isTimersCore && !isTimersPromises && !isMockModule) {
              defineScopeBinding(scopes, spec.local.name, otherBinding);
              continue;
            }
            if (isMockModule) {
              if (spec.type === "ImportSpecifier") {
                const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
                defineScopeBinding(
                  scopes,
                  spec.local.name,
                  imported === "default"
                    ? { kind: "mockNs", label: spec.local.name }
                    : MOCK_HOSTS.has(imported)
                      ? { kind: "mockHost", label: spec.local.name }
                      : otherBinding,
                );
              } else {
                defineScopeBinding(scopes, spec.local.name, { kind: "mockNs", label: spec.local.name });
              }
              continue;
            }
            if (spec.type === "ImportSpecifier") {
              const imported = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
              if (imported === "default") {
                defineScopeBinding(scopes, spec.local.name, {
                  kind: isTimersPromises ? "timersPromisesMod" : "timersMod",
                  label: spec.local.name,
                });
              } else if (isTimersCore && imported === "promises") {
                defineScopeBinding(scopes, spec.local.name, { kind: "timersPromisesMod", label: spec.local.name });
              } else if (isTimersPromises && imported === "scheduler") {
                defineScopeBinding(scopes, spec.local.name, { kind: "scheduler", label: spec.local.name });
              } else if (TIMER_CALL_NAMES.has(imported)) {
                defineScopeBinding(scopes, spec.local.name, {
                  kind: "timer",
                  label: spec.local.name,
                  timerName: imported,
                  source: "module",
                });
              } else {
                defineScopeBinding(scopes, spec.local.name, otherBinding);
              }
            } else {
              defineScopeBinding(scopes, spec.local.name, {
                kind: isTimersPromises ? "timersPromisesMod" : "timersMod",
                label: spec.local.name,
              });
            }
          }
        },
        onEnter(node, scopes, resolveFnReturn) {
          if (isFunctionLikeNode(node)) {
            fnNodeStack.push(node);
          }
          if (node.type === "FunctionDeclaration" && node.id?.name) {
            enclosingFunctions.push(node.id.name);
            pushedFnNodes.add(node);
          } else if (
            node.type === "VariableDeclarator" &&
            node.id.type === "Identifier" &&
            node.init &&
            (node.init.type === "ArrowFunctionExpression" || node.init.type === "FunctionExpression")
          ) {
            enclosingFunctions.push(node.id.name);
            pushedFnNodes.add(node);
          } else if (node.type === "ObjectMethod" || node.type === "ClassMethod") {
            const name = memberPropName(node.key, node.computed, scopes);
            if (name) {
              enclosingFunctions.push(name);
              pushedFnNodes.add(node);
            }
          }

          if (fnNodeStack.some((fn) => spyCallbacks.has(fn))) {
            if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
              markRestParamMutated(node.init, scopes);
            } else if (node.type === "AssignmentExpression") {
              markRestParamTargetMutated(node.left, scopes);
              if (
                node.left.type === "Identifier" ||
                node.left.type === "MemberExpression" ||
                node.left.type === "OptionalMemberExpression"
              ) {
                markRestParamMutated(node.right, scopes);
              }
            } else if (node.type === "UpdateExpression") {
              markRestParamTargetMutated(node.argument, scopes);
            } else if (node.type === "UnaryExpression" && node.operator === "delete") {
              markRestParamTargetMutated(node.argument, scopes);
            } else if (
              (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
              node.left.type !== "VariableDeclaration"
            ) {
              markRestParamTargetMutated(node.left, scopes);
            } else if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
              const callee = unwrapExpr(node.callee);
              if (callee && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")) {
                const obj = unwrapExpr(callee.object);
                if (obj?.type === "Identifier") {
                  const entry = lookupScopeEntry(scopes, obj.name);
                  if (entry?.isRestParam) {
                    const methodName = memberPropName(callee.property, callee.computed, scopes);
                    if (methodName === null || !SAFE_REST_ARRAY_METHODS.has(methodName)) {
                      entry.restMutated = true;
                    }
                  }
                }
              }
              for (const arg of node.arguments) {
                if (arg.type !== "SpreadElement") markRestParamMutated(arg, scopes);
              }
            } else if (node.type === "NewExpression") {
              for (const arg of node.arguments) {
                if (arg.type !== "SpreadElement") markRestParamMutated(arg, scopes);
              }
            } else if (node.type === "ObjectProperty") {
              markRestParamMutated(node.value, scopes);
            } else if (node.type === "ArrayExpression") {
              for (const elem of node.elements) {
                if (elem && elem.type !== "SpreadElement") markRestParamMutated(elem, scopes);
              }
            } else if (node.type === "ReturnStatement") {
              markRestParamMutated(node.argument, scopes);
            }
          }

          const spyEntry = extractTimerSpyCallback(node, scopes, (expr, s) =>
            classifyTimerExpr(expr, s, resolveFnReturn),
          );
          if (spyEntry) {
            spyCallbacks.set(spyEntry.callback, spyEntry.info);
          }

          if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
            const calleeClass = classifyTimerExpr(node.callee, scopes, resolveFnReturn);
            if (calleeClass?.kind === "timer") {
              const inAllowedHelper = allowedFns !== undefined && enclosingFunctions.some((fn) => allowedFns.has(fn));
              if (!inAllowedHelper) {
                const exemption = createForwardingSpyExemption(
                  node,
                  calleeClass,
                  fnNodeStack[fnNodeStack.length - 1],
                  scopes,
                  spyCallbacks,
                );
                pendingViolations.push({
                  message: `${rel} -> direct ${calleeClass.label}`,
                  ...(exemption ? { isExempt: exemption } : {}),
                });
              }
            }
          }
        },
        onExit(node) {
          if (isFunctionLikeNode(node)) {
            fnNodeStack.pop();
          }
          if (pushedFnNodes.has(node)) {
            enclosingFunctions.pop();
          }
        },
      });
      for (const item of pendingViolations) {
        if (!item.isExempt?.()) {
          violations.push(item.message);
        }
      }
    }
    return violations;
  }

  const BIOME_SUPPRESSION_RE = /\bbiome-ignore(?:-(?:all|start|end))?\b([^\n]*)/;
  const PLACEHOLDER_PREFIX_RE = /^(?:todo|fixme|hack|xxx|wip|tbd)\b/i;
  const GENERIC_SUPPRESSION_WORDS = new Set([
    "a",
    "allowed",
    "an",
    "because",
    "biome",
    "disable",
    "disabled",
    "error",
    "fine",
    "fix",
    "fixed",
    "fixme",
    "for",
    "hack",
    "here",
    "ignore",
    "ignored",
    "intentional",
    "intentionally",
    "it",
    "just",
    "later",
    "lint",
    "linter",
    "necessary",
    "needed",
    "now",
    "ok",
    "okay",
    "please",
    "pls",
    "reason",
    "rule",
    "safe",
    "skip",
    "soon",
    "suppress",
    "suppressed",
    "suppression",
    "tbd",
    "temp",
    "temporary",
    "the",
    "this",
    "to",
    "todo",
    "warning",
    "why",
    "wip",
    "workaround",
    "xxx",
  ]);

  function isSpecificSuppressionReason(reason: string): boolean {
    if (reason.length < 10) return false;
    if (PLACEHOLDER_PREFIX_RE.test(reason)) return false;
    const words = reason.toLowerCase().match(/[a-z]+/g) ?? [];
    if (words.length < 2) return false;
    const meaningfulWords = words.filter((word) => !GENERIC_SUPPRESSION_WORDS.has(word));
    return meaningfulWords.length >= 2;
  }

  function findUnjustifiedSuppressions(entries: readonly { rel: string; text: string }[]): string[] {
    const violations: string[] = [];
    for (const { rel, text } of entries) {
      const ast = parseFileAst(text, rel);
      for (const comment of ast.comments ?? []) {
        const match = BIOME_SUPPRESSION_RE.exec(comment.value);
        if (!match) continue;
        const tail = match[1] ?? "";
        const colon = tail.indexOf(":");
        const reason = colon === -1 ? "" : tail.slice(colon + 1).trim();
        if (!isSpecificSuppressionReason(reason)) {
          violations.push(`${rel} -> unjustified biome-ignore (${reason || "missing reason"})`);
        }
      }
    }
    return violations;
  }

  it("rejects Ink mocks across tests/", () => {
    expect(testFiles.length).toBeGreaterThan(20);
    expect(findInkMockViolations(testFiles)).toEqual([]);
  });

  function isTestRegistrationCall(node: Node): boolean {
    if (node.type !== "CallExpression") return false;
    let callee: Node | undefined = unwrapExpr(node.callee);
    while (callee) {
      if (callee.type === "CallExpression" || callee.type === "OptionalCallExpression") {
        callee = unwrapExpr(callee.callee);
      } else if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
        callee = unwrapExpr(callee.object);
      } else {
        break;
      }
    }
    return callee?.type === "Identifier" && (callee.name === "it" || callee.name === "test");
  }

  function conditionMentionsPlatform(node: Node): boolean {
    let found = false;
    traverseFast(node, (inner) => {
      if (found) return;
      if (inner.type === "Identifier" && inner.name === "isPosix") {
        found = true;
      } else if (
        (inner.type === "MemberExpression" || inner.type === "OptionalMemberExpression") &&
        inner.object.type === "Identifier" &&
        inner.object.name === "process"
      ) {
        const prop =
          !inner.computed && inner.property.type === "Identifier"
            ? inner.property.name
            : inner.computed && inner.property.type === "StringLiteral"
              ? inner.property.value
              : null;
        if (prop === "platform") {
          found = true;
        }
      }
    });
    return found;
  }

  function findInlinePlatformBranchesInTests(entries: ReadonlyArray<{ rel: string; text: string }>): string[] {
    const violations: string[] = [];
    for (const { rel, text } of entries) {
      const ast = parseFileAst(text, rel);
      traverseFast(ast, (node) => {
        if (!isTestRegistrationCall(node) || node.type !== "CallExpression") return;
        for (const arg of node.arguments) {
          if (arg.type !== "ArrowFunctionExpression" && arg.type !== "FunctionExpression") continue;
          traverseFast(arg.body, (inner) => {
            if (inner.type === "IfStatement" && conditionMentionsPlatform(inner.test)) {
              const line = inner.loc?.start.line ?? 0;
              violations.push(`${rel}:${line} -> inline platform if inside test body`);
            }
          });
        }
      });
    }
    return violations;
  }

  it("bans inline if (isPosix / process.platform) inside it/test bodies across tests/", () => {
    expect(findInlinePlatformBranchesInTests(testFiles)).toEqual([]);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects if (isPosix), if (!isPosix), and if (process.platform ...) inside it/test and it.each bodies",
      entries: [
        {
          rel: "bad-platform.test.ts",
          text: [
            'it("a", () => { if (isPosix) { expect(1).toBe(1); } });',
            'test("b", () => { if (!isPosix) { expect(1).toBe(1); } });',
            'it.each([1])("c %s", () => { if (process.platform === "win32") { expect(1).toBe(1); } });',
            'it("d", () => { if (process["platform"] !== "win32") { expect(1).toBe(1); } });',
            'it.runIf(hasCommand("git")).each([1])("e %s", () => { if (isPosix) { expect(1).toBe(1); } });',
          ].join("\n"),
        },
      ],
      expected: [
        "bad-platform.test.ts:1 -> inline platform if inside test body",
        "bad-platform.test.ts:2 -> inline platform if inside test body",
        "bad-platform.test.ts:3 -> inline platform if inside test body",
        "bad-platform.test.ts:4 -> inline platform if inside test body",
        "bad-platform.test.ts:5 -> inline platform if inside test body",
      ],
    },
    {
      name: "allows it.runIf(isPosix), describe.runIf(isPosix), and describe-level fixture helpers",
      entries: [
        {
          rel: "good-platform.test.ts",
          text: [
            'function makeBin() { if (process.platform === "win32") return "a.cmd"; return "a"; }',
            'describe.runIf(isPosix)("posix suite", () => {',
            '  it.runIf(isPosix)("checks mode", () => { expect(makeBin()).toBeTruthy(); });',
            "});",
          ].join("\n"),
        },
      ],
      expected: [],
    },
  ])("inline platform branch policy: $name", ({ entries, expected }) => {
    expect(findInlinePlatformBranchesInTests(entries)).toEqual(expected);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects vi.mock, vi.doMock, dynamic import(), computed keys, concatenation, and ink-testing-library mocks",
      entries: [
        {
          rel: "ui/bad-ink.test.tsx",
          text: [
            'vi.mock("ink", () => ({}));',
            'vi.doMock("ink/build/index.js", () => ({}));',
            'vi.mock(import("ink"), { spy: true });',
            'vi["mock"]("i" + "nk");',
            "vi.mock(`ink-testing-library`);",
            'vi.mock("ink" as const);',
            'vi.importMock("ink");',
            'jest.setMock("ink", {});',
          ].join("\n"),
        },
      ],
      expected: [
        'ui/bad-ink.test.tsx -> vi.mock("ink")',
        'ui/bad-ink.test.tsx -> vi.doMock("ink/build/index.js")',
        'ui/bad-ink.test.tsx -> vi.mock("ink")',
        'ui/bad-ink.test.tsx -> vi.mock("ink")',
        'ui/bad-ink.test.tsx -> vi.mock("ink-testing-library")',
        'ui/bad-ink.test.tsx -> vi.mock("ink")',
        'ui/bad-ink.test.tsx -> vi.importMock("ink")',
        'ui/bad-ink.test.tsx -> jest.setMock("ink")',
      ],
    },
    {
      name: "rejects Ink mocks through import aliases, namespace imports, dynamic imports, and destructured bindings",
      entries: [
        {
          rel: "ui/alias-ink.test.tsx",
          text: [
            'import { vi as v, vitest as vtAlias, default as vtDefNamed } from "vitest";',
            'import * as vtNs from "vitest";',
            'import { jest as j } from "@jest/globals";',
            'v.mock("ink", () => ({ sentinel: 19 }));',
            'vtAlias.doMock("ink/build/index.js", () => ({}));',
            'vtDefNamed.vi.mock("ink", () => ({}));',
            'vtNs.vi.mock("ink", () => ({}));',
            'j.setMock("ink", {});',
            "export async function run() {",
            '  const { vi: dynVi } = await import("vitest");',
            '  dynVi.mock("ink", () => ({}));',
            '  (await import("vitest")).vi.doMock("ink-testing-library");',
            "  const mockFn = v.mock;",
            '  mockFn("ink");',
            "  const { doMock: dm } = dynVi;",
            '  dm("ink");',
            "  const { vi: { mock: deepMock } } = await import('vitest');",
            '  deepMock("ink");',
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/alias-ink.test.tsx -> v.mock("ink")',
        'ui/alias-ink.test.tsx -> vtAlias.doMock("ink/build/index.js")',
        'ui/alias-ink.test.tsx -> vtDefNamed.vi.mock("ink")',
        'ui/alias-ink.test.tsx -> vtNs.vi.mock("ink")',
        'ui/alias-ink.test.tsx -> j.setMock("ink")',
        'ui/alias-ink.test.tsx -> dynVi.mock("ink")',
        'ui/alias-ink.test.tsx -> import("vitest").vi.doMock("ink-testing-library")',
        'ui/alias-ink.test.tsx -> mockFn("ink")',
        'ui/alias-ink.test.tsx -> dm("ink")',
        'ui/alias-ink.test.tsx -> deepMock("ink")',
      ],
    },
    {
      name: "rejects Ink mocks in binding defaults, computed pattern keys, quoted destructuring, reassignments, and vi.hoisted",
      entries: [
        {
          rel: "ui/walker-ink.test.tsx",
          text: [
            'import * as vtNs from "vitest";',
            "export async function run() {",
            '  const { mock = vi.doMock("ink", () => ({ sentinel: 19 })) } = {};',
            '  const [ignored = vi.mock("ink/build/index.js", () => ({}))] = [];',
            '  const { [String(vi.doMock("ink", () => ({})))]: computedVal } = {};',
            '  const { "mock": quotedMock } = vi;',
            '  quotedMock("ink", () => ({}));',
            '  const { ["doMock"]: computedMock } = vi;',
            '  computedMock("ink", () => ({}));',
            '  const { "vi": { "mock": nestedQuotedMock } } = await import("vitest");',
            '  nestedQuotedMock("ink", () => ({}));',
            "  let reassignedVi;",
            "  reassignedVi = vi;",
            '  reassignedVi.mock("ink", () => ({}));',
            "  let coalescedVi;",
            "  coalescedVi ??= vi;",
            '  coalescedVi.doMock("ink", () => ({}));',
            "  let orVi;",
            "  orVi ||= vi;",
            '  orVi.setMock("ink", {});',
            "  let andVi = true;",
            "  andVi &&= vi;",
            '  andVi.importMock("ink");',
            "  let destructAssignedMock;",
            '  ({ "mock": destructAssignedMock } = vi);',
            '  destructAssignedMock("ink");',
            "  const hoistedVi = vi.hoisted(() => vi);",
            '  hoistedVi.mock("ink", () => ({}));',
            "  const { hoistedMock } = vi.hoisted(() => ({ hoistedMock: vi.doMock }));",
            '  hoistedMock("ink", () => ({}));',
            "  const hoistedBlockVi = vi.hoisted(() => { const inner = vi; return inner; });",
            '  hoistedBlockVi.setMock("ink", {});',
            "  function makeHoistedVi() { return vi; }",
            "  const fromDecl = vi.hoisted(makeHoistedVi);",
            '  fromDecl.mock("ink", () => ({}));',
            "  const fromHoistedDecl = vi.hoisted(hoistedAfter);",
            '  fromHoistedDecl.doMock("ink", () => ({}));',
            "  function hoistedAfter() { return vi; }",
            "  const fromNamedFn = vi.hoisted(function makeNamed() { return vi; });",
            '  fromNamedFn.mock("ink", () => ({}));',
            "  const fromAnonFn = vi.hoisted(function () { return vi; });",
            '  fromAnonFn.doMock("ink", () => ({}));',
            "  const hoistedArr = vi.hoisted(() => [vi]);",
            '  hoistedArr[0].mock("ink", () => ({}));',
            '  hoistedArr["0"].doMock("ink", () => ({}));',
            "  const [hoistedArrElem] = vi.hoisted(() => [vi]);",
            '  hoistedArrElem.setMock("ink", {});',
            "  const hoistedSpread = vi.hoisted(() => ({ ...vi }));",
            '  hoistedSpread.mock("ink", () => ({}));',
            "  const spreadVi = { ...vi };",
            '  spreadVi.doMock("ink", () => ({}));',
            "  const spreadNs = { ...vtNs };",
            '  spreadNs.vi.mock("ink", () => ({}));',
            "  const spreadBase = { ...vi };",
            "  const spreadShadowed = { mock: vi.fn(), ...spreadBase };",
            '  spreadShadowed.mock("ink", () => ({}));',
            "  const { fallbackMock = vi.mock } = {};",
            '  fallbackMock("ink", () => ({}));',
            "  const { undefMock = vi.mock } = { undefMock: undefined };",
            '  undefMock("ink", () => ({}));',
            "  const { voidMock = vi.mock } = { voidMock: void 0 };",
            '  voidMock("ink", () => ({}));',
            "  const { getterMock = vi.mock } = { getterMock: vi.fn(), get getterMock() { return undefined; } };",
            '  getterMock("ink", () => ({}));',
            "  let nullMock: any = null;",
            "  nullMock ??= vi.mock;",
            '  nullMock("ink", () => ({}));',
            "  let clearedMock: any = vi.fn();",
            "  beforeEach(() => { clearedMock = undefined; });",
            "  clearedMock ??= vi.doMock;",
            '  clearedMock("ink", () => ({}));',
            "  let resetMockOpts: any = { mock: vi.fn() };",
            "  beforeEach(() => { resetMockOpts = {}; });",
            "  const { mock: resetOptMock = vi.mock } = resetMockOpts;",
            '  resetOptMock("ink", () => ({}));',
            '  const withParamDefault = (_x = vi.doMock("ink", () => ({}))) => {};',
            "  void [mock, ignored, computedVal, withParamDefault];",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/walker-ink.test.tsx -> vi.doMock("ink")',
        'ui/walker-ink.test.tsx -> vi.mock("ink/build/index.js")',
        'ui/walker-ink.test.tsx -> vi.doMock("ink")',
        'ui/walker-ink.test.tsx -> quotedMock("ink")',
        'ui/walker-ink.test.tsx -> computedMock("ink")',
        'ui/walker-ink.test.tsx -> nestedQuotedMock("ink")',
        'ui/walker-ink.test.tsx -> reassignedVi.mock("ink")',
        'ui/walker-ink.test.tsx -> coalescedVi.doMock("ink")',
        'ui/walker-ink.test.tsx -> orVi.setMock("ink")',
        'ui/walker-ink.test.tsx -> andVi.importMock("ink")',
        'ui/walker-ink.test.tsx -> destructAssignedMock("ink")',
        'ui/walker-ink.test.tsx -> hoistedVi.mock("ink")',
        'ui/walker-ink.test.tsx -> hoistedMock("ink")',
        'ui/walker-ink.test.tsx -> hoistedBlockVi.setMock("ink")',
        'ui/walker-ink.test.tsx -> fromDecl.mock("ink")',
        'ui/walker-ink.test.tsx -> fromHoistedDecl.doMock("ink")',
        'ui/walker-ink.test.tsx -> fromNamedFn.mock("ink")',
        'ui/walker-ink.test.tsx -> fromAnonFn.doMock("ink")',
        'ui/walker-ink.test.tsx -> hoistedArr.0.mock("ink")',
        'ui/walker-ink.test.tsx -> hoistedArr.0.doMock("ink")',
        'ui/walker-ink.test.tsx -> hoistedArrElem.setMock("ink")',
        'ui/walker-ink.test.tsx -> hoistedSpread.mock("ink")',
        'ui/walker-ink.test.tsx -> spreadVi.doMock("ink")',
        'ui/walker-ink.test.tsx -> spreadNs.vi.mock("ink")',
        'ui/walker-ink.test.tsx -> spreadShadowed.mock("ink")',
        'ui/walker-ink.test.tsx -> fallbackMock("ink")',
        'ui/walker-ink.test.tsx -> undefMock("ink")',
        'ui/walker-ink.test.tsx -> voidMock("ink")',
        'ui/walker-ink.test.tsx -> getterMock("ink")',
        'ui/walker-ink.test.tsx -> nullMock("ink")',
        'ui/walker-ink.test.tsx -> clearedMock("ink")',
        'ui/walker-ink.test.tsx -> resetOptMock("ink")',
        'ui/walker-ink.test.tsx -> vi.doMock("ink")',
      ],
    },
    {
      name: "rejects direct vi.hoisted calls without prior bindings across declarations and inline functions",
      entries: [
        {
          rel: "ui/direct-hoisted-decl-ink.test.tsx",
          text: ['vi.hoisted(make).mock("ink", () => ({}));', "function make() { return vi; }"].join("\n"),
        },
        {
          rel: "ui/direct-hoisted-inline-ink.test.tsx",
          text: [
            'vi.hoisted(() => vi).mock("ink", () => ({}));',
            'vi.hoisted(function () { return vi; }).mock("ink", () => ({}));',
          ].join("\n"),
        },
      ],
      expected: [
        'ui/direct-hoisted-decl-ink.test.tsx -> vi.mock("ink")',
        'ui/direct-hoisted-inline-ink.test.tsx -> vi.mock("ink")',
        'ui/direct-hoisted-inline-ink.test.tsx -> vi.mock("ink")',
      ],
    },
    {
      name: "preserves Ink mock bindings across callback and branch reassignments while propagating callback mock bindings",
      entries: [
        {
          rel: "ui/reassigned-scope-ink.test.tsx",
          text: [
            "declare const afterEach: (fn: () => void) => void;",
            "declare const beforeEach: (fn: () => void) => void;",
            "declare const it: (name: string, fn: () => void) => void;",
            "const noop = { mock: (_m: string) => {}, doMock: (_m: string) => {}, setMock: (_m: string) => {}, importMock: (_m: string) => {} };",
            "export function suite(flag: boolean) {",
            "  let cbAlias: any = vi;",
            "  afterEach(() => { cbAlias = noop; });",
            '  it("mocks after afterEach", () => { cbAlias.mock("ink", () => ({})); });',
            "  let ifAlias: any = vi;",
            "  if (flag) { ifAlias = noop; }",
            '  ifAlias.doMock("ink", () => ({}));',
            "  let tryAlias: any = vi;",
            "  try { tryAlias = noop; } catch {}",
            '  tryAlias.setMock("ink", {});',
            "  let ternaryAlias: any = vi;",
            "  void (flag ? (ternaryAlias = noop) : null);",
            '  ternaryAlias.importMock("ink");',
            "  let loopAlias: any = vi;",
            "  for (let i = 0; i < 1; i++) { loopAlias = noop; }",
            '  loopAlias.mock("ink", () => ({}));',
            "  let lateVi: any = noop;",
            "  beforeEach(() => { lateVi = vi; });",
            '  it("uses callback-assigned vi", () => { lateVi.mock("ink", () => ({})); });',
            "  const scNullish = { mock: vi.doMock };",
            "  const scNullishOpts = { fn: vi.fn() };",
            "  scNullishOpts.fn ??= (scNullish.mock = vi.fn());",
            '  scNullish.mock("ink", () => ({}));',
            "  const scOr = { mock: vi.doMock };",
            "  const scOrOpts = { fn: vi.fn() };",
            "  scOrOpts.fn ||= (scOr.mock = vi.fn());",
            '  scOr.mock("ink", () => ({}));',
            "  const scAnd = { mock: vi.doMock };",
            "  const scAndOpts = { fn: false };",
            "  scAndOpts.fn &&= (scAnd.mock = vi.fn());",
            '  scAnd.mock("ink", () => ({}));',
            "  const dd = { mock: vi.doMock };",
            "  const ddAlias = dd;",
            "  const { fn: ddFn = (ddAlias.mock = vi.fn()) } = { fn: vi.fn() };",
            "  void ddFn;",
            '  dd.mock("ink", () => ({}));',
            '  switch (vi.doMock("ink", () => ({}))) {',
            "    default:",
            "      const vi = { doMock: (_m: string, _fn: () => unknown) => {} };",
            "      void vi;",
            "      break;",
            "  }",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/reassigned-scope-ink.test.tsx -> cbAlias.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> ifAlias.doMock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> tryAlias.setMock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> ternaryAlias.importMock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> loopAlias.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> lateVi.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> scNullish.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> scOr.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> scAnd.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> dd.mock("ink")',
        'ui/reassigned-scope-ink.test.tsx -> vi.doMock("ink")',
      ],
    },
    {
      name: "handles forward-declared lexical aliases, member writes, conditional object merges, and rest destructuring",
      entries: [
        {
          rel: "ui/flow-rest-ink.test.tsx",
          text: [
            "export function exportedOrder() {",
            '  exportedVi.setMock("ink", {});',
            "}",
            "export const exportedVi = vi;",
            "export function suite(flag: boolean) {",
            "  function runLaterVi() {",
            '    laterVi.doMock("ink", () => ({}));',
            "  }",
            "  const laterVi = vi;",
            "  runLaterVi();",
            "  const runChainedVi = () => {",
            '    chainedVi.mock("ink", () => ({}));',
            "  };",
            "  const baseVi = vi;",
            "  const chainedVi = baseVi;",
            "  runChainedVi();",
            "  const box: { mock: (m: string, fn?: () => unknown) => void } = { mock: vi.fn() };",
            "  box.mock = vi.doMock;",
            '  box.mock("ink", () => ({}));',
            "  const nestedBox: { inner: { mock: any } } = { inner: { mock: vi.fn() } };",
            "  nestedBox.inner.mock = vi.mock;",
            '  nestedBox.inner.mock("ink", () => ({}));',
            "  const condPropBox: { mock: any } = { mock: vi.doMock };",
            "  if (flag) condPropBox.mock = vi.fn();",
            '  condPropBox.mock("ink", () => ({}));',
            "  let swapBox: any = { mock: vi.mock, other: vi.fn() };",
            "  if (flag) swapBox = { mock: vi.fn(), other: vi.doMock };",
            '  swapBox.mock("ink", () => ({}));',
            '  swapBox.other("ink", () => ({}));',
            "  let shapeBox: any = { mock: vi.doMock };",
            "  if (flag) shapeBox = { other: vi.mock };",
            '  shapeBox.mock("ink", () => ({}));',
            '  shapeBox.other("ink", () => ({}));',
            "  const ternaryBox = flag ? { mock: vi.fn(), other: vi.doMock } : { mock: vi.mock, other: vi.fn() };",
            '  ternaryBox.mock("ink", () => ({}));',
            '  ternaryBox.other("ink", () => ({}));',
            "  const { ...restVi } = vi;",
            '  restVi.doMock("ink", () => ({}));',
            "  const { setMock: _excludedSetMock, ...partialVi } = vi;",
            '  partialVi.mock("ink", () => ({}));',
            "  const { safe: _safe, ...restObjVi } = { safe: vi.fn(), mock: vi.doMock };",
            '  restObjVi.mock("ink", () => ({}));',
            "  const [_first, ...restArrVi] = [vi.fn(), vi];",
            '  restArrVi[0].doMock("ink", () => ({}));',
            "  const [...allArrVi] = [vi.mock];",
            '  allArrVi[0]("ink", () => ({}));',
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/flow-rest-ink.test.tsx -> exportedVi.setMock("ink")',
        'ui/flow-rest-ink.test.tsx -> laterVi.doMock("ink")',
        'ui/flow-rest-ink.test.tsx -> chainedVi.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> box.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> nestedBox.inner.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> condPropBox.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> swapBox.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> swapBox.other("ink")',
        'ui/flow-rest-ink.test.tsx -> shapeBox.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> shapeBox.other("ink")',
        'ui/flow-rest-ink.test.tsx -> ternaryBox.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> ternaryBox.other("ink")',
        'ui/flow-rest-ink.test.tsx -> restVi.doMock("ink")',
        'ui/flow-rest-ink.test.tsx -> partialVi.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> restObjVi.mock("ink")',
        'ui/flow-rest-ink.test.tsx -> restArrVi.0.doMock("ink")',
        'ui/flow-rest-ink.test.tsx -> allArrVi.0("ink")',
      ],
    },
    {
      name: "rejects Ink mocks through immutable const string bindings while respecting shadowing and mutability",
      entries: [
        {
          rel: "ui/const-string-ink.test.tsx",
          text: [
            'const target = "ink";',
            "vi.doMock(target, () => ({}));",
            'const method = "doMock";',
            'vi[method]("ink", () => ({}));',
            'const pkg = "in" + "k";',
            "vi.mock(pkg, () => ({}));",
            "const pkgAlias = pkg;",
            "const pkgTpl = `${pkgAlias}/build/index.js`;",
            "vi.mock(pkgTpl, () => ({}));",
            "vi.mock(import(target), { spy: true });",
            "export function runLater() {",
            "  vi[laterMethod](laterTarget, () => ({}));",
            "}",
            'const laterMethod = "setMock";',
            'const laterTarget = "ink-testing-library";',
            'const computedKey = "mock";',
            "const computedBox = { [computedKey]: vi.doMock };",
            'computedBox.mock("ink", () => ({}));',
            "export function shadowedAndMutable(flag: boolean, paramTarget: string) {",
            "  {",
            '    const target = "other";',
            "    vi.doMock(target, () => ({}));",
            "  }",
            "  {",
            '    let target = "ink";',
            "    vi.doMock(target, () => ({}));",
            '    let method = "doMock";',
            '    vi[method]("ink", () => ({}));',
            "  }",
            "  {",
            '    var varTarget = "ink";',
            "    vi.doMock(varTarget, () => ({}));",
            "  }",
            '  const maybeInk = flag ? "ink" : "other";',
            "  vi.doMock(maybeInk, () => ({}));",
            "  vi.doMock(paramTarget, () => ({}));",
            "  const num = 42;",
            '  (vi as any)[num]("ink", () => ({}));',
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        'ui/const-string-ink.test.tsx -> vi.doMock("ink")',
        'ui/const-string-ink.test.tsx -> vi.doMock("ink")',
        'ui/const-string-ink.test.tsx -> vi.mock("ink")',
        'ui/const-string-ink.test.tsx -> vi.mock("ink/build/index.js")',
        'ui/const-string-ink.test.tsx -> vi.mock("ink")',
        'ui/const-string-ink.test.tsx -> vi.setMock("ink-testing-library")',
        'ui/const-string-ink.test.tsx -> computedBox.mock("ink")',
      ],
    },
    {
      name: "tracks shared object identity across aliases, nested chains, conditional aliases, and conditional array lengths",
      entries: [
        {
          rel: "ui/alias-array-ink.test.tsx",
          text: [
            "export function suite(flag: boolean) {",
            "  const d: { mock: any } = { mock: vi.fn() };",
            "  const alias = d;",
            "  alias.mock = vi.doMock;",
            '  d.mock("ink", () => ({}));',
            "  const orig: { mock: any } = { mock: vi.fn() };",
            "  const origAlias = orig;",
            "  orig.mock = vi.mock;",
            '  origAlias.mock("ink", () => ({}));',
            "  const a: { inner: { mock: any } } = { inner: { mock: vi.fn() } };",
            "  const b = a.inner;",
            "  b.mock = vi.doMock;",
            '  a.inner.mock("ink", () => ({}));',
            "  const a2: { inner: { mock: any } } = { inner: { mock: vi.fn() } };",
            "  const b2 = a2.inner;",
            "  a2.inner.mock = vi.setMock;",
            '  b2.mock("ink", {});',
            "  const c1: { mock: any } = { mock: vi.fn() };",
            "  const c2: { mock: any } = { mock: vi.fn() };",
            "  const condAlias = flag ? c1 : c2;",
            "  condAlias.mock = vi.doMock;",
            '  c1.mock("ink", () => ({}));',
            '  c2.mock("ink", () => ({}));',
            "  const k1: { mock: any } = { mock: vi.mock };",
            "  const k2: { mock: any } = { mock: vi.mock };",
            "  const condClear = flag ? k1 : k2;",
            "  condClear.mock = vi.fn();",
            '  k1.mock("ink", () => ({}));',
            '  k2.mock("ink", () => ({}));',
            "  const br1: { mock: any } = { mock: vi.doMock };",
            "  const brAlias1 = br1;",
            "  if (flag) brAlias1.mock = vi.fn();",
            '  br1.mock("ink", () => ({}));',
            "  const br2: { mock: any } = { mock: vi.doMock };",
            "  if (flag) {",
            "    const brAlias2 = br2;",
            "    brAlias2.mock = vi.fn();",
            "  }",
            '  br2.mock("ink", () => ({}));',
            "  const elem: { mock: any } = { mock: vi.fn() };",
            "  const elemCopy = [...[elem]];",
            "  elemCopy[0].mock = vi.doMock;",
            '  elem.mock("ink", () => ({}));',
            "  const fake = vi.fn();",
            "  const [, ...tail] = flag ? [fake] : [fake, vi.doMock];",
            "  const [doMockFn] = [...tail, fake];",
            '  doMockFn("ink", () => ({}));',
            "  const [, ...condTail] = flag ? [fake] : [fake, fake];",
            "  const [firstCond, secondCond] = [...condTail, vi.mock];",
            '  firstCond("ink", () => ({}));',
            '  secondCond("ink", () => ({}));',
            "  const condDirect = flag ? [] : [vi.setMock];",
            "  const [directMock] = [...condDirect, fake];",
            '  directMock("ink", {});',
            "  const m1: { mock: any } = { mock: vi.fn() };",
            "  const m2: { mock: any } = { mock: vi.fn() };",
            "  let letCond = m1;",
            "  if (flag) letCond = m2;",
            "  letCond.mock = vi.doMock;",
            '  m1.mock("ink", () => ({}));',
            '  m2.mock("ink", () => ({}));',
            "  const cyc: any = { mock: vi.mock };",
            "  cyc.self = cyc;",
            '  cyc.self.self.mock("ink", () => ({}));',
            "  function mutateFwd() { fwdAlias.mock = vi.doMock; }",
            "  const fwd: { mock: any } = { mock: vi.fn() };",
            "  const fwdAlias = fwd;",
            "  mutateFwd();",
            '  fwd.mock("ink", () => ({}));',
            "  const pad: any[] = [];",
            "  pad[64] = vi.fn();",
            "  const [cappedMock] = [...(flag ? pad : []), vi.doMock];",
            '  cappedMock("ink", () => ({}));',
            "  const cappedArr = [...(flag ? pad : []), vi.mock];",
            '  cappedArr[65]("ink", () => ({}));',
            "  const [cappedSpreadMock] = [...(flag ? pad : []), ...[vi.setMock]];",
            '  cappedSpreadMock("ink", {});',
            "}",
            "declare const afterEach: (fn: () => void) => void;",
            "declare const it: (name: string, fn: () => void) => void;",
            "const hoistedMock = vi.hoisted(() => ({ mock: vi.doMock }));",
            "afterEach(() => {",
            "  const alias = hoistedMock;",
            "  alias.mock = vi.fn();",
            "});",
            'it("first", () => hoistedMock.mock("ink", () => ({})));',
            "function makeSiblingMock() { return { mock: vi.mock }; }",
            "const siblingHoistedMock = vi.hoisted(makeSiblingMock);",
            "afterEach(() => {",
            "  const siblingAlias = siblingHoistedMock;",
            "  siblingAlias.mock = vi.fn();",
            "});",
            'it("sibling", () => siblingHoistedMock.mock("ink", () => ({})));',
            "function makeBranchMock(flag = true) {",
            "  if (flag) return { mock: vi.setMock };",
            "}",
            "const branchHoistedMock = vi.hoisted(makeBranchMock);",
            "function clearBranchMock(otherFlag: boolean) {",
            "  if (otherFlag) {",
            "    const branchAlias = branchHoistedMock;",
            "    branchAlias.mock = vi.fn();",
            "  }",
            "}",
            "clearBranchMock(false);",
            'branchHoistedMock?.mock("ink", {});',
          ].join("\n"),
        },
      ],
      expected: [
        'ui/alias-array-ink.test.tsx -> d.mock("ink")',
        'ui/alias-array-ink.test.tsx -> origAlias.mock("ink")',
        'ui/alias-array-ink.test.tsx -> a.inner.mock("ink")',
        'ui/alias-array-ink.test.tsx -> b2.mock("ink")',
        'ui/alias-array-ink.test.tsx -> c1.mock("ink")',
        'ui/alias-array-ink.test.tsx -> c2.mock("ink")',
        'ui/alias-array-ink.test.tsx -> k1.mock("ink")',
        'ui/alias-array-ink.test.tsx -> k2.mock("ink")',
        'ui/alias-array-ink.test.tsx -> br1.mock("ink")',
        'ui/alias-array-ink.test.tsx -> br2.mock("ink")',
        'ui/alias-array-ink.test.tsx -> elem.mock("ink")',
        'ui/alias-array-ink.test.tsx -> doMockFn("ink")',
        'ui/alias-array-ink.test.tsx -> firstCond("ink")',
        'ui/alias-array-ink.test.tsx -> secondCond("ink")',
        'ui/alias-array-ink.test.tsx -> directMock("ink")',
        'ui/alias-array-ink.test.tsx -> m1.mock("ink")',
        'ui/alias-array-ink.test.tsx -> m2.mock("ink")',
        'ui/alias-array-ink.test.tsx -> cyc.self.self.mock("ink")',
        'ui/alias-array-ink.test.tsx -> fwd.mock("ink")',
        'ui/alias-array-ink.test.tsx -> cappedMock("ink")',
        'ui/alias-array-ink.test.tsx -> cappedArr.65("ink")',
        'ui/alias-array-ink.test.tsx -> cappedSpreadMock("ink")',
        'ui/alias-array-ink.test.tsx -> hoistedMock.mock("ink")',
        'ui/alias-array-ink.test.tsx -> siblingHoistedMock.mock("ink")',
        'ui/alias-array-ink.test.tsx -> branchHoistedMock.mock("ink")',
      ],
    },
    {
      name: "allows unmock/importActual, non-Ink mocks, shadowed local identifiers, comments, strings, templates, and JSX text",
      entries: [
        {
          rel: "ui/ok-ink.test.tsx",
          text: [
            'import { vi as v } from "vitest";',
            'vi.mock(import("node:child_process"), { spy: true });',
            "vi.mocked(fn);",
            'vi.unmock("ink");',
            'vi.doUnmock("ink");',
            'await vi.importActual("ink");',
            'await v.importOriginal("ink");',
            'function helper(vi: { mock: (m: string) => void }) { vi.mock("ink"); }',
            'export function shadowedBlock() { const vi = { mock: (_m: string) => {} }; vi.mock("ink"); }',
            'export function shadowedAlias(v: { mock: (m: string) => void }) { v.mock("ink"); }',
            'export function straightLineOverwrite() { let alias: any = vi; alias = { mock: (_m: string) => {} }; alias.mock("ink"); }',
            'export function forwardShadowedVi() { function run() { vi.doMock("ink", () => ({})); } const vi = { doMock: (_m: string, _fn: () => unknown) => {} }; run(); }',
            'export function memberOverwriteSafe() { const box: { mock: any } = { mock: vi.doMock }; box.mock = vi.fn(); box.mock("ink", () => ({})); }',
            'export function aliasOverwriteAndSpreadSafe(flag: boolean) { const d: { mock: any } = { mock: vi.doMock }; const alias = d; alias.mock = vi.fn(); d.mock("ink", () => ({})); if (flag) { const sameBr: { mock: any } = { mock: vi.doMock }; const sameBrAlias = sameBr; sameBrAlias.mock = vi.fn(); sameBr.mock("ink", () => ({})); } const a: { inner: { mock: any } } = { inner: { mock: vi.mock } }; const b = a.inner; b.mock = vi.fn(); a.inner.mock("ink", () => ({})); const a2: { inner: { mock: any } } = { inner: { mock: vi.mock } }; const b2 = a2.inner; a2.inner.mock = vi.fn(); b2.mock("ink", () => ({})); const srcObj: { mock: any } = { mock: vi.fn() }; const spreadObj = { ...srcObj }; spreadObj.mock = vi.doMock; srcObj.mock("ink", () => ({})); const srcObj2: { mock: any; extra: number } = { mock: vi.fn(), extra: 1 }; const { extra: _e, ...restCopy } = srcObj2; restCopy.mock = vi.doMock; srcObj2.mock("ink", () => ({})); const srcArr: any[] = [vi.fn()]; const spreadArr = [...srcArr]; spreadArr[0] = vi.doMock; srcArr[0]("ink", () => ({})); const srcArr2: any[] = [vi.fn(), vi.fn()]; const [, ...restArrCopy] = srcArr2; restArrCopy[0] = vi.doMock; srcArr2[1]("ink", () => ({})); const fake = vi.fn(); const [, ...exactTail] = [fake, vi.doMock]; const [safeExact1] = [fake]; safeExact1("ink", () => ({})); const [, ...exactEmpty] = [vi.doMock]; const [safeExact2] = [...exactEmpty, fake]; safeExact2("ink", () => ({})); const [, ...sameLenEmpty] = flag ? [vi.doMock] : [fake]; const [safeExact3] = [...sameLenEmpty, fake]; safeExact3("ink", () => ({})); const exactCopy = [...exactTail]; exactCopy[0] = fake; const [safeExact4] = exactCopy; safeExact4("ink", () => ({})); }',
            'export function restExcludedSafe() { const { doMock: _dm, ...withoutDoMock } = vi; (withoutDoMock as any).doMock("ink", () => ({})); const { mock: _m, ...restSafeObj } = { mock: vi.doMock, safe: vi.fn() }; (restSafeObj as any).mock("ink", () => ({})); const [_m2, ...restSafeArr] = [vi.doMock, vi.fn()]; restSafeArr[0]("ink", () => ({})); }',
            'export function suppliedDoubles() { const { mock = vi.mock } = { mock: vi.fn() }; mock("ink", () => ({})); const [arrMock = vi.doMock] = [vi.fn()]; arrMock("ink", () => ({})); const opts = { mock: () => {} }; const { mock: optMock = vi.mock } = opts; optMock("ink", () => ({})); let nonNullMock: any = vi.fn(); nonNullMock ??= vi.mock; nonNullMock("ink", () => ({})); const safeCoalesceObj = { fn: vi.fn() }; safeCoalesceObj.fn ??= vi.mock; safeCoalesceObj.fn("ink", () => ({})); const spreadOverride = { ...vi, mock: vi.fn() }; spreadOverride.mock("ink", () => ({})); const spreadOverriddenBase = { mock: () => {}, ...spreadOverride }; spreadOverriddenBase.mock("ink", () => ({})); const k = "doMock"; const computedOverride = { ...vi, [k]: vi.fn() }; computedOverride[k]("ink", () => ({})); const computedMethodOverride = { ...vi, [k]() {} }; computedMethodOverride[k]("ink", () => ({})); const { mock: methodMock = vi.mock } = { mock() {} }; methodMock("ink", () => ({})); function fakeMock() {} const { mock: fnMock = vi.mock } = { mock: fakeMock }; fnMock("ink", () => ({})); let keptMockOpts: any = { mock: vi.fn() }; beforeEach(() => { keptMockOpts = { mock: vi.fn() }; }); const { mock: keptOptMock = vi.mock } = keptMockOpts; keptOptMock("ink", () => ({})); }',
            '// vi.mock("ink")',
            '/* vi.doMock("ink-testing-library") */',
            "const note = 'vi.mock(\"ink\")';",
            "const tpl = `vi.mock('ink')`;",
            'export const View = () => <Text>vi.mock("ink")</Text>;',
          ].join("\n"),
        },
      ],
      expected: [],
    },
  ])("Ink mock checker: $name", ({ entries, expected }) => {
    expect(findInkMockViolations(entries)).toEqual(expected);
  });

  it("rejects direct sleeps and timers outside named helpers across tests/", () => {
    expect(findDirectSleepViolations(testFiles)).toEqual([]);
  });

  it.each<{
    name: string;
    entries: Array<{ rel: string; text: string }>;
    expected: string[];
  }>([
    {
      name: "rejects direct setTimeout/setInterval, globalThis/window timers, dynamic imports, destructured aliases, and unallowlisted functions inside helper files",
      entries: [
        {
          rel: "ui/bad-sleep.test.tsx",
          text: [
            'import { setTimeout as sleep } from "node:timers/promises";',
            'import * as tp from "node:timers/promises";',
            "export async function run() {",
            "  await new Promise((r) => setTimeout(r, 25));",
            "  setInterval(() => {}, 50);",
            "  globalThis.setTimeout(() => {}, 10);",
            '  global["setInterval"](() => {}, 10);',
            "  window.setTimeout?.(() => {}, 10);",
            "  await sleep(10);",
            "  await tp.setTimeout(10);",
            '  require("node:timers/promises").setTimeout(10);',
            '  await (await import("node:timers/promises")).setTimeout(1);',
            '  const { setTimeout: pause } = await import("node:timers/promises");',
            "  await pause(1);",
            '  const timersMod = await import("timers");',
            "  timersMod.setInterval(() => {}, 10);",
            '  const { setTimeout: reqPause } = require("node:timers");',
            "  reqPause(() => {}, 10);",
            "  const { setTimeout: gPause } = globalThis;",
            "  gPause(() => {}, 10);",
            "  const directAlias = globalThis.setTimeout;",
            "  directAlias(() => {}, 10);",
            "}",
          ].join("\n"),
        },
        {
          rel: "helpers/ui.ts",
          text: "export async function rogueSleep() { await new Promise((r) => setTimeout(r, 10)); }",
        },
      ],
      expected: [
        "ui/bad-sleep.test.tsx -> direct setTimeout",
        "ui/bad-sleep.test.tsx -> direct setInterval",
        "ui/bad-sleep.test.tsx -> direct globalThis.setTimeout",
        "ui/bad-sleep.test.tsx -> direct global.setInterval",
        "ui/bad-sleep.test.tsx -> direct window.setTimeout",
        "ui/bad-sleep.test.tsx -> direct sleep",
        "ui/bad-sleep.test.tsx -> direct tp.setTimeout",
        "ui/bad-sleep.test.tsx -> direct require(timers).setTimeout",
        "ui/bad-sleep.test.tsx -> direct import(timers).setTimeout",
        "ui/bad-sleep.test.tsx -> direct pause",
        "ui/bad-sleep.test.tsx -> direct timersMod.setInterval",
        "ui/bad-sleep.test.tsx -> direct reqPause",
        "ui/bad-sleep.test.tsx -> direct gPause",
        "ui/bad-sleep.test.tsx -> direct directAlias",
        "helpers/ui.ts -> direct setTimeout",
      ],
    },
    {
      name: "rejects timers in binding defaults, computed pattern keys, quoted destructuring, reassignments, and vi.hoisted",
      entries: [
        {
          rel: "ui/walker-sleep.test.tsx",
          text: [
            'import * as timers from "node:timers";',
            'import * as tp from "node:timers/promises";',
            "export async function run() {",
            "  const { handle = setTimeout(() => {}, 1) } = {};",
            "  const { [String(setTimeout(() => {}, 1))]: computedTimer } = {};",
            '  const { "setTimeout": quotedTimer } = globalThis;',
            "  quotedTimer(() => {}, 1);",
            "  let reassignedTimer;",
            "  reassignedTimer = setTimeout;",
            "  reassignedTimer(() => {}, 1);",
            "  let coalescedTimer;",
            "  coalescedTimer ??= globalThis.setTimeout;",
            "  coalescedTimer(() => {}, 1);",
            "  const hoistedTimer = vi.hoisted(() => setTimeout);",
            "  hoistedTimer(() => {}, 1);",
            "  const { hoistedSleep } = vi.hoisted(() => ({ hoistedSleep: globalThis.setInterval }));",
            "  hoistedSleep(() => {}, 1);",
            "  function makeHoistedTimer() { return setTimeout; }",
            "  const fromDeclTimer = vi.hoisted(makeHoistedTimer);",
            "  fromDeclTimer(() => {}, 1);",
            "  const fromNamedFnTimer = vi.hoisted(function makeT() { return globalThis.setTimeout; });",
            "  fromNamedFnTimer(() => {}, 1);",
            "  const fromAnonFnTimer = vi.hoisted(function () { return setInterval; });",
            "  fromAnonFnTimer(() => {}, 1);",
            "  const hoistedTimerArr = vi.hoisted(() => [setTimeout]);",
            "  hoistedTimerArr[0](() => {}, 1);",
            "  const [hoistedTimerElem] = vi.hoisted(() => [setInterval]);",
            "  hoistedTimerElem(() => {}, 1);",
            "  const spreadGlobal = { ...globalThis };",
            "  spreadGlobal.setTimeout(() => {}, 1);",
            "  const spreadTimers = vi.hoisted(() => ({ ...timers }));",
            "  await spreadTimers.promises.setTimeout(1);",
            "  const spreadTp = { ...tp };",
            "  await spreadTp.setTimeout(1);",
            "  const spreadGlobalBase = { ...globalThis };",
            "  const spreadGlobalShadowed = { setTimeout: vi.fn(), ...spreadGlobalBase };",
            "  spreadGlobalShadowed.setTimeout(() => {}, 1);",
            "  const { missingSchedule = setTimeout } = {};",
            "  missingSchedule(() => {}, 1);",
            "  const { undefSchedule = setTimeout } = { undefSchedule: undefined };",
            "  undefSchedule(() => {}, 1);",
            "  const { voidSchedule = setTimeout } = { voidSchedule: void 0 };",
            "  voidSchedule(() => {}, 1);",
            "  const { getterSchedule = setTimeout } = { getterSchedule: vi.fn(), get getterSchedule() { return undefined; } };",
            "  getterSchedule(() => {}, 1);",
            "  const [missingArrSchedule = setTimeout] = [];",
            "  missingArrSchedule(() => {}, 1);",
            "  let undefTimer: any = undefined;",
            "  undefTimer ??= setTimeout;",
            "  undefTimer(() => {}, 1);",
            "  let nullTimer: any = null;",
            "  nullTimer ??= setInterval;",
            "  nullTimer(() => {}, 1);",
            "  let clearedTimer: any = vi.fn();",
            "  beforeEach(() => { clearedTimer = undefined; });",
            "  clearedTimer ??= setTimeout;",
            "  clearedTimer(() => {}, 1);",
            "  let resetOpts: any = { schedule: vi.fn() };",
            "  beforeEach(() => { resetOpts = {}; });",
            "  const { schedule: resetSchedule = setTimeout } = resetOpts;",
            "  resetSchedule(() => {}, 1);",
            "  const withParamTimer = (t = setTimeout) => t(() => {}, 1);",
            "  void [handle, computedTimer, withParamTimer];",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/walker-sleep.test.tsx -> direct setTimeout",
        "ui/walker-sleep.test.tsx -> direct setTimeout",
        "ui/walker-sleep.test.tsx -> direct quotedTimer",
        "ui/walker-sleep.test.tsx -> direct reassignedTimer",
        "ui/walker-sleep.test.tsx -> direct coalescedTimer",
        "ui/walker-sleep.test.tsx -> direct hoistedTimer",
        "ui/walker-sleep.test.tsx -> direct hoistedSleep",
        "ui/walker-sleep.test.tsx -> direct fromDeclTimer",
        "ui/walker-sleep.test.tsx -> direct fromNamedFnTimer",
        "ui/walker-sleep.test.tsx -> direct fromAnonFnTimer",
        "ui/walker-sleep.test.tsx -> direct hoistedTimerArr.0",
        "ui/walker-sleep.test.tsx -> direct hoistedTimerElem",
        "ui/walker-sleep.test.tsx -> direct spreadGlobal.setTimeout",
        "ui/walker-sleep.test.tsx -> direct spreadTimers.promises.setTimeout",
        "ui/walker-sleep.test.tsx -> direct spreadTp.setTimeout",
        "ui/walker-sleep.test.tsx -> direct spreadGlobalShadowed.setTimeout",
        "ui/walker-sleep.test.tsx -> direct missingSchedule",
        "ui/walker-sleep.test.tsx -> direct undefSchedule",
        "ui/walker-sleep.test.tsx -> direct voidSchedule",
        "ui/walker-sleep.test.tsx -> direct getterSchedule",
        "ui/walker-sleep.test.tsx -> direct missingArrSchedule",
        "ui/walker-sleep.test.tsx -> direct undefTimer",
        "ui/walker-sleep.test.tsx -> direct nullTimer",
        "ui/walker-sleep.test.tsx -> direct clearedTimer",
        "ui/walker-sleep.test.tsx -> direct resetSchedule",
        "ui/walker-sleep.test.tsx -> direct t",
      ],
    },
    {
      name: "rejects node:timers promises, .default, scheduler.wait, and unrelated sleeps inside forwarding spies",
      entries: [
        {
          rel: "ui/timers-promises-sleep.test.tsx",
          text: [
            'import { promises } from "node:timers";',
            'import { default as timersDefNamed } from "node:timers";',
            'import { default as tpDefNamed } from "node:timers/promises";',
            'import * as timers from "node:timers";',
            'import timersDefault from "node:timers";',
            'import { scheduler } from "node:timers/promises";',
            'import { scheduler as tpSched } from "timers/promises";',
            "export async function run() {",
            "  await promises.setTimeout(1);",
            "  await timersDefNamed.promises.setTimeout(1);",
            "  await tpDefNamed.setTimeout(1);",
            "  await timers.promises.setTimeout(1);",
            "  for await (const _ of timers.promises.setInterval(1)) break;",
            "  await timersDefault.promises.scheduler.wait(1);",
            '  await (await import("node:timers/promises")).default.setTimeout(1);',
            '  await (await import("node:timers/promises")).default.scheduler.wait(1);',
            "  await scheduler.wait(1);",
            '  const { "wait": schedWait } = tpSched;',
            "  await schedWait(1);",
            '  const { "promises": pNs } = await import("timers");',
            "  await pNs.scheduler.wait(1);",
            '  const { default: tpDef } = await import("node:timers/promises");',
            '  await tpDef["setTimeout"](1);',
            "  const realSetTimeout = globalThis.setTimeout;",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    setTimeout(() => {}, 10);",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    realSetTimeout(() => {}, 20);",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    setInterval(() => {}, 10);",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    const h = realSetTimeout(fn, ms);",
            "    const later = () => realSetTimeout(fn, ms);",
            "    later();",
            "    return h;",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    {",
            "      const fn = () => {};",
            "      const ms = 50;",
            "      realSetTimeout(fn, ms);",
            "    }",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    ms = 10;",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    ms++;",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    let h;",
            "    for (let i = 0; i < 2; i++) {",
            "      h = realSetTimeout(fn, ms);",
            "      ms = 10;",
            "    }",
            "    return h;",
            "  });",
            "  let mutableSaved = globalThis.setTimeout;",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    mutableSaved = globalThis.setTimeout;",
            "    return mutableSaved(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => {',
            "    const realSetTimeout = globalThis.setTimeout;",
            "    return realSetTimeout(fn, ms);",
            "  });",
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn = () => {}, ms = 50) => realSetTimeout(fn, ms));',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args[1] = 100; return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args[1]++; return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { delete args[0]; return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.length = 0; return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.splice(1, 1, 100); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.pop(); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.push(100); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.shift(); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.unshift(1); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.fill(0); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.reverse(); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.sort(); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.copyWithin(0, 1); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.forEach((_, i, array) => { if (i === 1) array[i] = 100; }); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { args.map((_, i, array) => { if (i === 1) array[i] = 100; return i; }); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { (args as any)[unknownMethod()](); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { tweak(args); return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { const copy = args; copy[1] = 100; return realSetTimeout(...args); }) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn, _ms) => realSetTimeout(fn)) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn, ms) => realSetTimeout(ms, fn)) as typeof setTimeout);',
            '  vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => realSetTimeout(args)) as typeof setTimeout);',
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/timers-promises-sleep.test.tsx -> direct promises.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct timersDefNamed.promises.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct tpDefNamed.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct timers.promises.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct timers.promises.setInterval",
        "ui/timers-promises-sleep.test.tsx -> direct timersDefault.promises.scheduler.wait",
        "ui/timers-promises-sleep.test.tsx -> direct import(timers).default.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct import(timers).default.scheduler.wait",
        "ui/timers-promises-sleep.test.tsx -> direct scheduler.wait",
        "ui/timers-promises-sleep.test.tsx -> direct schedWait",
        "ui/timers-promises-sleep.test.tsx -> direct pNs.scheduler.wait",
        "ui/timers-promises-sleep.test.tsx -> direct tpDef.setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct setTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct setInterval",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct mutableSaved",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
        "ui/timers-promises-sleep.test.tsx -> direct realSetTimeout",
      ],
    },
    {
      name: "rejects direct vi.hoisted timer calls without prior bindings across declarations and inline functions",
      entries: [
        {
          rel: "ui/direct-hoisted-decl-sleep.test.tsx",
          text: ["vi.hoisted(make)(() => {}, 1);", "function make() { return setTimeout; }"].join("\n"),
        },
        {
          rel: "ui/direct-hoisted-inline-sleep.test.tsx",
          text: ["vi.hoisted(() => setTimeout)(() => {}, 1);", "vi.hoisted(() => [setTimeout])[0](() => {}, 1);"].join(
            "\n",
          ),
        },
      ],
      expected: [
        "ui/direct-hoisted-decl-sleep.test.tsx -> direct setTimeout",
        "ui/direct-hoisted-inline-sleep.test.tsx -> direct setTimeout",
        "ui/direct-hoisted-inline-sleep.test.tsx -> direct array.0",
      ],
    },
    {
      name: "preserves timer bindings across callback and branch reassignments while propagating callback timer bindings",
      entries: [
        {
          rel: "ui/reassigned-scope-sleep.test.tsx",
          text: [
            "declare const afterEach: (fn: () => void) => void;",
            "declare const beforeEach: (fn: () => void) => void;",
            "declare const it: (name: string, fn: () => void) => void;",
            "const noop = () => {};",
            "export function suite(flag: boolean) {",
            "  let cbTimer: any = setTimeout;",
            "  afterEach(() => { cbTimer = noop; });",
            '  it("sleeps after afterEach", () => { cbTimer(() => {}, 1); });',
            "  let ifTimer: any = setTimeout;",
            "  if (flag) { ifTimer = noop; }",
            "  ifTimer(() => {}, 1);",
            "  let switchTimer: any = setInterval;",
            "  switch (flag) { case true: switchTimer = noop; break; }",
            "  switchTimer(() => {}, 1);",
            "  let catchTimer: any = setTimeout;",
            "  try {} catch { catchTimer = noop; }",
            "  catchTimer(() => {}, 1);",
            "  let logicalTimer: any = setTimeout;",
            "  flag && (logicalTimer = noop);",
            "  logicalTimer(() => {}, 1);",
            "  let lateTimer: any = noop;",
            "  beforeEach(() => { lateTimer = setTimeout; });",
            '  it("uses callback-assigned timer", () => { lateTimer(() => {}, 1); });',
            "  const scNullish = { pause: setTimeout };",
            "  const scNullishOpts = { fn: vi.fn() };",
            "  scNullishOpts.fn ??= (scNullish.pause = vi.fn());",
            "  scNullish.pause(() => {}, 10);",
            "  const scOr = { pause: setTimeout };",
            "  const scOrOpts = { fn: vi.fn() };",
            "  scOrOpts.fn ||= (scOr.pause = vi.fn());",
            "  scOr.pause(() => {}, 10);",
            "  const scAnd = { pause: setTimeout };",
            "  const scAndOpts = { fn: false };",
            "  scAndOpts.fn &&= (scAnd.pause = vi.fn());",
            "  scAnd.pause(() => {}, 10);",
            "  const d = { pause: setTimeout };",
            "  const dAlias = d;",
            "  const { fn = (dAlias.pause = vi.fn()) } = { fn: vi.fn() };",
            "  void fn;",
            "  d.pause(() => {}, 10);",
            "  switch (setTimeout(() => {}, 10)) {",
            "    default:",
            "      const setTimeout = vi.fn();",
            "      void setTimeout;",
            "      break;",
            "  }",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/reassigned-scope-sleep.test.tsx -> direct cbTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct ifTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct switchTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct catchTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct logicalTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct lateTimer",
        "ui/reassigned-scope-sleep.test.tsx -> direct scNullish.pause",
        "ui/reassigned-scope-sleep.test.tsx -> direct scOr.pause",
        "ui/reassigned-scope-sleep.test.tsx -> direct scAnd.pause",
        "ui/reassigned-scope-sleep.test.tsx -> direct d.pause",
        "ui/reassigned-scope-sleep.test.tsx -> direct setTimeout",
      ],
    },
    {
      name: "handles forward-declared lexical aliases, member writes, conditional object merges, and rest destructuring",
      entries: [
        {
          rel: "ui/flow-rest-sleep.test.tsx",
          text: [
            'import * as timers from "node:timers/promises";',
            'import { setTimeout as sleep } from "node:timers/promises";',
            "const fake = async (_ms: number) => {};",
            "export async function suite(flag: boolean) {",
            "  function runLaterPause() {",
            "    pause(() => {}, 10);",
            "  }",
            "  const pause = setTimeout;",
            "  runLaterPause();",
            "  const runChainedPause = () => {",
            "    chainedPause(() => {}, 10);",
            "  };",
            "  const basePause = setTimeout;",
            "  const chainedPause = basePause;",
            "  runChainedPause();",
            "  const d: { pause: (ms: number) => Promise<void> } = { pause: async () => {} };",
            "  d.pause = sleep;",
            "  await d.pause(10);",
            "  const nested: { inner: { pause: (ms: number) => Promise<void> } } = { inner: { pause: async () => {} } };",
            '  nested.inner["pause"] = sleep;',
            "  await nested.inner.pause(10);",
            "  const condProp: { pause: (ms: number) => Promise<void> } = { pause: sleep };",
            "  if (flag) condProp.pause = async () => {};",
            "  await condProp.pause(10);",
            "  let swap = { pause: sleep, other: fake };",
            "  if (flag) swap = { pause: fake, other: sleep };",
            "  await swap.pause(10);",
            "  await swap.other(10);",
            "  let shape: any = { pause: sleep };",
            "  if (flag) shape = { other: sleep };",
            "  await shape.pause(10);",
            "  await shape.other(10);",
            "  const ternary = flag ? { pause: fake, other: sleep } : { pause: sleep, other: fake };",
            "  await ternary.pause(10);",
            "  await ternary.other(10);",
            "  const { ...clock } = timers;",
            "  await clock.setTimeout(10);",
            "  const { setInterval: _si, ...partialClock } = timers;",
            "  await partialClock.setTimeout(10);",
            "  const { other: _o, ...restObj } = { pause: sleep, other: fake };",
            "  await restObj.pause(10);",
            "  const [_first, ...restArr] = [fake, sleep];",
            "  await restArr[0](10);",
            "  const [, ...nestedRest] = [fake, fake, sleep];",
            "  const [, tailSleep] = nestedRest;",
            "  await tailSleep(10);",
            '  const computedKey = "pause";',
            "  const computedBox = { [computedKey]: setTimeout };",
            "  computedBox.pause(() => {}, 10);",
            "}",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/flow-rest-sleep.test.tsx -> direct pause",
        "ui/flow-rest-sleep.test.tsx -> direct chainedPause",
        "ui/flow-rest-sleep.test.tsx -> direct d.pause",
        "ui/flow-rest-sleep.test.tsx -> direct nested.inner.pause",
        "ui/flow-rest-sleep.test.tsx -> direct condProp.pause",
        "ui/flow-rest-sleep.test.tsx -> direct swap.pause",
        "ui/flow-rest-sleep.test.tsx -> direct swap.other",
        "ui/flow-rest-sleep.test.tsx -> direct shape.pause",
        "ui/flow-rest-sleep.test.tsx -> direct shape.other",
        "ui/flow-rest-sleep.test.tsx -> direct ternary.pause",
        "ui/flow-rest-sleep.test.tsx -> direct ternary.other",
        "ui/flow-rest-sleep.test.tsx -> direct clock.setTimeout",
        "ui/flow-rest-sleep.test.tsx -> direct partialClock.setTimeout",
        "ui/flow-rest-sleep.test.tsx -> direct restObj.pause",
        "ui/flow-rest-sleep.test.tsx -> direct restArr.0",
        "ui/flow-rest-sleep.test.tsx -> direct tailSleep",
        "ui/flow-rest-sleep.test.tsx -> direct computedBox.pause",
      ],
    },
    {
      name: "tracks shared object identity across aliases, nested chains, conditional aliases, and conditional array lengths",
      entries: [
        {
          rel: "ui/alias-array-sleep.test.tsx",
          text: [
            "export function suite(flag: boolean) {",
            "  const d: { pause: any } = { pause: vi.fn() };",
            "  const alias = d;",
            "  alias.pause = setTimeout;",
            "  d.pause(() => {}, 10);",
            "  const orig: { pause: any } = { pause: vi.fn() };",
            "  const origAlias = orig;",
            "  orig.pause = setTimeout;",
            "  origAlias.pause(() => {}, 10);",
            "  const a: { inner: { pause: any } } = { inner: { pause: vi.fn() } };",
            "  const b = a.inner;",
            "  b.pause = setTimeout;",
            "  a.inner.pause(() => {}, 10);",
            "  const a2: { inner: { pause: any } } = { inner: { pause: vi.fn() } };",
            "  const b2 = a2.inner;",
            "  a2.inner.pause = setInterval;",
            "  b2.pause(() => {}, 10);",
            "  const c1: { pause: any } = { pause: vi.fn() };",
            "  const c2: { pause: any } = { pause: vi.fn() };",
            "  const condAlias = flag ? c1 : c2;",
            "  condAlias.pause = setTimeout;",
            "  c1.pause(() => {}, 10);",
            "  c2.pause(() => {}, 10);",
            "  const k1: { pause: any } = { pause: setTimeout };",
            "  const k2: { pause: any } = { pause: setTimeout };",
            "  const condClear = flag ? k1 : k2;",
            "  condClear.pause = vi.fn();",
            "  k1.pause(() => {}, 10);",
            "  k2.pause(() => {}, 10);",
            "  const br1: { pause: any } = { pause: setTimeout };",
            "  const brAlias1 = br1;",
            "  if (flag) brAlias1.pause = vi.fn();",
            "  br1.pause(() => {}, 10);",
            "  const br2: { pause: any } = { pause: setTimeout };",
            "  if (flag) {",
            "    const brAlias2 = br2;",
            "    brAlias2.pause = vi.fn();",
            "  }",
            "  br2.pause(() => {}, 10);",
            "  const elem: { pause: any } = { pause: vi.fn() };",
            "  const elemCopy = [...[elem]];",
            "  elemCopy[0].pause = setTimeout;",
            "  elem.pause(() => {}, 10);",
            "  const fake = vi.fn();",
            "  const [, ...tail] = flag ? [fake] : [fake, setTimeout];",
            "  const [pause] = [...tail, fake];",
            "  pause(() => {}, 10);",
            "  const [, ...condTail] = flag ? [fake] : [fake, fake];",
            "  const [firstCond, secondCond] = [...condTail, setTimeout];",
            "  firstCond(() => {}, 10);",
            "  secondCond(() => {}, 10);",
            "  const condDirect = flag ? [] : [setInterval];",
            "  const [directPause] = [...condDirect, fake];",
            "  directPause(() => {}, 10);",
            "  const m1: { pause: any } = { pause: vi.fn() };",
            "  const m2: { pause: any } = { pause: vi.fn() };",
            "  let letCond = m1;",
            "  if (flag) letCond = m2;",
            "  letCond.pause = setTimeout;",
            "  m1.pause(() => {}, 10);",
            "  m2.pause(() => {}, 10);",
            "  const cyc: any = { pause: setTimeout };",
            "  cyc.self = cyc;",
            "  cyc.self.self.pause(() => {}, 10);",
            "  function mutateFwd() { fwdAlias.pause = setTimeout; }",
            "  const fwd: { pause: any } = { pause: vi.fn() };",
            "  const fwdAlias = fwd;",
            "  mutateFwd();",
            "  fwd.pause(() => {}, 10);",
            "  const pad: any[] = [];",
            "  pad[64] = vi.fn();",
            "  const [cappedPause] = [...(flag ? pad : []), setTimeout];",
            "  cappedPause(() => {}, 10);",
            "  const cappedArr = [...(flag ? pad : []), setTimeout];",
            "  cappedArr[65](() => {}, 10);",
            "  const [cappedSpreadPause] = [...(flag ? pad : []), ...[setInterval]];",
            "  cappedSpreadPause(() => {}, 10);",
            "}",
            "declare const afterEach: (fn: () => void) => void;",
            "declare const it: (name: string, fn: () => void) => void;",
            "const hoistedPause = vi.hoisted(() => ({ pause: setTimeout }));",
            "afterEach(() => {",
            "  const alias = hoistedPause;",
            "  alias.pause = vi.fn();",
            "});",
            'it("first", () => hoistedPause.pause(() => {}, 10));',
            "function makeSiblingPause() { return { pause: setTimeout }; }",
            "const siblingHoistedPause = vi.hoisted(makeSiblingPause);",
            "afterEach(() => {",
            "  const siblingAlias = siblingHoistedPause;",
            "  siblingAlias.pause = vi.fn();",
            "});",
            'it("sibling", () => siblingHoistedPause.pause(() => {}, 10));',
            "function makeBranchPause(flag = true) {",
            "  if (flag) return { pause: setInterval };",
            "}",
            "const branchHoistedPause = vi.hoisted(makeBranchPause);",
            "function clearBranchPause(otherFlag: boolean) {",
            "  if (otherFlag) {",
            "    const branchAlias = branchHoistedPause;",
            "    branchAlias.pause = vi.fn();",
            "  }",
            "}",
            "clearBranchPause(false);",
            "branchHoistedPause?.pause(() => {}, 10);",
          ].join("\n"),
        },
      ],
      expected: [
        "ui/alias-array-sleep.test.tsx -> direct d.pause",
        "ui/alias-array-sleep.test.tsx -> direct origAlias.pause",
        "ui/alias-array-sleep.test.tsx -> direct a.inner.pause",
        "ui/alias-array-sleep.test.tsx -> direct b2.pause",
        "ui/alias-array-sleep.test.tsx -> direct c1.pause",
        "ui/alias-array-sleep.test.tsx -> direct c2.pause",
        "ui/alias-array-sleep.test.tsx -> direct k1.pause",
        "ui/alias-array-sleep.test.tsx -> direct k2.pause",
        "ui/alias-array-sleep.test.tsx -> direct br1.pause",
        "ui/alias-array-sleep.test.tsx -> direct br2.pause",
        "ui/alias-array-sleep.test.tsx -> direct elem.pause",
        "ui/alias-array-sleep.test.tsx -> direct pause",
        "ui/alias-array-sleep.test.tsx -> direct firstCond",
        "ui/alias-array-sleep.test.tsx -> direct secondCond",
        "ui/alias-array-sleep.test.tsx -> direct directPause",
        "ui/alias-array-sleep.test.tsx -> direct m1.pause",
        "ui/alias-array-sleep.test.tsx -> direct m2.pause",
        "ui/alias-array-sleep.test.tsx -> direct cyc.self.self.pause",
        "ui/alias-array-sleep.test.tsx -> direct fwd.pause",
        "ui/alias-array-sleep.test.tsx -> direct cappedPause",
        "ui/alias-array-sleep.test.tsx -> direct cappedArr.65",
        "ui/alias-array-sleep.test.tsx -> direct cappedSpreadPause",
        "ui/alias-array-sleep.test.tsx -> direct hoistedPause.pause",
        "ui/alias-array-sleep.test.tsx -> direct siblingHoistedPause.pause",
        "ui/alias-array-sleep.test.tsx -> direct branchHoistedPause.pause",
      ],
    },
    {
      name: "allows named UI/process helpers, spawned fixture programs, fake timers, spies, shadowed identifiers, comments, strings, and child script fixtures",
      entries: [
        {
          rel: "helpers/ui.ts",
          text: [
            "export async function pressEsc() { await new Promise((r) => setTimeout(r, 35)); }",
            "export async function waitForFrame() { const t = setTimeout(() => {}, 5); clearTimeout(t); }",
            "export async function renderTty() { const t = setTimeout(() => {}, 100); clearTimeout(t); }",
          ].join("\n"),
        },
        {
          rel: "helpers/env.ts",
          text: "export function armProcessKillDeadline() { const t = setTimeout(() => {}, 1000); clearTimeout(t); }",
        },
        {
          rel: "helpers/fake-agy-bin.mjs",
          text: "setInterval(() => {}, 1 << 30);",
        },
        {
          rel: "e2e/ok-timers.test.ts",
          text: [
            'import { promises as tpAllowed, setImmediate as imm } from "node:timers";',
            'import * as tpRest from "node:timers/promises";',
            'import { scheduler as schedAllowed, setImmediate as immP, setTimeout as sleep } from "node:timers/promises";',
            'vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });',
            "const realSetTimeout = globalThis.setTimeout;",
            'vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, ms) => realSetTimeout(fn, ms));',
            'vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn, ms, ...args) => realSetTimeout(fn, ms, ...args)) as typeof setTimeout);',
            'vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => realSetTimeout(...args)) as typeof setTimeout);',
            'vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { void args.length; void args.slice(); void args.at(1); void args.includes(10); return realSetTimeout(...args); }) as typeof setTimeout);',
            'vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args) => { const inner = (args: unknown[]) => { args[1] = 100; }; inner([]); return realSetTimeout(...args); }) as typeof setTimeout);',
            "export async function allowedTimerApis() { imm(() => {}); await immP(); await tpAllowed.setImmediate(); await schedAllowed.yield(); }",
            "export function withLocalParam(setTimeout: (cb: () => void) => void) { setTimeout(() => {}); }",
            "export function withLocalConst() { const setInterval = () => {}; setInterval(); }",
            "export function withLocalFn() { function setTimeout() {} setTimeout(); }",
            "export function withShadowedGlobal(globalThis: { setTimeout: () => void }) { globalThis.setTimeout(); }",
            "export function straightLineOverwrite() { let alias: any = setTimeout; alias = () => {}; alias(() => {}, 1); }",
            "export function forwardShadowedSetTimeout() { function run() { setTimeout(() => {}, 10); } const setTimeout = vi.fn(); run(); }",
            "export async function memberOverwriteSafe() { const d: { pause: (ms: number) => Promise<void> } = { pause: sleep }; d.pause = async () => {}; await d.pause(10); }",
            "export function aliasOverwriteAndSpreadSafe(flag: boolean) { const d: { pause: any } = { pause: setTimeout }; const alias = d; alias.pause = vi.fn(); d.pause(() => {}, 10); if (flag) { const sameBr: { pause: any } = { pause: setTimeout }; const sameBrAlias = sameBr; sameBrAlias.pause = vi.fn(); sameBr.pause(() => {}, 10); } const a: { inner: { pause: any } } = { inner: { pause: setTimeout } }; const b = a.inner; b.pause = vi.fn(); a.inner.pause(() => {}, 10); const a2: { inner: { pause: any } } = { inner: { pause: setTimeout } }; const b2 = a2.inner; a2.inner.pause = vi.fn(); b2.pause(() => {}, 10); const srcObj: { pause: any } = { pause: vi.fn() }; const spreadObj = { ...srcObj }; spreadObj.pause = setTimeout; srcObj.pause(() => {}, 10); const srcObj2: { pause: any; extra: number } = { pause: vi.fn(), extra: 1 }; const { extra: _e, ...restCopy } = srcObj2; restCopy.pause = setTimeout; srcObj2.pause(() => {}, 10); const srcArr: any[] = [vi.fn()]; const spreadArr = [...srcArr]; spreadArr[0] = setTimeout; srcArr[0](() => {}, 10); const srcArr2: any[] = [vi.fn(), vi.fn()]; const [, ...restArrCopy] = srcArr2; restArrCopy[0] = setTimeout; srcArr2[1](() => {}, 10); const fake = vi.fn(); const [, ...exactTail] = [fake, setTimeout]; const [safeExact1] = [fake]; safeExact1(() => {}, 10); const [, ...exactEmpty] = [setTimeout]; const [safeExact2] = [...exactEmpty, fake]; safeExact2(() => {}, 10); const [, ...sameLenEmpty] = flag ? [setTimeout] : [fake]; const [safeExact3] = [...sameLenEmpty, fake]; safeExact3(() => {}, 10); const exactCopy = [...exactTail]; exactCopy[0] = fake; const [safeExact4] = exactCopy; safeExact4(() => {}, 10); }",
            "export async function restExcludedSafe() { const { setTimeout: _st, ...withoutSetTimeout } = tpRest; await (withoutSetTimeout as any).setTimeout(10); const { pause: _p, ...restSafeObj } = { pause: sleep, other: async () => {} }; await (restSafeObj as any).pause(10); const [_first, ...restSafeArr] = [sleep, async () => {}]; await restSafeArr[0](10); }",
            'export function suppliedDoubles() { const { schedule = setTimeout } = { schedule: vi.fn() }; schedule(() => {}, 1); const [arrSchedule = setTimeout] = [vi.fn()]; arrSchedule(() => {}, 1); const opts = { schedule: () => {} }; const { schedule: optSchedule = setTimeout } = opts; optSchedule(() => {}, 1); let fn: any = vi.fn(); fn ??= setTimeout; fn(() => {}, 1); const safeCoalesceObj = { fn: vi.fn() }; safeCoalesceObj.fn ??= setTimeout; safeCoalesceObj.fn(() => {}, 1); const spreadOverride = { ...globalThis, setTimeout: vi.fn() }; spreadOverride.setTimeout(() => {}, 1); const spreadOverriddenBase = { setTimeout: () => {}, ...spreadOverride }; spreadOverriddenBase.setTimeout(() => {}, 1); const k = "setTimeout"; const computedOverride = { ...globalThis, [k]: vi.fn() }; computedOverride[k](() => {}, 1); const computedMethodOverride = { ...globalThis, [k]() {} }; computedMethodOverride[k](() => {}, 1); const { schedule: methodSchedule = setTimeout } = { schedule() {} }; methodSchedule(() => {}, 1); const fake = { ...globalThis, setTimeout() {} }; fake.setTimeout(() => {}, 1); function fakeSchedule() {} const { schedule: fnSchedule = setTimeout } = { schedule: fakeSchedule }; fnSchedule(() => {}, 1); let fn2: any = fakeSchedule; fn2 ??= setTimeout; fn2(() => {}, 1); const selfFn = function namedDouble() { const { schedule: selfSchedule = setTimeout } = { schedule: namedDouble }; selfSchedule(() => {}, 1); }; void selfFn; let keptOpts: any = { schedule: vi.fn() }; beforeEach(() => { keptOpts = { schedule: vi.fn() }; }); const { schedule: keptSchedule = setTimeout } = keptOpts; keptSchedule(() => {}, 1); }',
            "// setTimeout(() => {}, 50)",
            "/* setInterval(() => {}, 100) */",
            'const childCode = "setTimeout(() => {}, 30000); setInterval(() => {}, 1000);";',
            'const sh = `exec node -e "setInterval(() => {}, 1000)"`;',
            "await paceResizeStep(8);",
            'await withControlDeadline(exited, 5000, "shutdown");',
          ].join("\n"),
        },
      ],
      expected: [],
    },
  ])("direct sleep checker: $name", ({ entries, expected }) => {
    expect(findDirectSleepViolations(entries)).toEqual(expected);
  });

  it("requires a specific inline justification on any biome-ignore suppression", () => {
    expect(allCodeFiles.some((entry) => entry.rel === "vitest.config.ts")).toBe(true);
    expect(findUnjustifiedSuppressions(allCodeFiles)).toEqual([]);
    expect(
      findUnjustifiedSuppressions([
        {
          rel: "src/ui/Bad.tsx",
          text: [
            "// biome-ignore lint/correctness/useExhaustiveDependencies",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: skip",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: needed",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: TODO later",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: FIXME: clean up soon",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: temporary workaround",
            "// biome-ignore lint/correctness/useExhaustiveDependencies: disable lint for now",
            "export const x = 1;",
          ].join("\n"),
        },
        {
          rel: "vitest.config.ts",
          text: ["// biome-ignore lint/correctness/noUnusedVariables: TODO later", "export default {};"].join("\n"),
        },
        {
          rel: "src/ui/Good.tsx",
          text: [
            "// biome-ignore lint/correctness/useExhaustiveDependencies: intentional mount-only subscription to stable ref",
            'const fixtureText = "// biome-ignore lint/correctness/noUnusedVariables: skip";',
            "export const y = fixtureText;",
          ].join("\n"),
        },
      ]),
    ).toEqual([
      "src/ui/Bad.tsx -> unjustified biome-ignore (missing reason)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (skip)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (needed)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (TODO later)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (FIXME: clean up soon)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (temporary workaround)",
      "src/ui/Bad.tsx -> unjustified biome-ignore (disable lint for now)",
      "vitest.config.ts -> unjustified biome-ignore (TODO later)",
    ]);
  });

  it("keeps preset: none with all five targeted Biome rules enabled globally and exercises violations and valid fixtures", () => {
    const biomeConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "biome.json"), "utf8")) as {
      linter?: { rules?: Record<string, unknown> };
      overrides?: unknown[];
    };
    const rules = biomeConfig.linter?.rules ?? {};
    expect(rules.preset).toBe("none");
    expect((rules.nursery as Record<string, unknown> | undefined)?.noFloatingPromises).toBe("error");
    const correctness = (rules.correctness as Record<string, unknown> | undefined) ?? {};
    expect(correctness.noUnusedImports).toBe("error");
    expect(correctness.noUnusedVariables).toBe("error");
    expect(correctness.useHookAtTopLevel).toBe("error");
    expect(correctness.useExhaustiveDependencies).toBe("error");
    expect(biomeConfig.overrides ?? []).toEqual([]);

    const biomeBin = path.join(REPO_ROOT, "node_modules", "@biomejs", "biome", "bin", "biome");
    const runBiomeDir = (fixtureFiles: Record<string, string>) => {
      const dir = tmpDir("sgy-biome-rules-");
      fs.copyFileSync(path.join(REPO_ROOT, "biome.json"), path.join(dir, "biome.json"));
      for (const [rel, content] of Object.entries(fixtureFiles)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      }
      return spawnSync(process.execPath, [biomeBin, "lint"], { cwd: dir, encoding: "utf8" });
    };

    const badResult = runBiomeDir({
      "src/ui/PromptInput.tsx": [
        'import { useEffect } from "react";',
        "export function PreviouslyScoped({ value }: { value: number }) {",
        "  useEffect(() => { console.log(value); }, []);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/ui/DiffOverlay.tsx": [
        'import { useEffect } from "react";',
        "export function GloballyCovered({ folder }: { folder: string }) {",
        "  useEffect(() => { console.log(folder); }, []);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/ui/violations.tsx": [
        'import fs from "node:fs";',
        'import { useState } from "react";',
        "export function Violations({ flag }: { flag: boolean }) {",
        "  const unused = 1;",
        "  if (flag) { useState(0); }",
        "  Promise.resolve(1);",
        "  return null;",
        "}",
      ].join("\n"),
    });
    expect(badResult.error).toBeUndefined();
    expect(badResult.status).not.toBe(0);
    const badOut = `${badResult.stdout}\n${badResult.stderr}`;
    expect(badOut).toMatch(/PromptInput\.tsx[\s\S]*useExhaustiveDependencies/);
    expect(badOut).toMatch(/DiffOverlay\.tsx[\s\S]*useExhaustiveDependencies/);
    expect(badOut).toMatch(/lint\/correctness\/noUnusedImports/);
    expect(badOut).toMatch(/lint\/correctness\/noUnusedVariables/);
    expect(badOut).toMatch(/lint\/correctness\/useHookAtTopLevel/);
    expect(badOut).toMatch(/lint\/nursery\/noFloatingPromises/);

    const goodResult = runBiomeDir({
      "src/ui/PromptInput.tsx": [
        'import { useEffect } from "react";',
        "export function PreviouslyScoped({ value }: { value: number }) {",
        "  useEffect(() => { console.log(value); }, [value]);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/ui/DiffOverlay.tsx": [
        'import { useEffect } from "react";',
        "export function GloballyCovered({ folder }: { folder: string }) {",
        "  useEffect(() => { console.log(folder); }, [folder]);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/ui/valid.tsx": [
        'import path from "node:path";',
        'import { useState } from "react";',
        "export function Valid() {",
        '  let label = path.basename("/a/b");',
        "  const [count] = useState(0);",
        "  void Promise.resolve(count);",
        "  return `${label}:${count}`;",
        "}",
      ].join("\n"),
    });
    expect(goodResult.error).toBeUndefined();
    expect(goodResult.status).toBe(0);
  });

  it("matches every coverage group glob in vitest.config.ts to real src files and fails a below-floor group despite green global coverage", async () => {
    const configMod = (await import(pathToFileURL(path.join(REPO_ROOT, "vitest.config.ts")).href)) as {
      default: {
        test: {
          coverage: {
            exclude?: string[];
            thresholds: Record<string, number | Record<string, number>>;
          };
        };
      };
    };
    const coverage = configMod.default.test.coverage;
    expect(coverage.exclude).toEqual(["src/mascot/model-art.generated.ts"]);

    const thresholds = coverage.thresholds;
    expect(thresholds.lines).toBeGreaterThanOrEqual(94.56);
    expect(thresholds.branches).toBeGreaterThanOrEqual(87.64);
    expect(thresholds.functions).toBeGreaterThanOrEqual(94.76);
    expect(thresholds.statements).toBeGreaterThanOrEqual(93.64);

    const srcDir = path.join(REPO_ROOT, "src");
    const srcFiles = fs
      .readdirSync(srcDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `src/${path.relative(srcDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")}`)
      .filter((rel) => rel !== "src/mascot/model-art.generated.ts");

    const groupEntries = Object.entries(thresholds).filter(
      (entry): entry is [string, Record<string, number>] => typeof entry[1] === "object" && entry[1] !== null,
    );
    expect(groupEntries.length).toBeGreaterThanOrEqual(10);

    const matchedByAnyGroup = new Set<string>();
    for (const [glob, groupFloor] of groupEntries) {
      expect(groupFloor.branches, `${glob} branch floor`).toBeGreaterThanOrEqual(85);
      const matches = srcFiles.filter((rel) => path.posix.matchesGlob(rel, glob));
      expect(matches.length, `${glob} must match real files`).toBeGreaterThan(0);
      for (const match of matches) matchedByAnyGroup.add(match);
    }

    const uncoveredTsFiles = srcFiles.filter((rel) => rel.endsWith(".ts") && !matchedByAnyGroup.has(rel));
    expect(uncoveredTsFiles).toEqual([]);
    for (const required of [
      "src/cli.ts",
      "src/cli-args.ts",
      "src/react-runtime.ts",
      "src/ui/chat-markdown-parse.ts",
      "src/ui/windowed-list.ts",
      "src/ui/prompt-window-layout.ts",
      "src/types/acp.ts",
    ]) {
      expect(matchedByAnyGroup.has(required), `${required} must belong to a coverage group`).toBe(true);
    }

    const dir = tmpDir("sgy-cov-group-floor-");
    const writeFixture = (rel: string, content: string) => {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };
    writeFixture(
      "src/high/covered.ts",
      [
        "export function classify(n: number): string {",
        '  if (n === 0) return "z";',
        '  if (n === 1) return "a";',
        '  if (n === 2) return "b";',
        '  if (n === 3) return "c";',
        '  if (n === 4) return "d";',
        '  if (n === 5) return "e";',
        '  if (n === 6) return "f";',
        '  if (n === 7) return "g";',
        '  if (n === 8) return "h";',
        '  if (n === 9) return "i";',
        '  return "other";',
        "}",
      ].join("\n"),
    );
    writeFixture("src/low/uncovered.ts", 'export function gate(flag: boolean): string { return flag ? "yes" : "no"; }');
    writeFixture("src/types/only.ts", "export interface OnlyType { readonly id: string; }\n");
    writeFixture(
      "tests/fixture.test.ts",
      [
        'import { describe, expect, it } from "vitest";',
        'import { classify } from "../src/high/covered.ts";',
        'import { gate } from "../src/low/uncovered.ts";',
        'import type { OnlyType } from "../src/types/only.ts";',
        'describe("fixture", () => {',
        '  it("keeps aggregate green while src/low misses its branch floor", () => {',
        "    for (let i = 0; i <= 10; i++) expect(classify(i)).toBeTruthy();",
        '    expect(gate(true)).toBe("yes");',
        '    const item: OnlyType = { id: "ok" };',
        '    expect(item.id).toBe("ok");',
        "  });",
        "});",
      ].join("\n"),
    );
    writeFixture(
      "vitest.config.mjs",
      [
        "export default {",
        "  test: {",
        '    environment: "node",',
        '    include: ["tests/**/*.test.ts"],',
        "    coverage: {",
        '      provider: "v8",',
        '      include: ["src/**/*.ts"],',
        '      reporter: ["text-summary"],',
        "      thresholds: {",
        "        lines: 85,",
        "        branches: 85,",
        "        functions: 85,",
        "        statements: 85,",
        '        "src/high/**/*.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },',
        '        "src/low/**/*.ts": { lines: 85, branches: 85, functions: 85, statements: 85 },',
        '        "src/types/**/*.ts": { lines: 85, branches: 85, functions: 85, statements: 85 },',
        "      },",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const vitestBin = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
    const run = spawnSync(
      process.execPath,
      [vitestBin, "run", "--coverage", "--root", dir, "--config", path.join(dir, "vitest.config.mjs")],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(run.error).toBeUndefined();
    expect(run.status).not.toBe(0);
    const out = `${run.stdout}\n${run.stderr}`;
    expect(out).toContain('ERROR: Coverage for branches (50%) does not meet "src/low/**/*.ts" threshold (85%)');
    expect(out).not.toMatch(/does not meet global threshold/);
    expect(out).not.toContain('"src/high/**/*.ts"');
    expect(out).not.toContain('"src/types/**/*.ts"');
  });
});

describe("local ! commands (local-shell)", () => {
  it.each([
    ["POSIX uses an absolute $SHELL", { SHELL: "/bin/bash" }, "linux", { cmd: "/bin/bash", args: ["-c", "ls | wc"] }],
    ["POSIX ignores a relative $SHELL", { SHELL: "bash" }, "darwin", { cmd: "/bin/sh", args: ["-c", "ls | wc"] }],
    [
      "Windows uses a fully qualified ComSpec",
      { ComSpec: "D:\\Tools\\cmd.exe" },
      "win32",
      { cmd: "D:\\Tools\\cmd.exe", args: ["/d", "/s", "/c", '"ls | wc"'] },
    ],
    [
      "Windows ignores a relative ComSpec",
      { ComSpec: "cmd.exe", SystemRoot: "E:\\Win\\" },
      "win32",
      { cmd: "E:\\Win\\System32\\cmd.exe", args: ["/d", "/s", "/c", '"ls | wc"'] },
    ],
    [
      "Windows with nothing set",
      {},
      "win32",
      { cmd: "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/s", "/c", '"ls | wc"'] },
    ],
  ] as const)("resolveLocalShell: %s", (_name, env, platform, expected) => {
    expect(resolveLocalShell("ls | wc", { ...env }, platform)).toMatchObject(expected);
  });

  it("keeps the first 64 KiB and the last 192 KiB without splitting a character", () => {
    const window = new OutputWindow();
    const unit = Buffer.from("é", "utf8");
    const total = OUTPUT_HEAD_BYTES + OUTPUT_TAIL_BYTES + 10_001;
    const all = Buffer.concat(Array.from({ length: Math.ceil(total / 2) }, () => unit));
    for (let i = 0; i < all.length; i += 4093) window.push(all.subarray(i, i + 4093));
    const { head, tail, omittedBytes } = window.read();
    expect(head).toMatch(/^é+$/);
    expect(tail).toMatch(/^é+$/);
    expect(Buffer.byteLength(head) + Buffer.byteLength(tail) + omittedBytes).toBe(all.length);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(OUTPUT_TAIL_BYTES);
  });

  async function run(command: string, cwd = os.tmpdir()) {
    const output = new OutputWindow();
    const handle = startLocalCommand({ command, cwd, env: process.env, output, onOutput: () => {} });
    return { handle, output, result: handle.done };
  }

  it.runIf(isPosix)("merges stdout and stderr in order and reports a nonzero exit", async () => {
    const { output, result } = await run("echo one; echo two >&2; echo three; exit 3");
    await expect(result).resolves.toMatchObject({ exitCode: 3, stopped: false });
    const lines = output.read().head.trim().split("\n");
    expect(lines.filter((line) => line !== "two")).toEqual(["one", "three"]);
    expect(lines.filter((line) => line === "two")).toHaveLength(1);
  });

  it.runIf(isPosix)("runs in the given folder, one shell per command", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sg-local-cwd-")));
    try {
      const { output, result } = await run("pwd; cd / && pwd", dir);
      await result;
      expect(output.read().head).toBe(`${dir}\n/\n`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(isPosix)(
    "stop kills the whole group, even a child that ignores TERM and holds the pipe after the shell exits",
    async () => {
      const { handle, output, result } = await run("(trap '' TERM; echo started; sleep 30; echo late) &");
      await vi.waitFor(() => expect(output.read().head).toContain("started"));
      handle.stop();
      await expect(result).resolves.toMatchObject({ stopped: true });
      expect(output.read().head).not.toContain("late");
    },
  );

  it("a shell that can't start settles once with the error", async () => {
    const output = new OutputWindow();
    const handle = startLocalCommand({
      command: "true",
      cwd: path.join(os.tmpdir(), "sg-no-such-folder-xyz"),
      env: process.env,
      output,
      onOutput: () => {},
    });
    await expect(handle.done).resolves.toMatchObject({ exitCode: null, error: expect.any(String) });
  });

  it.runIf(!isPosix)("Windows runs a quoted pipeline through cmd.exe", async () => {
    const { output, result } = await run('echo "a b" | findstr "a"');
    await expect(result).resolves.toMatchObject({ exitCode: 0 });
    expect(output.read().head).toContain('"a b"');
  });
});

describe("agy probe remote summary", () => {
  it.each([
    [exit(ACTIVE), "active"],
    [exit("private unrecognized response"), "unknown"],
    [exit("", 1, "private error"), "unavailable"],
    [{ kind: "timeout" } as const, "timeout"],
  ] as const)("only requests status and reports %j as %s", async (response, state) => {
    const { run, calls } = fakeRun([response]);
    const runner = createRemoteControl({ run });
    const dispose = vi.spyOn(runner, "dispose");
    expect(await probeRemoteSummary(runner)).toBe(state);
    expect(calls.map((c) => c.args)).toEqual([["remote-control", "status"]]);
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe.runIf(hasCommand("git"))("guardrails diff, receipts, and verify:live (0.8.7)", () => {
  const BASE_BIOME = JSON.stringify(
    {
      files: { includes: ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts", "!!src/mascot/model-art.generated.ts"] },
      linter: {
        rules: {
          preset: "none",
          correctness: { noUnusedVariables: "error", useHookAtTopLevel: "error" },
        },
      },
    },
    null,
    2,
  );

  const BASE_VITEST = [
    'import { defineConfig } from "vitest/config";',
    "export default defineConfig({",
    "  test: {",
    '    environment: "node",',
    "    coverage: {",
    '      include: ["src/**/*.{ts,tsx}"],',
    '      exclude: ["src/mascot/model-art.generated.ts"],',
    "      thresholds: { lines: 94.56, branches: 87.64, functions: 94.76, statements: 93.64 },",
    "    },",
    '    setupFiles: ["tests/helpers/setup.ts"],',
    '    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],',
    "  },",
    "});",
    "",
  ].join("\n");

  const BASE_PACKAGE = JSON.stringify(
    {
      name: "supergravity-cli",
      version: "0.8.7",
      scripts: {
        lint: "biome lint && biome format",
        typecheck: "tsc --noEmit -p tsconfig.test.json",
        build: "tsc",
        test: "vitest run",
        "probe:mcp": "node scripts/mcp-probe.mjs",
        "smoke:pilot": "tsx scripts/sgy-pilot.ts smoke",
        "check:guardrails": "tsx scripts/check-guardrails-diff.ts",
        verify:
          "npm run check:guardrails && npm run lint && npm run typecheck && npm run build && npm test && npm run probe:mcp && npm run smoke:pilot",
      },
    },
    null,
    2,
  );

  const BASE_CI = [
    "jobs:",
    "  check:",
    "    strategy:",
    "      matrix:",
    "        os: [ubuntu-latest, macos-latest, windows-latest]",
    "    env:",
    "      SGY_REQUIRE_PTY: 1",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "        with:",
    "          fetch-depth: 0",
    "      - run: npm run verify",
    "      - run: npm run check:guardrails",
    "      - run: npm run lint",
    "      - run: npm run typecheck",
    "      - run: npm run build",
    "      - run: npm test",
    "      - run: npm run coverage",
    "      - run: npm run probe:mcp",
    "      - run: npm run smoke:pilot",
    '      - env: { NO_COLOR: "1" }',
    "",
  ].join("\n");

  const BASE_POLICY_TEST = [
    'import { describe, it, expect } from "vitest";',
    'describe("policy", () => {',
    '  it("keeps every src file under 1000 lines, keeps the layering, and never names ~/.gemini or a keyring", () => {',
    "    const tooLong = [].filter(({ lines }: { lines: number }) => lines >= 1000);",
    "    expect(tooLong).toEqual([]);",
    "  });",
    '  it("layer checker: enforces levels", () => expect(true).toBe(true));',
    '  it("keeps overlay key hints in KeyHints.tsx and shortcuts.ts", () => expect(true).toBe(true));',
    '  it("rejects unchecked brand casts outside src/domain/ids.ts", () => expect(true).toBe(true));',
    '  it("rejects a deliberately bad ID in a negative typecheck fixture", () => expect(true).toBe(true));',
    "});",
    "",
  ].join("\n");

  const BASE_FAKE_TEST = [
    'import { it, expect } from "vitest";',
    'it("checks fake server", () => {',
    "  const server = createConnectedClient();",
    "  expect(server.invariantErrors).toEqual([]);",
    "});",
    "",
  ].join("\n");

  function cleanTestGitEnv(root: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...gitEnvFor(root),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    for (const key of [
      "GITHUB_EVENT_NAME",
      "GITHUB_EVENT_PATH",
      "GITHUB_SHA",
      "GITHUB_BASE_SHA",
      "GITHUB_HEAD_SHA",
      "GITHUB_EVENT_BEFORE",
      "SGY_GUARDRAILS_BASE",
      "SGY_GUARDRAILS_HEAD",
    ]) {
      delete env[key];
    }
    return env;
  }

  function createDisposableRepo(extraFiles: Record<string, string | Buffer> = {}) {
    const root = tmpDir("sgy-guardrails-repo-");
    const env = cleanTestGitEnv(root);
    const git = (...args: string[]) => {
      const res = spawnSync("git", args, { cwd: root, env, encoding: "utf8", windowsHide: true });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed (${res.signal ?? res.status}): ${res.stderr || res.stdout}`);
      }
      return res.stdout.trim();
    };
    const write = (rel: string, content: string | Buffer) => {
      const full = path.join(root, ...rel.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };

    git("init", "-b", "master");
    write(".gitignore", "dist/\ncoverage/\nnode_modules/\n");
    write("biome.json", BASE_BIOME);
    write("vitest.config.ts", BASE_VITEST);
    write("package.json", BASE_PACKAGE);
    write(".github/workflows/ci.yml", BASE_CI);
    write("src/app.ts", "export const ok = 1;\n");
    write(
      "src/store/session-invariants.ts",
      "export function check() { const violations: string[] = []; violations.push('x'); }\n",
    );
    write(
      "tests/helpers/setup.ts",
      "defaultSessionDiagnostics.onInvariantViolation = (m) => expect.soft(m).toBeUndefined();\n",
    );
    write(
      "tests/helpers/fake-agy.ts",
      "export class FakeAgyServer { invariantErrors: string[] = []; record() { this.invariantErrors.push('bad'); } }\n",
    );
    write("tests/acp/subprocess-policy.test.ts", BASE_POLICY_TEST);
    write("tests/e2e/sample.test.ts", BASE_FAKE_TEST);
    write("scripts/check-guardrails-diff.ts", "export const checkerVersion = 1;\n");
    for (const [rel, content] of Object.entries(extraFiles)) write(rel, content);

    git("add", "-A");
    const baseSha = git("commit-tree", git("write-tree"), "-m", "initial");
    git("update-ref", "HEAD", baseSha);
    git("update-ref", "refs/remotes/origin/master", baseSha);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    return { root, env, git, write, baseSha };
  }

  function makeBufferStream() {
    let text = "";
    return {
      write(chunk: string | Uint8Array) {
        text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
      read() {
        return text;
      },
    };
  }

  it("computes identical workingTreeHash for local and committed trees and detects binary, unusual-name, delete, untracked, mode, symlink, and changing-input mutations", async () => {
    const repo = createDisposableRepo({
      "assets/pic.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a]),
      "src/space name (1) é.ts": "export const name = 'ok';\n",
      "docs/workflow/reviews/0.8.7.md": "# initial prose\n",
    });

    const digest = sha256Hex("payload");
    const framedA = computeCanonicalInputHash([
      { path: "a\nb:1\tc", kind: "file", mode: "100644", encoding: "text", contentSize: 7, contentSha256: digest },
    ]);
    const framedB = computeCanonicalInputHash([
      { path: "a", kind: "file", mode: "100644", encoding: "text", contentSize: 7, contentSha256: digest },
      { path: "b:1\tc", kind: "file", mode: "100644", encoding: "text", contentSize: 7, contentSha256: digest },
    ]);
    expect(framedA).not.toBe(framedB);

    const committed0 = await computeCommittedTreeHash(repo.root, "HEAD", { env: repo.env });
    const working0 = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(working0.hash).toBe(committed0.hash);

    repo.write("docs/workflow/reviews/0.8.7.md", "# updated prose\n");
    repo.write("dist/ignored-artifact.js", "console.log('ignored');\n");
    expect((await computeWorkingTreeHash(repo.root, { env: repo.env })).hash).toBe(working0.hash);

    repo.write("src/app.ts", "export const ok = 1;\r\n");
    expect((await computeWorkingTreeHash(repo.root, { env: repo.env })).hash).toBe(working0.hash);
    repo.write("src/app.ts", "export const ok = 1;\n");

    repo.write("assets/pic.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a]));
    const afterBinary = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(afterBinary.hash).not.toBe(working0.hash);
    repo.git("checkout", "--", "assets/pic.bin");

    repo.write("src/weird quote's [a] (1).ts", "export const w = 2;\n");
    const afterUnusual = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(afterUnusual.hash).not.toBe(working0.hash);
    repo.git("add", "-A");
    repo.git("commit", "-m", "add unusual filename");
    expect((await computeCommittedTreeHash(repo.root, "HEAD", { env: repo.env })).hash).toBe(afterUnusual.hash);

    repo.write("src/untracked.ts", "export const u = 1;\n");
    const u1 = await computeWorkingTreeHash(repo.root, { env: repo.env });
    repo.write("src/untracked.ts", "export const u = 2;\n");
    const u2 = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(u1.hash).not.toBe(afterUnusual.hash);
    expect(u2.hash).not.toBe(u1.hash);
    fs.unlinkSync(path.join(repo.root, "src/untracked.ts"));

    fs.unlinkSync(path.join(repo.root, "src/app.ts"));
    const afterDelete = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(afterDelete.hash).not.toBe(afterUnusual.hash);
    repo.git("checkout", "--", "src/app.ts");

    repo.git("update-index", "--chmod=+x", "src/app.ts");
    syncPosixExecutableBit(path.join(repo.root, "src/app.ts"));
    const afterChmod = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(afterChmod.hash).not.toBe(afterUnusual.hash);
    repo.git("commit", "-m", "chmod +x");
    expect((await computeCommittedTreeHash(repo.root, "HEAD", { env: repo.env })).hash).toBe(afterChmod.hash);

    const blobTargetA = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo.root,
      env: repo.env,
      input: "nonexistent-target-a",
      encoding: "utf8",
    }).stdout.trim();
    const blobTargetB = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo.root,
      env: repo.env,
      input: "nonexistent-target-b",
      encoding: "utf8",
    }).stdout.trim();
    repo.git("update-index", "--add", "--cacheinfo", `120000,${blobTargetA},src/dangling-link`);
    const treeA = repo.git("write-tree");
    repo.git("update-index", "--add", "--cacheinfo", `120000,${blobTargetB},src/dangling-link`);
    const treeB = repo.git("write-tree");
    const hashLinkA = await computeCommittedTreeHash(repo.root, treeA, { env: repo.env });
    const hashLinkB = await computeCommittedTreeHash(repo.root, treeB, { env: repo.env });
    expect(hashLinkA.hash).not.toBe(hashLinkB.hash);
    repo.git("reset", "--hard", "HEAD");

    await expect(
      computeWorkingTreeHash(repo.root, {
        env: repo.env,
        afterRead: (rel) => {
          if (rel === "src/app.ts") repo.write("src/app.ts", "export const mutated = 999;\n");
        },
      }),
    ).rejects.toThrow(WorkingTreeHashError);
    repo.git("checkout", "--", "src/app.ts");
  });

  it.runIf(isPosix)("hashes real POSIX symlinks without following targets and fails on unreadable inputs", async () => {
    const repo = createDisposableRepo();
    const linkPath = path.join(repo.root, "src/sym");
    fs.symlinkSync("missing-target-1", linkPath);
    const h1 = await computeWorkingTreeHash(repo.root, { env: repo.env });
    fs.unlinkSync(linkPath);
    fs.symlinkSync("missing-target-2", linkPath);
    const h2 = await computeWorkingTreeHash(repo.root, { env: repo.env });
    expect(h1.hash).not.toBe(h2.hash);
    repo.git("add", "src/sym");
    repo.git("commit", "-m", "commit symlink");
    expect((await computeCommittedTreeHash(repo.root, "HEAD", { env: repo.env })).hash).toBe(h2.hash);

    const unreadable = path.join(repo.root, "src/app.ts");
    fs.chmodSync(unreadable, 0o000);
    try {
      await expect(computeWorkingTreeHash(repo.root, { env: repo.env })).rejects.toThrow(WorkingTreeHashError);
    } finally {
      fs.chmodSync(unreadable, 0o644);
    }
  });

  it("resolves CI synthetic merge PR heads, multi-commit push ranges, local working-tree states, and fails closed when no base is available", async () => {
    const repo = createDisposableRepo();
    repo.git("checkout", "-b", "feature/multi");

    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 80.0"));
    repo.git("add", "vitest.config.ts");
    repo.git("commit", "-m", "weaken branches");
    repo.write("README.md", "# benign change\n");
    repo.git("add", "README.md");
    repo.git("commit", "-m", "docs commit");
    const prHeadSha = repo.git("rev-parse", "HEAD");

    repo.git("checkout", "master");
    repo.write("src/other.ts", "export const other = 1;\n");
    repo.git("add", "src/other.ts");
    repo.git("commit", "-m", "master advances");
    const prBaseSha = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "--detach", prBaseSha);
    repo.git("merge", "--no-ff", prHeadSha, "-m", "synthetic merge");

    const prEventPath = path.join(tmpDir("sgy-pr-event-"), "event.json");
    fs.writeFileSync(
      prEventPath,
      JSON.stringify({ pull_request: { base: { sha: prBaseSha }, head: { sha: prHeadSha } } }),
    );
    const prReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: prEventPath },
    });
    expect(prReport.ok).toBe(false);
    expect(prReport.comparison.ok).toBe(true);
    if (prReport.comparison.ok) {
      expect(prReport.comparison.target.kind).toBe("commit");
      if (prReport.comparison.target.kind === "commit") {
        expect(prReport.comparison.target.headSha).toBe(prHeadSha);
        expect(prReport.comparison.target.isSyntheticMerge).toBe(true);
      }
    }
    expect(prReport.unapprovedFindings.map((f) => f.ruleId)).toContain("coverage.threshold.branches");

    const pushEventPath = path.join(tmpDir("sgy-push-event-"), "push.json");
    fs.writeFileSync(pushEventPath, JSON.stringify({ before: repo.baseSha, after: prHeadSha }));
    const pushReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: pushEventPath },
    });
    expect(pushReport.ok).toBe(false);
    expect(pushReport.unapprovedFindings.map((f) => f.ruleId)).toContain("coverage.threshold.branches");

    repo.git("checkout", "master");
    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 91.0"));
    repo.git("add", "vitest.config.ts");
    repo.git("commit", "-m", "strengthen branches on master");
    const strengthenedMasterSha = repo.git("rev-parse", "HEAD");

    const rollbackEventPath = path.join(tmpDir("sgy-rollback-event-"), "rollback.json");
    fs.writeFileSync(rollbackEventPath, JSON.stringify({ before: strengthenedMasterSha, after: repo.baseSha }));
    const rollbackReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: rollbackEventPath },
    });
    expect(rollbackReport.ok).toBe(false);
    expect(rollbackReport.comparison.ok).toBe(true);
    if (rollbackReport.comparison.ok) {
      expect(rollbackReport.comparison.baseSha).toBe(strengthenedMasterSha);
      expect(rollbackReport.comparison.target).toMatchObject({ kind: "commit", headSha: repo.baseSha });
    }
    expect(rollbackReport.unapprovedFindings.map((f) => f.ruleId)).toContain("coverage.threshold.branches");

    repo.git("checkout", "-b", "feature/clean-from-base", repo.baseSha);
    repo.write("README.md", "# clean pr from older base\n");
    repo.git("add", "README.md");
    repo.git("commit", "-m", "clean docs change");
    const cleanPrHeadSha = repo.git("rev-parse", "HEAD");

    const rewritePushPath = path.join(tmpDir("sgy-rewrite-event-"), "rewrite.json");
    fs.writeFileSync(rewritePushPath, JSON.stringify({ before: strengthenedMasterSha, after: cleanPrHeadSha }));
    const rewritePushReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: rewritePushPath },
    });
    expect(rewritePushReport.ok).toBe(false);
    expect(rewritePushReport.comparison.ok).toBe(true);
    if (rewritePushReport.comparison.ok) {
      expect(rewritePushReport.comparison.baseSha).toBe(strengthenedMasterSha);
    }
    expect(rewritePushReport.unapprovedFindings.map((f) => f.ruleId)).toContain("coverage.threshold.branches");

    const cleanPrEventPath = path.join(tmpDir("sgy-clean-pr-event-"), "pr.json");
    fs.writeFileSync(
      cleanPrEventPath,
      JSON.stringify({ pull_request: { base: { sha: strengthenedMasterSha }, head: { sha: cleanPrHeadSha } } }),
    );
    const cleanPrReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: cleanPrEventPath },
    });
    expect(cleanPrReport.ok).toBe(true);
    expect(cleanPrReport.comparison.ok).toBe(true);
    if (cleanPrReport.comparison.ok) {
      expect(cleanPrReport.comparison.baseSha).toBe(repo.baseSha);
    }
    expect(cleanPrReport.findings).toEqual([]);

    const missingEventPath = path.join(tmpDir("sgy-missing-event-"), "missing.json");
    fs.writeFileSync(missingEventPath, JSON.stringify({ before: "f".repeat(40), after: prHeadSha }));
    const missingReport = await runGuardrailsDiffCheck({
      repoRoot: repo.root,
      env: { ...repo.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: missingEventPath },
    });
    expect(missingReport.ok).toBe(false);
    expect(missingReport.exitCode).toBe(2);
    expect(missingReport.comparison.ok).toBe(false);

    const orphanRoot = tmpDir("sgy-orphan-repo-");
    const orphanEnv = cleanTestGitEnv(orphanRoot);
    const og = (...a: string[]) => spawnSync("git", a, { cwd: orphanRoot, env: orphanEnv, encoding: "utf8" });
    og("init", "-b", "master");
    fs.writeFileSync(path.join(orphanRoot, "a.ts"), "export const a = 1;\n");
    og("add", "-A");
    og("commit", "-m", "c1");
    fs.writeFileSync(path.join(orphanRoot, "a.ts"), "export const a = 2;\n");
    og("add", "-A");
    og("commit", "-m", "c2");
    const noBase = await runGuardrailsDiffCheck({ repoRoot: orphanRoot, env: orphanEnv });
    expect(noBase.ok).toBe(false);
    expect(noBase.exitCode).toBe(2);
    expect(noBase.error).toMatch(/--base/);
  });

  it("distinguishes strengthenings from weakenings, ambiguous edits, renames, and checker self-edits, and enforces scoped Guardrail-Override rules", async () => {
    const repo = createDisposableRepo();

    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 89.0"));
    repo.write(
      "biome.json",
      BASE_BIOME.replace('"useHookAtTopLevel": "error"', '"useHookAtTopLevel": "error", "noUnreachable": "error"'),
    );
    repo.write("package.json", BASE_PACKAGE.replace("npm run smoke:pilot", "npm run smoke:pilot && npm run extra"));
    const strong = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(strong.ok).toBe(true);
    expect(strong.findings).toEqual([]);
    repo.git("checkout", "--", ".");

    repo.write("biome.json", BASE_BIOME.replace('"noUnusedVariables": "error"', '"noUnusedVariables": "off"'));
    repo.write("src/app.ts", "// biome-ignore lint/correctness/noUnusedVariables: skip\nexport const ok = 1;\n");
    repo.write(
      "tests/e2e/sample.test.ts",
      'import { it } from "vitest";\nit.skip("checks fake server", () => { createConnectedClient(); });\n',
    );
    const weak = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(weak.ok).toBe(false);
    const weakRules = weak.unapprovedFindings.map((f) => f.ruleId);
    expect(weakRules).toContain("biome.rule.correctness.noUnusedVariables");
    expect(weakRules).toContain("lint.inline-suppression");
    expect(weakRules).toContain("test.skip-or-only");
    expect(weakRules).toContain("fake-agy.assertion-removed");
    repo.git("checkout", "--", ".");

    repo.write(
      "vitest.config.ts",
      BASE_VITEST.replace("branches: 87.64", "branches: Number(process.env.FLOOR ?? 87.64)"),
    );
    const ambiguous = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.unapprovedFindings.map((f) => f.ruleId)).toContain("vitest.ambiguous");
    repo.git("checkout", "--", ".");

    repo.git("mv", "tests/e2e/sample.test.ts", "tests/e2e/sample.disabled.txt");
    repo.write("scripts/check-guardrails-diff.ts", "export const checkerVersion = 2;\n");
    const renameAndSelfEdit = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(renameAndSelfEdit.ok).toBe(false);
    expect(renameAndSelfEdit.unapprovedFindings.map((f) => f.ruleId)).toContain("test.renamed-out-of-suite");
    expect(renameAndSelfEdit.unapprovedFindings.map((f) => f.ruleId)).toContain("checker.self-edit");
    repo.git("reset", "--hard", "HEAD");

    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 85.0"));
    repo.write(
      "docs/workflow/reviews/0.8.7.md",
      [
        "# 0.8.7 Check",
        "",
        "Guardrail-Override:",
        "- rule: coverage.threshold.branches",
        "- change: vitest.config.ts",
        "- reason: TBD",
        "- compensating-test: tests/missing.test.ts",
        "",
      ].join("\n"),
    );
    const badOverride = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(badOverride.ok).toBe(false);
    expect(badOverride.overrideErrors.length).toBeGreaterThan(0);

    repo.write(
      "docs/workflow/reviews/0.8.7.md",
      [
        "# 0.8.7 Check",
        "",
        "Guardrail-Override:",
        "- rule: coverage.threshold.branches",
        "- change: vitest.config.ts",
        "- reason: Temporarily lowering branches during verified module extraction in 0.8.7.",
        '- compensating-test: tests/acp/subprocess-policy.test.ts "layer checker:"',
        "",
      ].join("\n"),
    );
    const approvedOverride = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(approvedOverride.ok).toBe(true);
    expect(approvedOverride.overriddenFindings).toHaveLength(1);

    repo.git("checkout", "--", "vitest.config.ts");
    const staleOverride = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(staleOverride.ok).toBe(false);
    expect(staleOverride.overrideErrors.some((e) => /Stale or unrelated/.test(e.message))).toBe(true);
  });

  it("detects removed string-returning invariant checks and this.checkInvariants hooks in store and orchestrator", async () => {
    const realisticSessionInvariants = [
      "export function sessionViolation(session: { pendingPermission?: { sessionId: string }; sessionId: string; activeTurn?: boolean }, scope: string): string | undefined {",
      '  if (session.pendingPermission && session.pendingPermission.sessionId !== session.sessionId) return "Permission belongs to another session";',
      '  if (scope === "update") return;',
      '  if (scope === "replay") {',
      '    if (session.activeTurn) return "Replay left a turn or tool running";',
      "    return;",
      "  }",
      '  if (session.activeTurn) return "Interrupted session still has an active turn";',
      "}",
      "",
    ].join("\n");

    const realisticOrchestratorInvariants = [
      "function checkGrants(snapshot: { activeSlots: number; activeGrants: Set<unknown> }): string | undefined {",
      '  if (snapshot.activeSlots < 0) return "Active slot count cannot be negative";',
      '  if (snapshot.activeSlots !== snapshot.activeGrants.size) return "Active slot count does not match granted slots";',
      "}",
      "function checkTasks(snapshot: { stopped: boolean }): string | undefined {",
      '  if (snapshot.stopped) return "Running task is missing its active delegation or slot grant";',
      "}",
      "export function orchestratorViolation(snapshot: { activeSlots: number; activeGrants: Set<unknown>; stopped: boolean }): string | undefined {",
      "  return checkGrants(snapshot) ?? checkTasks(snapshot);",
      "}",
      "",
    ].join("\n");

    const realisticSessionStore = [
      'import { sessionViolation } from "./session-invariants.js";',
      "export class SessionStore {",
      "  private reportViolation?: (message: string) => void;",
      "  assertInvariants(): void {",
      '    const message = this.findViolation([], "snapshot");',
      "    if (message) throw new Error(message);",
      "  }",
      "  private findViolation(sessions: unknown[], scope: string): string | undefined {",
      "    for (const session of sessions) {",
      "      const message = sessionViolation(session as never, scope);",
      "      if (message) return message;",
      "    }",
      "  }",
      '  private checkInvariants(sessions: unknown[], scope = "update"): void {',
      "    if (!this.reportViolation) return;",
      "    const message = this.findViolation(sessions, scope);",
      "    if (message) this.reportViolation(message);",
      "  }",
      "  open(): void { this.checkInvariants([]); }",
      "  close(): void { this.checkInvariants([]); }",
      '  interrupt(): void { this.checkInvariants([], "interruption"); }',
      "}",
      "",
    ].join("\n");

    const realisticOrchestrator = [
      'import { orchestratorViolation } from "./orchestrator-invariants.js";',
      "export class Orchestrator {",
      "  private reportViolation?: (message: string) => void;",
      "  assertInvariants(): void {",
      "    const message = this.findViolation();",
      "    if (message) throw new Error(message);",
      "  }",
      "  private findViolation(): string | undefined {",
      "    return orchestratorViolation({ activeSlots: 0, activeGrants: new Set(), stopped: false });",
      "  }",
      "  private checkInvariants(): void {",
      "    if (!this.reportViolation) return;",
      "    const message = this.findViolation();",
      "    if (message) this.reportViolation(message);",
      "  }",
      "  delegate(): void { this.checkInvariants(); }",
      "  cancel(): void { this.checkInvariants(); }",
      "}",
      "",
    ].join("\n");

    const repo = createDisposableRepo({
      "src/store/session-invariants.ts": realisticSessionInvariants,
      "src/acp/orchestrator-invariants.ts": realisticOrchestratorInvariants,
      "src/store/session-store.ts": realisticSessionStore,
      "src/acp/orchestrator.ts": realisticOrchestrator,
    });

    repo.write(
      "src/store/session-invariants.ts",
      realisticSessionInvariants.replace(
        '  if (session.activeTurn) return "Interrupted session still has an active turn";\n',
        "",
      ),
    );
    repo.write(
      "src/acp/orchestrator-invariants.ts",
      realisticOrchestratorInvariants.replace('return "Active slot count cannot be negative";', "return undefined;"),
    );
    repo.write(
      "src/store/session-store.ts",
      realisticSessionStore.replace(
        '  interrupt(): void { this.checkInvariants([], "interruption"); }\n',
        "  interrupt(): void {}\n",
      ),
    );
    repo.write(
      "src/acp/orchestrator.ts",
      realisticOrchestrator.replace("  cancel(): void { this.checkInvariants(); }\n", "  cancel(): void {}\n"),
    );

    const removed = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(removed.ok).toBe(false);
    expect(removed.unapprovedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "invariant.check-weakened", path: "src/store/session-invariants.ts" }),
        expect.objectContaining({ ruleId: "invariant.check-weakened", path: "src/acp/orchestrator-invariants.ts" }),
        expect.objectContaining({ ruleId: "invariant.store-hook-removed", path: "src/store/session-store.ts" }),
        expect.objectContaining({ ruleId: "invariant.orchestrator-hook-removed", path: "src/acp/orchestrator.ts" }),
      ]),
    );
    repo.git("checkout", "--", ".");

    repo.write(
      "src/acp/orchestrator-invariants.ts",
      realisticOrchestratorInvariants.replace(
        "return checkGrants(snapshot) ?? checkTasks(snapshot);",
        "return checkGrants(snapshot);",
      ),
    );
    const disconnectedHelper = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(disconnectedHelper.ok).toBe(false);
    expect(disconnectedHelper.unapprovedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "invariant.check-weakened", path: "src/acp/orchestrator-invariants.ts" }),
      ]),
    );
    repo.git("checkout", "--", ".");

    repo.write(
      "src/store/session-store.ts",
      realisticSessionStore.replace(
        "const message = this.findViolation(sessions, scope);",
        "const message = undefined;",
      ),
    );
    repo.write(
      "src/acp/orchestrator.ts",
      realisticOrchestrator.replace(
        "return orchestratorViolation({ activeSlots: 0, activeGrants: new Set(), stopped: false });",
        "return undefined;",
      ),
    );
    const neuteredHooks = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(neuteredHooks.ok).toBe(false);
    expect(neuteredHooks.unapprovedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "invariant.store-hook-removed", path: "src/store/session-store.ts" }),
        expect.objectContaining({ ruleId: "invariant.orchestrator-hook-removed", path: "src/acp/orchestrator.ts" }),
      ]),
    );
    repo.git("checkout", "--", ".");

    const emptyAssertion = /assertInvariants\(\): void \{[^}]+\}/;
    repo.write(
      "src/store/session-store.ts",
      realisticSessionStore.replace(emptyAssertion, "assertInvariants(): void {}"),
    );
    repo.write("src/acp/orchestrator.ts", realisticOrchestrator.replace(emptyAssertion, "assertInvariants(): void {}"));
    const emptyAssertions = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(emptyAssertions.unapprovedFindings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(["invariant.store-hook-removed", "invariant.orchestrator-hook-removed"]),
    );
    repo.git("checkout", "--", ".");

    repo.write(
      "src/store/session-invariants.ts",
      realisticSessionInvariants.replace(
        'return "Interrupted session still has an active turn";',
        "return `Interrupted turn remained active`;",
      ),
    );
    repo.write(
      "src/acp/orchestrator.ts",
      realisticOrchestrator.replace(
        "  cancel(): void { this.checkInvariants(); }",
        "  cancel(): void { this.checkInvariants(); }\n  sweep(): void { this.checkInvariants(); }",
      ),
    );
    const strengthened = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(strengthened.ok).toBe(true);
    expect(strengthened.findings).toEqual([]);
  });

  it("protects verify:live against no-ops and detects Node 24 removal from CI matrix even when step expressions mention 24", async () => {
    const pkgWithVerifyLive = JSON.stringify(
      {
        ...JSON.parse(BASE_PACKAGE),
        scripts: {
          ...JSON.parse(BASE_PACKAGE).scripts,
          "verify:live": "tsx scripts/verify-live.ts",
        },
      },
      null,
      2,
    );
    const ciWithMatrix = [
      "on:",
      "  push:",
      "    branches: [master]",
      "  pull_request:",
      "    branches: [master]",
      "jobs:",
      "  check:",
      "    strategy:",
      "      fail-fast: false",
      "      matrix:",
      "        os: [ubuntu-latest, macos-latest, windows-latest]",
      "        node: [22, 24]",
      "        include:",
      "          - os: ubuntu-latest",
      "            node: 22.15.0",
      "            floor: true",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "        with:",
      "          fetch-depth: 0",
      "      - if: matrix.floor",
      '        run: test "$(node -v)" = v22.15.0',
      "      - name: Check coverage",
      "        if: matrix.os == 'ubuntu-latest' && matrix.node == 24",
      "        run: npm run coverage",
      "      - name: Tests under an inherited NO_COLOR",
      "        if: matrix.os == 'ubuntu-latest' && matrix.node == 24",
      "        run: npm test",
      "        env:",
      '          NO_COLOR: "1"',
      "",
    ].join("\n");

    const repo = createDisposableRepo({
      "package.json": pkgWithVerifyLive,
      ".github/workflows/ci.yml": ciWithMatrix,
    });

    for (const badCmd of [
      "true",
      ":",
      "exit 0",
      "echo ok",
      "",
      "tsx scripts/verify-live.ts || true",
      "tsx scripts/verify-live.ts; true",
      "node -e 'process.exit(0)'",
    ]) {
      repo.write(
        "package.json",
        pkgWithVerifyLive.replace(
          '"verify:live": "tsx scripts/verify-live.ts"',
          `"verify:live": ${JSON.stringify(badCmd)}`,
        ),
      );
      const res = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
      expect(res.ok).toBe(false);
      expect(res.unapprovedFindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ruleId: "verify.script.verify:live", severity: "weakening" }),
        ]),
      );
    }

    const pkgWithoutVerifyLive = JSON.parse(pkgWithVerifyLive) as { scripts: Record<string, string> };
    delete pkgWithoutVerifyLive.scripts["verify:live"];
    repo.write("package.json", JSON.stringify(pkgWithoutVerifyLive, null, 2));
    const removedScript = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(removedScript.ok).toBe(false);
    expect(removedScript.unapprovedFindings.map((f) => f.ruleId)).toContain("verify.script.verify:live");
    repo.git("checkout", "--", "package.json");

    repo.write(".github/workflows/ci.yml", ciWithMatrix.replace("node: [22, 24]", "node: [22]"));
    const droppedNode24 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(droppedNode24.ok).toBe(false);
    expect(droppedNode24.unapprovedFindings.map((f) => f.ruleId)).toContain("ci.matrix-node.24");
    repo.git("checkout", "--", ".github/workflows/ci.yml");

    repo.write(
      ".github/workflows/ci.yml",
      ciWithMatrix.replace("node: [22, 24]", "node: [22]") +
        "  docs:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, macos-latest, windows-latest]\n        node: [24]\n    runs-on: ${{ matrix.os }}\n    steps:\n      - run: echo docs\n",
    );
    const unrelatedJob = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(unrelatedJob.unapprovedFindings.map((f) => f.ruleId)).toContain("ci.matrix-node.24");

    repo.write(
      ".github/workflows/ci.yml",
      ciWithMatrix.replace(
        "        include:",
        "        exclude:\n          - os: ubuntu-latest\n            node: 24\n        include:",
      ),
    );
    const excludedUbuntu24 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(excludedUbuntu24.ok).toBe(false);
    expect(excludedUbuntu24.unapprovedFindings.map((f) => f.ruleId)).toContain("ci.matrix-cell.ubuntu-latest.24");
    repo.git("checkout", "--", ".github/workflows/ci.yml");

    repo.write(
      ".github/workflows/ci.yml",
      ciWithMatrix.replace(
        "        include:\n          - os: ubuntu-latest\n            node: 22.15.0\n            floor: true\n",
        "",
      ),
    );
    const droppedFloorInclude = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(droppedFloorInclude.ok).toBe(false);
    expect(droppedFloorInclude.unapprovedFindings.map((f) => f.ruleId)).toContain("ci.matrix-node.22.15.0");
    repo.git("checkout", "--", ".github/workflows/ci.yml");

    for (const replacement of ["", "floor: false"]) {
      repo.write(".github/workflows/ci.yml", ciWithMatrix.replace("floor: true", replacement));
      const missingFloor = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
      expect(missingFloor.unapprovedFindings.map((f) => f.ruleId)).toContain("ci.matrix-floor");
    }

    repo.write(
      ".github/workflows/ci.yml",
      ciWithMatrix.replace("        node: [22, 24]", "        node:\n          - 22\n          - '24'\n          - 26"),
    );
    const expandedMatrix = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(expandedMatrix.ok).toBe(true);
    expect(expandedMatrix.findings).toEqual([]);
  });

  it("flags checker.self-edit on modification, rename, or deletion of every extracted guardrails module", async () => {
    const checkerModules = [
      "scripts/lib/guardrails-diff.ts",
      "scripts/lib/guardrails-comparison.ts",
      "scripts/lib/guardrails-ci.ts",
      "scripts/lib/guardrails-config.ts",
      "scripts/lib/guardrails-policy.ts",
      "scripts/lib/guardrails-overrides.ts",
    ];
    const repo = createDisposableRepo(
      Object.fromEntries(checkerModules.map((mod) => [mod, "export const checkerVersion = 1;\n"])),
    );

    for (const mod of checkerModules) {
      repo.write(mod, "export const checkerVersion = 2;\n");
      const modified = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
      expect(modified.ok).toBe(false);
      expect(modified.unapprovedFindings).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: "checker.self-edit", path: mod })]),
      );
      repo.git("checkout", "--", mod);
    }

    repo.git("mv", "scripts/lib/guardrails-policy.ts", "scripts/lib/guardrails-policy-moved.ts");
    const renamed = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(renamed.ok).toBe(false);
    expect(renamed.unapprovedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: "checker.self-edit",
          path: "scripts/lib/guardrails-policy-moved.ts",
          severity: "weakening",
        }),
      ]),
    );
    repo.git("reset", "--hard", "HEAD");

    fs.unlinkSync(path.join(repo.root, "scripts/lib/guardrails-overrides.ts"));
    const deleted = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(deleted.ok).toBe(false);
    expect(deleted.unapprovedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: "checker.self-edit",
          path: "scripts/lib/guardrails-overrides.ts",
          severity: "weakening",
        }),
      ]),
    );
  });

  it("makes receipts survive receipt-only and combined commits, keeps unchanged historical receipts valid in later PRs, and rejects amended output, leaks, duplicates, and unrefreshed edits", async () => {
    const repo = createDisposableRepo();
    repo.git("checkout", "-b", "feature/receipt-test");
    repo.write("src/app.ts", "export const ok = 2;\n");

    const hashBeforeCommit = (await computeWorkingTreeHash(repo.root, { env: repo.env })).hash;
    const headBeforeCommit = repo.git("rev-parse", "HEAD");
    const receipt = createReceipt({
      milestone: "0.8.7",
      scenarioId: "mcp-probe",
      command: "npm run probe:mcp",
      platform: "linux-x64",
      versions: { sgy: "0.8.7", node: "24.0.0" },
      gitHead: headBeforeCommit,
      workingTreeHash: hashBeforeCommit,
      status: "pass",
      exitCode: 0,
      result: { lines: ["ok   connect", "PASS"] },
    });

    const reviewPath = path.join(repo.root, "docs/workflow/reviews/0.8.7.md");
    upsertReviewReceipts(reviewPath, "0.8.7", [receipt]);

    const localUntracked = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(localUntracked.ok).toBe(true);
    expect(localUntracked.receiptValidation?.freshReceipts).toHaveLength(1);

    repo.git("add", "src/app.ts");
    repo.git("commit", "-m", "source change");
    repo.git("add", "docs/workflow/reviews/0.8.7.md");
    repo.git("commit", "-m", "record receipt");
    const afterReceiptCommit = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(afterReceiptCommit.ok).toBe(true);
    expect(afterReceiptCommit.receiptValidation?.freshReceipts).toHaveLength(1);

    const mergedSha = repo.git("rev-parse", "HEAD");
    repo.git("update-ref", "refs/remotes/origin/master", mergedSha);

    repo.write("src/app.ts", "export const ok = 3;\n");
    const existingMd = fs.readFileSync(reviewPath, "utf8");
    fs.writeFileSync(reviewPath, `${existingMd}\nAdditional review note beside old receipt.\n`);
    const laterProseEdit = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(laterProseEdit.ok).toBe(true);
    expect(laterProseEdit.receiptValidation?.historicalReceipts).toHaveLength(1);
    expect(laterProseEdit.receiptValidation?.freshReceipts).toHaveLength(0);

    const sat = evaluateRouteSatisfaction({
      requiredScenarios: ["mcp-probe"],
      freshReceipts: (laterProseEdit.receiptValidation?.freshReceipts ?? []).map((r) => r.receipt),
      historicalReceipts: (laterProseEdit.receiptValidation?.historicalReceipts ?? []).map((r) => r.receipt),
      currentWorkingTreeHash: laterProseEdit.workingTreeHash!,
    });
    expect(sat.ok).toBe(false);
    expect(sat.entries[0]?.state).toBe("historical");

    const editedOldReceipt = createReceipt({
      milestone: "0.8.7",
      scenarioId: "mcp-probe",
      command: "npm run probe:mcp",
      platform: "linux-x64",
      versions: { sgy: "0.8.7", node: "24.0.0" },
      gitHead: headBeforeCommit,
      workingTreeHash: hashBeforeCommit,
      status: "pass",
      exitCode: 0,
      result: { lines: ["ok   connect", "PASS edited"] },
    });
    upsertReviewReceipts(reviewPath, "0.8.7", [editedOldReceipt]);
    const staleEdit = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(staleEdit.ok).toBe(false);
    expect(staleEdit.receiptValidation?.findings.some((f) => f.code === "stale_working_tree_hash")).toBe(true);

    const freshHash = (await computeWorkingTreeHash(repo.root, { env: repo.env })).hash;
    const validFresh = createReceipt({
      milestone: "0.8.7",
      scenarioId: "mcp-probe",
      command: "npm run probe:mcp",
      platform: "linux-x64",
      versions: { sgy: "0.8.7", node: "24.0.0" },
      gitHead: mergedSha,
      workingTreeHash: freshHash,
      status: "pass",
      exitCode: 0,
      result: { lines: ["PASS original"] },
    });
    const tamperedMd = `# 0.8.7 Check\n\n${formatReceiptBlock(validFresh).replace("PASS original", "PASS tampered")}\n`;
    fs.writeFileSync(reviewPath, tamperedMd);
    const tamperedCheck = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.receiptValidation?.findings.some((f) => f.code === "output_digest_mismatch")).toBe(true);

    const leakyRaw = formatReceiptBlock({
      ...validFresh,
      result: { summary: "ran in C:\\Users\\alice\\secret" },
    });
    fs.writeFileSync(
      reviewPath,
      `# 0.8.7 Check\n\n${formatReceiptBlock(validFresh)}\n\n${formatReceiptBlock(validFresh)}\n`,
    );
    const dupCheck = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(dupCheck.ok).toBe(false);
    expect(dupCheck.receiptValidation?.findings.some((f) => f.code === "duplicate_id")).toBe(true);

    fs.writeFileSync(reviewPath, `# 0.8.7 Check\n\n${leakyRaw}\n`);
    const leakCheck = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(leakCheck.ok).toBe(false);
    expect(leakCheck.receiptValidation?.findings.some((f) => f.code === "leak_detected")).toBe(true);

    fs.unlinkSync(reviewPath);
    const retired = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(retired.ok).toBe(true);
  });

  it("routes mixed UI/store changes, docs-only changes, and unmatched executable paths accurately, and runs verify:live with shim reuse, stale regeneration, Windows visibility, and separated baseline/readiness scores", async () => {
    const mixed = planVerificationRoutes([
      { status: "M", path: "src/ui/Footer.tsx" },
      { status: "M", path: "src/store/session-store.ts" },
    ]);
    expect(mixed.areas).toEqual(expect.arrayContaining(["ui-cli", "store"]));
    expect(mixed.scenarios).toEqual(
      expect.arrayContaining(["store-models", "headless-persistence", "pilot-screens", "pilot-screens-compact"]),
    );

    const nonLayoutUi = planVerificationRoutes([{ status: "M", path: "src/ui/shortcuts.ts" }]);
    expect(nonLayoutUi.scenarios).toEqual(["pilot-screens"]);
    const interactionStateRoute = planVerificationRoutes([{ status: "M", path: "src/ui/app/interaction-state.ts" }]);
    expect(interactionStateRoute.scenarios).toEqual(["pilot-screens", "pilot-screens-compact"]);
    const chatTranscriptAreaRoute = planVerificationRoutes([
      { status: "M", path: "src/ui/app/ChatTranscriptArea.tsx" },
    ]);
    expect(chatTranscriptAreaRoute.scenarios).toEqual(["pilot-screens", "pilot-screens-compact"]);
    for (const layoutFile of [
      "src/ui/ResumePicker.tsx",
      "src/ui/RestoreOverlay.tsx",
      "src/ui/ChatEntryView.tsx",
      "src/ui/chat-virtual.ts",
      "src/ui/chat-markdown.tsx",
      "src/ui/chat-markdown-parse.ts",
      "src/ui/markdown-table.ts",
      "src/ui/ThinkingIndicator.tsx",
      "src/ui/ToolCallRow.tsx",
      "src/ui/diff-view.ts",
      "src/ui/tool-call-view.ts",
      "src/ui/permission-details.ts",

      "src/ui/QueuedPrompts.tsx",
      "src/ui/AskQuestionPicker.tsx",
      "src/ui/CopyPicker.tsx",
      "src/ui/prompt-window-layout.ts",
    ]) {
      expect(planVerificationRoutes([{ status: "M", path: layoutFile }]).scenarios).toEqual([
        "pilot-screens",
        "pilot-screens-compact",
      ]);
    }
    expect(planVerificationRoutes([{ status: "A", path: "src/engine/doctor.ts" }]).scenarios).toEqual(
      expect.arrayContaining(["mcp-probe", "headless-lifecycle", "agy-probe", "orchestrator-eval"]),
    );
    expect(planVerificationRoutes([{ status: "A", path: "src/util/terminal-caps.ts" }]).scenarios).toEqual([
      "pilot-screens",
    ]);

    const docsOnly = planVerificationRoutes([
      { status: "M", path: "README.md" },
      { status: "M", path: "docs/PROJECT_SCOPE.md" },
    ]);
    expect(docsOnly.scenarios).toEqual([]);
    expect(docsOnly.unmatchedExecutablePaths).toEqual([]);

    const unmatched = planVerificationRoutes([{ status: "A", path: "tools/new-runner.ts" }]);
    expect(unmatched.unmatchedExecutablePaths).toEqual(["tools/new-runner.ts"]);

    const repo = createDisposableRepo();
    repo.write("README.md", "# updated docs\n");
    const docsCalls: string[] = [];
    const docsStdout = makeBufferStream();
    const docsStderr = makeBufferStream();
    const docsCode = await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      stdout: docsStdout,
      stderr: docsStderr,
      runCommand: (cmd, args) => {
        docsCalls.push(`${cmd} ${args.join(" ")}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(docsCode).toBe(0);
    expect(docsCalls).toEqual([]);

    repo.write("src/acp/orchestrator-runner.ts", "export const r = 1;\n");
    repo.write("src/ui/Footer.tsx", "export const f = 1;\n");
    const reviewFile = path.join(repo.root, "docs/workflow/reviews/0.8.7.md");
    const staleReceipt = createReceipt({
      milestone: "0.8.7",
      scenarioId: "mcp-probe",
      command: "npm run probe:mcp",
      platform: "linux-x64",
      versions: { sgy: "0.8.7", node: "24.0.0" },
      gitHead: repo.baseSha,
      workingTreeHash: "a".repeat(64),
      status: "pass",
      exitCode: 0,
      result: { lines: ["PASS old"] },
    });
    upsertReviewReceipts(reviewFile, "0.8.7", [staleReceipt]);

    const invocations: string[] = [];
    const fakeRunner = (cmd: string, args: readonly string[]): CommandExecutionResult => {
      const full = `${cmd} ${args.join(" ")}`;
      invocations.push(full);
      if (full === "npm run probe:mcp") {
        return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
      }
      if (full.includes("eval-orchestrator.ts")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            exitCode: 0,
            profile: "neon-low",
            agyVersion: "1.5.28",
            score: {
              denominator: 6,
              delegatedCount: 3,
              explicitSuccess: false,
              complete: true,
              ready: false,
              totals: { completedDelegations: 3, nativeSubagentCases: 0, directEditCases: 1 },
            },
            cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
            lifecycle: [
              { id: "background-follow-up", status: "ok" },
              { id: "background-cancel", status: "ok" },
              { id: "keepalive-preemption", status: "ok" },
            ],
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "Test Files  1 passed (1)\n", stderr: "" };
    };

    const winOut = makeBufferStream();
    const winErr = makeBufferStream();
    const winCode = await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "win32",
      arch: "x64",
      stdout: winOut,
      stderr: winErr,
      runCommand: fakeRunner,
    });
    expect(winCode).toBe(1);
    expect(invocations.filter((c) => c === "npm run probe:mcp")).toHaveLength(1);
    const writtenMd = fs.readFileSync(reviewFile, "utf8");
    const parsedReceipts = parseReviewReceipts(writtenMd, "docs/workflow/reviews/0.8.7.md");
    const byId = new Map(parsedReceipts.map((b) => [b.receipt?.scenarioId, b.receipt] as const));
    expect(byId.get("mcp-probe")?.result).toMatchObject({ reusedFromOfflineVerify: true });
    expect(byId.get("pilot-screens")?.status).toBe("unsupported");
    expect(byId.get("orchestrator-eval")?.result).toMatchObject({
      baseline: expect.objectContaining({ complete: true, denominator: 6, delegatedCount: 3 }),
      readiness: expect.objectContaining({ ready: false, minDelegated: 4 }),
    });

    repo.write("src/acp/client.ts", "export const client = 1;\n");
    await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "win32",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommand: (cmd, args) => {
        if (args.includes("scripts/probe-agy.ts")) {
          return { exitCode: null, stdout: JSON.stringify({ exitCode: 0, fileChecks: { status: "ok" } }), stderr: "" };
        }
        const result = fakeRunner(cmd, args);
        return args.includes("scripts/eval-orchestrator.ts") ? { ...result, exitCode: null } : result;
      },
    });
    const interrupted = parseReviewReceipts(fs.readFileSync(reviewFile, "utf8"), "docs/workflow/reviews/0.8.7.md");
    for (const id of ["agy-probe", "orchestrator-eval"]) {
      expect(interrupted.find((entry) => entry.receipt?.scenarioId === id)?.receipt).toMatchObject({
        status: "fail",
        exitCode: 1,
      });
    }

    const cliOut = makeBufferStream();
    const cliErr = makeBufferStream();
    const cliExit = await runCheckGuardrailsCli([], {
      repoRoot: repo.root,
      env: repo.env,
      stdout: cliOut,
      stderr: cliErr,
    });
    expect(cliExit).toBe(0);

    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 50.0"));
    const blockedByWeakening = await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommand: fakeRunner,
    });
    expect(blockedByWeakening).toBe(1);
  });

  it("emits shared v1 receipts from probe-agy, eval-orchestrator, headless-runner, and sgy-pilot smoke --receipt", async () => {
    const context = {
      milestone: "0.8.7",
      sgyVersion: "0.8.7",
      gitHead: "a".repeat(40),
      workingTreeHash: "b".repeat(64),
      repoRoot: REPO_ROOT,
    };
    const basicProbeReceipt = buildAgyProbeReceipt(
      {
        exitCode: 0,
        version: "1.5.28",
        quota: { state: "disabled" },
        remote: "inactive",
        commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
      } as never,
      context,
      false,
    );
    expect(basicProbeReceipt.schemaVersion).toBe(1);
    expect(basicProbeReceipt.scenarioId).toBe("agy-probe-basic");
    expect(basicProbeReceipt.status).toBe("pass");

    const fullProbeReceipt = buildAgyProbeReceipt(
      {
        exitCode: 0,
        version: "1.5.28",
        quota: { state: "disabled" },
        remote: "inactive",
        commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
        fileChecks: { status: "ok" },
      } as never,
      context,
      true,
    );
    expect(fullProbeReceipt.schemaVersion).toBe(1);
    expect(fullProbeReceipt.scenarioId).toBe("agy-probe");
    expect(fullProbeReceipt.status).toBe("pass");

    const evalReceipt = buildOrchestratorEvalReceipt(
      {
        exitCode: 0,
        profile: "neon-low",
        agyVersion: "1.5.28",
        score: {
          denominator: 6,
          delegatedCount: 4,
          explicitSuccess: true,
          complete: true,
          ready: true,
          duplicateIds: [],
          missingStep5Ids: [],
          missingExplicit: false,
          totals: {
            attempts: 5,
            nativeSubagentCases: 0,
            directEditCases: 0,
            completedDelegations: 4,
            builderReuseCases: 1,
            tokens: "unknown",
            latencyMs: "unknown",
          },
          cases: [],
        },
        lifecycle: [
          { id: "background-follow-up", status: "ok", unobservedTransitions: [] },
          { id: "background-cancel", status: "ok", unobservedTransitions: [] },
          { id: "keepalive-preemption", status: "ok", unobservedTransitions: [] },
        ],
      },
      context,
      true,
    );
    expect(evalReceipt.schemaVersion).toBe(1);
    expect(evalReceipt.scenarioId).toBe("orchestrator-eval");
    expect(evalReceipt.status).toBe("pass");
    expect(evalReceipt.result).toMatchObject({
      baseline: expect.objectContaining({ delegatedCount: 4, complete: true }),
      readiness: expect.objectContaining({ ready: true }),
    });

    const pilotOut = makeBufferStream();
    const pilotErr = makeBufferStream();
    const pilotCode = await runPilotCli(["smoke", "--receipt"], {
      platform: "win32",
      stdout: pilotOut,
      stderr: pilotErr,
      repoRoot: REPO_ROOT,
    });
    expect(pilotCode).toBe(1);
    const pilotReceipt = JSON.parse(pilotOut.read().trim()) as {
      schemaVersion: number;
      scenarioId: string;
      status: string;
    };
    expect(pilotReceipt.schemaVersion).toBe(1);
    expect(pilotReceipt.scenarioId).toBe("pilot-smoke");
    expect(pilotReceipt.status).toBe("unsupported");

    const headlessOut = makeBufferStream();
    const headlessErr = makeBufferStream();
    const headlessCode = await runHeadless(["--receipt"], {
      stdout: headlessOut,
      stderr: headlessErr,
      signals: false,
    });
    expect(headlessCode).toBe(2);
    const headlessReceipt = JSON.parse(headlessOut.read().trim()) as {
      schemaVersion: number;
      scenarioId: string;
      status: string;
    };
    expect(headlessReceipt.schemaVersion).toBe(1);
    expect(headlessReceipt.scenarioId).toBe("headless-turn");
    expect(headlessReceipt.status).toBe("fail");
  });

  it("blocks adversarial Check counterexamples across suppressions, configs, CI, overrides, leaks, routes, skipped PTY tests, and stale-receipt pruning", async () => {
    const repo = createDisposableRepo({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, noUncheckedIndexedAccess: true },
        include: ["src/**/*.ts"],
      }),
      "tsconfig.test.json": JSON.stringify({ extends: "./tsconfig.json", include: ["src/**/*.ts", "tests/**/*.ts"] }),
      "scripts/verify-live.ts": "export const v = 1;\n",
    });

    repo.write("src/app.ts", "// @ts-nocheck\n// @ts-ignore\n// @ts-expect-error\nexport const ok = 1;\n");
    const c1 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(c1.unapprovedFindings.map((f) => f.ruleId)).toContain("lint.inline-suppression");
    repo.git("checkout", "--", "src/app.ts");

    repo.write(
      "package.json",
      BASE_PACKAGE.replace('"test": "vitest run"', '"test": "echo ok"').replace('"verify": "', '"verify": "exit 0 && '),
    );
    const c2 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(c2.unapprovedFindings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(["verify.script.test", "verify.script.verify"]),
    );
    repo.git("checkout", "--", "package.json");

    repo.write(
      "biome.json",
      JSON.stringify({
        files: {
          maxSize: 1,
          includes: ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts", "!!src/mascot/model-art.generated.ts"],
        },
        linter: {
          includes: ["!src/**"],
          rules: { preset: "none", correctness: { noUnusedVariables: "error", useHookAtTopLevel: "error" } },
        },
      }),
    );
    const c3 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(c3.unapprovedFindings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(["biome.linter.exclude", "biome.files.maxSize"]),
    );
    repo.git("checkout", "--", "biome.json");

    repo.write(
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: true, strictNullChecks: false }, include: ["src/**/*.ts"] }),
    );
    repo.write(
      "tsconfig.test.json",
      JSON.stringify({ compilerOptions: { strict: false }, include: ["src/**/*.ts", "tests/**/*.ts"] }),
    );
    const c4 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(c4.unapprovedFindings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(["tsconfig.strictNullChecks", "tsconfig.extends", "tsconfig.strict"]),
    );
    repo.git("checkout", "--", "tsconfig.json", "tsconfig.test.json");

    repo.write(
      ".github/workflows/ci.yml",
      BASE_CI.replace("- run: npm run verify", "# - run: npm run verify").replace(
        "- run: npm test",
        "- if: ${{ false }}\n      - run: npm test || :",
      ),
    );
    fs.unlinkSync(path.join(repo.root, "tests/e2e/sample.test.ts"));
    repo.write("scripts/verify-live.ts", "export const v = 2;\n");
    const m1 = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(m1.unapprovedFindings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining([
        "ci.verify",
        "ci.step-disabled",
        "ci.command-bypass",
        "test.file-deleted",
        "checker.self-edit",
      ]),
    );
    repo.git("checkout", "--", ".");

    const nestedFenceMd = [
      "# 0.8.7 Check",
      "",
      "````markdown",
      "```",
      "Guardrail-Override:",
      "- rule: coverage.threshold.branches",
      "- change: vitest.config.ts",
      "- reason: Example inside nested fence should not be parsed.",
      '- compensating-test: tests/acp/subprocess-policy.test.ts "layer checker:"',
      "```",
      "````",
      "",
    ].join("\n");
    expect(parseGuardrailOverrides(nestedFenceMd, "docs/workflow/reviews/0.8.7.md").entries).toEqual([]);

    repo.write("vitest.config.ts", BASE_VITEST.replace("branches: 87.64", "branches: 85.0"));
    repo.write(
      "docs/workflow/reviews/0.0.1.md",
      [
        "# 0.0.1 Check",
        "",
        "Guardrail-Override:",
        "- rule: coverage.threshold.branches",
        "- change: vitest.config.ts",
        "- reason: Wrong milestone file must not authorize 0.8.7 weakening.",
        '- compensating-test: tests/acp/subprocess-policy.test.ts "layer checker:"',
        "",
      ].join("\n"),
    );
    const wrongMilestone = await runGuardrailsDiffCheck({ repoRoot: repo.root, env: repo.env });
    expect(wrongMilestone.ok).toBe(false);
    expect(wrongMilestone.overrideErrors.some((e) => /does not match package version/.test(e.message))).toBe(true);
    fs.unlinkSync(path.join(repo.root, "docs/workflow/reviews/0.0.1.md"));
    repo.git("checkout", "--", "vitest.config.ts");

    const baseReceipt = createReceipt({
      milestone: "0.8.7",
      scenarioId: "mcp-probe",
      command: "npm run probe:mcp",
      platform: "darwin-arm64",
      versions: { sgy: "0.8.7", node: "24.0.0" },
      gitHead: repo.baseSha,
      workingTreeHash: "c".repeat(64),
      status: "pass",
      exitCode: 0,
      result: { ok: true },
    });
    const contradictoryMd = `# Notes\n\n${formatReceiptBlock({ ...baseReceipt, exitCode: 1 })}\n`;
    const m3Check = validateReviewReceiptsDiff({
      reviewFiles: [{ relPath: "docs/workflow/reviews/notes.md", baseContent: null, targetContent: contradictoryMd }],
      currentWorkingTreeHash: "c".repeat(64),
    });
    expect(m3Check.ok).toBe(false);
    expect(m3Check.findings.some((f) => f.code === "invalid_schema")).toBe(true);

    const nonVersionedMd = `# Notes\n\n${formatReceiptBlock(baseReceipt)}\n`;
    const nonVersionedCheck = validateReviewReceiptsDiff({
      reviewFiles: [{ relPath: "docs/workflow/reviews/notes.md", baseContent: null, targetContent: nonVersionedMd }],
      currentWorkingTreeHash: "c".repeat(64),
    });
    expect(nonVersionedCheck.ok).toBe(false);
    expect(nonVersionedCheck.findings.some((f) => f.code === "milestone_mismatch")).toBe(true);

    const leaks = findReceiptLeaks({
      ...baseReceipt,
      versions: { sgy: "C:\\Users\\alice\\secret", node: "Bearer ghp_123456789012345678901234567890" },
      result: { "C:\\Users\\alice\\repo": "/private/var/folders/ab/cd/T/sgy-probe-123" },
    });
    expect(leaks.length).toBeGreaterThanOrEqual(4);

    expect(planVerificationRoutes([{ status: "M", path: "src/acp/orchestrator.ts" }]).scenarios).toEqual(
      expect.arrayContaining(["mcp-probe", "orchestrator-eval"]),
    );
    expect(planVerificationRoutes([{ status: "M", path: "src/acp/client.ts" }]).scenarios).toEqual(
      expect.arrayContaining([
        "mcp-probe",
        "orchestrator-eval",
        "agy-probe",
        "acp-offline-parsers",
        "headless-lifecycle",
      ]),
    );
    expect(planVerificationRoutes([{ status: "M", path: "src/ui/fit-layout.ts" }]).scenarios).toEqual(
      expect.arrayContaining(["pilot-screens", "pilot-screens-compact"]),
    );
    expect(planVerificationRoutes([{ status: "M", path: ".gitattributes" }]).scenarios).toContain(
      "policy-harness-tests",
    );

    repo.write("src/git/working-tree.ts", "export const x = 1;\n");
    const reviewFile = path.join(repo.root, "docs/workflow/reviews/0.8.7.md");
    upsertReviewReceipts(reviewFile, "0.8.7", [
      createReceipt({
        milestone: "0.8.7",
        scenarioId: "agy-probe",
        command: "npm run probe:agy",
        platform: "linux-x64",
        versions: { sgy: "0.8.7", node: "24.0.0" },
        gitHead: repo.baseSha,
        workingTreeHash: "d".repeat(64),
        status: "pass",
        exitCode: 0,
        result: { version: "1.5.28" },
      }),
    ]);

    const skippedExit = await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommand: (cmd, args) => {
        const full = `${cmd} ${args.join(" ")}`;
        if (full.includes("disposable /diff overlay")) {
          const report = {
            numTotalTests: 233,
            numPassedTests: 0,
            numFailedTests: 0,
            numPendingTests: 233,
            success: true,
            testResults: [
              {
                status: "passed",
                assertionResults: [
                  {
                    fullName:
                      "CLI real subprocess & terminal contract POSIX PTY terminal contract renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells",
                    title:
                      "renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells",
                    status: "skipped",
                  },
                ],
              },
            ],
          };
          const outArg = args.find((a) => a.startsWith("--outputFile="));
          if (outArg) fs.writeFileSync(outArg.slice("--outputFile=".length), JSON.stringify(report));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "Tests  5 passed (5)\n", stderr: "" };
      },
    });
    expect(skippedExit).toBe(1);
    const afterPrune = parseReviewReceipts(fs.readFileSync(reviewFile, "utf8"), "docs/workflow/reviews/0.8.7.md");
    const ids = afterPrune.map((b) => b.receipt?.scenarioId);
    expect(ids).not.toContain("agy-probe");
    expect(afterPrune.find((b) => b.receipt?.scenarioId === "pilot-diff")?.receipt?.status).toBe("skipped");
  });

  it("keeps Windows test filters, report paths and prompts as separate arguments", () => {
    const cwd = tmpDir("sgy verifier ");
    const options = { cwd, env: process.env };
    const output = path.join(cwd, "test report.json");
    fs.writeFileSync(
      path.join(cwd, "selection.test.js"),
      'test("selected case", () => {}); test("selected other", () => { throw Error() });',
    );
    const result = withPlatform("win32", () =>
      defaultCommandRunner(
        "npx",
        ["vitest", "run", "--globals", "-t", "selected case", "--reporter=json", `--outputFile=${output}`],
        options,
      ),
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({ numPassedTests: 1 });
    const prompt = "Reply with the single word OK.";
    fs.writeFileSync(path.join(cwd, "echo.ts"), "console.log(JSON.stringify(process.argv.slice(2)))");
    const echo = withPlatform("win32", () => defaultCommandRunner("npx", ["tsx", "echo.ts", "-p", prompt], options));
    expect(echo.exitCode, echo.stderr).toBe(0);
    expect(JSON.parse(echo.stdout)).toEqual(["-p", prompt]);
  });

  it("verifies targeted Vitest JSON results by test name across PTY, recovery, and persistence routes and rejects missing, skipped, failed, or unparseable evidence", async () => {
    function makeVitestJson(
      assertions: ReadonlyArray<{ title: string; fullName?: string; status: string }>,
      unrelatedSkipped = 232,
    ) {
      const skippedRows = Array.from({ length: unrelatedSkipped }, (_, i) => ({
        fullName: `suite unrelated test ${i}`,
        title: `unrelated test ${i}`,
        status: "skipped",
      }));
      const all = [
        ...skippedRows,
        ...assertions.map((a) => ({
          fullName: a.fullName ?? `suite ${a.title}`,
          title: a.title,
          status: a.status,
        })),
      ];
      const passed = all.filter((a) => a.status === "passed").length;
      const failed = all.filter((a) => a.status === "failed").length;
      const pending = all.filter((a) => a.status === "skipped" || a.status === "pending").length;
      return {
        numTotalTests: all.length,
        numPassedTests: passed,
        numFailedTests: failed,
        numPendingTests: pending,
        success: failed === 0,
        testResults: [{ status: failed > 0 ? "failed" : "passed", assertionResults: all }],
      };
    }

    const writeVitestOutput = (args: readonly string[], payload: string): string | null => {
      const flag = args.find((a) => a.startsWith("--outputFile="));
      if (!flag) return null;
      const filePath = flag.slice("--outputFile=".length);
      fs.writeFileSync(filePath, payload, "utf8");
      return filePath;
    };

    const repo = createDisposableRepo();
    repo.write("src/git/working-tree.ts", "export const diff = 1;\n");
    repo.write("src/ui/Footer.tsx", "export const footer = 1;\n");
    repo.write("src/store/session-store.ts", "export const store = 1;\n");
    repo.write("src/engine/bootstrap.ts", "export const engine = 1;\n");
    const reviewFile = path.join(repo.root, "docs/workflow/reviews/0.8.7.md");

    const observedOutputFiles: string[] = [];
    const passCode = await runVerifyLive([], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      arch: "x64",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommand: (cmd, args) => {
        const full = `${cmd} ${args.join(" ")}`;
        if (full === "npm run probe:mcp") {
          return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
        }
        if (full === "npm run smoke:pilot") {
          return { exitCode: 0, stdout: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)\n", stderr: "" };
        }
        if (full.includes("probe-agy.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              version: "1.5.28",
              quota: { state: "disabled" },
              remote: "inactive",
              commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
              fileChecks: { status: "ok" },
            }),
            stderr: "",
          };
        }
        if (full.includes("eval-orchestrator.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              profile: "neon-low",
              agyVersion: "1.5.28",
              score: {
                denominator: 6,
                delegatedCount: 4,
                explicitSuccess: true,
                complete: true,
                ready: true,
                totals: { completedDelegations: 4, nativeSubagentCases: 0, directEditCases: 0 },
              },
              cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
              lifecycle: [
                { id: "background-follow-up", status: "ok" },
                { id: "background-cancel", status: "ok" },
                { id: "keepalive-preemption", status: "ok" },
              ],
            }),
            stderr: "",
          };
        }
        if (full.includes("headless-runner.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              outcome: "success",
              status: "done",
              stopReason: "end_turn",
              invariantFailures: [],
            }),
            stderr: "",
          };
        }
        if (full.includes("disposable /diff overlay")) {
          expect(args).toContain("--reporter=json");
          const outFile = writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson([
                {
                  title:
                    "renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells",
                  status: "passed",
                },
              ]),
            ),
          );
          expect(outFile).not.toBeNull();
          if (outFile) observedOutputFiles.push(outFile);
          return { exitCode: 0, stdout: `JSON report written to ${outFile}\n`, stderr: "" };
        }
        if (full.includes("semantic xterm cell regions")) {
          const outFile = writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson([
                {
                  title:
                    "checks semantic xterm cell regions across 80x24, 54x14, 40x12 shrink/grow, Ctrl+X Ctrl+S chord, and /find transcript search",
                  status: "passed",
                },
              ]),
            ),
          );
          expect(outFile).not.toBeNull();
          if (outFile) observedOutputFiles.push(outFile);
          return { exitCode: 0, stdout: `JSON report written to ${outFile}\n`, stderr: "" };
        }
        if (full.includes("recovers from single and chained crashes")) {
          const outFile = writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson(
                [
                  {
                    title:
                      "recovers from single and chained crashes without reloading closed sessions or duplicating replay, and escalates stop() SIGKILL",
                    status: "passed",
                  },
                ],
                120,
              ),
            ),
          );
          expect(outFile).not.toBeNull();
          if (outFile) observedOutputFiles.push(outFile);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("starts in an isolated temp state home")) {
          const outFile = writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson([
                {
                  title:
                    "starts in an isolated temp state home and disposable workspace, sends, resumes after restart, and cleans up",
                  status: "passed",
                },
              ]),
            ),
          );
          expect(outFile).not.toBeNull();
          if (outFile) observedOutputFiles.push(outFile);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("restores saved model, effort, and mode")) {
          const outFile = writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson(
                [
                  {
                    title:
                      "restores saved model, effort, and mode even when session/load omits catalogs or returns expanded model IDs",
                    status: "passed",
                  },
                ],
                120,
              ),
            ),
          );
          expect(outFile).not.toBeNull();
          if (outFile) observedOutputFiles.push(outFile);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "Tests  5 passed (5)\n", stderr: "" };
      },
    });
    expect(passCode).toBe(0);
    expect(observedOutputFiles.length).toBe(5);
    for (const filePath of observedOutputFiles) {
      expect(path.relative(repo.root, filePath).startsWith("..")).toBe(true);
      expect(fs.existsSync(filePath)).toBe(false);
    }

    const passReceipts = new Map(
      parseReviewReceipts(fs.readFileSync(reviewFile, "utf8"), "docs/workflow/reviews/0.8.7.md").map((b) => [
        b.receipt?.scenarioId,
        b.receipt,
      ]),
    );
    expect(passReceipts.get("pilot-diff")?.status).toBe("pass");
    expect(passReceipts.get("pilot-screens")?.status).toBe("pass");
    expect(passReceipts.get("pilot-screens-compact")?.status).toBe("pass");
    expect(passReceipts.get("headless-lifecycle")?.status).toBe("pass");
    expect(passReceipts.get("headless-persistence")?.status).toBe("pass");

    const failureCases: Array<{
      name: string;
      file: string;
      scenarioId: string;
      expectedStatus: "fail" | "skipped";
      respond: (args: readonly string[]) => CommandExecutionResult;
    }> = [
      {
        name: "PTY target missing while unrelated test passed",
        file: "src/git/working-tree.ts",
        scenarioId: "pilot-diff",
        expectedStatus: "fail",
        respond: (args) => {
          writeVitestOutput(
            args,
            JSON.stringify(makeVitestJson([{ title: "unrelated passing test", status: "passed" }])),
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "PTY target skipped",
        file: "src/git/working-tree.ts",
        scenarioId: "pilot-diff",
        expectedStatus: "skipped",
        respond: (args) => {
          writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson([
                {
                  title:
                    "renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells",
                  status: "skipped",
                },
              ]),
            ),
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "PTY target failed",
        file: "src/git/working-tree.ts",
        scenarioId: "pilot-diff",
        expectedStatus: "fail",
        respond: (args) => {
          writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson([
                {
                  title:
                    "renders disposable /diff overlay and non-truncated PermissionModal approval cleanly in xterm cells",
                  status: "failed",
                },
              ]),
            ),
          );
          return { exitCode: 1, stdout: "", stderr: "" };
        },
      },
      {
        name: "PTY unparseable plain-text evidence",
        file: "src/git/working-tree.ts",
        scenarioId: "pilot-diff",
        expectedStatus: "fail",
        respond: () => ({ exitCode: 0, stdout: "Tests  1 passed (1)\n", stderr: "" }),
      },
      {
        name: "PTY malformed JSON file",
        file: "src/git/working-tree.ts",
        scenarioId: "pilot-diff",
        expectedStatus: "fail",
        respond: (args) => {
          writeVitestOutput(args, "{not-valid-json");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "recovery target missing",
        file: "src/engine/bootstrap.ts",
        scenarioId: "headless-lifecycle",
        expectedStatus: "fail",
        respond: (args) => {
          writeVitestOutput(
            args,
            JSON.stringify(makeVitestJson([{ title: "some other protocol test", status: "passed" }], 10)),
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "recovery target skipped",
        file: "src/engine/bootstrap.ts",
        scenarioId: "headless-lifecycle",
        expectedStatus: "skipped",
        respond: (args) => {
          writeVitestOutput(
            args,
            JSON.stringify(
              makeVitestJson(
                [
                  {
                    title:
                      "recovers from single and chained crashes without reloading closed sessions or duplicating replay, and escalates stop() SIGKILL",
                    status: "skipped",
                  },
                ],
                10,
              ),
            ),
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "recovery unparseable evidence",
        file: "src/engine/bootstrap.ts",
        scenarioId: "headless-lifecycle",
        expectedStatus: "fail",
        respond: () => ({ exitCode: 0, stdout: "Tests  1 passed (1)\n", stderr: "" }),
      },
      {
        name: "persistence resume target missing",
        file: "src/store/session-store.ts",
        scenarioId: "headless-persistence",
        expectedStatus: "fail",
        respond: (args) => {
          const full = args.join(" ");
          if (full.includes("starts in an isolated temp state home")) {
            writeVitestOutput(
              args,
              JSON.stringify(
                makeVitestJson([
                  {
                    title:
                      "starts in an isolated temp state home and disposable workspace, sends, resumes after restart, and cleans up",
                    status: "passed",
                  },
                ]),
              ),
            );
          } else {
            writeVitestOutput(
              args,
              JSON.stringify(makeVitestJson([{ title: "unrelated protocol test", status: "passed" }], 10)),
            );
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "persistence isolation target skipped",
        file: "src/store/session-store.ts",
        scenarioId: "headless-persistence",
        expectedStatus: "skipped",
        respond: (args) => {
          const full = args.join(" ");
          if (full.includes("starts in an isolated temp state home")) {
            writeVitestOutput(
              args,
              JSON.stringify(
                makeVitestJson([
                  {
                    title:
                      "starts in an isolated temp state home and disposable workspace, sends, resumes after restart, and cleans up",
                    status: "skipped",
                  },
                ]),
              ),
            );
          } else {
            writeVitestOutput(
              args,
              JSON.stringify(
                makeVitestJson(
                  [
                    {
                      title:
                        "restores saved model, effort, and mode even when session/load omits catalogs or returns expanded model IDs",
                      status: "passed",
                    },
                  ],
                  10,
                ),
              ),
            );
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      {
        name: "persistence unparseable evidence",
        file: "src/store/session-store.ts",
        scenarioId: "headless-persistence",
        expectedStatus: "fail",
        respond: () => ({ exitCode: 0, stdout: "Tests  1 passed (1)\n", stderr: "" }),
      },
    ];

    for (const tc of failureCases) {
      const subRepo = createDisposableRepo();
      subRepo.write(tc.file, "export const v = 1;\n");
      const subReview = path.join(subRepo.root, "docs/workflow/reviews/0.8.7.md");
      const code = await runVerifyLive([], {
        repoRoot: subRepo.root,
        env: subRepo.env,
        platform: "linux",
        arch: "x64",
        stdout: makeBufferStream(),
        stderr: makeBufferStream(),
        runCommand: (cmd, args) => {
          const full = `${cmd} ${args.join(" ")}`;
          if (full === "npm run probe:mcp") {
            return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
          }
          if (full === "npm run smoke:pilot") {
            return { exitCode: 0, stdout: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)\n", stderr: "" };
          }
          if (full.includes("probe-agy.ts")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                exitCode: 0,
                version: "1.5.28",
                quota: { state: "disabled" },
                remote: "inactive",
                commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
                fileChecks: { status: "ok" },
              }),
              stderr: "",
            };
          }
          if (full.includes("eval-orchestrator.ts")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                exitCode: 0,
                profile: "neon-low",
                agyVersion: "1.5.28",
                score: {
                  denominator: 6,
                  delegatedCount: 4,
                  explicitSuccess: true,
                  complete: true,
                  ready: true,
                  totals: { completedDelegations: 4, nativeSubagentCases: 0, directEditCases: 0 },
                },
                cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
                lifecycle: [
                  { id: "background-follow-up", status: "ok" },
                  { id: "background-cancel", status: "ok" },
                  { id: "keepalive-preemption", status: "ok" },
                ],
              }),
              stderr: "",
            };
          }
          if (args.includes("-t")) {
            return tc.respond(args);
          }
          return { exitCode: 0, stdout: "Tests  5 passed (5)\n", stderr: "" };
        },
      });
      expect(code, tc.name).toBe(1);
      const receipts = parseReviewReceipts(fs.readFileSync(subReview, "utf8"), "docs/workflow/reviews/0.8.7.md");
      const target = receipts.find((b) => b.receipt?.scenarioId === tc.scenarioId)?.receipt;
      expect(target?.status, tc.name).toBe(tc.expectedStatus);
    }
  });

  it("rejects partial smoke, standalone turn, and incomplete probe or eval receipts from satisfying full verification routes", () => {
    const hash = "e".repeat(64);
    const context = {
      milestone: "0.8.7",
      sgyVersion: "0.8.7",
      gitHead: "a".repeat(40),
      workingTreeHash: hash,
      repoRoot: REPO_ROOT,
    };
    const mk = (scenarioId: string, command: string, result: unknown): ReceiptV1 =>
      createReceipt({
        milestone: "0.8.7",
        scenarioId,
        command,
        platform: "linux-x64",
        versions: { sgy: "0.8.7", node: "24.0.0" },
        gitHead: context.gitHead,
        workingTreeHash: hash,
        status: "pass",
        exitCode: 0,
        result,
      });

    const smokeOnlyAsPilotSmoke = mk("pilot-smoke", "npm run smoke:pilot", {
      summary: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)",
      viewport: { cols: 80, rows: 24 },
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["pilot-screens"],
        freshReceipts: [smokeOnlyAsPilotSmoke],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "missing" });

    const smokeOnlyForgedId = mk("pilot-screens", "npm run smoke:pilot", {
      summary: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)",
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["pilot-screens"],
        freshReceipts: [smokeOnlyForgedId],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "incomplete" });

    const completePilotScreens = mk(
      "pilot-screens",
      'npm run smoke:pilot && npx vitest run tests/e2e/cli-process.test.ts -t "semantic xterm cell regions"',
      {
        reusedSmokeFromOfflineVerify: true,
        smoke: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)",
        matchedTests: [
          "checks semantic xterm cell regions across 80x24, 54x14, 40x12 shrink/grow, Ctrl+X Ctrl+S chord, and /find transcript search",
        ],
        summary: 'targeted="semantic xterm cell regions": passed=1, failed=0, skipped=0, filteredOut=232',
      },
    );
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["pilot-screens"],
        freshReceipts: [completePilotScreens],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }),
    ).toMatchObject({ ok: true });

    const standaloneTurnForgedId = mk("headless-lifecycle", "npm --silent run headless -- -p <prompt> --receipt", {
      ok: true,
      outcome: "success",
      status: "done",
      stopReason: "end_turn",
      invariantFailures: 0,
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["headless-lifecycle"],
        freshReceipts: [standaloneTurnForgedId],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "incomplete" });

    const completeLifecycle = mk(
      "headless-lifecycle",
      "npm --silent run headless -- -p <probe> --json (startup + recovery)",
      {
        recovery: 'targeted="recovers from single and chained crashes": passed=1, failed=0, skipped=0, filteredOut=10',
        recoveryTests: [
          "recovers from single and chained crashes without reloading closed sessions or duplicating replay, and escalates stop() SIGKILL",
        ],
        liveTurn: { ok: true, outcome: "success", status: "done", stopReason: "end_turn", invariantFailures: 0 },
      },
    );
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["headless-lifecycle"],
        freshReceipts: [completeLifecycle],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }),
    ).toMatchObject({ ok: true });

    const probeNoFiles = buildAgyProbeReceipt(
      {
        exitCode: 0,
        version: "1.5.28",
        quota: { state: "disabled" },
        remote: "inactive",
        commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
      } as never,
      context,
      false,
    );
    expect(probeNoFiles.scenarioId).toBe("agy-probe-basic");
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["agy-probe"],
        freshReceipts: [probeNoFiles],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "missing" });

    const probeForgedNoFiles = mk("agy-probe", "npm run probe:agy", {
      version: "1.5.28",
      quota: { state: "disabled" },
      remote: "inactive",
      commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["agy-probe"],
        freshReceipts: [probeForgedNoFiles],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "incomplete" });

    const probeMissingFileChecksFailsClosed = buildAgyProbeReceipt(
      {
        exitCode: 0,
        version: "1.5.28",
        quota: { state: "disabled" },
        remote: "inactive",
        commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
      } as never,
      context,
      true,
    );
    expect(probeMissingFileChecksFailsClosed.status).toBe("fail");
    expect(probeMissingFileChecksFailsClosed.exitCode).toBe(1);

    const probeWithFiles = buildAgyProbeReceipt(
      {
        exitCode: 0,
        version: "1.5.28",
        quota: { state: "disabled" },
        remote: "inactive",
        commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
        fileChecks: { status: "ok" },
      } as never,
      context,
      true,
    );
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["agy-probe"],
        freshReceipts: [probeWithFiles],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }),
    ).toMatchObject({ ok: true });

    const baseScore = {
      denominator: 6,
      delegatedCount: 3,
      explicitSuccess: false,
      complete: true,
      ready: false,
      duplicateIds: [],
      missingStep5Ids: [],
      missingExplicit: false,
      totals: {
        attempts: 6,
        nativeSubagentCases: 0,
        directEditCases: 1,
        completedDelegations: 3,
        builderReuseCases: 0,
        tokens: "unknown" as const,
        latencyMs: "unknown" as const,
      },
      cases: [],
    };
    const evalNoLifecycle = buildOrchestratorEvalReceipt(
      { exitCode: 0, profile: "neon-low", agyVersion: "1.5.28", score: baseScore },
      context,
      false,
    );
    expect(evalNoLifecycle.scenarioId).toBe("orchestrator-eval-baseline");
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["orchestrator-eval"],
        freshReceipts: [evalNoLifecycle],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "missing" });

    const evalHydrogenHigh = buildOrchestratorEvalReceipt(
      {
        exitCode: 0,
        profile: "hydrogen-high",
        agyVersion: "1.5.28",
        score: { ...baseScore, complete: false, denominator: 2 },
        lifecycle: [
          { id: "background-follow-up", status: "ok", unobservedTransitions: [] },
          { id: "background-cancel", status: "ok", unobservedTransitions: [] },
          { id: "keepalive-preemption", status: "ok", unobservedTransitions: [] },
        ],
      },
      context,
      true,
    );
    expect(evalHydrogenHigh.scenarioId).toBe("orchestrator-eval-hydrogen-high");
    expect(evalHydrogenHigh.command).toContain("--hydrogen-high");
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["orchestrator-eval"],
        freshReceipts: [evalHydrogenHigh],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "missing" });

    const evalMissingLifecycleFailsClosed = buildOrchestratorEvalReceipt(
      {
        exitCode: 0,
        profile: "neon-low",
        agyVersion: "1.5.28",
        score: baseScore,
        lifecycle: [{ id: "background-follow-up", status: "ok", unobservedTransitions: [] }],
      },
      context,
      true,
    );
    expect(evalMissingLifecycleFailsClosed.status).toBe("fail");
    expect(evalMissingLifecycleFailsClosed.exitCode).toBe(1);

    const evalForgedPartialLifecycle = mk("orchestrator-eval", "npm run eval:orchestrator -- --lifecycle", {
      profile: "neon-low",
      agyVersion: "1.5.28",
      baseline: { complete: true, denominator: 6, delegatedCount: 3, explicitSuccess: false },
      readiness: { ready: false, minDelegated: 4, requiresExplicitSuccess: true },
      lifecycle: [{ id: "background-follow-up", status: "ok" }],
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["orchestrator-eval"],
        freshReceipts: [evalForgedPartialLifecycle],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "incomplete" });

    const evalComplete = buildOrchestratorEvalReceipt(
      {
        exitCode: 0,
        profile: "neon-low",
        agyVersion: "1.5.28",
        score: baseScore,
        lifecycle: [
          { id: "background-follow-up", status: "ok", unobservedTransitions: [] },
          { id: "background-cancel", status: "ok", unobservedTransitions: [] },
          { id: "keepalive-preemption", status: "ok", unobservedTransitions: [] },
        ],
      },
      context,
      true,
    );
    expect(evalComplete.status).toBe("pass");
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["orchestrator-eval"],
        freshReceipts: [evalComplete],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }),
    ).toMatchObject({ ok: true });

    const mcpSrcForgedId = mk("mcp-probe", "node --import tsx scripts/mcp-probe.mjs --src", {
      lines: ["ok   connect", "PASS built shim"],
      reusedFromOfflineVerify: false,
    });
    expect(
      evaluateRouteSatisfaction({
        requiredScenarios: ["mcp-probe"],
        freshReceipts: [mcpSrcForgedId],
        historicalReceipts: [],
        currentWorkingTreeHash: hash,
      }).entries[0],
    ).toMatchObject({ satisfied: false, state: "incomplete" });
  });

  it("passes interactive TTY passthrough only for agy-probe and orchestrator-eval and keeps non-TTY runs piped", async () => {
    const repo = createDisposableRepo();
    const recorded: Array<{ cmd: string; args: string[]; interactive: boolean | undefined }> = [];

    const writeVitestOutput = (args: readonly string[], titles: readonly string[]): void => {
      const flag = args.find((a) => a.startsWith("--outputFile="));
      if (!flag) return;
      const filePath = flag.slice("--outputFile=".length);
      const assertions = titles.map((title) => ({ fullName: `suite ${title}`, title, status: "passed" }));
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          numTotalTests: assertions.length,
          numPassedTests: assertions.length,
          numFailedTests: 0,
          numPendingTests: 0,
          success: true,
          testResults: [{ status: "passed", assertionResults: assertions }],
        }),
        "utf8",
      );
    };

    const stderr = makeBufferStream();
    const exitCode = await runVerifyLive(["--all"], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      arch: "x64",
      stdout: makeBufferStream(),
      stderr,
      runCommand: (cmd, args, opts) => {
        recorded.push({ cmd, args: [...args], interactive: opts.interactive });
        const full = `${cmd} ${args.join(" ")}`;
        if (full === "npm run probe:mcp") {
          return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
        }
        if (full === "npm run smoke:pilot") {
          return { exitCode: 0, stdout: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)\n", stderr: "" };
        }
        if (full.includes("scripts/probe-agy.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              version: "1.5.28",
              quota: { state: "disabled" },
              remote: "inactive",
              commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
              fileChecks: { status: "ok" },
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/eval-orchestrator.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              profile: "neon-low",
              agyVersion: "1.5.28",
              score: {
                denominator: 6,
                delegatedCount: 4,
                explicitSuccess: true,
                complete: true,
                ready: true,
                totals: { completedDelegations: 4, nativeSubagentCases: 0, directEditCases: 0 },
              },
              cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
              lifecycle: [
                { id: "background-follow-up", status: "ok" },
                { id: "background-cancel", status: "ok" },
                { id: "keepalive-preemption", status: "ok" },
              ],
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/headless-runner.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              outcome: "success",
              status: "done",
              stopReason: "end_turn",
              invariantFailures: [],
            }),
            stderr: "",
          };
        }
        if (full.includes("recovers from single and chained crashes")) {
          writeVitestOutput(args, ["recovers from single and chained crashes"]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("starts in an isolated temp state home")) {
          writeVitestOutput(args, ["starts in an isolated temp state home"]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("restores saved model, effort, and mode")) {
          writeVitestOutput(args, ["restores saved model, effort, and mode"]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("disposable /diff overlay")) {
          writeVitestOutput(args, ["disposable /diff overlay"]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full.includes("semantic xterm cell regions")) {
          writeVitestOutput(args, ["checks semantic xterm cell regions across 80x24, 54x14, 40x12 shrink/grow"]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "Tests  5 passed (5)\n", stderr: "" };
      },
    });
    expect(exitCode, stderr.read()).toBe(0);

    const isInteractiveTarget = (call: { cmd: string; args: string[] }) =>
      call.args.includes("scripts/probe-agy.ts") || call.args.includes("scripts/eval-orchestrator.ts");

    const interactiveCalls = recorded.filter(isInteractiveTarget);
    const nonInteractiveCalls = recorded.filter((call) => !isInteractiveTarget(call));

    expect(interactiveCalls.map((c) => c.args.find((a) => a.startsWith("scripts/")))).toEqual([
      "scripts/probe-agy.ts",
      "scripts/eval-orchestrator.ts",
    ]);
    for (const call of interactiveCalls) {
      expect(call.interactive).toBe(true);
    }

    const nonInteractiveLabels = nonInteractiveCalls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
    expect(nonInteractiveLabels).toContain("npm run lint");
    expect(nonInteractiveLabels).toContain("npm run typecheck");
    expect(nonInteractiveLabels).toContain("npm run build");
    expect(
      nonInteractiveLabels.some(
        (label) =>
          label.startsWith("npx vitest run ") && label.includes("--reporter=json") && label.includes("--outputFile="),
      ),
    ).toBe(true);
    expect(nonInteractiveLabels).toContain("npm run probe:mcp");
    expect(nonInteractiveLabels).toContain("npm run smoke:pilot");
    expect(nonInteractiveLabels.some((label) => label.includes("scripts/headless-runner.ts"))).toBe(true);
    expect(nonInteractiveLabels.some((label) => label.startsWith("npx vitest run"))).toBe(true);
    for (const call of nonInteractiveCalls) {
      expect(call.interactive).toBeFalsy();
    }

    const probeDir = tmpDir("sgy-non-tty-runner-");
    const childScript = path.join(probeDir, "child.mjs");
    fs.writeFileSync(
      childScript,
      [
        'process.stderr.write("child-stderr-marker\\n");',
        "process.stdout.write(JSON.stringify({",
        "  stdinTty: Boolean(process.stdin.isTTY),",
        "  stderrTty: Boolean(process.stderr.isTTY),",
        "  stdoutTty: Boolean(process.stdout.isTTY),",
        "}));",
        "",
      ].join("\n"),
      "utf8",
    );

    const ttyCombinations: ReadonlyArray<{ stdinTty: boolean | undefined; stderrTty: boolean | undefined }> = [
      { stdinTty: false, stderrTty: false },
      { stdinTty: undefined, stderrTty: undefined },
      { stdinTty: true, stderrTty: false },
      { stdinTty: false, stderrTty: true },
    ];
    for (const combo of ttyCombinations) {
      const origStdinDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const origStderrDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
      try {
        Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: combo.stdinTty });
        Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: combo.stderrTty });
        const res = defaultCommandRunner(process.execPath, [childScript], {
          cwd: probeDir,
          env: process.env,
          interactive: true,
        });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toContain("child-stderr-marker");
        expect(JSON.parse(res.stdout)).toEqual({ stdinTty: false, stderrTty: false, stdoutTty: false });
      } finally {
        if (origStdinDesc) Object.defineProperty(process.stdin, "isTTY", origStdinDesc);
        else Reflect.deleteProperty(process.stdin, "isTTY");
        if (origStderrDesc) Object.defineProperty(process.stderr, "isTTY", origStderrDesc);
        else Reflect.deleteProperty(process.stderr, "isTTY");
      }
    }
  });

  it.runIf(isPosix && hasCommand("python3"))(
    "defaultCommandRunner inherits live PTY stdin/stderr only when interactive is true while keeping stdout piped",
    () => {
      const dir = tmpDir("sgy-pty-passthrough-");
      const childScript = path.join(dir, "child.mjs");
      const harnessScript = path.join(dir, "harness.mts");
      const resultFile = path.join(dir, "results.json");
      const verifyLiveUrl = pathToFileURL(path.join(REPO_ROOT, "scripts/verify-live.ts")).href;
      const tsxCli = fileURLToPath(new URL(import.meta.resolve("tsx/cli")));

      fs.writeFileSync(
        childScript,
        [
          'import readline from "node:readline";',
          "const mode = process.argv[2];",
          'if (mode === "interactive") {',
          "  process.stderr.write(`TTY:${Boolean(process.stdin.isTTY)}:${Boolean(process.stderr.isTTY)}:CHALLENGE:ab12cd\\n`);",
          "  const rl = readline.createInterface({ input: process.stdin });",
          '  rl.once("line", (line) => {',
          "    rl.close();",
          "    const answer = line.trim();",
          "    process.stdout.write(JSON.stringify({",
          '      ok: answer === "ab12cd",',
          "      answer,",
          "      stdinTty: Boolean(process.stdin.isTTY),",
          "      stderrTty: Boolean(process.stderr.isTTY),",
          "      stdoutTty: Boolean(process.stdout.isTTY),",
          "    }));",
          "  });",
          "} else {",
          '  process.stderr.write("captured-err\\n");',
          "  process.stdout.write(JSON.stringify({",
          "    stdinTty: Boolean(process.stdin.isTTY),",
          "    stderrTty: Boolean(process.stderr.isTTY),",
          "    stdoutTty: Boolean(process.stdout.isTTY),",
          "  }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      fs.writeFileSync(
        harnessScript,
        [
          'import fs from "node:fs";',
          `import { defaultCommandRunner } from ${JSON.stringify(verifyLiveUrl)};`,
          `const cwd = ${JSON.stringify(dir)};`,
          `const childScript = ${JSON.stringify(childScript)};`,
          `const resultFile = ${JSON.stringify(resultFile)};`,
          "const interactive = defaultCommandRunner(",
          '  process.execPath, [childScript, "interactive"], { cwd, env: process.env, interactive: true }',
          ");",
          "const nonInteractive = defaultCommandRunner(",
          '  process.execPath, [childScript, "piped"], { cwd, env: process.env }',
          ");",
          'fs.writeFileSync(resultFile, JSON.stringify({ interactive, nonInteractive }), "utf8");',
          "",
        ].join("\n"),
        "utf8",
      );

      const pyDriver = [
        "import errno, os, pty, select, subprocess, sys, time",
        "master, slave = pty.openpty()",
        "proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
        "os.close(slave)",
        "captured = bytearray()",
        "answered = False",
        "deadline = time.monotonic() + 20.0",
        "try:",
        "    while True:",
        "        remaining = deadline - time.monotonic()",
        "        if remaining <= 0:",
        "            proc.kill()",
        '            raise TimeoutError("PTY harness timed out")',
        "        r, _, _ = select.select([master], [], [], min(0.2, remaining))",
        "        if r:",
        "            try:",
        "                chunk = os.read(master, 4096)",
        "            except OSError as exc:",
        "                if exc.errno == errno.EIO:",
        "                    break",
        "                raise",
        "            if not chunk:",
        "                break",
        "            captured.extend(chunk)",
        '            if not answered and b"CHALLENGE:ab12cd" in captured:',
        '                os.write(master, b"ab12cd\\n")',
        "                answered = True",
        "        elif proc.poll() is not None:",
        "            break",
        "    rc = proc.wait(timeout=5)",
        "finally:",
        "    os.close(master)",
        "sys.stdout.buffer.write(captured)",
        "sys.exit(rc)",
      ].join("\n");

      const pyRes = spawnSync("python3", ["-c", pyDriver, process.execPath, tsxCli, harnessScript], {
        cwd: dir,
        env: process.env,
        encoding: "utf8",
        timeout: 25_000,
      });

      expect(pyRes.status, `${pyRes.stdout}\n${pyRes.stderr}`).toBe(0);
      expect(pyRes.stdout).toContain("TTY:true:true:CHALLENGE:ab12cd");
      expect(pyRes.stdout).not.toContain("captured-err");

      const parsed = JSON.parse(fs.readFileSync(resultFile, "utf8")) as {
        interactive: CommandExecutionResult;
        nonInteractive: CommandExecutionResult;
      };

      expect(parsed.interactive.exitCode).toBe(0);
      expect(parsed.interactive.stderr).toBe("");
      expect(JSON.parse(parsed.interactive.stdout)).toEqual({
        ok: true,
        answer: "ab12cd",
        stdinTty: true,
        stderrTty: true,
        stdoutTty: false,
      });

      expect(parsed.nonInteractive.exitCode).toBe(0);
      expect(parsed.nonInteractive.stderr).toContain("captured-err");
      expect(JSON.parse(parsed.nonInteractive.stdout)).toEqual({
        stdinTty: false,
        stderrTty: false,
        stdoutTty: false,
      });
    },
  );

  it("partitions test files deterministically with LPT weighted sharding and classifies scripts/test-shard.mjs", () => {
    const scriptPath = path.join(REPO_ROOT, "scripts/test-shard.mjs");
    const runShardDryRun = (shardIndex: string, totalShards: string) =>
      spawnSync(process.execPath, [scriptPath, shardIndex, totalShards, "--dry-run"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });

    const shard1 = runShardDryRun("1", "2");
    const shard2 = runShardDryRun("2", "2");
    expect(shard1.status, shard1.stderr).toBe(0);
    expect(shard2.status, shard2.stderr).toBe(0);

    const files1 = JSON.parse(shard1.stdout) as string[];
    const files2 = JSON.parse(shard2.stdout) as string[];
    const repeat1 = JSON.parse(runShardDryRun("1", "2").stdout) as string[];
    expect(files1).toEqual(repeat1);

    const allFiles = [...files1, ...files2];
    expect(new Set(allFiles).size).toBe(allFiles.length);
    expect(files1.length).toBeGreaterThan(0);
    expect(files2.length).toBeGreaterThan(0);

    const actualFiles: string[] = [];
    const testsRoot = path.join(REPO_ROOT, "tests");
    for (const entry of fs.readdirSync(testsRoot, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        actualFiles.push(path.relative(REPO_ROOT, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
      }
    }
    expect(allFiles.sort()).toEqual(actualFiles.sort());

    const invalidShard = runShardDryRun("3", "2");
    expect(invalidShard.status).toBe(2);

    const lptCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { assignLptShards, computeTestShards } from ${JSON.stringify(pathToFileURL(scriptPath).href)};`,
          "const items = [",
          '  { path: "a.test.ts", weight: 10 },',
          '  { path: "b.test.ts", weight: 8 },',
          '  { path: "c.test.ts", weight: 6 },',
          '  { path: "d.test.ts", weight: 4 },',
          '  { path: "e.test.ts", weight: 2 },',
          "];",
          "const out = assignLptShards(items, 2);",
          "const current = computeTestShards(2);",
          'const linux = computeTestShards(2, { platform: "linux" });',
          'const win32 = computeTestShards(2, { platform: "win32" });',
          "console.log(JSON.stringify({ out, current, linux, win32 }));",
        ].join("\n"),
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(lptCheck.status, lptCheck.stderr).toBe(0);
    const parsedCheck = JSON.parse(lptCheck.stdout) as {
      out: string[][];
      current: string[][];
      linux: string[][];
      win32: string[][];
    };
    expect([files1, files2]).toEqual(parsedCheck.current);
    expect(parsedCheck.linux[0]).toEqual(
      expect.arrayContaining(["tests/e2e/cli-process.test.ts", "tests/acp/protocol.test.ts"]),
    );
    expect(parsedCheck.linux[1]).toEqual(
      expect.arrayContaining(["tests/acp/subprocess-policy.test.ts", "tests/e2e/tui-acp.test.tsx"]),
    );
    expect(parsedCheck.out).toEqual([
      ["a.test.ts", "d.test.ts", "e.test.ts"],
      ["b.test.ts", "c.test.ts"],
    ]);
    const policyWin32Shard = parsedCheck.win32.findIndex((s) => s.includes("tests/acp/subprocess-policy.test.ts"));
    const tuiWin32Shard = parsedCheck.win32.findIndex((s) => s.includes("tests/e2e/tui-acp.test.tsx"));
    expect(policyWin32Shard).toBeGreaterThanOrEqual(0);
    expect(tuiWin32Shard).toBeGreaterThanOrEqual(0);
    expect(policyWin32Shard).not.toBe(tuiWin32Shard);

    const routePlan = planVerificationRoutes([{ status: "A", path: "scripts/test-shard.mjs" }]);
    expect(routePlan.unmatchedExecutablePaths).toEqual([]);
    expect(routePlan.scenarios).toEqual(["policy-harness-tests"]);
  });

  it("runs async DAG, bounded LPT pool, async lock, eval --concurrency validation, and reuses single Vitest JSON report in verify:live", async () => {
    const lock = createAsyncLock();
    const events: string[] = [];
    const deferred1 = Promise.withResolvers<void>();
    const p1 = lock.run(async () => {
      events.push("a:start");
      await deferred1.promise;
      events.push("a:end");
    });
    const p2 = lock.run(async () => {
      events.push("b:start");
      events.push("b:end");
    });
    await Promise.resolve();
    expect(events).toEqual(["a:start"]);
    deferred1.resolve();
    await Promise.all([p1, p2]);
    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);

    const lpt = orderByLpt(["small", "large", "medium"], (s) => (s === "large" ? 3 : s === "medium" ? 2 : 1));
    expect(lpt.map((e) => e.item)).toEqual(["large", "medium", "small"]);

    let active = 0;
    let maxActive = 0;
    const poolOut = await runWithConcurrency([10, 20, 30, 40, 50], 2, async (value) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      await Promise.resolve();
      active -= 1;
      return value * 2;
    });
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(poolOut).toEqual([20, 40, 60, 80, 100]);

    const dagOrder: string[] = [];
    const dagRes = await runDag(
      [
        { id: "a", deps: [] },
        { id: "b", deps: [] },
        { id: "c", deps: ["a"] },
      ],
      async (node) => {
        dagOrder.push(node.id);
        return { ok: true, id: node.id };
      },
      { concurrency: 2 },
    );
    expect(dagRes.failedNodeId).toBeUndefined();
    expect(dagOrder.indexOf("a")).toBeLessThan(dagOrder.indexOf("c"));

    const failedDag = await runDag(
      [
        { id: "build", deps: [] },
        { id: "probe", deps: ["build"] },
      ],
      async (node) => ({ ok: node.id !== "build" }),
      { shouldStopAfter: (_node, r) => !r.ok },
    );
    expect(failedDag.failedNodeId).toBe("build");
    expect(failedDag.results.has("probe")).toBe(false);

    await expect(
      runDag(
        [
          { id: "x", deps: ["y"] },
          { id: "y", deps: ["x"] },
        ],
        async () => 0,
      ),
    ).rejects.toThrow(/cycle/i);

    await expect(runDag([{ id: "x", deps: ["missing"] }], async () => 0)).rejects.toThrow(/unknown node/i);

    await expect(
      runDag([{ id: "sync-throw", deps: [] }], () => {
        throw new Error("boom sync");
      }),
    ).rejects.toThrow("boom sync");

    await expect(
      runDag(
        [
          { id: "a", deps: [] },
          { id: "b", deps: ["a"] },
        ],
        async () => "ok",
        {
          shouldStopAfter: () => {
            throw new Error("boom stop");
          },
        },
      ),
    ).rejects.toThrow("boom stop");

    const invalidEvalConcurrency = await runOrchestratorEval(["--concurrency", "0"], {
      check: async () => ({ ok: true as const, version: "1.5.28" }),
    });
    expect(invalidEvalConcurrency).toEqual({ exitCode: 2, error: "invalid_invocation" });

    const repo = createDisposableRepo();
    const vitestCalls: string[] = [];
    const buildSuite = (relPath: string, titles: readonly string[]) => ({
      name: path.join(repo.root, ...relPath.split("/")),
      status: "passed",
      assertionResults: titles.map((title) => ({ fullName: `suite ${title}`, title, status: "passed" })),
    });
    const fullReport = {
      numTotalTests: 9,
      numPassedTests: 9,
      numFailedTests: 0,
      numPendingTests: 0,
      numFailedTestSuites: 0,
      success: true,
      testResults: [
        buildSuite("tests/acp/subprocess-policy.test.ts", ["policy check"]),
        buildSuite("tests/acp/wire-parsers.test.ts", ["wire parser"]),
        buildSuite("tests/acp/quota.test.ts", ["quota parser"]),
        buildSuite("tests/store/session-store.test.ts", ["store check"]),
        buildSuite("tests/store/persistence.test.ts", ["persistence check"]),
        buildSuite("tests/input/workspace-and-util.test.ts", ["workspace check"]),
        buildSuite("tests/acp/protocol.test.ts", [
          "recovers from single and chained crashes",
          "restores saved model, effort, and mode",
        ]),
        buildSuite("tests/e2e/cli-process.test.ts", [
          "starts in an isolated temp state home",
          "disposable /diff overlay",
          "checks semantic xterm cell regions across 80x24, 54x14, 40x12 shrink/grow",
        ]),
      ],
    };

    const verifyCode = await runVerifyLive(["--all"], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      arch: "x64",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommandAsync: async (cmd, args) => {
        const full = `${cmd} ${args.join(" ")}`;
        if (cmd === "npx" && args[0] === "vitest") {
          vitestCalls.push(full);
          const outputFlag = args.find((a) => a.startsWith("--outputFile="));
          if (outputFlag) {
            fs.writeFileSync(outputFlag.slice("--outputFile=".length), JSON.stringify(fullReport), "utf8");
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (full === "npm run probe:mcp") {
          return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
        }
        if (full === "npm run smoke:pilot") {
          return { exitCode: 0, stdout: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)\n", stderr: "" };
        }
        if (full.includes("scripts/probe-agy.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              version: "1.5.28",
              quota: { state: "disabled" },
              remote: "inactive",
              commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
              fileChecks: { status: "ok" },
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/eval-orchestrator.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              profile: "neon-low",
              agyVersion: "1.5.28",
              score: {
                denominator: 6,
                delegatedCount: 4,
                explicitSuccess: true,
                complete: true,
                ready: true,
                totals: { completedDelegations: 4, nativeSubagentCases: 0, directEditCases: 0 },
              },
              cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
              lifecycle: [
                { id: "background-follow-up", status: "ok" },
                { id: "background-cancel", status: "ok" },
                { id: "keepalive-preemption", status: "ok" },
              ],
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/headless-runner.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              outcome: "success",
              status: "done",
              stopReason: "end_turn",
              invariantFailures: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(verifyCode).toBe(0);
    expect(vitestCalls).toHaveLength(1);

    const partialReport = {
      ...fullReport,
      testResults: fullReport.testResults.filter((s) => !s.name.endsWith("quota.test.ts")),
    };
    const fallbackVitestCalls: string[] = [];
    const partialVerifyCode = await runVerifyLive(["--all"], {
      repoRoot: repo.root,
      env: repo.env,
      platform: "linux",
      arch: "x64",
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
      runCommandAsync: async (cmd, args) => {
        const full = `${cmd} ${args.join(" ")}`;
        if (cmd === "npx" && args[0] === "vitest") {
          fallbackVitestCalls.push(full);
          const outputFlag = args.find((a) => a.startsWith("--outputFile="));
          if (outputFlag) {
            fs.writeFileSync(outputFlag.slice("--outputFile=".length), JSON.stringify(partialReport), "utf8");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "Test Files 2 passed (2)\nTests 2 passed (2)\n", stderr: "" };
        }
        if (full === "npm run probe:mcp") {
          return { exitCode: 0, stdout: "ok   connect\nPASS built shim\n", stderr: "" };
        }
        if (full === "npm run smoke:pilot") {
          return { exitCode: 0, stdout: "PASS sgy-pilot smoke (dist/cli.js, exit=130, 80x24)\n", stderr: "" };
        }
        if (full.includes("scripts/probe-agy.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              version: "1.5.28",
              quota: { state: "disabled" },
              remote: "inactive",
              commands: { reference: "AGY_BUILTIN_COMMANDS", added: [], missing: [], collisions: [] },
              fileChecks: { status: "ok" },
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/eval-orchestrator.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              exitCode: 0,
              profile: "neon-low",
              agyVersion: "1.5.28",
              score: {
                denominator: 6,
                delegatedCount: 4,
                explicitSuccess: true,
                complete: true,
                ready: true,
                totals: { completedDelegations: 4, nativeSubagentCases: 0, directEditCases: 0 },
              },
              cases: [{ id: "step5-word-count", status: "ok", blockedInput: false }],
              lifecycle: [
                { id: "background-follow-up", status: "ok" },
                { id: "background-cancel", status: "ok" },
                { id: "keepalive-preemption", status: "ok" },
              ],
            }),
            stderr: "",
          };
        }
        if (full.includes("scripts/headless-runner.ts")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              outcome: "success",
              status: "done",
              stopReason: "end_turn",
              invariantFailures: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(partialVerifyCode).toBe(0);
    expect(fallbackVitestCalls).toHaveLength(2);
    expect(fallbackVitestCalls[1]).toContain("tests/acp/wire-parsers.test.ts");
    expect(fallbackVitestCalls[1]).toContain("tests/acp/quota.test.ts");

    const poolRoute = planVerificationRoutes([{ status: "A", path: "scripts/lib/async-pool.ts" }]);
    expect(poolRoute.unmatchedExecutablePaths).toEqual([]);
    expect(poolRoute.scenarios).toEqual(["policy-harness-tests"]);
  });
});
