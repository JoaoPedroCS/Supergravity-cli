import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { SessionStore } from "../../src/store/session-store.js";
import { StatusLine } from "../../src/ui/StatusLine.js";
import {
  QUOTA_STALE_MS,
  formatQuotaReport,
  formatResetTime,
  formatQuotaBar,
  formatQuotaRing,
  formatStatusLineQuota,
  formatQuotaSummaryLine,
  formatUpdatedAgo,
} from "../../src/ui/quota-format.js";
import type { QuotaManager, QuotaViewState, QuotaBucket } from "../../src/acp/quota.js";
import type { LocalConfigStore } from "../../src/store/local-config.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

function bucket(window: "5h" | "weekly", used: number, resetTime: string | null): QuotaBucket {
  return {
    id: `g-${window}`,
    window,
    remainingFraction: 1 - used / 100,
    usedFraction: used / 100,
    usedPercent: used,
    resetTime,
  };
}

function makeState(over: Partial<QuotaViewState> = {}, fetchedAt = NOW): QuotaViewState {
  return {
    enabled: true,
    loading: false,
    error: null,
    snapshot: {
      fetchedAt,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            bucket("5h", 2, iso(4 * 60 * MIN + 4 * MIN + 10_000)),
            bucket("weekly", 1, iso((6 * 24 + 23) * 60 * MIN + 5 * MIN)),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [bucket("5h", 0, null), bucket("weekly", 0, null)],
        },
      ],
    },
    ...over,
  };
}

describe("formatQuotaSummaryLine", () => {
  it("returns null without state or when agy is too old", () => {
    expect(formatQuotaSummaryLine(null, NOW)).toBeNull();
    expect(formatQuotaSummaryLine(undefined, NOW)).toBeNull();
    expect(
      formatQuotaSummaryLine(makeState({ snapshot: null, error: "too_old" }), NOW),
    ).toBeNull();
  });

  it("shows a dim off hint when quota is disabled", () => {
    expect(formatQuotaSummaryLine(makeState({ enabled: false }), NOW)).toEqual({
      text: "Quota off · /quota on",
      dim: true,
    });
  });

  it("joins every group as % used and colors by the worst severity", () => {
    const state = makeState({}, NOW);
    state.snapshot!.groups = [
      { name: "Gemini Models", buckets: [bucket("5h", 42, null)] },
      { name: "Claude and GPT models", buckets: [bucket("5h", 85, null)] },
    ];
    const line = formatQuotaSummaryLine(state, NOW);
    expect(line).toEqual({
      text: "◑ Gem 42% used · ◕ Claude 85% used",
      color: "yellow",
      dim: false,
    });
  });

  it("marks weekly buckets and dims stale snapshots", () => {
    const state = makeState({}, NOW - QUOTA_STALE_MS - 1);
    state.snapshot!.groups = [
      { name: "Gemini Models", buckets: [bucket("5h", 10, null), bucket("weekly", 96, null)] },
    ];
    const line = formatQuotaSummaryLine(state, NOW);
    expect(line?.text).toBe("● Gem 96% used (wk)");
    expect(line?.color).toBe("red");
    expect(line?.dim).toBe(true);
  });
});

