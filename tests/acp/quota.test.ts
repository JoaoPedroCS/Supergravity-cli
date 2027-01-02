import { probeQuotaSummary } from "../../scripts/probe-agy.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QuotaManager,
  loadCachedQuotaSnapshot,
  saveCachedQuotaSnapshot,
  parseAgyUsageOutput,
  probeAgyQuota,
  type ProbeAgyQuotaOptions,
  type QuotaProbeResult,
  type QuotaSnapshot,
} from "../../src/acp/quota.js";
import { formatStatusLineQuota } from "../../src/ui/quota-format.js";
import type { LocalConfig, LocalConfigStore } from "../../src/store/local-config.js";
import { expectedAgyCommand } from "../helpers/env.js";

const fixture = fs.readFileSync(path.join(import.meta.dirname, "../fixtures/agy-usage-sample.json"), "utf8");

function usage(groups: unknown, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } }, ...overrides });
}
const oneGroup = (buckets: unknown[]) => usage([{ name: "G", buckets }]);

function bucket(id: string, window: string, remaining: number, resetTime: string | null, extra: object = {}) {
  return {
    id,
    window,
    remainingFraction: remaining,
    usedFraction: expect.closeTo(1 - remaining, 10),
    usedPercent: Math.round((1 - remaining) * 100),
    resetTime,
    ...extra,
  };
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  kill(signal: string = "SIGTERM"): boolean {
    this.killed.push(signal);
    return true;
  }
  exit(code: number): void {
    this.emit("close", code, null);
  }
}

function fakeSpawn() {
  const children: FakeChild[] = [];
  const calls: { cmd: string; args: string[]; opts: { env: NodeJS.ProcessEnv } }[] = [];
  const spawnImpl = ((cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    const child = new FakeChild();
    children.push(child);
    calls.push({ cmd, args, opts });
    return child;
  }) as unknown as NonNullable<ProbeAgyQuotaOptions["spawnImpl"]>;
  return { children, calls, spawnImpl };
}

const cfg = (quotaEnabled: boolean): LocalConfig => ({
  quotaEnabled,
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
});

function quotaStore(get: () => LocalConfig, setQuotaEnabled: (enabled: boolean) => LocalConfig): LocalConfigStore {
  return {
    get,
    update: get,
    setQuotaEnabled,
    setDefaultEffort: get,
    setDefaultModel: get,
    setDefaultMode: get,
    setStickyHeader: get,
    setHeaderSize: get,
    setChrome: get,
    setFileIcons: get,
    setChatDetail: get,
    setAutoCompactOverride: get,
  };
}

describe("parseAgyUsageOutput", () => {
  it.each<[string, string, QuotaSnapshot | null]>([
    [
      "the recorded agy usage --json: used = 100 - remaining, epoch resets become null",
      fixture,
      {
        fetchedAt: 123,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              bucket("gemini-weekly", "weekly", 0.98805, "2026-12-13T18:03:01Z"),
              bucket("gemini-5h", "5h", 0.98204, "2026-12-06T23:03:01Z"),
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [bucket("3p-weekly", "weekly", 1, null), bucket("3p-5h", "5h", 1, null)],
          },
        ],
      },
    ],
    [
      "overshoot is clamped and the window comes from the id suffix",
      oneGroup([
        { id: "x-5h", remaining_fraction: -0.001, name: "N" },
        { id: "x-weekly", remaining_fraction: 1.001 },
      ]),
      {
        fetchedAt: 123,
        groups: [
          { name: "G", buckets: [bucket("x-5h", "5h", 0, null, { name: "N" }), bucket("x-weekly", "weekly", 1, null)] },
        ],
      },
    ],
    [
      "an id without a known suffix gets the unknown window",
      oneGroup([{ id: "x-daily", remaining_fraction: 0.5, name: 7, reset_time: "not a date" }]),
      { fetchedAt: 123, groups: [{ name: "G", buckets: [bucket("x-daily", "unknown", 0.5, null)] }] },
    ],
    [
      "malformed groups and buckets are skipped and an unnamed group is called Quota",
      usage([
        "junk",
        { name: "no buckets" },
        { name: "only bad buckets", buckets: [{ id: "a" }] },
        { buckets: ["junk", { id: 3, remaining_fraction: 0.5 }, { id: "ok-5h", remaining_fraction: 0.25 }] },
      ]),
      { fetchedAt: 123, groups: [{ name: "Quota", buckets: [bucket("ok-5h", "5h", 0.25, null)] }] },
    ],
    ["not JSON", "not json", null],
    [
      "a non-SUCCESS status",
      usage([{ name: "G", buckets: [{ id: "a-5h", remaining_fraction: 0.5 }] }], { status: "ERROR" }),
      null,
    ],
    ["another command", usage([], { command: { name: "x", data: { groups: [] } } }), null],
    ["no command", JSON.stringify({ status: "SUCCESS" }), null],
    ["groups that are not an array", usage({ name: "G" }), null],
    ["no buckets", oneGroup([]), null],
    ["a NaN remaining fraction", oneGroup([{ id: "a", remaining_fraction: Number.NaN }]), null],
    ["a string remaining fraction", oneGroup([{ id: "a", remaining_fraction: "0.5" }]), null],
    ["a missing remaining fraction", oneGroup([{ id: "a" }]), null],
  ])("%s", (_name, raw, expected) => {
    expect(parseAgyUsageOutput(raw, 123)).toEqual(expected);
  });
});

