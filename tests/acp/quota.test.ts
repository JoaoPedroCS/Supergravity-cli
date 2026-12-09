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
  type QuotaProbeResult,
} from "../../src/acp/quota.js";
import { formatStatusLineQuota } from "../../src/ui/quota-format.js";
import type { LocalConfig, LocalConfigStore } from "../../src/store/local-config.js";

const fixture = fs.readFileSync(
  path.join(import.meta.dirname, "../fixtures/agy-usage-sample.json"),
  "utf8",
);

function usage(buckets: unknown[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ name: "G", buckets }] } },
    ...overrides,
  });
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
  const calls: { cmd: string; args: string[]; opts: any }[] = [];
  const spawnImpl = ((cmd: string, args: string[], opts: unknown) => {
    const child = new FakeChild();
    children.push(child);
    calls.push({ cmd, args, opts });
    return child;
  }) as any;
  return { children, calls, spawnImpl };
}

const cfg = (quotaEnabled: boolean): LocalConfig => ({
  quotaEnabled,
  stickyHeader: true,
  headerSize: "full",
  fileIcons: "unicode",
  chatDetail: "detailed",
  defaultMode: "auto",
});

/** A config store whose only meaningful operations are get and setQuotaEnabled. */
function quotaStore(
  get: () => LocalConfig,
  setQuotaEnabled: (enabled: boolean) => LocalConfig,
): LocalConfigStore {
  return {
    get,
    update: get,
    setQuotaEnabled,
    setDefaultEffort: get,
    setDefaultModel: get,
    setDefaultMode: get,
    setStickyHeader: get,
    setHeaderSize: get,
    setFileIcons: get,
    setChatDetail: get,
    setAutoCompactOverride: get,
  };
}

