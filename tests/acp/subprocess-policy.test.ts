import { type ChildProcess, type spawn, execFile, execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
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
import { GIT_OVERRIDE_ROWS, gitOverrideArea } from "../helpers/git-override-rows.js";

vi.mock(import("node:child_process"), { spy: true });

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

// ---- agy-command ----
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

/** A spawn seam that records every call and hands out `child`, or throws `error`. */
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
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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
    run.abort(); // settles once: a late abort neither re-settles nor signals again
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
    const emoji = Buffer.from("🚀ok", "utf8"); // 4-byte emoji + ASCII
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
    // The platform default is read synchronously, so it can be restored before awaiting.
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
  /** Makes `fs.statSync` report `files` (Windows paths) as regular files and records every probe. */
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
    // mergeEnv overrides keys case-insensitively on win32.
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
    expect(compareSemver("1.5.25", "1.5.0")).toBeGreaterThan(0);
  });

  it("extractVersion ignores unrelated numbers before the labelled agy version", () => {
    expect(extractVersion("Protocol 0.9.1 compatible\nagy 1.5.25\nUsage: agy acp")).toBe("1.5.25");
    expect(extractVersion("Protocol version: 0.9.1\nagy 1.5.25\nUsage: agy acp")).toBe("1.5.25");
    expect(extractVersion("Protocol version: 0.9.1\nUsage: agy acp")).toBeUndefined();
    expect(extractVersion("Antigravity CLI version: 1.6.0")).toBe("1.6.0");
    expect(extractVersion("version: 1.5.25")).toBe("1.5.25");
    expect(extractVersion("Antigravity CLI v1.6.0")).toBe("1.6.0");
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
        // On a Windows runner, the placeholder agy.exe from tests/helpers/setup.ts.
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

// ---- remote-control ----
// agy 1.5.25 `agy remote-control start --help` flags: --name, --session (also -h/--help).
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

// ---- debug-log ----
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
      if (kind === "file") fs.writeFileSync(existing, "", { mode: 0o644 });
      else fs.symlinkSync(target, existing);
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
        if (isPosix) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    });

    it("splits one multibyte flush across three parts by bytes, and omits a frame larger than a part", () => {
      const dir = tmpDir("sgy-debug-bytes-");
      const target = path.join(dir, "debug.jsonl");
      const logger = createDebugLogger({ enabled: true, filePath: target, maxPartBytes: 1024 });
      // 300 two-byte characters: about 700 bytes a frame, so each part holds one.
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
    // Seven old runs (ages 2–8 days), the oldest three with an older part too.
    const old = Array.from({ length: 7 }, (_, i) => `debug-${stampAt((i + 2) * 1440)}-${100 + i}`);
    for (const [i, run] of old.entries()) {
      seed(`${run}.jsonl`, (i + 2) * 1440);
      if (i >= 4) seed(`${run}.1.jsonl`, (i + 2) * 1440);
    }
    // Older still, but one part was written ten minutes ago: another sgy may own it.
    const recent = `debug-${stampAt(20_000)}-300`;
    seed(`${recent}.1.jsonl`, 20_000);
    seed(`${recent}.jsonl`, 10);
    // Idle for days, but its PID is alive.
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
    // Kept: the current run and the four newest old runs.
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

// ---- mcp probe (scripts/mcp-probe.mjs) ----
describe("mcp probe", () => {
  const TSX_LOADER = pathToFileURL(path.join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const HEX_TOKEN = /[0-9a-f]{64}/;

  /** A preload that, only inside the shim (it alone has the token), writes the token and fails. */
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
    // 1. Source mode via real tsx shim
    const srcResult = runProbe({});
    expect(srcResult.status).toBe(0);
    expect(srcResult.stdout).toContain("ok   tools/list (delegate_task, task_status, task_cancel)");
    expect(srcResult.stdout).toContain("PASS");

    // 2. Installed package root mode (compiled JS shim under <root>/dist/acp/mcp-shim.js, no tsx loader)
    const installedRoot = tmpDir("sgy-probe-installed-root-");
    fs.writeFileSync(path.join(installedRoot, "package.json"), JSON.stringify({ type: "module" }));
    const tscBin = path.join(REPO_ROOT, "node_modules/typescript/bin/tsc");
    const build = spawnSync(
      process.execPath,
      [tscBin, "-p", path.join(REPO_ROOT, "tsconfig.json"), "--outDir", path.join(installedRoot, "dist")],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(build.status).toBe(0);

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

    // 3. Invalid --root argument exits 2 cleanly
    const badArg = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/mcp-probe.mjs"), "--root"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_DEBUG: undefined, NODE_OPTIONS: undefined },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(badArg.status).toBe(2);
    expect(badArg.stdout).toContain("--root requires a directory path");
  });
});

// ---- workspace ----
/** True when `dir` or an ancestor holds `.git`, so "outside any repository" can't be staged under it. */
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
      // .native expands Windows 8.3 short names (RUNNER~1), as git does.
      const tmp = fs.realpathSync.native(tmpDir("af-repo-"));
      // Keep git inside the temp dir even when TMPDIR lives in a repository; src inherits process.env.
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
    /** A temp area whose git never walks above it, with the real (symlink-free) path. */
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

    // The rows are shared with IN-023 (the mention listing) in tests/input/workspace-and-util.test.ts.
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
      // A folder outside the work tree is grouped under itself, so /resume does not hide it.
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

// ---- policy static checks (AGENTS.md "Layering" and "Policy-safe agy access") ----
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

  /**
   * Allowed imports: same-level or downward.
   * - Level 4: `cli.ts` (top-level CLI composition; nothing in `src/` may import it)
   * - Level 3: `ui`, `mascot` (model art imports UI helpers), `react-runtime.ts` (out of `engine` and below)
   * - Level 2: `engine` (composes clients and stores without React, Ink or UI imports)
   * - Level 1: `acp`, `store`, `git`, `input`, `types` (`types/acp.ts` imports `CheckoutInfo` from `acp`)
   * - Level 0: `domain`, `util`, `cli-args.ts` (shared rules, utilities and UI-free argument parsing)
   */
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

  type Token = {
    kind: "ident" | "string" | "number" | "punct" | "template" | "other";
    value: string;
    canFollowWithRegex?: boolean;
  };

  const MULTI_PUNCT = [
    ">>>=",
    "===",
    "!==",
    ">>>",
    "<<=",
    ">>=",
    "**=",
    "&&=",
    "||=",
    "??=",
    "...",
    "=>",
    "<=",
    ">=",
    "==",
    "!=",
    "&&",
    "||",
    "??",
    "++",
    "--",
    "<<",
    ">>",
    "**",
    "?.",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "&=",
    "|=",
    "^=",
  ] as const;

  const REGEX_PREV_PUNCT = new Set([
    "=",
    "=>",
    "...",
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "!",
    "&",
    "|",
    "?",
    "+",
    "-",
    "*",
    "/",
    "%",
    "^",
    "~",
    "<",
    ">",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "**=",
    "<<=",
    ">>=",
    ">>>=",
    "&=",
    "|=",
    "^=",
    "&&=",
    "||=",
    "??=",
    "&&",
    "||",
    "??",
    "==",
    "!=",
    "===",
    "!==",
    "<=",
    ">=",
    "<<",
    ">>",
    ">>>",
    "**",
  ]);
  const REGEX_PREV_KW = new Set([
    "return",
    "case",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "throw",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "instanceof",
    "export",
    "default",
  ]);
  const STMT_PAREN_KW = new Set(["if", "while", "for", "with"]);

  function tokenizeTs(text: string, isJsx = false): Token[] {
    const tokens: Token[] = [];
    const n = text.length;
    let i = 0;

    const canStartExpr = (prev: Token | undefined): boolean => {
      if (!prev) return true;
      if (prev.canFollowWithRegex) return true;
      if (prev.kind === "punct") return REGEX_PREV_PUNCT.has(prev.value);
      if (prev.kind === "ident") return REGEX_PREV_KW.has(prev.value);
      return false;
    };

    const skipWhitespace = (): void => {
      while (i < n && /\s/.test(text[i]!)) i += 1;
    };

    const skipComment = (): boolean => {
      if (text[i] === "/" && text[i + 1] === "/") {
        while (i < n && text[i] !== "\n") i += 1;
        return true;
      }
      if (text[i] === "/" && text[i + 1] === "*") {
        i += 2;
        while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
        i += 2;
        return true;
      }
      return false;
    };

    const readQuoted = (quote: string): string => {
      i += 1;
      let out = "";
      while (i < n) {
        const ch = text[i++]!;
        if (ch === "\\") {
          if (i < n) {
            const escaped = text[i++]!;
            if (escaped === "\r" && text[i] === "\n") i += 1;
            else if (escaped !== "\n" && escaped !== "\r") out += escaped;
          }
          continue;
        }
        if (ch === quote) break;
        // Single/double-quoted strings cannot cross unescaped newlines in valid JS/TS.
        if (ch === "\n" || ch === "\r") break;
        out += ch;
      }
      return out;
    };

    const readTemplate = (): void => {
      i += 1;
      let out = "";
      let hasExpr = false;
      while (i < n) {
        const ch = text[i++]!;
        if (ch === "\\") {
          if (i < n) out += text[i++]!;
          continue;
        }
        if (ch === "`") break;
        if (ch === "$" && text[i] === "{") {
          hasExpr = true;
          i += 1;
          scanRange(true);
          continue;
        }
        out += ch;
      }
      tokens.push(hasExpr ? { kind: "template", value: out } : { kind: "string", value: out });
    };

    const skipJsxTypeArgs = (): void => {
      if (text[i] !== "<") return;
      let depth = 0;
      while (i < n) {
        if (skipComment()) continue;
        const ch = text[i]!;
        if (ch === '"' || ch === "'") {
          readQuoted(ch);
          continue;
        }
        if (ch === "<") depth += 1;
        else if (ch === ">") {
          depth -= 1;
          i += 1;
          if (depth <= 0) return;
          continue;
        }
        i += 1;
      }
    };

    const scanJsxOpenTag = (): "self-closing" | "open" | "not-jsx" => {
      const start = i;
      i += 1; // skip `<`
      if (text[i] === ">") {
        i += 1;
        return "open";
      }
      if (!/[A-Za-z_$]/.test(text[i] ?? "")) {
        i = start;
        return "not-jsx";
      }
      while (i < n && /[A-Za-z0-9_$.:-]/.test(text[i]!)) i += 1;
      skipWhitespace();
      // Distinguish TypeScript generic arrow params `<T,>` / `<T extends ...>` / `<T = ...>` from JSX.
      if (text[i] === "," || text[i] === "=" || /^extends\b/.test(text.slice(i))) {
        i = start;
        return "not-jsx";
      }
      if (text[i] === "<") skipJsxTypeArgs();
      while (i < n) {
        skipWhitespace();
        if (skipComment()) continue;
        if (text[i] === "/" && text[i + 1] === ">") {
          i += 2;
          return "self-closing";
        }
        if (text[i] === ">") {
          i += 1;
          return "open";
        }
        if (text[i] === '"' || text[i] === "'") {
          readQuoted(text[i]!);
          continue;
        }
        if (text[i] === "{") {
          i += 1;
          scanRange(true);
          continue;
        }
        i += 1;
      }
      return "self-closing";
    };

    const tryReadJsx = (): boolean => {
      const tagKind = scanJsxOpenTag();
      if (tagKind === "not-jsx") return false;
      if (tagKind === "self-closing") {
        tokens.push({ kind: "other", value: "jsx" });
        return true;
      }
      let depth = 1;
      while (i < n && depth > 0) {
        const ch = text[i]!;
        if (ch === "{") {
          i += 1;
          scanRange(true);
          continue;
        }
        if (ch === "<") {
          if (text[i + 1] === "/") {
            i += 2;
            while (i < n && text[i] !== ">") i += 1;
            if (i < n) i += 1;
            depth -= 1;
            continue;
          }
          const nested = scanJsxOpenTag();
          if (nested === "open") {
            depth += 1;
            continue;
          }
          if (nested === "self-closing") continue;
        }
        i += 1;
      }
      tokens.push({ kind: "other", value: "jsx" });
      return true;
    };

    const scanRange = (stopAtCloseBrace: boolean): void => {
      const parenStack: Array<"stmt" | "expr"> = [];
      let braceDepth = 0;
      while (i < n) {
        const ch = text[i]!;
        if (/\s/.test(ch)) {
          i += 1;
          continue;
        }
        if (skipComment()) continue;
        if (stopAtCloseBrace && ch === "}" && braceDepth === 0) {
          i += 1;
          return;
        }
        if (ch === '"' || ch === "'") {
          tokens.push({ kind: "string", value: readQuoted(ch) });
          continue;
        }
        if (ch === "`") {
          readTemplate();
          continue;
        }
        if (isJsx && ch === "<" && canStartExpr(tokens[tokens.length - 1])) {
          if (tryReadJsx()) continue;
        }
        if (ch === "/" && canStartExpr(tokens[tokens.length - 1])) {
          i += 1;
          let inClass = false;
          while (i < n) {
            const c = text[i++]!;
            if (c === "\\") {
              i += 1;
              continue;
            }
            if (c === "[") inClass = true;
            else if (c === "]") inClass = false;
            else if (c === "/" && !inClass) break;
            else if (c === "\n") break;
          }
          while (i < n && /[a-z]/i.test(text[i]!)) i += 1;
          tokens.push({ kind: "other", value: "regex" });
          continue;
        }
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
          const start = i;
          while (i < n && /[0-9A-Za-z_.]/.test(text[i]!)) {
            if ((text[i] === "e" || text[i] === "E") && (text[i + 1] === "+" || text[i + 1] === "-")) {
              i += 2;
              continue;
            }
            i += 1;
          }
          tokens.push({ kind: "number", value: text.slice(start, i) });
          continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
          const start = i;
          while (i < n && /[A-Za-z0-9_$]/.test(text[i]!)) i += 1;
          tokens.push({ kind: "ident", value: text.slice(start, i) });
          continue;
        }
        let matchedPunct: string | undefined;
        for (const op of MULTI_PUNCT) {
          if (text.startsWith(op, i)) {
            matchedPunct = op;
            break;
          }
        }
        if (matchedPunct) {
          tokens.push({ kind: "punct", value: matchedPunct });
          i += matchedPunct.length;
          continue;
        }
        if (ch === "(") {
          const prev = tokens[tokens.length - 1];
          parenStack.push(prev?.kind === "ident" && STMT_PAREN_KW.has(prev.value) ? "stmt" : "expr");
          tokens.push({ kind: "punct", value: "(" });
          i += 1;
          continue;
        }
        if (ch === ")") {
          const kind = parenStack.pop();
          tokens.push({ kind: "punct", value: ")", ...(kind === "stmt" ? { canFollowWithRegex: true } : {}) });
          i += 1;
          continue;
        }
        if (ch === "{") {
          braceDepth += 1;
          tokens.push({ kind: "punct", value: "{" });
          i += 1;
          continue;
        }
        if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          tokens.push({ kind: "punct", value: "}", canFollowWithRegex: true });
          i += 1;
          continue;
        }
        tokens.push({ kind: "punct", value: ch });
        i += 1;
      }
    };

    scanRange(false);
    return tokens;
  }

  type ExtractedSpecifier = { kind: "static"; specifier: string } | { kind: "dynamic"; callee: string };

  function sliceFirstCallArg(tokens: readonly Token[], openParenIndex: number): Token[] {
    const out: Token[] = [];
    let depth = 0;
    for (let i = openParenIndex + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.kind === "punct") {
        if (tok.value === "(" || tok.value === "[" || tok.value === "{") {
          depth += 1;
        } else if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
          if (depth === 0) break;
          depth -= 1;
        } else if (tok.value === "," && depth === 0) {
          break;
        }
      }
      out.push(tok);
    }
    return out;
  }

  function resolveStaticStringExpr(raw: readonly Token[]): string | null {
    let slice = raw;
    if (slice.length === 0) return null;

    // Unwrap balanced outer parentheses, e.g. `(("../cli.js"))`.
    while (slice.length >= 2 && slice[0]!.kind === "punct" && slice[0]!.value === "(") {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < slice.length - 1; i += 1) {
        const tok = slice[i]!;
        if (tok.kind === "punct" && tok.value === "(") depth += 1;
        else if (tok.kind === "punct" && tok.value === ")") {
          depth -= 1;
          if (depth === 0) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (!wrapsAll || slice[slice.length - 1]!.kind !== "punct" || slice[slice.length - 1]!.value !== ")") {
        break;
      }
      slice = slice.slice(1, -1);
      if (slice.length === 0) return null;
    }

    // Unwrap top-level TypeScript `as` / `satisfies` assertions.
    {
      let depth = 0;
      for (let i = 0; i < slice.length; i += 1) {
        const tok = slice[i]!;
        if (tok.kind === "punct") {
          if (tok.value === "(" || tok.value === "[" || tok.value === "{") depth += 1;
          else if (tok.value === ")" || tok.value === "]" || tok.value === "}") depth -= 1;
        } else if (depth === 0 && tok.kind === "ident" && (tok.value === "as" || tok.value === "satisfies")) {
          return resolveStaticStringExpr(slice.slice(0, i));
        }
      }
    }

    // Fold top-level string concatenation (`"../ui/" + "App.js"`).
    const parts: Token[][] = [];
    let start = 0;
    let depth = 0;
    for (let i = 0; i < slice.length; i += 1) {
      const tok = slice[i]!;
      if (tok.kind === "punct") {
        if (tok.value === "(" || tok.value === "[" || tok.value === "{") depth += 1;
        else if (tok.value === ")" || tok.value === "]" || tok.value === "}") depth -= 1;
        else if (tok.value === "+" && depth === 0) {
          parts.push(slice.slice(start, i));
          start = i + 1;
        }
      }
    }
    if (parts.length > 0) {
      parts.push(slice.slice(start));
      let joined = "";
      for (const part of parts) {
        const resolved = resolveStaticStringExpr(part);
        if (resolved === null) return null;
        joined += resolved;
      }
      return joined;
    }

    if (slice.length === 1 && slice[0]!.kind === "string") {
      return slice[0]!.value;
    }
    return null;
  }

  /** Extracts static imports, type imports, re-exports, dynamic/inline `import()`, `require()`, and `import.meta.resolve()`. */
  function extractModuleSpecifiers(text: string, rel = ""): ExtractedSpecifier[] {
    const t = tokenizeTs(text, JSX_FILE_RE.test(rel));
    const specs: ExtractedSpecifier[] = [];
    const recordCallArg = (openParenIdx: number, callee: string): void => {
      const resolved = resolveStaticStringExpr(sliceFirstCallArg(t, openParenIdx));
      if (resolved !== null) specs.push({ kind: "static", specifier: resolved });
      else specs.push({ kind: "dynamic", callee });
    };
    for (let i = 0; i < t.length; i += 1) {
      const prev = t[i - 1];
      const cur = t[i]!;
      const next = t[i + 1];
      if (cur.kind === "ident" && cur.value === "from" && prev?.value !== "." && next?.kind === "string") {
        specs.push({ kind: "static", specifier: next.value });
      } else if (cur.kind === "ident" && cur.value === "import" && prev?.value !== ".") {
        if (next?.kind === "string") {
          specs.push({ kind: "static", specifier: next.value });
        } else if (next?.kind === "punct" && next.value === "(") {
          recordCallArg(i + 1, "import");
        } else if (
          next?.value === "." &&
          t[i + 2]?.value === "meta" &&
          t[i + 3]?.value === "." &&
          t[i + 4]?.value === "resolve" &&
          t[i + 5]?.kind === "punct" &&
          t[i + 5]?.value === "("
        ) {
          recordCallArg(i + 5, "import.meta.resolve");
        }
      } else if (
        cur.kind === "ident" &&
        cur.value === "require" &&
        prev?.value !== "." &&
        prev?.value !== "function" &&
        next?.kind === "punct" &&
        next.value === "("
      ) {
        recordCallArg(i + 1, "require");
      }
    }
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

    // Whole-line and block comments may explain the rule; code and strings may not name these.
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
    const unit = Buffer.from("é", "utf8"); // two bytes, so odd cuts would split it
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
    // The two pipes may become readable in either order. Each pipe preserves its own order.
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
