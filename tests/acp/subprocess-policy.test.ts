import { type ChildProcess, type spawn, execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  markWrappedChild,
  resolveAgySpawn,
  runAgyCommand,
  terminateChildProcess,
  type AgyCommandResult,
} from "../../src/acp/agy-command.js";
import { checkAgyAvailability } from "../../src/acp/client.js";
import { AgyTransport, teardownChildAndConnection } from "../../src/acp/transport.js";
import { createDebugLogger, debugLogDirectory, isDebugEnabled } from "../../src/acp/debug-log.js";
import { createRemoteControl, parseRemoteControlStatus } from "../../src/acp/remote-control.js";
import {
  filterSessionsByRoot,
  isResolvedPathUnderRoot,
  isUnderRoot,
  resolveWorkspaceRoot,
} from "../../src/acp/workspace.js";
import { compareSemver, extractVersion } from "../../src/util/semver.js";

vi.mock(import("node:child_process"), { spy: true });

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

function fakeSpawn(child: FakeChild): typeof spawn {
  return (() => child as unknown as ChildProcess) as unknown as typeof spawn;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runAgyCommand", () => {
  it("settles with stdout on exit 0 and spawns agy with the given args", async () => {
    const child = new FakeChild();
    const calls: Array<{ cmd: string; args: readonly string[]; opts: unknown }> = [];
    const spawnImpl = ((cmd: string, args: readonly string[], opts: unknown) => {
      calls.push({ cmd, args, opts });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const { promise } = runAgyCommand(["usage", "--json"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl,
    });
    child.stdout.write("hello");
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual({
      kind: "exit",
      code: 0,
      signal: null,
      stdout: "hello",
      stderr: "",
    });
    expect(calls[0]?.cmd).toBe("agy");
    expect(calls[0]?.args).toEqual(["usage", "--json"]);
    expect(calls[0]?.opts).toMatchObject({ stdio: ["ignore", "pipe", "pipe"] });
  });

  it("times out, then escalates to SIGKILL after the grace period", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      timeoutMs: 100,
      killGraceMs: 50,
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toEqual({ kind: "timeout" });
    expect(child.killCalls).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(50);
    expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("does not SIGKILL when the child exits within the grace period", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      timeoutMs: 100,
      killGraceMs: 50,
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
    });
    await vi.advanceTimersByTimeAsync(100);
    await promise;
    child.emit("close", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(child.killCalls).toEqual(["SIGTERM"]);
  });

  it("settles with overflow when onOverflow is fail", async () => {
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 4, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
    });
    child.stdout.write("12345");
    await expect(promise).resolves.toEqual({ kind: "overflow" });
    expect(child.killCalls[0]).toBe("SIGTERM");
  });

  it("keeps the last maxBytes characters when onOverflow is tail", async () => {
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 4, onOverflow: "tail" },
      spawnImpl: fakeSpawn(child),
    });
    child.stdout.write("abcdefgh");
    child.stderr.write("zzxyz");
    child.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({
      kind: "exit",
      stdout: "efgh",
      stderr: "zxyz",
    });
  });

  it("reports spawn_error when spawn throws or the child emits error", async () => {
    const boom = new Error("boom");
    const throwing = (() => {
      throw boom;
    }) as unknown as typeof spawn;
    const thrown = runAgyCommand(["x"], {
      output: { maxBytes: 4, onOverflow: "tail" },
      spawnImpl: throwing,
    });
    await expect(thrown.promise).resolves.toEqual({ kind: "spawn_error", error: boom, sync: true });

    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 4, onOverflow: "tail" },
      spawnImpl: fakeSpawn(child),
    });
    const enoent = new Error("ENOENT");
    child.emit("error", enoent);
    await expect(promise).resolves.toEqual({ kind: "spawn_error", error: enoent });
  });

  it("abort terminates the child and settles once", async () => {
    const child = new FakeChild();
    const run = runAgyCommand(["x"], {
      output: { maxBytes: 64, onOverflow: "tail" },
      spawnImpl: fakeSpawn(child),
    });
    run.abort();
    const result = await run.promise;
    expect(result.kind).toBe("spawn_error");
    expect(child.killCalls).toEqual(["SIGTERM"]);
    child.emit("exit", null, "SIGTERM");
    await vi.waitFor(() => expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true));
  });

  it("preserves multi-byte UTF-8 characters split across pipe chunks", async () => {
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
    });
    const emoji = Buffer.from("🚀ok", "utf8"); // 4-byte emoji + ASCII
    child.stdout.write(emoji.subarray(0, 2));
    child.stdout.write(emoji.subarray(2));
    child.emit("close", 0, null);
    const result = await promise;
    expect(result).toMatchObject({ kind: "exit", stdout: "🚀ok" });
    if (result.kind === "exit") {
      expect(result.stdout).not.toContain("\uFFFD");
    }
  });

  it("drains both pipes after process exit within the command deadline", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const payload = "x".repeat(1024 * 1024);
    const { promise } = runAgyCommand(["usage", "--json"], {
      timeoutMs: 5_000,
      output: { maxBytes: 2 * 1024 * 1024, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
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
    expect(result.kind).toBe("exit");
    if (result.kind !== "exit") return;
    expect(result.stdout.length).toBe(payload.length + 1);
    expect(result.stderr).toBe("late warning");
  });

  it.each([undefined, 30_000])("returns the exit result when inherited pipes stay open (timeout %s)", async (timeoutMs) => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const run = runAgyCommand(["remote-control", "start"], {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      output: { maxBytes: 1024, onOverflow: "fail" },
      spawnImpl: fakeSpawn(child),
    });
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(200);
    child.stderr.write("started\n");
    await vi.advanceTimersByTimeAsync(200);
    child.stdout.write("active\n");
    await vi.advanceTimersByTimeAsync(1_000);
    run.abort();
    await expect(run.promise).resolves.toMatchObject({
      kind: "exit", code: 0, stdout: "active\n", stderr: "started\n",
    });
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
    expect(child.killCalls).toEqual([]);
  });
});

