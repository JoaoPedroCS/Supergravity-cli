import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { VALID_EFFORT_LEVELS, type EffortLevel } from "../../src/domain/models.js";
import { writeFileAtomic } from "../../src/store/atomic-file.js";
import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  computeAutoCompactPercent,
  parseAutoCompactOverride,
  resolveAutoCompactWindow,
} from "../../src/store/auto-compact.js";
import {
  createInMemoryConfigStore,
  createLocalConfigStore,
  DEFAULT_ORCHESTRATOR_CONFIG,
  loadLocalConfig,
  normalizeOrchestratorConfig,
  resolveConfigPath,
  saveLocalConfig,
} from "../../src/store/local-config.js";
import {
  createLocalSessionMetaStore,
  loadSessionMeta,
  resolveSessionsMetaPath,
  saveSessionMeta,
} from "../../src/store/local-session-meta.js";
import {
  createLocalHistoryStore,
  loadPromptHistory,
  MAX_HISTORY_ENTRIES,
  MAX_TOTAL_HISTORY_ENTRIES,
  mergePromptHistory,
  savePromptHistory,
} from "../../src/store/local-history.js";
import {
  createInMemoryOpenSessionsStore,
  createLocalOpenSessionsStore,
  loadOpenSessions,
  saveOpenSessions,
} from "../../src/store/local-open-sessions.js";
import {
  migrateLegacyStateDir,
  resolveLegacyStateDir,
  resolveStateDir,
  resolveStatsPath,
} from "../../src/store/state-dir.js";

