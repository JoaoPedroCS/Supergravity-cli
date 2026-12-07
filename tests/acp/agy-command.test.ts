import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgyCommand } from "../../src/acp/agy-command.js";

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

  it("settles within 25 ms when exit is emitted without close", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const { promise } = runAgyCommand(["x"], {
      output: { maxBytes: 64, onOverflow: "tail" },
      spawnImpl: fakeSpawn(child),
    });
    child.emit("exit", 3, null);
    await vi.advanceTimersByTimeAsync(25);
    await expect(promise).resolves.toMatchObject({ kind: "exit", code: 3 });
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
    child.emit("close", 0, null);
  });
});
