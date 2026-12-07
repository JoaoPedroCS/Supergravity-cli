import { describe, expect, it, vi } from "vitest";
import type { AgyCommandResult, runAgyCommand } from "../../src/acp/agy-command.js";
import {
  createRemoteControl,
  parseRemoteControlStatus,
} from "../../src/acp/remote-control.js";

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
});