describe("terminateChildProcess", () => {
  it("waits for taskkill before terminating a Windows batch wrapper", async () => {
    const fakeChild = Object.assign(new FakeChild(), { pid: 1234 });
    const child = fakeChild as unknown as ChildProcess;
    const taskkill = vi.mocked(execFile);
    await taskkill.withImplementation(() => child, async () => {
      markWrappedChild(child);
      const done = vi.fn();
      const pending = terminateChildProcess(child, 50, "win32").then(done);

      expect(taskkill).toHaveBeenCalledWith(
        "taskkill", ["/PID", "1234", "/T", "/F"], expect.any(Object), expect.any(Function),
      );
      expect(fakeChild.killCalls).toEqual([]);
      await Promise.resolve();
      expect(done).not.toHaveBeenCalled();

      taskkill.mock.lastCall![3]!(null, "", "");
      await pending;
      expect(fakeChild.killCalls).toEqual([]);
    });
  });
});

describe("resolveAgySpawn (Windows PATH & PATHEXT)", () => {
  it("returns direct agy on POSIX without modifying args", () => {
    expect(resolveAgySpawn(["acp"], { platform: "linux", env: { PATH: "/usr/bin" } })).toEqual({
      cmd: "agy",
      args: ["acp"],
      wrapped: false,
      windowsHide: false,
    });
  });

  it("rejects Windows batch shim paths subject to cmd variable expansion", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-win-path-"));
    try {
      const bin = path.join(tmp, "%build%");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "agy.cmd"), "@echo off\n");
      expect(() =>
        resolveAgySpawn(["acp"], { platform: "win32", env: { PATH: bin } }),
      ).toThrow(/cmd\.exe/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers agy.exe over agy.cmd, resolves .cmd/.bat via ComSpec, and respects case-insensitive Path", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-win-path-"));
    try {
      const binExe = path.join(tmp, "bin-exe");
      const binCmd = path.join(tmp, "bin-cmd");
      const binBat = path.join(tmp, "bin-bat");
      fs.mkdirSync(binExe);
      fs.mkdirSync(binCmd);
      fs.mkdirSync(binBat);

      fs.writeFileSync(path.join(binExe, "agy.cmd"), "@echo off\n");
      fs.writeFileSync(path.join(binExe, "agy.exe"), "");
      expect(
        resolveAgySpawn(["usage", "--json"], {
          platform: "win32",
          env: { Path: binExe },
        }),
      ).toEqual({
        cmd: path.join(binExe, "agy.exe"),
        args: ["usage", "--json"],
        wrapped: false,
        windowsHide: true,
      });

      fs.writeFileSync(path.join(binCmd, "agy.cmd"), "@echo off\n");
      expect(
        resolveAgySpawn(["acp"], {
          platform: "win32",
          env: { Path: binCmd, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        }),
      ).toEqual({
        cmd: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", `""${path.join(binCmd, "agy.cmd")}" "acp""`],
        wrapped: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });

      fs.writeFileSync(path.join(binBat, "agy.bat"), "@echo off\n");
      expect(
        resolveAgySpawn(["acp"], {
          platform: "win32",
          env: { PATH: binBat },
        }),
      ).toEqual({
        cmd: "cmd.exe",
        args: ["/d", "/s", "/c", `""${path.join(binBat, "agy.bat")}" "acp""`],
        wrapped: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });

      // cmd.exe metacharacters can never reach a batch shim.
      for (const bad of ["a&calc", "a|b", "%PATH%", "a^b", "a>b", "a<b", "a!b", 'a"b', "a\nb"]) {
        expect(() =>
          resolveAgySpawn(["remote-control", "start", "--name", bad], {
            platform: "win32",
            env: { PATH: binBat },
          }),
        ).toThrow(/cmd\.exe/);
      }

      expect(
        resolveAgySpawn(["acp"], {
          platform: "win32",
          env: { PATH: path.join(tmp, "empty") },
        }),
      ).toEqual({
        cmd: "agy",
        args: ["acp"],
        wrapped: false,
        windowsHide: true,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wires resolveAgySpawn into runAgyCommand and AgyTransport.spawnAndInitialize", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-win-spawn-"));
    try {
      const cmdPath = path.join(tmp, "agy.cmd");
      fs.writeFileSync(cmdPath, "@echo off\n");

      const child = new FakeChild();
      const calls: Array<{ cmd: string; args: readonly string[]; opts: { env?: NodeJS.ProcessEnv; windowsHide?: boolean } }> = [];
      const spawnImpl = ((cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; windowsHide?: boolean }) => {
        calls.push({ cmd, args, opts });
        return child as unknown as ChildProcess;
      }) as unknown as typeof spawn;

      const { promise } = runAgyCommand(["usage", "--json"], {
        output: { maxBytes: 1024, onOverflow: "fail" },
        env: { Path: tmp, ComSpec: "C:\\cmd.exe", browser: "true", agy_cli_disable_auto_update: "false" },
        platform: "win32",
        spawnImpl,
      });
      child.emit("close", 0, null);
      await promise;
      expect(calls[0]?.cmd).toBe("C:\\cmd.exe");
      expect(calls[0]?.args).toEqual(["/d", "/s", "/c", `""${cmdPath}" "usage" "--json""`]);
      expect(calls[0]?.opts.windowsHide).toBe(true);
      expect((calls[0]?.opts as { windowsVerbatimArguments?: boolean }).windowsVerbatimArguments).toBe(true);

      const unsafe = await runAgyCommand(["remote-control", "start", "--name", "x&calc"], {
        output: { maxBytes: 1024, onOverflow: "fail" },
        env: { Path: tmp },
        platform: "win32",
        spawnImpl,
      }).promise;
      expect(unsafe).toMatchObject({ kind: "spawn_error", sync: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.opts.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      expect(calls[0]?.opts.env?.BROWSER).toBe("false");
      expect(calls[0]?.opts.env).not.toHaveProperty("browser");
      expect(calls[0]?.opts.env).not.toHaveProperty("agy_cli_disable_auto_update");

      const transportCalls: typeof calls = [];
      const transport = new AgyTransport();
      const fakeTransportChild = new FakeChild();
      const transportSpawn = ((cmd: string, args: readonly string[], opts: typeof calls[number]["opts"]) => {
        transportCalls.push({ cmd, args, opts });
        return fakeTransportChild as unknown as ChildProcess;
      }) as unknown as typeof spawn;
      await expect(
        transport.spawnAndInitialize({
          isolated: false,
          spawnFn: transportSpawn,
          debugLogger: createDebugLogger({ enabled: false }),
          appVersion: "0.1.0",
          onSessionUpdate: () => {},
          onRequestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
          onUnexpectedExit: () => {},
          isStopped: () => true,
          env: {
            Path: tmp,
            ComSpec: "C:\\cmd.exe",
            Browser: "true",
            agy_cli_auto_compact_override: "90000",
          },
          autoCompactOverride: "140000",
          platform: "win32",
        }),
      ).rejects.toThrow();
      expect(transportCalls[0]?.cmd).toBe("C:\\cmd.exe");
      expect(transportCalls[0]?.args).toEqual(["/d", "/s", "/c", `""${cmdPath}" "acp""`]);
      expect(transportCalls[0]?.opts.windowsHide).toBe(true);
      expect(transportCalls[0]?.opts.env).toEqual({
        Path: tmp,
        ComSpec: "C:\\cmd.exe",
        BROWSER: "false",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        AGY_CLI_AUTO_COMPACT_OVERRIDE: "140000",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("signals the child directly when batch wrapping is simulated on POSIX", () => {
    const child = Object.assign(new FakeChild(), { pid: 1234 });
    const taskkill = vi.mocked(execFileSync);
    taskkill.mockClear();
    taskkill.withImplementation(() => Buffer.alloc(0), () => {
      teardownChildAndConnection(child as unknown as ChildProcess, null, { wrapped: true });
      expect(taskkill).not.toHaveBeenCalled();
      expect(child.killCalls).toEqual(["SIGTERM"]);
    });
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

  it("checkAgyAvailability enforces policy env vars and finite timeout", async () => {
    vi.useFakeTimers();
    const captured: Array<{ opts: { env?: NodeJS.ProcessEnv } }> = [];
    const child = new FakeChild();
    const spawnImpl = ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      captured.push({ opts });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const pending = checkAgyAvailability(spawnImpl);
    expect(captured[0]?.opts.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(captured[0]?.opts.env?.BROWSER).toBe("false");

    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(child.killCalls).toContain("SIGTERM");
  });
});

// ---- remote-control ----
// agy 1.5.25 `agy remote-control start --help` flags: --name, --session (also -h/--help).
const INACTIVE = `Daemon status: inactive
Check logs with: journalctl --user -u antigravity-cli-daemon.service -n 50
Instance name: not assigned yet; the daemon generates one on its first start.
`;
const ACTIVE = "Daemon status: active\nInstance name: laptop\n";

function exit(stdout: string, code = 0): AgyCommandResult {
  return { kind: "exit", code, signal: null, stdout, stderr: "" };
}

function fakeRun(results: AgyCommandResult[]) {
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv; opts: unknown }> = [];
  const run = ((args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ args: [...args], ...(opts.env ? { env: opts.env } : {}), opts });
    return { promise: Promise.resolve(results.shift() ?? exit("")), abort() {} };
  }) as unknown as typeof runAgyCommand;
  return { run, calls };
}

describe("parseRemoteControlStatus", () => {
  it("parses the inactive sample", () => {
    expect(parseRemoteControlStatus(INACTIVE, 5)).toEqual({ state: "inactive", checkedAt: 5 });
  });
  it("parses active with an instance name", () => {
    expect(parseRemoteControlStatus(ACTIVE, 7)).toEqual({
      state: "active",
      instanceName: "laptop",
      checkedAt: 7,
    });
  });
  it("maps running/stopped and garbage", () => {
    expect(parseRemoteControlStatus("Daemon status: running", 1).state).toBe("active");
    expect(parseRemoteControlStatus("Daemon status: stopped", 1).state).toBe("inactive");
    expect(parseRemoteControlStatus("Daemon status: weird", 1).state).toBe("unknown");
    expect(parseRemoteControlStatus("???", 1).state).toBe("unknown");
  });
});

describe("createRemoteControl", () => {
  it("rejects instance names outside the allowlist without running agy", async () => {
    const { run, calls } = fakeRun([exit(""), exit(ACTIVE)]);
    const rc = createRemoteControl({ run });
    for (const name of ["foo&calc", "-h", "--help", "my machine", "a|b", "%X%", "x".repeat(65)]) {
      await expect(rc.start({ name })).rejects.toThrow(/name/i);
    }
    expect(calls).toHaveLength(0);
    await rc.start({ name: "Dev-Box_1.local" });
    expect(calls[0]?.args).toEqual(["remote-control", "start", "--name", "Dev-Box_1.local"]);
  });

  it("start passes flags then runs status", async () => {
    const { run, calls } = fakeRun([exit(""), exit(ACTIVE)]);
    const rc = createRemoteControl({ run, now: () => 9 });
    const status = await rc.start({ name: "laptop", session: true });
    expect(calls.map((c) => c.args)).toEqual([
      ["remote-control", "start", "--name", "laptop", "--session"],
      ["remote-control", "status"],
    ]);
    expect(status.state).toBe("active");
    expect(rc.getLast()).toEqual(status);
  });

  it("start without options sends no flags; stop runs status after", async () => {
    const { run, calls } = fakeRun([exit(""), exit(ACTIVE), exit(""), exit(INACTIVE)]);
    const rc = createRemoteControl({ run });
    await rc.start({});
    await rc.stop();
    expect(calls.map((c) => c.args)).toEqual([
      ["remote-control", "start"],
      ["remote-control", "status"],
      ["remote-control", "stop"],
      ["remote-control", "status"],
    ]);
    expect(rc.getLast()?.state).toBe("inactive");
  });

  it("uses the global env and limits", async () => {
    const { run, calls } = fakeRun([exit(INACTIVE)]);
    await createRemoteControl({ run }).status();
    expect(calls[0]?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(calls[0]?.env?.BROWSER).toBe("false");
    expect(calls[0]?.opts).toMatchObject({
      timeoutMs: 30_000,
      output: { maxBytes: 64 * 1024, onOverflow: "fail" },
    });
  });

  it("rejects on timeout", async () => {
    const { run } = fakeRun([{ kind: "timeout" }]);
    await expect(createRemoteControl({ run }).status()).rejects.toThrow(
      "agy remote-control timed out",
    );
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
    const { run, calls } = fakeRun([exit(INACTIVE), exit(ACTIVE)]);
    const rc = createRemoteControl({ run, now: () => t });
    const fn = vi.fn();
    rc.subscribe(fn);
    await rc.refreshIfStale(30_000);
    await rc.refreshIfStale(30_000);
    expect(calls).toHaveLength(1);
    t += 31_000;
    await rc.refreshIfStale(30_000);
    expect(calls).toHaveLength(2);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("stop transitions state from active to unknown and notifies subscribers when follow-up status fails", async () => {
    const { run } = fakeRun([
      exit(ACTIVE),
      exit(""),
      { kind: "exit", code: 1, signal: null, stdout: "", stderr: "status failed" },
    ]);
    const rc = createRemoteControl({ run, now: () => 42 });
    await rc.status();
    expect(rc.getLast()?.state).toBe("active");
    const fn = vi.fn();
    rc.subscribe(fn);
    await expect(rc.stop()).rejects.toThrow("status failed");
    expect(rc.getLast()).toEqual({ state: "unknown", checkedAt: 42 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("start transitions state to unknown and notifies subscribers when follow-up status fails", async () => {
    const { run } = fakeRun([
      exit(""),
      { kind: "exit", code: 1, signal: null, stdout: "", stderr: "status failed" },
    ]);
    const rc = createRemoteControl({ run, now: () => 99 });
    const fn = vi.fn();
    rc.subscribe(fn);
    await expect(rc.start({})).rejects.toThrow("status failed");
    expect(rc.getLast()).toEqual({ state: "unknown", checkedAt: 99 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("dispose() aborts an in-flight command", async () => {
    const abort = vi.fn();
    let resolveCmd!: (r: AgyCommandResult) => void;
    const run = (() => ({
      promise: new Promise<AgyCommandResult>((r) => {
        resolveCmd = r;
      }),
      abort,
    })) as unknown as typeof runAgyCommand;
    const rc = createRemoteControl({ run });
    const pending = rc.status();
    rc.dispose();
    expect(abort).toHaveBeenCalledTimes(1);
    resolveCmd({ kind: "spawn_error", error: new Error("aborted") });
    await expect(pending).rejects.toThrow("aborted");
  });
});

// ---- debug-log ----
describe("debug-log", () => {
  it("flushes the latest frames before synchronous shutdown returns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-debug-close-"));
    try {
      const target = path.join(dir, "debug.jsonl");
      const logger = createDebugLogger({ enabled: true, filePath: target });
      logger.log("out", { id: 1 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      logger.log("in", { id: 2 });
      logger.close();
      const frames = fs.readFileSync(target, "utf8").trim().split("\n").filter(Boolean);
      expect(frames.map((line) => JSON.parse(line).payload)).toEqual([{ id: 1 }, { id: 2 }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suppresses a write error during synchronous shutdown", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-debug-failure-"));
    const logger = createDebugLogger({ enabled: true, filePath: path.join(dir, "debug.jsonl") });
    logger.log("in", { id: 1 });
    const write = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    try {
      expect(() => logger.close()).not.toThrow();
    } finally {
      write.mockRestore();
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("is disabled by default and writes nothing", () => {
    expect(isDebugEnabled([], {})).toBe(false);
    const target = path.join(os.tmpdir(), `af-noop-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: false, filePath: target });
    logger.log("out", { method: "initialize" });
    logger.close();
    expect(fs.existsSync(target)).toBe(false);
    expect(logger.filePath).toBeNull();
  });

  it("enables via --debug or ANTI_FRICTION_DEBUG=1 and creates file with 0600 permissions", () => {
    expect(isDebugEnabled(["--debug"], {})).toBe(true);
    expect(isDebugEnabled([], { ANTI_FRICTION_DEBUG: "1" })).toBe(true);
    expect(isDebugEnabled([], { SUPERGRAVITY_DEBUG: "1" })).toBe(true);
    expect(isDebugEnabled([], {})).toBe(false);
    const target = path.join(os.tmpdir(), `af-debug-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    logger.log("in", { jsonrpc: "2.0", id: 1 });
    logger.close();
    const stat = fs.statSync(target);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(target, "utf8")).toContain('"direction":"in"');
    fs.unlinkSync(target);
  });

  it("defaults to the XDG state directory, creates the file 0600, and ignores log after close", () => {
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "af-state-"));
    try {
      const logger = createDebugLogger({ enabled: true, env: { XDG_STATE_HOME: stateHome } });
      const generatedPath = logger.filePath!;
      expect(path.dirname(generatedPath)).toBe(path.join(stateHome, "supergravity"));
      if (process.platform !== "win32") {
        expect(fs.statSync(path.dirname(generatedPath)).mode & 0o777).toBe(0o700);
        expect(fs.statSync(generatedPath).mode & 0o777).toBe(0o600);
      }
      logger.log("out", { method: "session/new" });
      logger.close();
      logger.close();
      logger.log("in", { ignored: true });
      const lines = fs.readFileSync(generatedPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
    } finally {
      fs.rmSync(stateHome, { recursive: true, force: true });
    }
  });

  it("refuses to reuse an existing file or symlink at the log path (O_EXCL)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-excl-"));
    try {
      const existing = path.join(dir, "existing.jsonl");
      fs.writeFileSync(existing, "", { mode: 0o644 });
      expect(() => createDebugLogger({ enabled: true, filePath: existing })).toThrow(/EEXIST/);
      if (process.platform !== "win32") {
        expect(fs.statSync(existing).mode & 0o777).toBe(0o644);
      }

      const link = path.join(dir, "link.jsonl");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(path.join(dir, "target"), link);
        symlinkCreated = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM" || process.platform !== "win32") {
          throw err;
        }
      }
      if (symlinkCreated) {
        expect(() => createDebugLogger({ enabled: true, filePath: link })).toThrow(/EEXIST/);
        expect(fs.existsSync(path.join(dir, "target"))).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("elides base64 image data in logged payloads without mutating the input", () => {
    const target = path.join(os.tmpdir(), `af-redact-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    const data = "AAAA".repeat(1000);
    const payload = {
      method: "session/prompt",
      params: { prompt: [{ type: "image", mimeType: "image/png", data }] },
    };
    logger.log("out", payload);
    logger.close();
    const written = fs.readFileSync(target, "utf8");
    fs.unlinkSync(target);
    expect(written).toContain("[4000 chars base64 omitted]");
    expect(written).not.toContain(data);
    expect(payload.params.prompt[0]!.data).toBe(data);
  });

  it("Review Focus #3: debugLogger buffered writes flush completely on close() with mode 0600 and image redaction", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-buf-"));
    try {
      const target = path.join(dir, "debug.jsonl");
      const writeSyncSpy = vi.spyOn(fs, "writeSync");
      const logger = createDebugLogger({ enabled: true, filePath: target });
      for (let i = 0; i < 50; i += 1) {
        logger.log("in", { jsonrpc: "2.0", method: "session/update", params: { i } });
      }
      const imgData = "BBBB".repeat(500);
      logger.log("out", {
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: { prompt: [{ type: "image", mimeType: "image/png", data: imgData }] },
      });
      expect(writeSyncSpy).not.toHaveBeenCalled();

      logger.close();
      if (process.platform !== "win32") {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      }
      const content = fs.readFileSync(target, "utf8");
      const lines = content.trim().split("\n");
      expect(lines).toHaveLength(51);
      expect(content).toContain("[2000 chars base64 omitted]");
      expect(content).not.toContain(imgData);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- workspace ----
describe("workspace root & filtering", () => {
  it("resolves git toplevel inside repo and falls back to cwd outside git", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "af-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      const nested = path.join(repo, "docs", "deep");
      fs.mkdirSync(nested, { recursive: true });
      expect(await resolveWorkspaceRoot(nested)).toBe(fs.realpathSync(repo));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "af-nongit-"));
    expect(await resolveWorkspaceRoot(nonGit)).toBe(fs.realpathSync(nonGit));
    fs.rmSync(nonGit, { recursive: true, force: true });
  });

  it("treats a symlinked session cwd as under its real workspace root", () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-real-")));
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-link-"));
    const link = path.join(linkParent, "ws");
    try {
      fs.mkdirSync(path.join(real, "sub"));
      fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
      expect(isUnderRoot(path.join(link, "sub"), real)).toBe(true);
      expect(isUnderRoot(real, link)).toBe(true);
      expect(isUnderRoot(path.join(linkParent, "missing"), real)).toBe(false);
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
      fs.rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it("matches exact root and nested paths while rejecting prefix collisions", () => {
    const root = "/proj/Supergravity-cli";
    expect(isUnderRoot("/proj/Supergravity-cli", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli/src", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli-other", root)).toBe(false);
    expect(isUnderRoot("/proj", root)).toBe(false);
    const filtered = filterSessionsByRoot(
      [{ cwd: "/proj/Supergravity-cli" }, { cwd: "/proj/Supergravity-cli-other" }, { cwd: "/proj/Supergravity-cli/sub" }],
      root
    );
    expect(filtered).toHaveLength(2);
  });

  it("handles default cwd, trailing slashes, dot-prefixed subdirs, and preserves session fields", async () => {
    expect(await resolveWorkspaceRoot()).toBe(await resolveWorkspaceRoot(process.cwd()));
    const root = "/proj/Supergravity-cli/";
    expect(isUnderRoot("/proj/Supergravity-cli/..foo", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli/", "/proj/Supergravity-cli")).toBe(true);
    const sessions = [
      { id: "s1", cwd: "/proj/Supergravity-cli", title: "Root" },
      { id: "s2", cwd: "/proj/other", title: "Other" },
    ];
    expect(filterSessionsByRoot(sessions, root)).toEqual([
      { id: "s1", cwd: "/proj/Supergravity-cli", title: "Root" },
    ]);
  });

  it("matches Windows drive letters case-insensitively in isResolvedPathUnderRoot", () => {
    expect(isResolvedPathUnderRoot("c:\\proj\\src", "C:\\proj", "win32")).toBe(true);
    expect(isResolvedPathUnderRoot("C:\\proj", "c:\\proj", "win32")).toBe(true);
    expect(isResolvedPathUnderRoot("c:\\proj-other", "C:\\proj", "win32")).toBe(false);
  });
});