describe("probeAgyQuota", () => {
  afterEach(() => vi.useRealTimers());

  it("spawns agy usage --json with the policy env, a 30 s timeout and a 1 MiB output cap", async () => {
    const f = fakeSpawn();
    const ok = probeAgyQuota({ spawnImpl: f.spawnImpl, now: () => 7 });
    expect(f.calls[0]).toMatchObject({
      cmd: expectedAgyCommand,
      args: ["usage", "--json"],
      opts: { env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" } },
    });
    f.children[0]!.stdout.write(fixture);
    f.children[0]!.exit(0);
    expect(await ok.promise).toMatchObject({ ok: true, snapshot: { fetchedAt: 7 } });

    vi.useFakeTimers();
    const timed = probeAgyQuota({ spawnImpl: f.spawnImpl });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.children[1]!.killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await timed.promise).toEqual({ ok: false, error: "timeout" });
    vi.useRealTimers();

    const capped = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[2]!.stdout.write("x".repeat(1024 * 1024 + 1));
    expect(await capped.promise).toEqual({ ok: false, error: "error" });
    expect(f.children[2]!.killed[0]).toBe("SIGTERM");
  });

  it.each<{
    name: string;
    options?: ProbeAgyQuotaOptions;
    spawns?: false;
    act?: (child: FakeChild) => void;
    expected: QuotaProbeResult | { ok: true };
  }>([
    {
      name: "agy below 1.5.22 is too_old without spawning",
      options: { agyVersion: "1.5.20" },
      spawns: false,
      expected: { ok: false, error: "too_old" },
    },
    {
      name: "agy 1.5.22 prerelease is too_old without spawning",
      options: { agyVersion: "1.5.22-rc.1" },
      spawns: false,
      expected: { ok: false, error: "too_old" },
    },
    {
      name: "an unparseable agy version fails closed without spawning",
      options: { agyVersion: "not-a-version" },
      spawns: false,
      expected: { ok: false, error: "too_old" },
    },
    {
      name: "agy 1.5.22 runs the probe",
      options: { agyVersion: "1.5.22" },
      act: (c) => {
        c.stdout.write(fixture);
        c.exit(0);
      },
      expected: { ok: true },
    },
    {
      name: "an unexpected-argument error is too_old",
      act: (c) => {
        c.stderr.write('error: unexpected argument "usage" found');
        c.exit(2);
      },
      expected: { ok: false, error: "too_old" },
    },
    {
      name: "an unknown-subcommand error is too_old",
      act: (c) => {
        c.stderr.write("error: unknown subcommand 'usage'");
        c.exit(2);
      },
      expected: { ok: false, error: "too_old" },
    },
    {
      name: "a login error is auth",
      act: (c) => {
        c.stderr.write("Error: not logged in. Please log in.");
        c.exit(1);
      },
      expected: { ok: false, error: "auth" },
    },
    {
      name: "words like author are not auth",
      act: (c) => {
        c.stderr.write("boom at /home/author/tmp");
        c.exit(1);
      },
      expected: { ok: false, error: "error" },
    },
    {
      name: "a spawn failure is error",
      act: (c) => c.emit("error", new Error("ENOENT")),
      expected: { ok: false, error: "error" },
    },
    {
      name: "unparseable output is error",
      act: (c) => {
        c.stdout.write("garbage");
        c.exit(0);
      },
      expected: { ok: false, error: "error" },
    },
    { name: "a hang past timeoutMs is timeout", options: { timeoutMs: 50 }, expected: { ok: false, error: "timeout" } },
  ])("$name", async ({ options, spawns = true, act, expected }) => {
    vi.useFakeTimers();
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({ ...options, spawnImpl: f.spawnImpl });
    expect(f.calls).toHaveLength(spawns ? 1 : 0);
    act?.(f.children[0]!);
    await vi.advanceTimersByTimeAsync(50);
    expect(await promise).toMatchObject(expected);
  });
});