// ---- atomic-file ----
describe("writeFileAtomic", () => {
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

  it("creates a 0600 file in a fresh 0700 dir", () => {
    const file = path.join(root, "state", "a.json");
    writeFileAtomic(file, "hello");
    expect(fs.readFileSync(file, "utf8")).toBe("hello");
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  it("overwrites an existing file", () => {
    const file = path.join(root, "a.json");
    writeFileAtomic(file, "one");
    writeFileAtomic(file, "two");
    expect(fs.readFileSync(file, "utf8")).toBe("two");
    expect(fs.readdirSync(root)).toEqual(["a.json"]);
  });

  it("leaves no tmp file when rename fails", () => {
    const target = path.join(root, "dir-target");
    fs.mkdirSync(target);
    expect(() => writeFileAtomic(target, "x")).toThrow();
    expect(fs.readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("recreates a cached directory if removed externally before a subsequent write", () => {
    const dir = path.join(root, "cached-dir");
    const file = path.join(dir, "state.json");
    writeFileAtomic(file, "v1");
    fs.rmSync(dir, { recursive: true, force: true });
    writeFileAtomic(file, "v2");
    expect(fs.readFileSync(file, "utf8")).toBe("v2");
  });
});

// ---- state-dir ----
describe("state-dir", () => {
  const roots: string[] = [];
  const mk = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-state-"));
    roots.push(d);
    return d;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  it("resolves under absolute XDG_STATE_HOME", () => {
    expect(resolveStateDir({ XDG_STATE_HOME: "/x/state" })).toBe(
      path.join("/x/state", "supergravity"),
    );
    expect(resolveLegacyStateDir({ XDG_STATE_HOME: "/x/state" })).toBe(
      path.join("/x/state", "anti-friction"),
    );
    expect(resolveStatsPath({ XDG_STATE_HOME: "/x/state" })).toBe(
      path.join("/x/state", "supergravity", "stats.jsonl"),
    );
  });

  it("falls back to ~/.local/state when unset, blank or relative", () => {
    const expected = path.join("/home/a", ".local", "state", "supergravity");
    expect(resolveStateDir({}, "/home/a", "linux")).toBe(expected);
    expect(resolveStateDir({ XDG_STATE_HOME: "  " }, "/home/a", "linux")).toBe(expected);
    expect(resolveStateDir({ XDG_STATE_HOME: "rel" }, "/home/a", "linux")).toBe(expected);
    expect(resolveStateDir({ HOME: "/home/b" }, undefined, "linux")).toBe(
      path.join("/home/b", ".local", "state", "supergravity"),
    );
    expect(resolveStatsPath({}, "/home/a", "linux")).toBe(path.join(expected, "stats.jsonl"));
    expect(resolveStatsPath({ HOME: "/home/b" }, undefined, "linux")).toBe(
      path.join("/home/b", ".local", "state", "supergravity", "stats.jsonl"),
    );
  });

  it("resolves Windows state dir via XDG_STATE_HOME, LOCALAPPDATA, or USERPROFILE fallback", () => {
    expect(
      resolveStateDir(
        { XDG_STATE_HOME: "D:\\xdg-state", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
        undefined,
        "win32",
      ),
    ).toBe("D:\\xdg-state\\supergravity");
    expect(
      resolveStateDir({ LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" }, undefined, "win32"),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\supergravity");
    expect(
      resolveStateDir({ USERPROFILE: "C:\\Users\\Alice" }, undefined, "win32"),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\supergravity");
    expect(
      resolveLegacyStateDir({ LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" }, undefined, "win32"),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\anti-friction");
  });

  it("migrates old-only directory", () => {
    const xdg = mk();
    const legacy = path.join(xdg, "anti-friction");
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, "sessions.json"), "{\"a\":1}");
    const res = migrateLegacyStateDir({ XDG_STATE_HOME: xdg });
    expect(res.status).toBe("migrated");
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readFileSync(path.join(xdg, "supergravity", "sessions.json"), "utf8")).toBe("{\"a\":1}");
  });

  it("leaves new-only directory untouched", () => {
    const xdg = mk();
    const dir = path.join(xdg, "supergravity");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "sessions.json"), "new");
    expect(migrateLegacyStateDir({ XDG_STATE_HOME: xdg }).status).toBe("already_new");
    expect(fs.readFileSync(path.join(dir, "sessions.json"), "utf8")).toBe("new");
  });

  it("reports conflict when both exist and touches neither", () => {
    const xdg = mk();
    for (const [n, c] of [["anti-friction", "old"], ["supergravity", "new"]]) {
      fs.mkdirSync(path.join(xdg, n));
      fs.writeFileSync(path.join(xdg, n, "sessions.json"), c);
    }
    const res = migrateLegacyStateDir({ XDG_STATE_HOME: xdg });
    expect(res).toMatchObject({
      status: "conflict",
      warning: expect.stringMatching(/anti-friction.*supergravity/i),
    });
    expect(fs.readFileSync(path.join(xdg, "supergravity", "sessions.json"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(xdg, "anti-friction", "sessions.json"), "utf8")).toBe("old");
  });

  it("creates nothing when neither exists", () => {
    const xdg = mk();
    expect(migrateLegacyStateDir({ XDG_STATE_HOME: xdg }).status).toBe("none");
    expect(fs.readdirSync(xdg)).toEqual([]);
  });
});

// ---- local-config ----
describe("local-config", () => {
  const roots: string[] = [];
  const mk = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-cfg-"));
    roots.push(d);
    return d;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  it("defaults to quotaEnabled true and stickyHeader true for missing/invalid content", () => {
    const dir = mk();
    const f = path.join(dir, "config.json");
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    for (const content of ["", "{nope", "[]", '{"quotaEnabled":"no","stickyHeader":"nope"}']) {
      fs.writeFileSync(f, content);
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    }
    fs.writeFileSync(f, '{"quotaEnabled":false,"stickyHeader":false}');
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false, stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
  });

  it("store persists across reloads", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    expect(store.get()).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    expect(store.setQuotaEnabled(false)).toEqual({ quotaEnabled: false, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: false, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    store.setQuotaEnabled(true);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
  });

  it("saves defaultModel and defaultMode, defaulting the mode to auto", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    expect(store.get().defaultMode).toBe("auto");
    expect(store.get().defaultModel).toBeUndefined();
    store.setDefaultModel("claude-opus-5-5");
    store.setDefaultMode("plan");
    expect(createLocalConfigStore(f).get()).toMatchObject({
      defaultModel: "claude-opus-5-5",
      defaultMode: "plan",
    });
    store.setDefaultMode("");
    expect(store.get().defaultMode).toBe("plan");
    store.setDefaultModel(undefined);
    expect("defaultModel" in createLocalConfigStore(f).get()).toBe(false);
  });

  it("loads valid defaultEffort values and ignores invalid strings/numbers", () => {
    const f = path.join(mk(), "config.json");
    for (const effort of VALID_EFFORT_LEVELS) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: true, defaultEffort: effort }));
      expect(loadLocalConfig(f)).toEqual({
        quotaEnabled: true,
        stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
        defaultEffort: effort,
      });
    }
    for (const invalid of ["turbo", "", "HIGH", 42, null, true, {}]) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: false, defaultEffort: invalid }));
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    }
  });

  it("setDefaultEffort preserves quotaEnabled, setQuotaEnabled preserves defaultEffort, and undefined removes defaultEffort", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);

    expect(store.setDefaultEffort("high" as EffortLevel)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "high",
    });

    expect(store.setQuotaEnabled(false)).toEqual({
      quotaEnabled: false,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "high",
    });

    // Simulate an external sibling update before calling setDefaultEffort.
    saveLocalConfig({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto", defaultEffort: "high" }, f);
    expect(store.setDefaultEffort(undefined)).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    const rawOnDisk = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(rawOnDisk).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    expect("defaultEffort" in rawOnDisk).toBe(false);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true, stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
  });

  it("persists stickyHeader and autoCompactOverride, ignores invalid overrides, and preserves all fields across read-merge-write", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);

    expect(store.get().stickyHeader).toBe(true);
    expect(store.get().autoCompactOverride).toBeUndefined();

    expect(store.setStickyHeader(false)).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
    });
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
    });

    expect(store.setAutoCompactOverride("600k")).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      autoCompactOverride: "600K",
    });
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      autoCompactOverride: "600K",
    });

    // Invalid overrides via JSON or setter are ignored without clobbering valid values.
    for (const bad of ["off", "0", "-50", "0%", "150%", "50.5%", "abc", ""]) {
      expect(store.setAutoCompactOverride(bad)).toEqual({
        quotaEnabled: true,
        stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
        autoCompactOverride: "600K",
      });
    }

    fs.writeFileSync(
      f,
      JSON.stringify({
        quotaEnabled: false,
        stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
        defaultEffort: "medium",
        autoCompactOverride: "off",
      }),
    );
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "medium",
    });

    fs.writeFileSync(
      f,
      JSON.stringify({
        quotaEnabled: false,
        stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
        defaultEffort: "medium",
        autoCompactOverride: "150%",
      }),
    );
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "medium",
    });

    // Simulate external sibling updates before each setter to verify read-merge-write preservation.
    saveLocalConfig(
      {
        quotaEnabled: false,
        stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
        defaultEffort: "high",
        autoCompactOverride: "80%",
      },
      f,
    );
    expect(store.setQuotaEnabled(true)).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "high",
      autoCompactOverride: "80%",
    });
    expect(store.setDefaultEffort("xhigh")).toEqual({
      quotaEnabled: true,
      stickyHeader: false, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "xhigh",
      autoCompactOverride: "80%",
    });
    expect(store.setStickyHeader(true)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "xhigh",
      autoCompactOverride: "80%",
    });
    expect(store.setAutoCompactOverride(undefined)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "xhigh",
    });
    const rawAfterClear = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(rawAfterClear).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "xhigh",
    });
    expect("autoCompactOverride" in rawAfterClear).toBe(false);
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: true, headerSize: "full", fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto",
      defaultEffort: "xhigh",
    });
  });

  it("loads invalid fileIcons/chatDetail as defaults and persists setters at 0600", () => {
    const f = path.join(mk(), "config.json");
    fs.writeFileSync(f, '{"fileIcons":"emoji","chatDetail":"loud"}');
    expect(loadLocalConfig(f)).toMatchObject({ fileIcons: "unicode", chatDetail: "detailed", defaultMode: "auto" });
    const store = createLocalConfigStore(f);
    store.setFileIcons("nerd");
    store.setChatDetail("minimal");
    if (process.platform !== "win32") {
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    expect(loadLocalConfig(f)).toMatchObject({ fileIcons: "nerd", chatDetail: "minimal" });

    store.setChatDetail("balanced");
    expect(loadLocalConfig(f)).toMatchObject({ chatDetail: "balanced" });

    // Backwards-compatible migration: legacy "focused" maps silently to "minimal".
    fs.writeFileSync(f, '{"chatDetail":"focused"}');
    expect(loadLocalConfig(f)).toMatchObject({ chatDetail: "minimal" });
  });

  it("defaults headerSize to full, ignores invalid values, and persists setHeaderSize at 0600", () => {
    const f = path.join(mk(), "config.json");
    expect(loadLocalConfig(f)).toMatchObject({ headerSize: "full" });

    fs.writeFileSync(f, '{"headerSize":"tiny"}');
    expect(loadLocalConfig(f)).toMatchObject({ headerSize: "full" });

    const store = createLocalConfigStore(f);
    expect(store.setHeaderSize("small")).toMatchObject({ headerSize: "small" });
    if (process.platform !== "win32") {
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    expect(loadLocalConfig(f)).toMatchObject({ headerSize: "small" });

    // Invalid value passed to setter is ignored without clobbering saved "small".
    expect(store.setHeaderSize("giant" as never)).toMatchObject({ headerSize: "small" });
    expect(loadLocalConfig(f)).toMatchObject({ headerSize: "small" });
  });

  test("Review Focus #3: local-config.update keeps previous in-memory state on disk write failure and skips no-op writes", () => {
    const dir = mk();
    const f = path.join(dir, "config.json");
    const store = createLocalConfigStore(f);
    expect(store.update({ quotaEnabled: false })).toMatchObject({ quotaEnabled: false });

    const renameSpy = vi.spyOn(fs, "renameSync");
    expect(store.update({ quotaEnabled: false })).toMatchObject({ quotaEnabled: false });
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    // Make config.json unwritable by replacing it with a directory.
    fs.rmSync(f);
    fs.mkdirSync(f);
    expect(() => store.update({ stickyHeader: false })).toThrow();
    expect(store.get()).toMatchObject({ quotaEnabled: false, stickyHeader: true });

    const mem = createInMemoryConfigStore({ defaultMode: "plan" });
    expect(mem.get().defaultMode).toBe("plan");
    expect(mem.update({ defaultEffort: "high" }).defaultEffort).toBe("high");
  });

  it("normalizes, clamps, persists orchestrator config and skips no-op writes", () => {
    expect(DEFAULT_ORCHESTRATOR_CONFIG).toEqual({
      enabled: false,
      planner: {},
      builder: {},
      maxParallel: 3,
      maxConsecutiveBuilderFailures: 2,
      builderIdleTtlSeconds: 300,
      maxBuilderTurnsBeforeRecycle: 12,
      plannerCacheKeepalive: {
        enabled: false,
        onlyWhileBuildersActive: true,
        intervalSeconds: 240,
        maxPings: 2,
        minContextTokens: 20_000,
      },
    });

    expect(
      normalizeOrchestratorConfig({
        enabled: true,
        planner: { model: "claude-opus", effort: "high" },
        builder: { model: "   ", effort: "turbo" },
        maxParallel: 0,
        maxConsecutiveBuilderFailures: -5,
        builderIdleTtlSeconds: 10,
        maxBuilderTurnsBeforeRecycle: 0.9,
        plannerCacheKeepalive: {
          enabled: true,
          onlyWhileBuildersActive: false,
          intervalSeconds: 5,
          maxPings: -2,
          minContextTokens: -100,
        },
      }),
    ).toEqual({
      enabled: true,
      planner: { model: "claude-opus", effort: "high" },
      builder: {},
      maxParallel: 1,
      maxConsecutiveBuilderFailures: 1,
      builderIdleTtlSeconds: 60,
      maxBuilderTurnsBeforeRecycle: 1,
      plannerCacheKeepalive: {
        enabled: true,
        onlyWhileBuildersActive: false,
        intervalSeconds: 30,
        maxPings: 0,
        minContextTokens: 0,
      },
    });

    const f = path.join(mk(), "config.json");
    // Existing config without orchestrator loads cleanly without an orchestrator key.
    fs.writeFileSync(f, JSON.stringify({ quotaEnabled: true }));
    expect(loadLocalConfig(f).orchestrator).toBeUndefined();

    // Invalid orchestrator value in JSON is ignored.
    fs.writeFileSync(f, JSON.stringify({ quotaEnabled: true, orchestrator: "nope" }));
    expect(loadLocalConfig(f).orchestrator).toBeUndefined();

    const store = createLocalConfigStore(f);
    const updated = store.setOrchestrator?.({
      enabled: true,
      maxParallel: 5,
      builder: { model: "gemini-flash", effort: "low" },
      plannerCacheKeepalive: { enabled: true },
    });
    expect(updated?.orchestrator).toEqual({
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      maxParallel: 5,
      builder: { model: "gemini-flash", effort: "low" },
      plannerCacheKeepalive: {
        ...DEFAULT_ORCHESTRATOR_CONFIG.plannerCacheKeepalive,
        enabled: true,
      },
    });
    expect(createLocalConfigStore(f).get().orchestrator).toEqual(updated?.orchestrator);

    // Identical nested update skips disk write.
    const renameSpy = vi.spyOn(fs, "renameSync");
    store.setOrchestrator?.({
      enabled: true,
      maxParallel: 5,
      builder: { model: "gemini-flash", effort: "low" },
      plannerCacheKeepalive: { enabled: true },
    });
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    // Partial update merges without clobbering sibling orchestrator fields.
    store.setOrchestrator?.({ planner: { effort: "xhigh" } });
    expect(createLocalConfigStore(f).get().orchestrator).toMatchObject({
      enabled: true,
      maxParallel: 5,
      planner: { effort: "xhigh" },
      builder: { model: "gemini-flash", effort: "low" },
    });
  });
});