describe("parseAgyUsageOutput", () => {
  it("inverts remaining into used percent and normalizes epoch resets", () => {
    const snap = parseAgyUsageOutput(fixture, 123)!;
    expect(snap.fetchedAt).toBe(123);
    expect(snap.groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    const by = Object.fromEntries(snap.groups.flatMap((g) => g.buckets).map((b) => [b.id, b]));
    expect(by["gemini-weekly"]).toMatchObject({
      usedPercent: 1,
      resetTime: "2026-12-13T18:03:01Z",
      window: "weekly",
    });
    expect(by["gemini-5h"]).toMatchObject({
      usedPercent: 2,
      resetTime: "2026-12-06T23:03:01Z",
      window: "5h",
    });
    expect(by["3p-weekly"]).toMatchObject({ usedPercent: 0, resetTime: null });
    expect(by["3p-5h"]).toMatchObject({ usedPercent: 0, resetTime: null });
  });

  it("rejects invalid payloads", () => {
    const ok = { id: "a-5h", remaining_fraction: 0.5 };
    expect(parseAgyUsageOutput("not json")).toBeNull();
    expect(parseAgyUsageOutput(usage([ok], { status: "ERROR" }))).toBeNull();
    expect(
      parseAgyUsageOutput(
        JSON.stringify({
          status: "SUCCESS",
          command: { name: "x", data: { groups: [] } },
        }),
      ),
    ).toBeNull();
    expect(parseAgyUsageOutput(JSON.stringify({ status: "SUCCESS" }))).toBeNull();
    expect(parseAgyUsageOutput(usage([]))).toBeNull();
    expect(parseAgyUsageOutput(usage([{ id: "a", remaining_fraction: Number.NaN }]))).toBeNull();
    expect(parseAgyUsageOutput(usage([{ id: "a", remaining_fraction: "0.5" }]))).toBeNull();
    expect(parseAgyUsageOutput(usage([{ id: "a" }]))).toBeNull();
  });

  it("clamps overshoot and derives window from the id suffix", () => {
    const snap = parseAgyUsageOutput(
      usage([
        { id: "x-5h", remaining_fraction: -0.001, name: "N" },
        { id: "x-weekly", remaining_fraction: 1.001 },
      ]),
    )!;
    const [a, b] = snap.groups[0]!.buckets;
    expect(a).toMatchObject({
      usedPercent: 100,
      usedFraction: 1,
      window: "5h",
      name: "N",
    });
    expect(b).toMatchObject({
      usedPercent: 0,
      usedFraction: 0,
      window: "weekly",
    });
  });
});

describe("probeAgyQuota", () => {
  afterEach(() => vi.useRealTimers());

  it("spawns agy usage --json with safe env", async () => {
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({ spawnImpl: f.spawnImpl });
    expect(f.calls[0]!.cmd).toBe("agy");
    expect(f.calls[0]!.args).toEqual(["usage", "--json"]);
    expect(f.calls[0]!.opts.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(f.calls[0]!.opts.env.BROWSER).toBe("false");
    f.children[0]!.stdout.write(fixture);
    f.children[0]!.exit(0);
    const result = await promise;
    expect(result.ok).toBe(true);
  });

  it("enforces the policy limits by default: 30 s timeout and a 1 MiB output cap", async () => {
    vi.useFakeTimers();
    const slow = fakeSpawn();
    const timed = probeAgyQuota({ spawnImpl: slow.spawnImpl });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(slow.children[0]!.killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await timed.promise).toEqual({ ok: false, error: "timeout" });
    vi.useRealTimers();

    const loud = fakeSpawn();
    const capped = probeAgyQuota({ spawnImpl: loud.spawnImpl });
    loud.children[0]!.stdout.write("x".repeat(1024 * 1024 + 1));
    expect(await capped.promise).toEqual({ ok: false, error: "error" });
    expect(loud.children[0]!.killed[0]).toBe("SIGTERM");
  });

  it("short-circuits too_old by version without spawning and fails closed on unparseable version", async () => {
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({
      spawnImpl: f.spawnImpl,
      agyVersion: "1.5.20",
    });
    expect(await promise).toEqual({ ok: false, error: "too_old" });
    const bad = probeAgyQuota({
      spawnImpl: f.spawnImpl,
      agyVersion: "not-a-version",
    });
    expect(await bad.promise).toEqual({ ok: false, error: "too_old" });
    expect(f.calls).toHaveLength(0);
  });

  it("classifies unknown-subcommand stderr as too_old", async () => {
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[0]!.stderr.write('error: unexpected argument "usage" found');
    f.children[0]!.exit(2);
    expect(await promise).toEqual({ ok: false, error: "too_old" });
  });

  it("classifies auth errors", async () => {
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[0]!.stderr.write("Error: not logged in. Please log in.");
    f.children[0]!.exit(1);
    expect(await promise).toEqual({ ok: false, error: "auth" });
  });

  it("does not treat words like author as auth errors", async () => {
    const f = fakeSpawn();
    const { promise } = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[0]!.stderr.write("boom at /home/author/tmp");
    f.children[0]!.exit(1);
    expect(await promise).toEqual({ ok: false, error: "error" });
  });

  it("returns error on spawn failure and bad output", async () => {
    const f = fakeSpawn();
    const p1 = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[0]!.emit("error", new Error("ENOENT"));
    expect(await p1.promise).toEqual({ ok: false, error: "error" });
    const p2 = probeAgyQuota({ spawnImpl: f.spawnImpl });
    f.children[1]!.stdout.write("garbage");
    f.children[1]!.exit(0);
    expect(await p2.promise).toEqual({ ok: false, error: "error" });
  });
});

describe("QuotaManager", () => {
  const snapshot = (at: number) => ({ groups: [], fetchedAt: at });
  let clock = 0;
  let enabled = true;
  let store: LocalConfigStore;
  let pending: {
    resolve: (r: QuotaProbeResult) => void;
    abort: ReturnType<typeof vi.fn>;
  }[];
  let probe: any;

  const make = () => new QuotaManager({ configStore: store, probe, now: () => clock });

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
      const promise = new Promise<QuotaProbeResult>((r) => (resolve = r));
      const abort = vi.fn(() => resolve({ ok: false, error: "error" }));
      pending.push({ resolve, abort });
      return { promise, abort };
    });
  });
  afterEach(() => vi.useRealTimers());

  it("deduplicates concurrent refreshes", async () => {
    const m = make();
    const a = m.refresh();
    const b = m.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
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
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await p;
    clock += 30_000;
    m.notifyTurnCompleted();
    await m.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    clock += 31_000; // 61 s
    m.notifyTurnCompleted();
    expect(probe).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 120_000;
    await m.refresh(); // < 5 min: cached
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
    clock += 270_000; // 4:30
    m.notifyTurnCompleted();
    expect(probe).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 30_000; // 5:00 tick
    await vi.advanceTimersByTimeAsync(300_000);
    expect(probe).toHaveBeenCalledTimes(2);
    m.dispose();
  });

  it("throttles plain refresh after an error without snapshot", async () => {
    const m = make();
    const p = m.refresh();
    pending[0]!.resolve({ ok: false, error: "auth" });
    await p;
    await m.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    clock += 300_000;
    const q = m.refresh();
    expect(probe).toHaveBeenCalledTimes(2);
    pending[1]!.resolve({ ok: false, error: "auth" });
    await q;
  });

  it("keeps the old snapshot on error", async () => {
    const m = make();
    const p = m.refresh();
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await p;
    const f = m.refresh({ force: true });
    pending[1]!.resolve({ ok: false, error: "timeout" });
    await f;
    expect(m.getState().snapshot).not.toBeNull();
    expect(m.getState().error).toBe("timeout");
  });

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
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    clock += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(probe).toHaveBeenCalledTimes(2);
    m.dispose();
  });

  it("setEnabled(false) persists, aborts and clears loading", async () => {
    const m = make();
    m.start();
    const listener = vi.fn();
    m.subscribe(listener);
    m.setEnabled(false);
    expect(store.setQuotaEnabled).toHaveBeenCalledWith(false);
    expect(pending[0]!.abort).toHaveBeenCalled();
    expect(m.getState()).toMatchObject({ enabled: false, loading: false });
    expect(listener).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(probe).toHaveBeenCalledTimes(1);
    await m.refresh({ force: true });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("setEnabled(true) right after turning quota off probes again at once", async () => {
    const m = make();
    m.start();
    pending[0]!.resolve({ ok: true, snapshot: snapshot(clock) });
    await vi.advanceTimersByTimeAsync(0);
    m.setEnabled(false);
    clock += 10_000;
    m.setEnabled(true);
    expect(probe).toHaveBeenCalledTimes(2);
    m.dispose();
  });

  it("dispose() aborts in-flight probes", async () => {
    const m = make();
    m.start();
    m.dispose();
    expect(pending[0]!.abort).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe("quota cache", () => {
  const valid = {
    fetchedAt: 1_000_000,
    groups: [
      {
        name: "Gemini",
        buckets: [
          {
            id: "gemini-5h",
            window: "5h",
            remainingFraction: 0.75,
            usedFraction: 0.25,
            usedPercent: 25,
            resetTime: "2026-01-01T00:00:00Z",
          },
        ],
      },
    ],
  };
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
    ["missing fetchedAt", JSON.stringify({ groups: valid.groups })],
    ["empty groups", JSON.stringify({ fetchedAt: 1, groups: [] })],
    [
      "non-finite usedPercent",
      JSON.stringify({
        fetchedAt: 1,
        groups: [
          {
            name: "G",
            buckets: [{ ...valid.groups[0]!.buckets[0], usedPercent: "NaN" }],
          },
        ],
      }),
    ],
    [
      "out-of-range usedPercent",
      JSON.stringify({
        fetchedAt: 1,
        groups: [
          {
            name: "G",
            buckets: [{ ...valid.groups[0]!.buckets[0], usedPercent: 140 }],
          },
        ],
      }),
    ],
    [
      "empty group buckets",
      JSON.stringify({
        fetchedAt: 1,
        groups: [{ name: "Gemini", buckets: [] }],
      }),
    ],
    [
      "out-of-range remainingFraction",
      JSON.stringify({
        fetchedAt: 1,
        groups: [
          {
            name: "G",
            buckets: [{ ...valid.groups[0]!.buckets[0], remainingFraction: 1.5 }],
          },
        ],
      }),
    ],
    [
      "negative usedFraction",
      JSON.stringify({
        fetchedAt: 1,
        groups: [
          {
            name: "G",
            buckets: [{ ...valid.groups[0]!.buckets[0], usedFraction: -0.1 }],
          },
        ],
      }),
    ],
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
    beforeEach(() => {
      enabled = true;
    });

    it("hydrates synchronously from cache when enabled", () => {
      saveCachedQuotaSnapshot(valid, file);
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file });
      expect(m.getState().snapshot).toEqual(valid);
      m.dispose();
    });

    it("does not hydrate when quota is disabled", () => {
      saveCachedQuotaSnapshot(valid, file);
      enabled = false;
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file });
      expect(m.getState().snapshot).toBeNull();
      m.dispose();
    });

    it("start() with quota off spawns no probe even when a cache exists", () => {
      saveCachedQuotaSnapshot(valid, file);
      enabled = false;
      const probe = vi.fn();
      const m = new QuotaManager({
        configStore: store(),
        cacheFilePath: file,
        probe,
      });
      m.start();
      expect(probe).not.toHaveBeenCalled();
      expect(m.getState().snapshot).toBeNull();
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

    it("survives a corrupt cache file", () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{truncated");
      const m = new QuotaManager({ configStore: store(), cacheFilePath: file });
      expect(m.getState().snapshot).toBeNull();
      m.dispose();
    });

    it("persists a successful probe snapshot", async () => {
      const probe = vi.fn(() => ({
        promise: Promise.resolve<QuotaProbeResult>({
          ok: true,
          snapshot: valid,
        }),
        abort: vi.fn(),
      }));
      const m = new QuotaManager({
        configStore: store(),
        cacheFilePath: file,
        probe,
      });
      await m.refresh({ force: true });
      expect(loadCachedQuotaSnapshot(file)).toEqual(valid);
      m.dispose();
    });

    it("keeps quota state when the cache cannot be written", async () => {
      fs.writeFileSync(path.join(dir, "blocker"), "x");
      const blocked = path.join(dir, "blocker", "quota-cache.json");
      const probe = vi.fn(() => ({
        promise: Promise.resolve<QuotaProbeResult>({
          ok: true,
          snapshot: valid,
        }),
        abort: vi.fn(),
      }));
      const m = new QuotaManager({
        configStore: store(),
        cacheFilePath: blocked,
        probe,
      });
      await m.refresh({ force: true });
      expect(m.getState().snapshot).toEqual(valid);
      m.dispose();
    });
  });
});