describe("QuotaManager", () => {
  const snapshot = (at: number) => ({ groups: [], fetchedAt: at });
  let clock = 0;
  let enabled = true;
  let store: LocalConfigStore;
  let pending: {
    resolve: (r: QuotaProbeResult) => void;
    reject: (error: Error) => void;
    abort: ReturnType<typeof vi.fn>;
  }[];
  let probe: ReturnType<typeof vi.fn<NonNullable<ConstructorParameters<typeof QuotaManager>[0]["probe"]>>>;

  const make = (agyVersion?: string) =>
    new QuotaManager({ configStore: store, probe, now: () => clock, ...(agyVersion ? { agyVersion } : {}) });

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000_000;
    enabled = true;
    pending = [];
    store = quotaStore(
      () => cfg(enabled),
      vi.fn((v: boolean) => {
        enabled = v;
        return cfg(v);
      }),
    );
    probe = vi.fn(() => {
      let resolve!: (r: QuotaProbeResult) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<QuotaProbeResult>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const abort = vi.fn(() => resolve({ ok: false, error: "error" }));
      pending.push({ resolve, reject, abort });
      return { promise, abort };
    });
  });
  afterEach(() => vi.useRealTimers());

  it("deduplicates concurrent refreshes and forwards the detected agy version", async () => {
    const m = make("1.5.25");
    const a = m.refresh();
    const b = m.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ agyVersion: "1.5.25" }));
    expect(m.getState().loading).toBe(true);
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    const [sa, sb] = await Promise.all([a, b]);
    expect(sa).toBe(sb);
    expect(m.getState()).toMatchObject({ loading: false, error: null });
    expect(m.getState().snapshot).not.toBeNull();
  });

  it("honors the refresh windows and force", async () => {
    const m = make();
    const p = m.refresh();
    expect(probe.mock.calls[0]![0]).not.toHaveProperty("agyVersion");
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await p;
    clock += 30_000;
    m.notifyTurnCompleted();
    await m.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    clock += 31_000;
    m.notifyTurnCompleted();
    expect(probe).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 120_000;
    await m.refresh();
    expect(probe).toHaveBeenCalledTimes(2);
    const f = m.refresh({ force: true });
    expect(probe).toHaveBeenCalledTimes(3);
    pending[2]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await f;
    clock += 10_000;
    await m.refresh(30_000);
    expect(probe).toHaveBeenCalledTimes(3);
    const n = m.refresh(5_000);
    expect(probe).toHaveBeenCalledTimes(4);
    pending[3]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await n;
  });

  it("tick respects the 1-minute floor after a post-turn probe", async () => {
    const m = make();
    m.start();
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 270_000;
    m.notifyTurnCompleted();
    expect(probe).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 30_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(probe).toHaveBeenCalledTimes(2);
    m.dispose();
  });

  it.each<[string, (p: (typeof pending)[number]) => void, string]>([
    ["a failed probe", (p) => p.resolve({ ok: false, error: "auth" }), "auth"],
    ["a rejected probe", (p) => p.reject(new Error("probe crashed")), "error"],
  ])(
    "after %s: throttles plain refresh without a snapshot, then keeps the old snapshot on a later error",
    async (_name, fail, error) => {
      const m = make();
      const p = m.refresh();
      fail(pending[0]!);
      await p;
      expect(m.getState()).toMatchObject({ loading: false, snapshot: null, error });
      await m.refresh();
      expect(probe).toHaveBeenCalledTimes(1);
      clock += 300_000;
      const q = m.refresh();
      expect(probe).toHaveBeenCalledTimes(2);
      pending[1]!.resolve({ ok: true, snapshot: snapshot(clock) });
      await q;
      expect(m.getState()).toMatchObject({ snapshot: snapshot(clock), error: null });
      const f = m.refresh({ force: true });
      fail(pending[2]!);
      await f;
      expect(m.getState()).toMatchObject({ snapshot: snapshot(clock), error });
    },
  );

  it("too_old is sticky: stops the timer and blocks force refresh", async () => {
    const m = make();
    m.start();
    expect(probe).toHaveBeenCalledTimes(1);
    pending[0]!.resolve({ ok: false, error: "too_old" });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.getState().error).toBe("too_old");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await m.refresh({ force: true });
    expect(probe).toHaveBeenCalledTimes(1);
    m.dispose();
  });

  it("start() polls every 5 minutes", async () => {
    const m = make();
    m.start();
    m.start();
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(probe).toHaveBeenCalledTimes(2);
    m.dispose();
  });

  it("setEnabled(false) persists, aborts and clears loading; setEnabled(true) probes again at once; both are ignored after dispose", async () => {
    const m = make();
    m.start();
    const listener = vi.fn();
    m.subscribe(listener);
    m.setEnabled(false);
    expect(store.setQuotaEnabled).toHaveBeenLastCalledWith(false);
    expect(pending[0]!.abort).toHaveBeenCalled();
    expect(m.getState()).toMatchObject({ enabled: false, loading: false });
    expect(listener).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await m.refresh({ force: true });
    expect(probe).toHaveBeenCalledTimes(1);

    clock += 10_000;
    m.setEnabled(true);
    expect(store.setQuotaEnabled).toHaveBeenLastCalledWith(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(m.getState()).toMatchObject({ enabled: true, loading: true });

    m.dispose();
    m.setEnabled(false);
    expect(store.setQuotaEnabled).toHaveBeenCalledTimes(2);
    expect(m.getState().enabled).toBe(true);
  });

  it("retains a disabled probe until termination, including during forced shutdown", async () => {
    const f = fakeSpawn();
    const m = new QuotaManager({ configStore: store, probe: () => probeAgyQuota({ spawnImpl: f.spawnImpl }) });
    m.start();
    m.setEnabled(false);
    const child = f.children[0]!;
    expect(child.killed).toEqual(["SIGTERM"]);
    const done = vi.fn();
    m.dispose();
    const stopping = m.waitForProbes().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    m.stopProbesSync();
    expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
    child.exit(1);
    await stopping;
    expect(done).toHaveBeenCalledOnce();
  });

  it("dispose() aborts in-flight probes once, drops listeners and ignores late results", async () => {
    const m = make();
    const kept = vi.fn();
    const dropped = vi.fn();
    m.subscribe(kept);
    m.subscribe(dropped)();
    m.start();
    expect(kept).toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
    kept.mockClear();
    m.dispose();
    m.dispose();
    expect(pending[0]!.abort).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await m.refresh({ force: true });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
  });
});