describe("quota-format", () => {
  it("formatResetTime", () => {
    expect(formatResetTime(null, NOW)).toBe("not started");
    expect(formatResetTime("1970-01-01T00:00:00Z", NOW)).toBe("not started");
    expect(formatResetTime(iso(30_000), NOW)).toBe("resets in <1m");
    expect(formatResetTime(iso(2 * 60 * MIN + 14 * MIN + 5000), NOW)).toBe("resets in 2h 14m");
    expect(formatResetTime(iso((6 * 24 + 23) * 60 * MIN + 5 * MIN), NOW)).toBe("resets in 6d 23h");
    expect(formatResetTime(iso(-5000), NOW)).toBe("resets in <1m");
  });

  it("formatUpdatedAgo", () => {
    expect(formatUpdatedAgo(NOW - 20_000, NOW)).toBe("updated just now");
    expect(formatUpdatedAgo(NOW - 3 * MIN - 1000, NOW)).toBe("updated 3 min ago");
  });

  it("formatQuotaReport renders both groups as % used", () => {
    const text = formatQuotaReport(makeState({}, NOW - 2 * MIN), NOW);
    expect(text).toContain("Gemini Models");
    expect(text).toContain("Claude and GPT models");
    expect(text).toContain("5h: 2% used (resets in 4h 4m)");
    expect(text).toContain("Weekly: 1% used (resets in 6d 23h)");
    expect(text).toContain("5h: 0% used (not started)");
    expect(text).toContain("updated 2 min ago");
  });

  it("formatQuotaReport states", () => {
    expect(formatQuotaReport(makeState({ enabled: false }), NOW)).toBe(
      "Quota is off. Run /quota on to turn it on.",
    );
    const none = { snapshot: null };
    expect(formatQuotaReport(makeState({ ...none, error: "too_old" }), NOW)).toBe(
      "Quota needs agy 1.5.22 or newer. Run `agy update`.",
    );
    expect(formatQuotaReport(makeState({ ...none, error: "auth" }), NOW)).toContain(
      "Sign in by running `agy` in a terminal",
    );
    expect(formatQuotaReport(makeState({ ...none, error: "timeout" }), NOW)).toContain("Timed out");
    expect(formatQuotaReport(makeState({ ...none, error: "error" }), NOW)).toContain(
      "Couldn't read quota from agy",
    );
    expect(formatQuotaReport(makeState({ ...none, loading: true }), NOW)).toBe(
      "Checking account quota...",
    );
    const withErr = formatQuotaReport(makeState({ error: "timeout" }), NOW);
    expect(withErr).toContain("5h: 2% used");
    expect(withErr).toContain("Timed out");
  });

  it("formatQuotaBar fills cells by % used, never full below 100 or empty above 0", () => {
    expect(formatQuotaBar(0, 10)).toEqual({ filled: "", empty: "░".repeat(10) });
    expect(formatQuotaBar(100, 10)).toEqual({ filled: "█".repeat(10), empty: "" });
    expect(formatQuotaBar(63, 10)).toEqual({ filled: "█".repeat(6), empty: "░".repeat(4) });
    expect(formatQuotaBar(1, 10).filled).toBe("█");
    expect(formatQuotaBar(99.9, 10).empty).toBe("░");
    expect(formatQuotaBar(150, 4).filled).toBe("████");
    expect(formatQuotaBar(-5, 4).empty).toBe("░░░░");
  });

  it("formatQuotaRing maps percent to glyph", () => {
    const cases: Array<[number, string]> = [
      [0, "○"], [1, "◔"], [37, "◔"], [38, "◑"], [62, "◑"],
      [63, "◕"], [94, "◕"], [95, "●"], [100, "●"],
    ];
    for (const [pct, glyph] of cases) expect(formatQuotaRing(pct)).toBe(glyph);
  });

  it("formatStatusLineQuota shows only the active pool", () => {
    expect(formatStatusLineQuota(makeState(), { modelId: "gemini-4-neon-high", now: NOW })).toEqual({
      text: "◔ Gem 2%",
      dim: false,
    });
    expect(
      formatStatusLineQuota(makeState(), { modelId: "gemini-pro-orchestrator-neon", now: NOW })?.text,
    ).toBe("◔ Gem 2%");
    expect(
      formatStatusLineQuota(makeState(), { modelId: "claude-opus-5-5-medium", now: NOW }),
    ).toEqual({ text: "○ Claude 0%", dim: false });
  });

  it("formatStatusLineQuota falls back to the highest-used pool", () => {
    expect(formatStatusLineQuota(makeState(), { now: NOW })?.text).toBe("◔ Gem 2%");
    expect(formatStatusLineQuota(makeState(), { modelId: "mystery", now: NOW })?.text).toBe(
      "◔ Gem 2%",
    );
    const s = makeState();
    s.snapshot!.groups[1]!.buckets[0] = bucket("5h", 50, null);
    expect(formatStatusLineQuota(s, { modelId: "", now: NOW })?.text).toBe("◑ Claude 50%");
    expect(formatStatusLineQuota(s, { modelId: "mystery", now: NOW })?.text).not.toContain("Gem");
  });

  it("formatStatusLineQuota weekly, colors, staleness", () => {
    const weekly = makeState();
    weekly.snapshot!.groups[0]!.buckets[1] = bucket("weekly", 85, iso(MIN * 90));
    expect(formatStatusLineQuota(weekly, { modelId: "gemini-x", now: NOW })).toEqual({
      text: "◕ Gem 85% (wk)",
      color: "yellow",
      dim: false,
    });
    weekly.snapshot!.groups[1]!.buckets[0] = bucket("5h", 95, iso(MIN));
    const red = formatStatusLineQuota(weekly, { modelId: "claude-x", now: NOW });
    expect(red?.color).toBe("red");
    expect(red?.text).toBe("● Claude 95%");
    expect(
      formatStatusLineQuota(makeState({}, NOW - QUOTA_STALE_MS - 1), { now: NOW })?.dim,
    ).toBe(true);
  });

  it("formatStatusLineQuota returns null when unavailable", () => {
    expect(formatStatusLineQuota(makeState({ enabled: false }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(makeState({ error: "too_old" }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(makeState({ snapshot: null }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(null, { now: NOW })).toBeNull();
  });
});

describe("StatusLine quota segment", () => {
  afterEach(() => cleanup());

  it("renders the segment, and omits it when null state", () => {
    const withQ = render(
      <StatusLine contextUsage={null} modelId="gemini-4" quotaState={makeState({}, Date.now())} />,
    );
    expect(withQ.lastFrame()).toContain("◔ Gem 2%");
    expect(withQ.lastFrame()).toContain("Ctx:");
    const off = render(
      <StatusLine contextUsage={null} quotaState={makeState({ enabled: false })} />,
    );
    expect(off.lastFrame()).not.toContain("Gem");
  });
});

describe("StatusLine narrow width", () => {
  afterEach(() => cleanup());

  it("drops the quota segment before Ctx on a narrow terminal", () => {
    const make = (): React.JSX.Element => (
      <StatusLine
        modelId="gemini-4"
        contextUsage={{ used: 1000, size: 2000 }}
        quotaState={makeState({}, Date.now())}
      />
    );
    const narrow = render(make());
    Object.defineProperty(narrow.stdout, "columns", { value: 40 });
    act(() => {
      narrow.rerender(make());
    });
    expect(narrow.lastFrame()).toContain("Ctx:");
    expect(narrow.lastFrame()).not.toContain("Gem");
  });

  it("computes Ctx percentage using launchAutoCompact when provided", () => {
    let custom!: ReturnType<typeof render>;
    act(() => {
      custom = render(
        <StatusLine
          contextUsage={{ used: 300_000, size: 1_048_576 }}
          launchAutoCompact={parseAutoCompactOverride("600K")}
        />,
      );
    });
    expect(custom.lastFrame()).toContain("Ctx: 50%");

    let pct!: ReturnType<typeof render>;
    act(() => {
      pct = render(
        <StatusLine
          contextUsage={{ used: Math.round(1_048_576 * 0.4), size: 1_048_576 }}
          launchAutoCompact={parseAutoCompactOverride("80%")}
        />,
      );
    });
    expect(pct.lastFrame()).toContain("Ctx: 50%");
  });
});

function makeSession(): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/w",
    title: "Main",
    status: "idle",
    modelId: "m",
    availableModels: [{ modelId: "m", name: "M" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
  };
}

function makeClient(): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
  };
}

function makeFakeManager(initial: QuotaViewState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const set = (next: QuotaViewState): void => {
    state = next;
    for (const l of [...listeners]) l();
  };
  const manager = {
    getState: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    refresh: vi.fn(async (_o?: { force?: boolean }) => state),
    setEnabled: vi.fn((enabled: boolean) => set({ ...state, enabled })),
    notifyTurnCompleted: vi.fn(),
  };
  return { manager, set };
}

async function setup(initial: QuotaViewState) {
  const store = new SessionStore();
  store.upsertSession(makeSession());
  store.setActiveSession("s-1");
  const client = makeClient();
  const fake = makeFakeManager(initial);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: "/w",
        quotaManager: fake.manager as unknown as QuotaManager,
      }),
      { columns: 120, rows: 35 },
    );
  });
  const run = async (cmd: string): Promise<void> => {
    await act(async () => {
      instance.stdin.write(cmd);
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
  };
  const systemEntries = () =>
    (store.getActiveSession()?.entries ?? []).filter((e) => e.role === "system");
  return { store, client, fake, instance, run, systemEntries };
}

describe("Agents view quota line", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("Left arrow shows the quota line and never creates a session", async () => {
    const state = makeState({}, Date.now());
    state.snapshot!.groups = [
      { name: "Gemini Models", buckets: [bucket("5h", 42, null)] },
    ];
    const t = await setup(state);
    await act(async () => {
      t.instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    const frame = t.instance.lastFrame() ?? "";
    expect(frame).toContain("Gem 42% used");
    expect(t.client.createSession).not.toHaveBeenCalled();
    expect(t.fake.manager.refresh).not.toHaveBeenCalled();
  });
});

describe("App quota commands", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("/quota opens Usage tab with cached report and never reaches agy or appends [system]", async () => {
    const t = await setup(makeState({}, Date.now()));
    await t.run("/quota");
    const frame = t.instance.lastFrame() ?? "";
    expect(frame).toContain("Usage");
    expect(frame).toContain("5h: 2% used");
    expect(t.systemEntries()).toHaveLength(0);
    expect(t.client.sendPrompt).not.toHaveBeenCalled();
  });

  it("bare /quota with no snapshot triggers refresh and shows the result in Usage tab", async () => {
    const t = await setup(makeState({ snapshot: null }));
    t.fake.manager.refresh.mockImplementationOnce(async () => {
      t.fake.set(makeState({}, Date.now()));
      return t.fake.manager.getState();
    });
    await t.run("/quota");
    expect(t.fake.manager.refresh).toHaveBeenCalledWith();
    expect(t.instance.lastFrame() ?? "").toContain("5h: 2% used");
    expect(t.systemEntries()).toHaveLength(0);
  });

  it("/quota refresh forces a refresh and opens Usage tab without [system]", async () => {
    const t = await setup(makeState({}, Date.now()));
    await t.run("/quota refresh");
    expect(t.fake.manager.refresh).toHaveBeenCalledWith({ force: true });
    expect(t.instance.lastFrame() ?? "").toContain("Claude and GPT models");
    expect(t.systemEntries()).toHaveLength(0);
    expect(t.client.sendPrompt).not.toHaveBeenCalled();
  });

  it("/quota off disables, hides the status segment, and opens Usage tab", async () => {
    const t = await setup(makeState({}, Date.now()));
    expect(t.instance.lastFrame()).toContain("Gem 2%");
    await t.run("/quota off");
    expect(t.fake.manager.setEnabled).toHaveBeenCalledWith(false);
    const frame = t.instance.lastFrame() ?? "";
    expect(frame).toContain("Quota is off.");
    expect(frame).not.toContain("Gem 2%");
    expect(t.systemEntries()).toHaveLength(0);
  });

  it("/quota on enables, force-refreshes, and opens Usage tab", async () => {
    const t = await setup(makeState({ enabled: false }, Date.now()));
    await t.run("/quota on");
    expect(t.fake.manager.setEnabled).toHaveBeenCalledWith(true);
    expect(t.fake.manager.refresh).toHaveBeenCalledWith({ force: true });
    expect(t.instance.lastFrame() ?? "").toContain("5h: 2% used");
    expect(t.systemEntries()).toHaveLength(0);
  });

  it("unknown /quota subcommand shows bannerError without appending [system]", async () => {
    const t = await setup(makeState({}, Date.now()));
    await t.run("/quota bogus");
    expect(t.instance.lastFrame() ?? "").toContain("Usage: /quota [refresh|on|off]");
    expect(t.systemEntries()).toHaveLength(0);
    expect(t.client.sendPrompt).not.toHaveBeenCalled();
  });

  it("/usage opens Usage tab with session tokens and quota block, even when quota is too old", async () => {
    const t = await setup(makeState({}, Date.now()));
    await t.run("/usage");
    const frame = t.instance.lastFrame() ?? "";
    expect(frame).toContain("Session tokens");
    expect(frame).toContain("Gemini Models");
    expect(t.systemEntries()).toHaveLength(0);

    const old = await setup(makeState({ snapshot: null, error: "too_old" }));
    await old.run("/usage");
    const oldFrame = old.instance.lastFrame() ?? "";
    expect(oldFrame).toContain("Session tokens");
    expect(oldFrame).toContain("agy 1.5.22");
    expect(old.systemEntries()).toHaveLength(0);
  });

  it("/usage shows the fresh snapshot after quota resolves post-mount without session changes", async () => {
    const t = await setup(makeState({ snapshot: null, loading: true }));
    await act(async () => {
      t.fake.set(makeState({}, Date.now()));
    });
    await t.run("/usage");
    const frame = t.instance.lastFrame() ?? "";
    expect(frame).toContain("5h: 2% used");
    expect(frame).not.toContain("Checking account quota");
    expect(t.systemEntries()).toHaveLength(0);
  });

  it("notifies the manager when a turn completes", async () => {
    const t = await setup(makeState({}, Date.now()));
    await act(async () => {
      t.store.beginTurn("s-1", "hi");
    });
    await act(async () => {
      t.store.completeTurn("s-1", "end_turn");
    });
    expect(t.fake.manager.notifyTurnCompleted).toHaveBeenCalledTimes(1);
  });

  it("passes the launch-time auto-compact override into StatusLine, /usage, and /context", async () => {
    const store = new SessionStore();
    store.upsertSession({
      ...makeSession(),
      contextUsage: { used: 300_000, size: 1_048_576 },
    });
    store.setActiveSession("s-1");
    const client = makeClient();
    const fake = makeFakeManager(makeState({}, Date.now()));
    const localConfigStore: LocalConfigStore = {
      get: () => ({ quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" }),
      setQuotaEnabled: () => ({ quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" }),
      setDefaultEffort: () => ({ quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" }),
      setStickyHeader: () => ({ quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" }),
      setAutoCompactOverride: () => ({ quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" }),
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/w",
          quotaManager: fake.manager as unknown as QuotaManager,
          localConfigStore,
          launchAutoCompact: parseAutoCompactOverride("600K"),
        }),
        { columns: 120, rows: 35 },
      );
    });
    expect(instance.lastFrame()).toContain("Ctx: 50%");

    const run = async (cmd: string): Promise<void> => {
      await act(async () => {
        instance.stdin.write(cmd);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 120));
      });
    };

    await run("/usage");
    expect(instance.lastFrame() ?? "").toContain("50% of auto-compact (600K)");
    expect(
      (store.getActiveSession()?.entries ?? []).filter((e) => e.role === "system"),
    ).toHaveLength(0);

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((r) => setTimeout(r, 40));
    });

    await run("/context");
    expect(instance.lastFrame() ?? "").toContain("Context Usage —");
    expect(instance.lastFrame() ?? "").toContain("50% of auto-compact (600K)");
    expect(
      (store.getActiveSession()?.entries ?? []).filter((e) => e.role === "system"),
    ).toHaveLength(0);
  });
});

describe("StatusLine remote segment", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("shows ⇄ remote only while active and never overflows narrow rows", async () => {
    const make = (remoteActive: boolean) =>
      render(
        React.createElement(StatusLine, { contextUsage: null, launchAutoCompact: null, remoteActive }),
      );
    let on!: ReturnType<typeof render>;
    await act(async () => {
      on = make(true);
    });
    expect(on.lastFrame() ?? "").toContain("⇄ remote");
    cleanup();
    let off!: ReturnType<typeof render>;
    await act(async () => {
      off = make(false);
    });
    expect(off.lastFrame() ?? "").not.toContain("⇄ remote");
  });
});