// ---- local-session-meta ----
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-meta-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("local-session-meta", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("loadSessionMeta", () => {
    it("strips terminal controls from titles saved by older versions", () => {
      const file = path.join(makeTempDir("sg-meta-"), "sessions.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ s1: { title: "Old\u001b]0;pwn\u0007 title" }, s2: { title: "\u001b[31m" } }),
      );
      expect(loadSessionMeta(file)).toEqual({ s1: { title: "Old title" } });
    });

    it("returns {} when file is missing, empty, or malformed JSON", () => {
      const dir = makeTempDir();
      expect(loadSessionMeta(path.join(dir, "missing.json"))).toEqual({});

      const emptyFile = path.join(dir, "empty.json");
      fs.writeFileSync(emptyFile, "   \n", "utf8");
      expect(loadSessionMeta(emptyFile)).toEqual({});

      const corruptFile = path.join(dir, "corrupt.json");
      fs.writeFileSync(corruptFile, "{not valid json", "utf8");
      expect(loadSessionMeta(corruptFile)).toEqual({});

      const arrayFile = path.join(dir, "array.json");
      fs.writeFileSync(arrayFile, '["bad"]', "utf8");
      expect(loadSessionMeta(arrayFile)).toEqual({});
    });

    it("filters invalid entries and non-string fields while keeping valid title and color", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "sessions.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          "s-valid": { title: "Auth work", color: "cyan" },
          "s-title-only": { title: "Bugfix", color: 123 },
          "s-empty": { title: "   " },
          "s-bad-entry": "not-an-object",
          "s-array": ["nope"],
        }),
        "utf8",
      );

      expect(loadSessionMeta(file)).toEqual({
        "s-valid": { title: "Auth work", color: "cyan" },
        "s-title-only": { title: "Bugfix" },
      });
    });
  });

  describe("createLocalSessionMetaStore", () => {
    it("persists title and color overrides across reloads without clobbering sibling fields", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "supergravity", "sessions.json");

      const store1 = createLocalSessionMetaStore(file);
      expect(store1.getAll()).toEqual({});

      store1.setSessionColorOverride("s-1", "magenta");
      store1.setSessionTitleOverride("s-1", "API redesign");
      expect(store1.getSessionMeta("s-1")).toEqual({
        color: "magenta",
        title: "API redesign",
      });

      const store2 = createLocalSessionMetaStore(file);
      expect(store2.getSessionMeta("s-1")).toEqual({
        color: "magenta",
        title: "API redesign",
      });

      // Clearing color preserves title override and persists removal.
      store2.setSessionColorOverride("s-1", undefined);
      expect(store2.getSessionMeta("s-1")).toEqual({
        title: "API redesign",
      });

      const store3 = createLocalSessionMetaStore(file);
      expect(store3.getSessionMeta("s-1")).toEqual({
        title: "API redesign",
      });

      // Clearing color on a color-only entry removes the entry completely.
      store3.setSessionColorOverride("s-color-only", "green");
      expect(store3.getSessionMeta("s-color-only")).toEqual({ color: "green" });
      store3.setSessionColorOverride("s-color-only", undefined);
      expect(store3.getSessionMeta("s-color-only")).toBeUndefined();
    });

    it("round-trips session settings and drops non-string values", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "supergravity", "sessions.json");
      const store1 = createLocalSessionMetaStore(file);
      store1.setSessionSettings("s1", { modelId: "m", thoughtLevel: "low", modeId: "plan" });
      store1.setSessionSettings("s1", { thoughtLevel: "" });
      expect(createLocalSessionMetaStore(file).getSessionMeta("s1")).toEqual({
        modelId: "m",
        thoughtLevel: "low",
        modeId: "plan",
      });

      fs.writeFileSync(
        file,
        JSON.stringify({ s2: { title: "t", modelId: 5, thoughtLevel: "", modeId: ["x"] } }),
      );
      expect(loadSessionMeta(file)).toEqual({ s2: { title: "t" } });
    });

    it("persists and sanitizes session role and parentSessionId and skips no-op writes", () => {
      const dir = makeTempDir();
      const file = path.join(dir, "supergravity", "sessions.json");
      const store = createLocalSessionMetaStore(file);

      store.setSessionMeta("b-1", { role: "builder", parentSessionId: "p-1" });
      expect(createLocalSessionMetaStore(file).getSessionMeta("b-1")).toEqual({
        role: "builder",
        parentSessionId: "p-1",
      });

      const renameSpy = vi.spyOn(fs, "renameSync");
      store.setSessionMeta("b-1", { role: "builder", parentSessionId: "p-1" });
      expect(renameSpy).not.toHaveBeenCalled();
      renameSpy.mockRestore();

      store.setSessionMeta("b-1", { role: undefined, parentSessionId: undefined });
      expect(createLocalSessionMetaStore(file).getSessionMeta("b-1")).toBeUndefined();

      fs.writeFileSync(
        file,
        JSON.stringify({
          "s-ok": { role: "planner", parentSessionId: "root-1" },
          "s-bad": { role: "worker", parentSessionId: "   " },
        }),
      );
      expect(loadSessionMeta(file)).toEqual({
        "s-ok": { role: "planner", parentSessionId: "root-1" },
      });
    });
  });
});