describe("quota cache", () => {
  const validBucket = {
    id: "gemini-5h",
    window: "5h",
    remainingFraction: 0.75,
    usedFraction: 0.25,
    usedPercent: 25,
    resetTime: "2026-01-01T00:00:00Z",
  };
  const valid = { fetchedAt: 1_000_000, groups: [{ name: "Gemini", buckets: [validBucket] }] };
  const withBucket = (patch: Record<string, unknown>) =>
    JSON.stringify({ fetchedAt: 1, groups: [{ name: "G", buckets: [{ ...validBucket, ...patch }] }] });
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-quota-cache-"));
    file = path.join(dir, "state", "quota-cache.json");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["missing file", null],
    ["invalid JSON", "{nope"],
    ["a non-record", "[1]"],
    ["missing fetchedAt", JSON.stringify({ groups: valid.groups })],
    ["zero fetchedAt", JSON.stringify({ ...valid, fetchedAt: 0 })],
    ["empty groups", JSON.stringify({ fetchedAt: 1, groups: [] })],
    ["a non-record group", JSON.stringify({ fetchedAt: 1, groups: ["Gemini"] })],
    ["a non-string group name", JSON.stringify({ fetchedAt: 1, groups: [{ name: 5, buckets: [validBucket] }] })],
    ["empty group buckets", JSON.stringify({ fetchedAt: 1, groups: [{ name: "Gemini", buckets: [] }] })],
    ["non-finite usedPercent", withBucket({ usedPercent: "NaN" })],
    ["out-of-range usedPercent", withBucket({ usedPercent: 140 })],
    ["out-of-range remainingFraction", withBucket({ remainingFraction: 1.5 })],
    ["negative usedFraction", withBucket({ usedFraction: -0.1 })],
    ["a non-string bucket name", withBucket({ name: 3 })],
    ["a numeric resetTime", withBucket({ resetTime: 0 })],
  ])("loads null for %s", (_name, content) => {
    if (content !== null) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    expect(loadCachedQuotaSnapshot(file)).toBeNull();
  });

  describe("QuotaManager integration", () => {
    let enabled = true;
    const store = (): LocalConfigStore =>
      quotaStore(
        () => cfg(enabled),
        (v: boolean) => {
          enabled = v;
          return cfg(v);
        },
      );
    const resolvedProbe = () =>
      vi.fn(() => ({ promise: Promise.resolve<QuotaProbeResult>({ ok: true, snapshot: valid }), abort: vi.fn() }));
    beforeEach(() => {
      enabled = true;
    });

    it("hydrates synchronously from cache when enabled", () => {
      saveCachedQuotaSnapshot(valid, file);
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file });
      expect(m.getState().snapshot).toEqual(valid);
      m.dispose();
    });

    it("does not hydrate when quota is disabled, and start() spawns no probe", () => {
      saveCachedQuotaSnapshot(valid, file);
      enabled = false;
      const probe = vi.fn();
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file, probe });
      expect(m.getState().snapshot).toBeNull();
      m.start();
      expect(probe).not.toHaveBeenCalled();
      m.dispose();
    });

    it("hydrates cache and blocks agy usage --json below 1.5.22 when constructed with resolved version", async () => {
      saveCachedQuotaSnapshot(valid, file);
      const f = fakeSpawn();
      const m = new QuotaManager({
        configStore: store(),
        cacheFilePath: file,
        agyVersion: "1.5.21",
        probe: (opts) => probeAgyQuota({ ...opts, spawnImpl: f.spawnImpl }),
      });
      expect(m.getState().snapshot).toEqual(valid);
      m.start();
      await vi.waitFor(() => expect(m.getState().error).toBe("too_old"));
      expect(f.calls).toHaveLength(0);
      await m.refresh({ force: true });
      expect(f.calls).toHaveLength(0);
      m.dispose();
    });

    it("renders a hydrated cache older than 10 minutes dimmed", () => {
      const now = valid.fetchedAt + 10 * 60 * 1000 + 1;
      saveCachedQuotaSnapshot(valid, file);
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file });
      expect(formatStatusLineQuota(m.getState(), { now })).toMatchObject({
        dim: true,
      });
      expect(formatStatusLineQuota(m.getState(), { now: valid.fetchedAt + 1000 })).toMatchObject({
        dim: false,
      });
      m.dispose();
    });

    it("persists a successful probe snapshot", async () => {
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file, probe: resolvedProbe() });
      await m.refresh({ force: true });
      expect(loadCachedQuotaSnapshot(file)).toEqual(valid);
      m.dispose();
    });

    it("keeps quota state when the cache cannot be written", async () => {
      fs.writeFileSync(path.join(dir, "blocker"), "x");
      const blocked = path.join(dir, "blocker", "quota-cache.json");
      const m = new QuotaManager({ configStore: store(), cacheFilePath: blocked, probe: resolvedProbe() });
      await m.refresh({ force: true });
      expect(m.getState().snapshot).toEqual(valid);
      m.dispose();
    });
  });
});

describe("agy probe quota summary", () => {
  it.each([
    [false, "1.5.25", "disabled"],
    [true, undefined, "unknown_version"],
    [true, "1.5.21", "too_old"],
  ] as const)("skips usage for enabled=%s version=%s", async (enabled, version, state) => {
    const f = fakeSpawn();
    expect(await probeQuotaSummary(enabled, version, f.spawnImpl)).toEqual({ state });
    expect(f.calls).toHaveLength(0);
  });

  it("retains quota fields without the account, buckets or reset times", async () => {
    const f = fakeSpawn();
    const result = probeQuotaSummary(true, "1.5.22", f.spawnImpl);
    expect(f.calls.map((call) => call.args)).toEqual([["usage", "--json"]]);
    f.children[0]!.stdout.write(fixture);
    f.children[0]!.exit(0);
    expect(await result).toEqual({ state: "available", hasGroups: true, hasBuckets: true, hasResetTime: true });
  });
});
