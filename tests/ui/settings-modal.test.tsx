import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import React, { act } from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import {
  SettingsModal,
  type SettingsModalProps,
  type SettingsTab,
} from "../../src/ui/SettingsModal.js";
import type { QuotaBucket, QuotaViewState } from "../../src/acp/quota.js";
import type { LocalConfig } from "../../src/store/local-config.js";
import type { TurnStatRecord } from "../../src/store/local-stats.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1234",
    cwd: "/workspace/supergravity",
    title: "Refactor Settings",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    modeId: "accept-edits",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
    ],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    sessionUsage: {
      turns: 2,
      inputTokens: 2500,
      outputTokens: 500,
      cachedReadTokens: 1200,
      cachedWriteTokens: 100,
      thoughtTokens: 150,
      totalTokens: 3150,
    },
    contextUsage: { used: 300_000, size: 1_048_576 },
    ...overrides,
  };
}

function makeQuotaBucket(
  window: "5h" | "weekly",
  usedPercent: number,
  resetTime: string | null,
): QuotaBucket {
  return {
    id: `bucket-${window}`,
    window,
    remainingFraction: 1 - usedPercent / 100,
    usedFraction: usedPercent / 100,
    usedPercent,
    resetTime,
  };
}

function makeQuotaState(over: Partial<QuotaViewState> = {}): QuotaViewState {
  const now = Date.now();
  return {
    enabled: true,
    loading: false,
    error: null,
    snapshot: {
      fetchedAt: now - 2 * 60_000,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            makeQuotaBucket("5h", 12, new Date(now + 2 * 60 * 60_000).toISOString()),
            makeQuotaBucket("weekly", 4, new Date(now + 3 * 24 * 60 * 60_000).toISOString()),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            makeQuotaBucket("5h", 35, null),
            makeQuotaBucket("weekly", 8, new Date(now + 5 * 24 * 60 * 60_000).toISOString()),
          ],
        },
      ],
    },
    ...over,
  };
}

function makeStatsTurns(): TurnStatRecord[] {
  const now = Date.now();
  const dayMs = 86_400_000;
  return [
    {
      ts: now - 20 * dayMs,
      sessionId: "s-old",
      modelId: "claude-opus-5-5",
      effort: "high",
      inputTokens: 4000,
      outputTokens: 1000,
      cachedReadTokens: 1500,
      cachedWriteTokens: 0,
      thoughtTokens: 500,
      totalTokens: 5500,
    },
    {
      ts: now - 2 * dayMs,
      sessionId: "s-1",
      modelId: "gemini-2.5-pro",
      effort: "medium",
      inputTokens: 1200,
      outputTokens: 400,
      cachedReadTokens: 600,
      cachedWriteTokens: 100,
      thoughtTokens: 200,
      totalTokens: 1800,
    },
    {
      ts: now - 1 * dayMs,
      sessionId: "s-1",
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 2000,
      outputTokens: 800,
      cachedReadTokens: 900,
      cachedWriteTokens: 0,
      thoughtTokens: 300,
      totalTokens: 3100,
    },
    {
      ts: now,
      sessionId: "s-2",
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 1000,
      outputTokens: 500,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
      thoughtTokens: 100,
      totalTokens: 1600,
    },
  ];
}

function makeProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
  const defaultConfig: LocalConfig = {
    quotaEnabled: true,
    stickyHeader: true,
  };
  return {
    initialTab: "status",
    session: makeSession(),
    workspaceRoot: "/workspace/supergravity",
    appVersion: "0.1.0",
    agyVersion: "1.5.25",
    localConfig: defaultConfig,
    launchAutoCompact: null,
    quotaState: makeQuotaState(),
    statsTurns: makeStatsTurns(),
    columns: 100,
    onToggleQuota: vi.fn(),
    onRefreshQuota: vi.fn(),
    onChangeDefaultEffort: vi.fn(),
    onChangeStickyHeader: vi.fn(),
    onChangeAutoCompactOverride: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

const flushEsc = () => new Promise((resolve) => setTimeout(resolve, 35));

describe("<SettingsModal /> plan and login", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("shows the plan tier, agent version and available login methods on the Status tab", async () => {
    const props = makeProps({
      initialTab: "status",
      accountTier: { name: "Google AI Pro", id: "g1-pro-tier" },
      agentInfo: {
        version: "1.5.26",
        authMethods: [
          { id: "oauth-personal", name: "Log in with Google" },
          { id: "gemini-api-key", name: "Use Gemini API key" },
        ],
        canLogout: true,
        sessionCapabilities: { fork: true, resume: true, additionalDirectories: true },
      },
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Plan: Google AI Pro");
    expect(frame).toContain("agy: 1.5.26");
    expect(frame).toContain("Login: available methods: Log in with Google, Use Gemini API key");
  });

  it("shows the Remote row, refreshes once on open, and drops it first on short budgets", async () => {
    const refreshIfStale = vi.fn(async () => {});
    const remoteControl = { refreshIfStale } as never;
    const remoteStatus = { state: "active" as const, instanceName: "laptop", checkedAt: 1_800_000_000_000 };
    const props = makeProps({ initialTab: "status", remoteControl, remoteStatus });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Remote: active (instance laptop)");
    expect(refreshIfStale).toHaveBeenCalledWith(30_000);
    await act(async () => {
      cleanup();
    });
    let short!: ReturnType<typeof render>;
    await act(async () => {
      short = render(
        React.createElement(SettingsModal, { ...props, maxHeightRows: 12, remoteStatus }),
      );
    });
    const shortFrame = short.lastFrame() ?? "";
    expect(shortFrame).toContain("Mode:");
    expect(shortFrame).not.toContain("Remote:");
  });

  it("shows Plan in the Usage tab header when known", async () => {
    const props = makeProps({ initialTab: "usage", accountTier: { name: "Google AI Pro" } });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    expect(instance.lastFrame() ?? "").toContain("Plan: Google AI Pro");
  });
});

describe("<SettingsModal />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders tab bar and switches across all 4 tabs with ←/→ and closes on Esc", async () => {
    const props = makeProps({ initialTab: "status" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Status");
    expect(initialFrame).toContain("Config");
    expect(initialFrame).toContain("Usage");
    expect(initialFrame).toContain("Stats");
    expect(initialFrame).toContain("sess-1234");

    // Status -> Config
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");

    // Config -> Usage
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");

    // Usage -> Stats
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Favorite");

    // Stats -> Usage -> Config -> Status with Left arrow
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("sess-1234");

    // Esc closes modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("displays app version, session title & ID, cwd, agy status/version, model & effort, and mode on Status tab", async () => {
    const props = makeProps({
      initialTab: "status",
      overrideTitle: "Local Override Title",
      appVersion: "0.1.0",
      agyVersion: "1.5.25",
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("0.1.0");
    expect(frame).toContain("Local Override Title");
    expect(frame).toContain("sess-1234");
    expect(frame).toContain("/workspace/supergravity");
    expect(frame).toContain("1.5.25");
    expect(frame).toContain("Idle");
    expect(frame).toContain("Gemini 2.5 Pro");
    expect(frame).toContain("High");
    expect(frame).toContain("Accept Edits");
  });

  it("lists extra folders on the Status tab", async () => {
    const props = makeProps({
      initialTab: "status",
      session: makeSession({ additionalDirectories: ["/data/one", "/data/two"] }),
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Extra folders: /data/one, /data/two");
  });

  it("lists all 4 settings on Config tab, supports search filtering, and Esc clears search before closing", async () => {
    const props = makeProps({
      initialTab: "config",
      localConfig: { quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const allFrame = instance.lastFrame() ?? "";
    expect(allFrame).toContain("Quota polling");
    expect(allFrame).toContain("Default effort");
    expect(allFrame).toContain("Session header");
    expect(allFrame).toContain("Auto-compact threshold");
    expect(allFrame).toContain("Applies on next launch");

    // Once the launch-time value equals the saved one, the note disappears.
    await act(async () => {
      instance.rerender(
        React.createElement(SettingsModal, {
          ...props,
          launchAutoCompact: parseAutoCompactOverride("600K"),
        }),
      );
    });
    expect(instance.lastFrame() ?? "").not.toContain("Applies on next launch");

    // Typing narrows list
    await act(async () => {
      instance.stdin.write("header");
    });
    const filteredFrame = instance.lastFrame() ?? "";
    expect(filteredFrame).toContain("Session header");
    expect(filteredFrame).not.toContain("Quota polling");
    expect(filteredFrame).not.toContain("Default effort");
    expect(filteredFrame).not.toContain("Auto-compact threshold");

    // First Esc clears non-empty search without closing modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).not.toHaveBeenCalled();
    const clearedFrame = instance.lastFrame() ?? "";
    expect(clearedFrame).toContain("Quota polling");
    expect(clearedFrame).toContain("Session header");

    // '/' focuses search and typing filters too; Backspace trims search
    await act(async () => {
      instance.stdin.write("/compact");
    });
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold");
    expect(instance.lastFrame() ?? "").not.toContain("Quota polling");

    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // Second Esc with empty search closes modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("toggles Quota polling, cycles Default effort, and toggles Session header on Config tab", async () => {
    const props = makeProps({
      initialTab: "config",
      localConfig: {
        quotaEnabled: true,
        stickyHeader: true,
        defaultEffort: "low",
      },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    expect(instance.lastFrame() ?? "").toContain("pinned");

    // 1. Toggle Quota polling (index 0)
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onToggleQuota).toHaveBeenCalledWith(false);

    // 2. Move down to Default effort (index 1) and press Enter -> cycles low -> medium
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onChangeDefaultEffort).toHaveBeenCalledWith("medium");

    // 3. Move down to Session header (index 2) and toggle -> stickyHeader false
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write(" ");
    });
    expect(props.onChangeStickyHeader).toHaveBeenCalledWith(false);

    // Rerender with stickyHeader: false shows "scroll with chat"
    await act(async () => {
      instance.rerender(
        React.createElement(SettingsModal, {
          ...props,
          localConfig: { quotaEnabled: false, stickyHeader: false },
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("scroll with chat");
  });

  it("edits Auto-compact threshold inline, validates input, rejects invalid values, and clears on empty or 'default'", async () => {
    const onChangeAutoCompactOverride = vi.fn();
    const onClose = vi.fn();
    const props = makeProps({
      initialTab: "config",
      localConfig: { quotaEnabled: true, stickyHeader: true },
      onChangeAutoCompactOverride,
      onClose,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    // Move down 3 times to Auto-compact threshold
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    // Open inline editor
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Applies on next launch");

    // Invalid value "off" shows inline validation error and does NOT call callback
    await act(async () => {
      instance.stdin.write("off");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onChangeAutoCompactOverride).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toMatch(/invalid/i);

    // Clear "off" with 3 backspaces, try "150%" -> still invalid
    await act(async () => {
      instance.stdin.write("\x7f\x7f\x7f");
    });
    await act(async () => {
      instance.stdin.write("150%");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onChangeAutoCompactOverride).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toMatch(/invalid/i);

    // Backspace "150%" (4 chars), enter valid "600K" -> saves "600K" and closes editor
    await act(async () => {
      instance.stdin.write("\x7f\x7f\x7f\x7f");
    });
    await act(async () => {
      instance.stdin.write("600K");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onChangeAutoCompactOverride).toHaveBeenCalledWith("600K");

    // Rerender with empty override, open editor and submit "" -> undefined
    onChangeAutoCompactOverride.mockClear();
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onChangeAutoCompactOverride).toHaveBeenCalledWith(undefined);

    // Open editor again and type "default" -> undefined
    onChangeAutoCompactOverride.mockClear();
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("default");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onChangeAutoCompactOverride).toHaveBeenCalledWith(undefined);

    // Open editor and press Esc -> cancels editor without closing modal
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("500K");
    });
    // Left/Right arrows do NOT switch tabs while editing Auto-compact threshold
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold:");
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onChangeAutoCompactOverride).toHaveBeenCalledTimes(1); // still from "default" above
  });

  it("renders Usage tab with Gemini & Claude/GPT % used, session tokens, auto-compact %, and refreshes on r", async () => {
    const props = makeProps({
      initialTab: "usage",
      localConfig: {
        quotaEnabled: true,
        stickyHeader: true,
        autoCompactOverride: "600K",
      },
      launchAutoCompact: parseAutoCompactOverride("600K"),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Gemini Models");
    expect(frame).toMatch(/█+░+\s+12% used/);
    expect(frame).toMatch(/█+░+\s+35% used · not started/);
    expect(frame).toContain("12% used");
    expect(frame).toContain("4% used");
    expect(frame).toContain("Claude and GPT models");
    expect(frame).toContain("35% used");
    expect(frame).toContain("not started");
    expect(frame).toContain("2.5k in");
    expect(frame).toContain("500 out");
    expect(frame).toContain("50% of auto-compact (600K)");

    await act(async () => {
      instance.stdin.write("r");
    });
    expect(props.onRefreshQuota).toHaveBeenCalledTimes(1);
  });

  it("renders Stats tab with heatmap, favorite model, totals, streaks, breakdown, per-model tokens/day, and cycles ranges on t", async () => {
    const props = makeProps({ initialTab: "stats" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const allFrame = instance.lastFrame() ?? "";
    expect(allFrame).toContain("All time");
    expect(allFrame).toMatch(/[·░▒▓█]/);
    expect(allFrame).toContain("gemini-2.5-pro");
    expect(allFrame).toContain("claude-opus-5-5");
    expect(allFrame).toContain("12k"); // total tokens: 5500 + 1800 + 3100 + 1600 = 12,000
    expect(allFrame).toContain("Sessions: 3");
    expect(allFrame).toContain("Active days: 4");
    expect(allFrame).toContain("3d"); // streak 3d
    expect(allFrame).toContain("8.2k in");
    expect(allFrame).toContain("2.7k out");
    expect(allFrame).toContain("3.5k cached");
    expect(allFrame).toContain("1.1k thought");
    expect(allFrame).toMatch(/\/day|\/d/);

    // Press 't' -> 7d (excludes 20-day-old claude turn)
    await act(async () => {
      instance.stdin.write("t");
    });
    const frame7d = instance.lastFrame() ?? "";
    expect(frame7d).toContain("7d");
    expect(frame7d).toContain("6.5k");
    expect(frame7d).not.toContain("claude-opus-5-5");

    // Press 't' -> 30d (includes 20-day-old claude turn again)
    await act(async () => {
      instance.stdin.write("t");
    });
    const frame30d = instance.lastFrame() ?? "";
    expect(frame30d).toContain("30d");
    expect(frame30d).toContain("claude-opus-5-5");

    // Press 't' -> All time
    await act(async () => {
      instance.stdin.write("t");
    });
    expect(instance.lastFrame() ?? "").toContain("All time");
  });

  it("handles empty statsTurns cleanly on Stats tab", async () => {
    const props = makeProps({ initialTab: "stats", statsTurns: [] });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("No turns recorded yet");
  });

  it("fits cleanly within tight maxHeightRows (16, 10, 6, 4, 2, 1) across all 4 tabs", async () => {
    const tabs: SettingsTab[] = ["status", "config", "usage", "stats"];
    for (const tab of tabs) {
      for (const budget of [16, 10, 6, 4, 2, 1]) {
        const props = makeProps({
          initialTab: tab,
          maxHeightRows: budget,
          columns: 80,
        });
        let inst!: ReturnType<typeof render>;
        await act(async () => {
          inst = render(React.createElement(SettingsModal, props), { columns: 80 });
        });
        const frame = inst.lastFrame() ?? "";
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(budget);
        await act(async () => {
          inst.unmount();
        });
      }
    }
  });

  it("keeps Stats tab within 12 rows on <66-col terminals (columns=50, maxHeightRows=12) while cycling ranges with t", async () => {
    const props = makeProps({
      initialTab: "stats",
      maxHeightRows: 12,
      columns: 50,
    });
    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 50,
      rows: 12,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      const text = stripVTControlCharacters(chunk.toString());
      if (text.trim().length > 0) {
        lastFrame = text;
      }
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let inst!: ReturnType<typeof inkRender>;
    await act(async () => {
      inst = inkRender(React.createElement(SettingsModal, props), {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    try {
      const checkRange = (expectedLabel: string) => {
        const lines = lastFrame.split("\n");
        expect(lastFrame).toContain(expectedLabel);
        expect(lastFrame).toContain("Activity (1y):");
        expect(lines.length).toBeLessThanOrEqual(12);
      };

      checkRange("All time");

      // t -> 7d (narrowest strip prefix mismatch before fix caused 13 lines at columns=50)
      await act(async () => {
        stdin.write("t");
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      checkRange("7d");

      // t -> 30d
      await act(async () => {
        stdin.write("t");
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      checkRange("30d");

      // t -> All time
      await act(async () => {
        stdin.write("t");
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      checkRange("All time");
    } finally {
      await act(async () => {
        inst.unmount();
        await inst.waitUntilExit().catch(() => {});
      });
    }
  });
});