describe("local-session-meta concurrent instances (#12)", () => {
  it("keeps edits from another instance when writing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-"));
    try {
      const file = path.join(dir, "sessions.json");
      const storeA = createLocalSessionMetaStore(file);
      const storeB = createLocalSessionMetaStore(file);
      storeA.setSessionTitleOverride("s-1", "Alpha");
      storeB.setSessionColorOverride("s-2", "green");
      expect(loadSessionMeta(file)).toEqual({
        "s-1": { title: "Alpha" },
        "s-2": { color: "green" },
      });
      storeB.setSessionColorOverride("s-2", undefined);
      expect(loadSessionMeta(file)).toEqual({ "s-1": { title: "Alpha" } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes currentMap from disk when a no-op patch sees concurrent updates from another instance", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-noop-"));
    try {
      const file = path.join(dir, "sessions.json");
      const storeA = createLocalSessionMetaStore(file);
      const storeB = createLocalSessionMetaStore(file);

      storeA.setSessionTitleOverride("s-1", "Alpha");
      storeB.setSessionColorOverride("s-2", "green");

      const renameSpy = vi.spyOn(fs, "renameSync");
      storeA.setSessionTitleOverride("s-1", "Alpha");
      expect(renameSpy).not.toHaveBeenCalled();
      expect(storeA.getSessionMeta("s-2")).toEqual({ color: "green" });
      expect(storeA.getAll()).toEqual({
        "s-1": { title: "Alpha" },
        "s-2": { color: "green" },
      });
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("guards session meta lookups against Object.prototype keys like toString and valueOf", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-proto-lookup-"));
    try {
      const file = path.join(dir, "sessions.json");
      const store = createLocalSessionMetaStore(file);
      for (const key of ["toString", "valueOf", "hasOwnProperty", "__proto__"]) {
        expect(store.getSessionMeta(key)).toBeUndefined();
      }
      store.setSessionMeta("toString", { title: "Safe" });
      expect(store.getSessionMeta("toString")).toEqual({ title: "Safe" });
      expect(store.getSessionMeta("valueOf")).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Review Focus #3: setSessionMeta batches full patch into 1 RMW rename while preserving another instance's entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-batch-"));
    try {
      const file = path.join(dir, "sessions.json");
      const storeA = createLocalSessionMetaStore(file);
      const storeB = createLocalSessionMetaStore(file);
      storeB.setSessionTitleOverride("other", "Sibling session");

      const renameSpy = vi.spyOn(fs, "renameSync");
      storeA.setSessionMeta("s1", {
        title: "Batched title",
        color: "cyan",
        modelId: "gemini-4-neon",
        modeId: "plan",
      });

      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(loadSessionMeta(file)).toEqual({
        other: { title: "Sibling session" },
        s1: {
          title: "Batched title",
          color: "cyan",
          modelId: "gemini-4-neon",
          modeId: "plan",
        },
      });

      // No-op clear/patch on file-backed store performs 0 writes and preserves getAll() reference.
      renameSpy.mockClear();
      const mapBefore = storeA.getAll();
      expect(storeA.setSessionColorOverride("other", undefined)).toBe(mapBefore);
      expect(storeA.setSessionMeta("s1", { title: "Batched title" })).toBe(mapBefore);
      expect(renameSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local-session-meta additionalDirectories", () => {
  it("persists additionalDirectories at 0600 and survives color reset and reload", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-dirs-"));
    const file = path.join(dir, "sessions.json");
    const store = createLocalSessionMetaStore(file);
    store.setSessionAdditionalDirectories("s1", ["/a", "/b"]);
    store.setSessionColorOverride("s1", "red");
    store.setSessionColorOverride("s1", undefined);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(loadSessionMeta(file).s1).toEqual({ additionalDirectories: ["/a", "/b"] });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ignores malformed additionalDirectories entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-dirs-"));
    const file = path.join(dir, "sessions.json");
    fs.writeFileSync(file, JSON.stringify({ s1: { title: "t", additionalDirectories: ["/a", 3, ""] }, s2: { additionalDirectories: "x" } }));
    expect(loadSessionMeta(file)).toEqual({ s1: { title: "t", additionalDirectories: ["/a"] } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---- auto-compact ----
describe("auto-compact", () => {
  describe("parseAutoCompactOverride", () => {
    it("parses bare positive integer token counts", () => {
      expect(parseAutoCompactOverride("300000")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300000",
      });
      expect(parseAutoCompactOverride("  250000  ")).toEqual({
        kind: "tokens",
        tokens: 250_000,
        normalized: "250000",
      });
    });

    it("parses K and M shorthand with optional decimals", () => {
      expect(parseAutoCompactOverride("300k")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300K",
      });
      expect(parseAutoCompactOverride("300K")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300K",
      });
      expect(parseAutoCompactOverride("0.5k")).toEqual({
        kind: "tokens",
        tokens: 500,
        normalized: "0.5K",
      });
      expect(parseAutoCompactOverride("0.5m")).toEqual({
        kind: "tokens",
        tokens: 500_000,
        normalized: "0.5M",
      });
      expect(parseAutoCompactOverride("1M")).toEqual({
        kind: "tokens",
        tokens: 1_000_000,
        normalized: "1M",
      });
    });

    it("parses integer percentages 1..100", () => {
      expect(parseAutoCompactOverride("80%")).toEqual({
        kind: "percent",
        percent: 80,
        normalized: "80%",
      });
      expect(parseAutoCompactOverride("1%")).toEqual({
        kind: "percent",
        percent: 1,
        normalized: "1%",
      });
      expect(parseAutoCompactOverride("100%")).toEqual({
        kind: "percent",
        percent: 100,
        normalized: "100%",
      });
    });

    it("rejects invalid, non-positive, fractional bare/percent, or non-string inputs", () => {
      const invalidValues: unknown[] = [
        "off",
        "0",
        "-50",
        "-100",
        "-10%",
        "0%",
        "101%",
        "150%",
        "50.5%",
        "12.5",
        "abc",
        "",
        "   ",
        null,
        undefined,
        400000,
        "0K",
        "0M",
        "0.0001K",
        "NaN",
        "Infinity",
        {},
      ];
      for (const raw of invalidValues) {
        expect(parseAutoCompactOverride(raw)).toBeNull();
      }
    });
  });

  describe("resolveAutoCompactWindow", () => {
    it("uses default 400K clamped to model window when override is absent or invalid", () => {
      expect(resolveAutoCompactWindow(1_048_576, null)).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(200_000, null)).toEqual({
        windowTokens: 200_000,
        label: "200K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("off"))).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(0, null)).toEqual({
        windowTokens: 0,
        label: "0K",
        isOverride: false,
      });
    });

    it("resolves percent and token overrides and clamps to model window", () => {
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("80%"))).toEqual({
        windowTokens: Math.round(1_048_576 * 0.8),
        label: "80%",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("600K"))).toEqual({
        windowTokens: 600_000,
        label: "600K",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(200_000, parseAutoCompactOverride("600K"))).toEqual({
        windowTokens: 200_000,
        label: "600K",
        isOverride: true,
      });
    });
  });

  describe("computeAutoCompactPercent", () => {
    it("computes percent of the auto-compact window", () => {
      expect(computeAutoCompactPercent(300_000, 600_000)).toBe(50);
      expect(computeAutoCompactPercent(40_000, 400_000)).toBe(10);
      expect(computeAutoCompactPercent(600_000, 400_000)).toBe(150);
    });

    it("returns 0 when the window is not positive", () => {
      expect(computeAutoCompactPercent(100, 0)).toBe(0);
      expect(computeAutoCompactPercent(100, -5)).toBe(0);
    });
  });
});

describe("sessions.json prototype-key guard", () => {
  it("never turns __proto__/constructor/prototype keys into session entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-proto-"));
    try {
      const file = path.join(dir, "sessions.json");
      fs.writeFileSync(
        file,
        '{"__proto__":{"title":"x"},"constructor":{"title":"y"},"prototype":{"title":"z"},"s-1":{"title":"ok"}}',
      );
      const meta = loadSessionMeta(file);
      expect(Object.keys(meta)).toEqual(["s-1"]);
      expect(({} as Record<string, unknown>).title).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local-open-sessions (open-sessions.json)", () => {
  it("persists atomically at 0600, isolates workspaces, preserves concurrent writes, deduplicates, and handles malformed JSON", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-open-"));
    try {
      const file = path.join(dir, "open-sessions.json");
      fs.writeFileSync(file, "{not-valid-json");
      expect(loadOpenSessions(file)).toEqual({});

      // Prototype-key guard
      fs.writeFileSync(
        file,
        '{"__proto__":[{"sessionId":"bad","cwd":"/x"}],"/ws/a":[{"sessionId":"s-1","cwd":"/ws/a","title":"One"}]}',
      );
      expect(Object.keys(loadOpenSessions(file))).toEqual(["/ws/a"]);

      const storeA = createLocalOpenSessionsStore(file);
      const storeB = createLocalOpenSessionsStore(file);

      storeA.upsert("/ws/a", {
        sessionId: "s-1",
        cwd: "/ws/a",
        title: "Alpha",
        modelId: "gemini-4-neon",
        thoughtLevel: "high",
        modeId: "plan",
      });
      if (process.platform !== "win32") {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }

      // Concurrent writer for workspace B preserves workspace A (read-merge-write)
      storeB.upsert("/ws/b", {
        sessionId: "s-b1",
        cwd: "/ws/b",
        firstPrompt: "Build beta",
      });

      const reloaded = createLocalOpenSessionsStore(file);
      expect(reloaded.getForWorkspace("/ws/a")).toEqual([
        {
          sessionId: "s-1",
          cwd: "/ws/a",
          title: "Alpha",
          modelId: "gemini-4-neon",
          thoughtLevel: "high",
          modeId: "plan",
        },
      ]);
      expect(reloaded.getForWorkspace("/ws/b")).toEqual([
        {
          sessionId: "s-b1",
          cwd: "/ws/b",
          firstPrompt: "Build beta",
        },
      ]);

      // Upsert deduplicates and moves most-recently-updated session to the front
      reloaded.upsert("/ws/a", { sessionId: "s-2", cwd: "/ws/a", title: "Two" });
      reloaded.upsert("/ws/a", { sessionId: "s-1", cwd: "/ws/a", title: "Alpha v2" });
      expect(reloaded.getForWorkspace("/ws/a").map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
      expect(reloaded.getForWorkspace("/ws/a")[0]?.title).toBe("Alpha v2");

      // Remove deletes only the targeted session
      reloaded.remove("/ws/a", "s-1");
      expect(reloaded.getForWorkspace("/ws/a").map((s) => s.sessionId)).toEqual(["s-2"]);
      expect(reloaded.getForWorkspace("/ws/b").map((s) => s.sessionId)).toEqual(["s-b1"]);

      // In-memory store mirrors behavior without touching disk
      const mem = createInMemoryOpenSessionsStore({
        "/ws/m": [{ sessionId: "m-1", cwd: "/ws/m", title: "Mem" }],
      });
      expect(mem.getForWorkspace("/ws/m")).toHaveLength(1);
      mem.remove("/ws/m", "m-1");
      expect(mem.getForWorkspace("/ws/m")).toEqual([]);
      saveOpenSessions({}, file);
      expect(loadOpenSessions(file)).toEqual({});

      // Prototype-property keys must return [] and never invoke Object.prototype methods
      for (const key of ["toString", "valueOf", "hasOwnProperty", "__proto__"]) {
        expect(reloaded.getForWorkspace(key)).toEqual([]);
        expect(mem.getForWorkspace(key)).toEqual([]);
        expect(() => reloaded.remove(key, "s-1")).not.toThrow();
      }
      expect(() =>
        reloaded.upsert("toString", { sessionId: "s-proto", cwd: "toString" }),
      ).not.toThrow();
      expect(reloaded.getForWorkspace("toString")).toEqual([
        { sessionId: "s-proto", cwd: "toString" },
      ]);
      expect(reloaded.getForWorkspace("valueOf")).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local-history (history.json)", () => {
  it("persists atomically at 0600, filters by cwd, deduplicates consecutive entries, caps at 500, and merges session prompts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-hist-"));
    try {
      const file = path.join(dir, "history.json");
      fs.writeFileSync(file, "{not-valid-json");
      expect(loadPromptHistory(file)).toEqual([]);

      let now = 1000;
      const store = createLocalHistoryStore(file, () => ++now);
      store.record("   ", "/ws/a");
      store.record("first prompt", "/ws/a");
      store.record("first prompt", "/ws/a"); // consecutive duplicate ignored
      store.record("other workspace", "/ws/b");
      store.record("second prompt", "/ws/a");

      if (process.platform !== "win32") {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }

      const reloaded = createLocalHistoryStore(file);
      expect(reloaded.list("/ws/a").map((e) => e.text)).toEqual([
        "first prompt",
        "second prompt",
      ]);
      expect(reloaded.list("/ws/b").map((e) => e.text)).toEqual(["other workspace"]);
      expect(reloaded.list().map((e) => e.text)).toEqual([
        "first prompt",
        "other workspace",
        "second prompt",
      ]);

      // Seam deduplication when merging persisted + current-session prompts
      expect(
        mergePromptHistory(reloaded.list("/ws/a"), [
          "second prompt",
          "third prompt",
          "third prompt",
        ]),
      ).toEqual(["first prompt", "second prompt", "third prompt"]);

      // Cap at MAX_HISTORY_ENTRIES (500) per workspace without evicting other workspaces
      for (let i = 0; i < MAX_HISTORY_ENTRIES + 25; i++) {
        reloaded.record(`entry-${i}`, "/ws/cap");
      }
      const capped = loadPromptHistory(file);
      const capEntries = capped.filter((e) => e.cwd === "/ws/cap");
      expect(capEntries).toHaveLength(MAX_HISTORY_ENTRIES);
      expect(capEntries[0]?.text).toBe("entry-25");
      expect(capEntries[capEntries.length - 1]?.text).toBe(`entry-${MAX_HISTORY_ENTRIES + 24}`);
      expect(capped.filter((e) => e.cwd === "/ws/a").map((e) => e.text)).toEqual([
        "first prompt",
        "second prompt",
      ]);
      expect(capped.filter((e) => e.cwd === "/ws/b").map((e) => e.text)).toEqual([
        "other workspace",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-reads and merges history.json on record() so concurrent stores do not clobber each other", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-hist-conc-"));
    try {
      const file = path.join(dir, "history.json");
      let now = 1000;
      const storeA = createLocalHistoryStore(file, () => ++now);
      const storeB = createLocalHistoryStore(file, () => ++now);

      storeA.record("from A", "/ws/a");
      storeB.record("from B", "/ws/b");

      expect(loadPromptHistory(file).map((e) => e.text)).toEqual(["from A", "from B"]);
      expect(storeB.list().map((e) => e.text)).toEqual(["from A", "from B"]);

      // Recording an entry matching the latest disk entry deduplicates and refreshes in-memory list
      storeA.record("from B", "/ws/b");
      expect(loadPromptHistory(file).map((e) => e.text)).toEqual(["from A", "from B"]);
      expect(storeA.list().map((e) => e.text)).toEqual(["from A", "from B"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps history at 500 entries per workspace without evicting quiet workspaces, while enforcing an overall ceiling", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-hist-per-ws-"));
    try {
      const file = path.join(dir, "history.json");
      let now = 1000;
      const store = createLocalHistoryStore(file, () => ++now);

      store.record("quiet-1", "/ws/quiet");
      store.record("quiet-2", "/ws/quiet");
      for (let i = 0; i < MAX_HISTORY_ENTRIES + 50; i++) {
        store.record(`busy-${i}`, "/ws/busy");
      }
      store.record("quiet-3", "/ws/quiet");

      const reloaded = loadPromptHistory(file);
      const quietEntries = reloaded.filter((e) => e.cwd === "/ws/quiet");
      const busyEntries = reloaded.filter((e) => e.cwd === "/ws/busy");

      expect(quietEntries.map((e) => e.text)).toEqual(["quiet-1", "quiet-2", "quiet-3"]);
      expect(busyEntries).toHaveLength(MAX_HISTORY_ENTRIES);
      expect(busyEntries[0]?.text).toBe("busy-50");
      expect(busyEntries[busyEntries.length - 1]?.text).toBe(`busy-${MAX_HISTORY_ENTRIES + 49}`);
      // Chronological order across workspaces is preserved
      expect(reloaded[0]).toMatchObject({ cwd: "/ws/quiet", text: "quiet-1" });
      expect(reloaded[1]).toMatchObject({ cwd: "/ws/quiet", text: "quiet-2" });
      expect(reloaded[2]).toMatchObject({ cwd: "/ws/busy", text: "busy-50" });
      expect(reloaded[reloaded.length - 1]).toMatchObject({ cwd: "/ws/quiet", text: "quiet-3" });

      // Overall ceiling prevents unbounded growth across many workspaces
      const totalCount = MAX_TOTAL_HISTORY_ENTRIES + 120;
      const manyWorkspaces = Array.from({ length: totalCount }, (_, i) => ({
        text: `prompt-${i}`,
        ts: i + 1,
        cwd: `/ws/tmp-${i}`,
      }));
      savePromptHistory(manyWorkspaces, file);
      const loaded = loadPromptHistory(file);
      expect(loaded).toHaveLength(MAX_TOTAL_HISTORY_ENTRIES);
      expect(loaded[0]?.text).toBe("prompt-120");
      expect(loaded[loaded.length - 1]?.text).toBe(`prompt-${totalCount - 1}`);

      // Raw oversized file on disk is also capped per-cwd on load
      const rawOversized = [
        { text: "keep-b", ts: 1, cwd: "/ws/b" },
        ...Array.from({ length: MAX_HISTORY_ENTRIES + 10 }, (_, i) => ({
          text: `a-${i}`,
          ts: i + 2,
          cwd: "/ws/a",
        })),
      ];
      fs.writeFileSync(file, JSON.stringify(rawOversized));
      const loadedRaw = loadPromptHistory(file);
      expect(loadedRaw.filter((e) => e.cwd === "/ws/b").map((e) => e.text)).toEqual(["keep-b"]);
      expect(loadedRaw.filter((e) => e.cwd === "/ws/a")).toHaveLength(MAX_HISTORY_ENTRIES);
      expect(loadedRaw.filter((e) => e.cwd === "/ws/a")[0]?.text).toBe("a-10");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
