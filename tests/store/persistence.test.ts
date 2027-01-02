import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VALID_EFFORT_LEVELS } from "../../src/domain/models.js";
import { writeFileAtomic } from "../../src/store/atomic-file.js";
import {
  computeAutoCompactPercent,
  parseAutoCompactOverride,
  resolveAutoCompactWindow,
} from "../../src/store/auto-compact.js";
import {
  createInMemoryConfigStore,
  createLocalConfigStore,
  DEFAULT_ORCHESTRATOR_CONFIG,
  type LocalConfig,
  type LocalConfigStore,
  loadLocalConfig,
  normalizeOrchestratorConfig,
  resolveConfigPath,
  saveLocalConfig,
} from "../../src/store/local-config.js";
import {
  createLocalHistoryStore,
  historyReadKeys,
  loadPromptHistory,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  MAX_HISTORY_ENTRIES_PER_CWD,
  MAX_HISTORY_ENTRY_LENGTH,
  mergePromptHistory,
  resolveHistoryPath,
} from "../../src/store/local-history.js";
import {
  createInMemoryOpenSessionsStore,
  createLocalOpenSessionsStore,
  loadOpenSessions,
  resolveOpenSessionsPath,
  saveOpenSessions,
} from "../../src/store/local-open-sessions.js";
import {
  createLocalSessionMetaStore,
  loadSessionMeta,
  resolveSessionsMetaPath,
} from "../../src/store/local-session-meta.js";
import { createLocalStatsStore, loadLocalStats } from "../../src/store/local-stats.js";
import {
  migrateLegacyStateDir,
  resolveLegacyStateDir,
  resolveQuotaCachePath,
  resolveStateDir,
  resolveStatsPath,
} from "../../src/store/state-dir.js";
import { onStateWriteError } from "../../src/store/state-file.js";
import { type FileLockHandle, lockPathFor, tryAcquireFileLock } from "../../src/store/state-lock.js";
import { isPosix, withPlatform } from "../helpers/env.js";
import { absPath, sid, wsRoot } from "../helpers/ids.js";
import { longCommands, modelClock, modelRunOptions } from "../helpers/model-runs.js";

const roots: string[] = [];
const mk = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-persist-"));
  roots.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });
const mode = (p: string): number => fs.statSync(p).mode & 0o777;

const CONFIG_DEFAULTS: LocalConfig = {
  quotaEnabled: true,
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
};

describe("writeFileAtomic", () => {
  it("creates the file in a fresh nested dir and overwrites it in place", () => {
    const file = path.join(mk(), "state", "a.json");
    writeFileAtomic(file, "one");
    writeFileAtomic(file, "two");
    expect(fs.readFileSync(file, "utf8")).toBe("two");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["a.json"]);
  });

  it.each([
    {
      row: "rename onto a directory",
      setup: (file: string) => fs.mkdirSync(file),
      code: isPosix ? "EISDIR" : expect.stringMatching(/^E(PERM|ACCES|ISDIR)$/),
    },
    {
      row: "writeSync failure",
      setup: () => {
        vi.spyOn(fs, "writeSync").mockImplementation(() => {
          throw errno("ENOSPC");
        });
      },
      code: "ENOSPC",
    },
  ])("a failed write ($row) closes the fd, rethrows and leaves no temp file", ({ setup, code }) => {
    const dir = mk();
    const file = path.join(dir, "target");
    setup(file);
    const close = vi.spyOn(fs, "closeSync");
    expect(() => writeFileAtomic(file, "x")).toThrow(expect.objectContaining({ code }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("recreates a cached directory if removed externally before a subsequent write", () => {
    const dir = path.join(mk(), "cached-dir");
    const file = path.join(dir, "state.json");
    writeFileAtomic(file, "v1");
    fs.rmSync(dir, { recursive: true, force: true });
    writeFileAtomic(file, "v2");
    expect(fs.readFileSync(file, "utf8")).toBe("v2");
  });

  it.each([
    { platform: "win32", code: "EPERM", failures: 3, calls: 4, ok: true },
    { platform: "win32", code: "EBUSY", failures: 3, calls: 4, ok: true },
    { platform: "win32", code: "EBUSY", failures: Infinity, calls: 4, ok: false },
    { platform: "win32", code: "EACCES", failures: Infinity, calls: 1, ok: false },
    { platform: "linux", code: "EBUSY", failures: Infinity, calls: 1, ok: false },
  ] as const)(
    "$platform: rename failing $failures times with $code is tried $calls times",
    ({ platform, code, failures, calls, ok }) => {
      const file = path.join(mk(), "s", "f.json");
      const realRename = fs.renameSync;
      let n = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        n += 1;
        if (n <= failures) throw errno(code);
        realRename(from, to);
      });
      let thrown: unknown = null;
      try {
        withPlatform(platform, () => writeFileAtomic(file, "x"));
      } catch (error) {
        thrown = (error as NodeJS.ErrnoException).code;
      }
      expect(thrown).toBe(ok ? null : code);
      expect(n).toBe(calls);
      expect(fs.readdirSync(path.dirname(file))).toEqual(ok ? ["f.json"] : []);
    },
  );
});

describe("state-dir", () => {
  const resolvers = {
    state: resolveStateDir,
    legacy: resolveLegacyStateDir,
    stats: resolveStatsPath,
    quota: resolveQuotaCachePath,
  };
  const winLocal = "C:\\Users\\Alice\\AppData\\Local";

  it.each([
    {
      fn: "state",
      env: { XDG_STATE_HOME: "/x/state" },
      home: undefined,
      platform: "linux",
      expected: path.join("/x/state", "supergravity"),
    },
    {
      fn: "legacy",
      env: { XDG_STATE_HOME: "/x/state" },
      home: undefined,
      platform: "linux",
      expected: path.join("/x/state", "anti-friction"),
    },
    {
      fn: "stats",
      env: { XDG_STATE_HOME: "/x/state" },
      home: undefined,
      platform: "linux",
      expected: path.join("/x/state", "supergravity", "stats.jsonl"),
    },
    {
      fn: "quota",
      env: { XDG_STATE_HOME: "/x/state" },
      home: undefined,
      platform: "linux",
      expected: path.join("/x/state", "supergravity", "quota-cache.json"),
    },
    {
      fn: "state",
      env: {},
      home: "/home/a",
      platform: "linux",
      expected: path.join("/home/a", ".local", "state", "supergravity"),
    },
    {
      fn: "state",
      env: { XDG_STATE_HOME: "  " },
      home: "/home/a",
      platform: "linux",
      expected: path.join("/home/a", ".local", "state", "supergravity"),
    },
    {
      fn: "state",
      env: { XDG_STATE_HOME: "rel" },
      home: "/home/a",
      platform: "linux",
      expected: path.join("/home/a", ".local", "state", "supergravity"),
    },
    {
      fn: "state",
      env: { HOME: "/home/b" },
      home: undefined,
      platform: "linux",
      expected: path.join("/home/b", ".local", "state", "supergravity"),
    },
    {
      fn: "stats",
      env: {},
      home: "/home/a",
      platform: "linux",
      expected: path.join("/home/a", ".local", "state", "supergravity", "stats.jsonl"),
    },
    {
      fn: "stats",
      env: { HOME: "/home/b" },
      home: undefined,
      platform: "linux",
      expected: path.join("/home/b", ".local", "state", "supergravity", "stats.jsonl"),
    },
    {
      fn: "state",
      env: { XDG_STATE_HOME: "D:\\xdg-state", LOCALAPPDATA: winLocal },
      home: undefined,
      platform: "win32",
      expected: "D:\\xdg-state\\supergravity",
    },
    {
      fn: "state",
      env: { LOCALAPPDATA: winLocal },
      home: undefined,
      platform: "win32",
      expected: `${winLocal}\\supergravity`,
    },
    {
      fn: "state",
      env: { LOCALAPPDATA: "rel", USERPROFILE: "C:\\Users\\Alice" },
      home: undefined,
      platform: "win32",
      expected: `${winLocal}\\supergravity`,
    },
    {
      fn: "legacy",
      env: { LOCALAPPDATA: winLocal },
      home: undefined,
      platform: "win32",
      expected: `${winLocal}\\anti-friction`,
    },
    {
      fn: "quota",
      env: { LOCALAPPDATA: winLocal },
      home: undefined,
      platform: "win32",
      expected: `${winLocal}\\supergravity\\quota-cache.json`,
    },
  ] as const)("$platform $fn path for $env (home $home)", ({ fn, env, home, platform, expected }) => {
    expect(resolvers[fn](env, home, platform)).toBe(expected);
  });

  it.each([
    {
      has: ["anti-friction"],
      status: "migrated",
      warning: undefined,
      after: { "anti-friction": null, supergravity: "anti-friction" },
    },
    {
      has: ["supergravity"],
      status: "already_new",
      warning: undefined,
      after: { "anti-friction": null, supergravity: "supergravity" },
    },
    {
      has: ["anti-friction", "supergravity"],
      status: "conflict",
      warning: /anti-friction.*supergravity/i,
      after: { "anti-friction": "anti-friction", supergravity: "supergravity" },
    },
    { has: [], status: "none", warning: undefined, after: { "anti-friction": null, supergravity: null } },
  ])("legacy migration with $has present: $status", ({ has, status, warning, after }) => {
    const xdg = mk();
    for (const name of has) {
      fs.mkdirSync(path.join(xdg, name));
      fs.writeFileSync(path.join(xdg, name, "sessions.json"), name);
    }
    const res = migrateLegacyStateDir({ XDG_STATE_HOME: xdg });
    expect(res.status).toBe(status);
    expect(res.warning).toEqual(warning === undefined ? undefined : expect.stringMatching(warning));
    for (const [name, content] of Object.entries(after)) {
      const file = path.join(xdg, name, "sessions.json");
      expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null).toBe(content);
    }
    expect(fs.readdirSync(xdg).sort()).toEqual(
      Object.keys(after).filter((n) => after[n as keyof typeof after] !== null),
    );
  });
});

describe("local-config", () => {
  type Setter = Exclude<keyof LocalConfigStore, "get">;
  const fields: Array<{
    field: keyof LocalConfig;
    setter: Setter;
    def: unknown;
    valid: unknown;
    stored: unknown;
    invalid: unknown[];
  }> = [
    { field: "quotaEnabled", setter: "setQuotaEnabled", def: true, valid: false, stored: false, invalid: ["no", 0] },
    {
      field: "notifications",
      setter: "setNotifications",
      def: undefined,
      valid: false,
      stored: false,
      invalid: ["yes"],
    },
    {
      field: "setupCompleted",
      setter: "update",
      def: undefined,
      valid: true,
      stored: true,
      invalid: ["true", 1],
    },
    {
      field: "showHints",
      setter: "update",
      def: true,
      valid: false,
      stored: false,
      invalid: ["false", 0, null],
    },
    {
      field: "sharedCheckoutWarning",
      setter: "update",
      def: true,
      valid: false,
      stored: false,
      invalid: ["false", 0, null],
    },
    {
      field: "fileCheckpoints",
      setter: "setFileCheckpoints",
      def: false,
      valid: true,
      stored: true,
      invalid: ["true", 1, null],
    },
    { field: "stickyHeader", setter: "setStickyHeader", def: true, valid: false, stored: false, invalid: ["nope"] },
    {
      field: "headerSize",
      setter: "setHeaderSize",
      def: "full",
      valid: "small",
      stored: "small",
      invalid: ["tiny", "giant"],
    },
    {
      field: "chrome",
      setter: "setChrome",
      def: "standard",
      valid: "compact",
      stored: "compact",
      invalid: ["slim", 1],
    },
    {
      field: "theme",
      setter: "setTheme",
      def: "auto",
      valid: "light",
      stored: "light",
      invalid: ["solarized", 1],
    },
    {
      field: "colorblind",
      setter: "setColorblind",
      def: false,
      valid: true,
      stored: true,
      invalid: ["yes", 1],
    },
    { field: "fileIcons", setter: "setFileIcons", def: "unicode", valid: "nerd", stored: "nerd", invalid: ["emoji"] },
    {
      field: "chatDetail",
      setter: "setChatDetail",
      def: "detailed",
      valid: "minimal",
      stored: "minimal",
      invalid: ["loud"],
    },
    {
      field: "chatDetail",
      setter: "setChatDetail",
      def: "detailed",
      valid: "balanced",
      stored: "balanced",
      invalid: ["loud"],
    },
    {
      field: "chatDetail",
      setter: "setChatDetail",
      def: "detailed",
      valid: "focused",
      stored: "minimal",
      invalid: ["loud"],
    },
    {
      field: "defaultModel",
      setter: "setDefaultModel",
      def: undefined,
      valid: "claude-opus-5-5",
      stored: "claude-opus-5-5",
      invalid: ["", 42],
    },
    {
      field: "defaultMode",
      setter: "setDefaultMode",
      def: CONFIG_DEFAULTS.defaultMode,
      valid: "plan",
      stored: "plan",
      invalid: ["", 7],
    },
    ...VALID_EFFORT_LEVELS.map((effort) => ({
      field: "defaultEffort" as const,
      setter: "setDefaultEffort" as const,
      def: undefined,
      valid: effort,
      stored: effort,
      invalid: ["turbo", "", "HIGH", 42, null, true, {}],
    })),
    {
      field: "defaultRole",
      setter: "update",
      def: undefined,
      valid: "planner",
      stored: "planner",
      invalid: ["builder"],
    },
    {
      field: "autoCompactOverride",
      setter: "setAutoCompactOverride",
      def: undefined,
      valid: "600k",
      stored: "600K",
      invalid: ["off", "0", "-50", "0%", "150%", "50.5%", "abc", ""],
    },
  ];
  const fileOnlyFields: typeof fields = [
    {
      field: "orchestrator",
      setter: "setOrchestrator",
      def: undefined,
      valid: { enabled: true, maxParallel: 5 },
      stored: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 5 },
      invalid: ["nope"],
    },
  ];

  describe.each([
    {
      kind: "file store",
      open: (raw?: Record<string, unknown>) => {
        const f = path.join(mk(), "config.json");
        if (raw) fs.writeFileSync(f, JSON.stringify(raw));
        return {
          store: createLocalConfigStore(f),
          reload: () => createLocalConfigStore(f).get(),
          onDisk: () => JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>,
        };
      },
      rows: [...fields, ...fileOnlyFields],
    },
    {
      kind: "in-memory store",
      open: (raw?: Record<string, unknown>) => {
        const store = createInMemoryConfigStore(raw);
        return { store, reload: () => store.get(), onDisk: () => ({ ...store.get() }) };
      },
      rows: fields,
    },
  ])("$kind", ({ open, rows }) => {
    it.each(rows)(
      "$field: default, valid $valid, invalid values and reset",
      ({ field, setter, def, valid, stored, invalid }) => {
        const set = (store: LocalConfigStore, value: unknown): LocalConfig =>
          setter === "update"
            ? store.update({ [field]: value })
            : (store[setter] as (v: unknown) => LocalConfig)(value);
        const { store, reload, onDisk } = open();
        expect(field in store.get()).toBe(def !== undefined);
        expect(store.get()[field]).toEqual(def);

        for (const bad of invalid) {
          expect(open({ [field]: bad }).store.get()[field]).toEqual(def);
        }

        expect(set(store, valid)[field]).toEqual(stored);
        expect(reload()[field]).toEqual(stored);
        for (const bad of invalid) {
          expect(set(store, bad)[field]).toEqual(stored);
        }
        expect(reload()[field]).toEqual(stored);

        expect(set(store, undefined)[field]).toEqual(def);
        expect(field in onDisk()).toBe(def !== undefined);
        expect(reload()[field]).toEqual(def);
      },
    );
  });

  it("store persists across reloads: two instances read-merge-write each other's fields", () => {
    const f = path.join(mk(), "config.json");
    const a = createLocalConfigStore(f);
    const b = createLocalConfigStore(f);
    expect(a.get()).toEqual(CONFIG_DEFAULTS);

    a.setQuotaEnabled(false);
    expect(b.setDefaultEffort("high")).toEqual({ ...CONFIG_DEFAULTS, quotaEnabled: false, defaultEffort: "high" });
    expect(a.setStickyHeader(false)).toEqual({
      ...CONFIG_DEFAULTS,
      quotaEnabled: false,
      stickyHeader: false,
      defaultEffort: "high",
    });

    saveLocalConfig({ ...loadLocalConfig(f), autoCompactOverride: "80%" }, f);
    expect(b.setDefaultEffort(undefined)).toEqual({
      ...CONFIG_DEFAULTS,
      quotaEnabled: false,
      stickyHeader: false,
      autoCompactOverride: "80%",
    });
    expect(createLocalConfigStore(f).get()).toEqual(b.get());
  });

  it.each(["{broken", "[]", "null", ""])("refuses to overwrite invalid config %j during setup", (raw) => {
    const file = path.join(mk(), "config.json");
    const store = createLocalConfigStore(file);
    fs.writeFileSync(file, raw);
    expect(() => store.update({ setupCompleted: true })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(raw);
  });

  it("Review Focus #3: local-config.update keeps previous in-memory state on disk write failure and skips no-op writes", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    expect(store.update({ quotaEnabled: false })).toMatchObject({ quotaEnabled: false });

    const renameSpy = vi.spyOn(fs, "renameSync");
    expect(store.update({ quotaEnabled: false })).toMatchObject({ quotaEnabled: false });
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    fs.rmSync(f);
    fs.mkdirSync(f);
    expect(() => store.update({ stickyHeader: false })).toThrow();
    expect(store.get()).toMatchObject({ quotaEnabled: false, stickyHeader: true });
  });

  it.each([
    { row: "maxParallel >= 1", raw: { maxParallel: 0 }, expected: { maxParallel: 1 } },
    {
      row: "maxConsecutiveBuilderFailures >= 1",
      raw: { maxConsecutiveBuilderFailures: -5 },
      expected: { maxConsecutiveBuilderFailures: 1 },
    },
    { row: "builderIdleTtlSeconds >= 60", raw: { builderIdleTtlSeconds: 10 }, expected: { builderIdleTtlSeconds: 60 } },
    {
      row: "maxBuilderTurnsBeforeRecycle truncates, >= 1",
      raw: { maxBuilderTurnsBeforeRecycle: 0.9 },
      expected: { maxBuilderTurnsBeforeRecycle: 1 },
    },
    {
      row: "non-number keeps the base",
      raw: { maxParallel: "9", enabled: "yes" },
      expected: { maxParallel: DEFAULT_ORCHESTRATOR_CONFIG.maxParallel, enabled: false },
    },
    {
      row: "keepalive clamps",
      raw: {
        plannerCacheKeepalive: {
          enabled: true,
          onlyWhileBuildersActive: false,
          intervalSeconds: 5,
          maxPings: -2,
          minContextTokens: -100,
        },
      },
      expected: {
        plannerCacheKeepalive: {
          enabled: true,
          onlyWhileBuildersActive: false,
          intervalSeconds: 30,
          maxPings: 0,
          minContextTokens: 0,
        },
      },
    },
    {
      row: "role model trimmed, blank model and bad effort dropped",
      raw: { planner: { model: "  claude-opus ", effort: "high" }, builder: { model: "   ", effort: "turbo" } },
      expected: { planner: { model: "claude-opus", effort: "high" }, builder: {} },
    },
  ])("normalizeOrchestratorConfig: $row", ({ raw, expected }) => {
    const normalized = normalizeOrchestratorConfig(raw);
    expect(normalized).toMatchObject(expected);
    expect(normalized.builder).toEqual(expected.builder ?? DEFAULT_ORCHESTRATOR_CONFIG.builder);
  });

  it("merges partial orchestrator patches into the saved config and skips identical ones", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    const patch = {
      enabled: true,
      maxParallel: 5,
      builder: { model: "gemini-flash", effort: "low" as const },
      plannerCacheKeepalive: { enabled: true },
    };
    const saved = store.setOrchestrator!(patch).orchestrator;
    expect(saved).toEqual({
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      ...patch,
      plannerCacheKeepalive: { ...DEFAULT_ORCHESTRATOR_CONFIG.plannerCacheKeepalive, enabled: true },
    });

    const renameSpy = vi.spyOn(fs, "renameSync");
    store.setOrchestrator!(patch);
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    store.setOrchestrator!({ planner: { effort: "xhigh" }, builder: { effort: undefined } });
    expect(createLocalConfigStore(f).get().orchestrator).toMatchObject({
      enabled: true,
      maxParallel: 5,
      planner: { effort: "xhigh" },
      builder: { model: "gemini-flash" },
    });
    expect(createLocalConfigStore(f).get().orchestrator!.builder.effort).toBeUndefined();
  });
});

it.each([
  { row: "missing", content: undefined },
  { row: "empty", content: "   \n" },
  { row: "malformed JSON", content: "{not valid json" },
  { row: "a JSON array", content: '["bad"]' },
  { row: "a JSON scalar", content: "42" },
])("$row state files load as empty or defaults", ({ content }) => {
  const dir = mk();
  const at = (name: string): string => {
    const file = path.join(dir, name);
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
  };
  expect(loadSessionMeta(at("sessions.json"))).toEqual({});
  expect(loadLocalConfig(at("config.json"))).toEqual(CONFIG_DEFAULTS);
  expect(loadOpenSessions(at("open-sessions.json"))).toEqual({});
  expect(loadPromptHistory(at("history.json"))).toEqual([]);
});

describe("local-session-meta", () => {
  it("round trips pin and archive independently of overrides", () => {
    const file = path.join(mk(), "sessions.json");
    const store = createLocalSessionMetaStore(file);
    store.setSessionMeta(sid("s"), { title: "keep", pinned: true, archived: true });
    expect(loadSessionMeta(file).s).toEqual({ title: "keep", pinned: true, archived: true });
    createLocalSessionMetaStore(file).setSessionMeta(sid("s"), { pinned: false, archived: false });
    expect(loadSessionMeta(file).s).toEqual({ title: "keep", pinned: false, archived: false });
  });

  it.each([
    {
      row: "title and color",
      entry: { title: "Auth work", color: "cyan", pinned: "false", archived: 1 },
      expected: { title: "Auth work", color: "cyan" },
    },
    {
      row: "trimmed title and color with byte-preserved parentSessionId",
      entry: { title: " t ", color: " red ", role: "builder", parentSessionId: " p " },
      expected: { title: "t", color: "red", role: "builder", parentSessionId: " p " },
    },
    {
      row: "rejected control char parentSessionId",
      entry: { title: "t", parentSessionId: "bad\nid" },
      expected: { title: "t" },
    },
    {
      row: "rejected relative additionalDirectories",
      entry: { title: "t", additionalDirectories: ["/abs", "rel/dir", "./dot", "/abs\0nul"] },
      expected: { title: "t", additionalDirectories: ["/abs"] },
    },
    { row: "non-string color", entry: { title: "Bugfix", color: 123 }, expected: { title: "Bugfix" } },
    {
      row: "terminal controls in a title",
      entry: { title: "Old\u001b]0;pwn\u0007 title" },
      expected: { title: "Old title" },
    },
    { row: "a title of only terminal controls", entry: { title: "\u001b[31m" }, expected: undefined },
    { row: "blank title only", entry: { title: "   " }, expected: undefined },
    { row: "a string entry", entry: "not-an-object", expected: undefined },
    { row: "an array entry", entry: ["nope"], expected: undefined },
    {
      row: "settings",
      entry: { modelId: "m", thoughtLevel: "low", modeId: "plan" },
      expected: { modelId: "m", thoughtLevel: "low", modeId: "plan" },
    },
    {
      row: "non-string or empty settings",
      entry: { title: "t", modelId: 5, thoughtLevel: "", modeId: ["x"] },
      expected: { title: "t" },
    },
    {
      row: "malformed directories",
      entry: { title: "t", additionalDirectories: ["/a", 3, ""] },
      expected: { title: "t", additionalDirectories: ["/a"] },
    },
    { row: "non-array directories", entry: { additionalDirectories: "x" }, expected: undefined },
    {
      row: "planner role",
      entry: { role: "planner", parentSessionId: "root-1" },
      expected: { role: "planner", parentSessionId: "root-1" },
    },
    { row: "unknown role and blank parent", entry: { role: "worker", parentSessionId: "   " }, expected: undefined },
  ])("sanitizes a sessions.json entry on load: $row", ({ entry, expected }) => {
    const file = path.join(mk(), "sessions.json");
    fs.writeFileSync(file, JSON.stringify({ s: entry }));
    expect(loadSessionMeta(file).s).toEqual(expected);
  });

  it("persists title, color, settings, directories and role across reloads without clobbering sibling fields", () => {
    const file = path.join(mk(), "supergravity", "sessions.json");
    const reload = (id: string) => createLocalSessionMetaStore(file).getSessionMeta(sid(id));
    const store = createLocalSessionMetaStore(file);
    expect(store.getAll()).toEqual({});

    store.setSessionColorOverride(sid("s-1"), "magenta");
    store.setSessionTitleOverride(sid("s-1"), "API redesign");
    store.setSessionSettings(sid("s-1"), { modelId: "m", thoughtLevel: "low", modeId: "plan" });
    store.setSessionAdditionalDirectories(sid("s-1"), [absPath("/a"), absPath("/b")]);
    const full = {
      color: "magenta",
      title: "API redesign",
      modelId: "m",
      thoughtLevel: "low",
      modeId: "plan",
      additionalDirectories: ["/a", "/b"],
    };
    expect(reload("s-1")).toEqual(full);

    const renameSpy = vi.spyOn(fs, "renameSync");
    store.setSessionTitleOverride(sid("s-1"), "   ");
    store.setSessionColorOverride(sid("s-1"), "  ");
    store.setSessionSettings(sid("s-1"), { thoughtLevel: "" });
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    store.setSessionColorOverride(sid("s-1"), undefined);
    const { color: _color, ...withoutColor } = full;
    expect(reload("s-1")).toEqual(withoutColor);

    store.setSessionColorOverride(sid("s-color-only"), "green");
    expect(reload("s-color-only")).toEqual({ color: "green" });
    store.setSessionColorOverride(sid("s-color-only"), undefined);
    expect(reload("s-color-only")).toBeUndefined();

    store.setSessionMeta(sid("b-1"), { role: "builder", parentSessionId: sid("p-1") });
    expect(reload("b-1")).toEqual({ role: "builder", parentSessionId: "p-1" });
    const noWrite = vi.spyOn(fs, "renameSync");
    store.setSessionMeta(sid("b-1"), { role: "builder", parentSessionId: sid("p-1") });
    expect(noWrite).not.toHaveBeenCalled();
    noWrite.mockRestore();
    store.setSessionMeta(sid("b-1"), { role: undefined, parentSessionId: undefined });
    expect(reload("b-1")).toBeUndefined();
  });

  it("keeps edits from another instance when writing", () => {
    const file = path.join(mk(), "sessions.json");
    const storeA = createLocalSessionMetaStore(file);
    const storeB = createLocalSessionMetaStore(file);
    storeA.setSessionTitleOverride(sid("s-1"), "Alpha");
    storeB.setSessionColorOverride(sid("s-2"), "green");
    expect(loadSessionMeta(file)).toEqual({
      "s-1": { title: "Alpha" },
      "s-2": { color: "green" },
    });
    storeB.setSessionColorOverride(sid("s-2"), undefined);
    expect(loadSessionMeta(file)).toEqual({ "s-1": { title: "Alpha" } });
  });

  it("refreshes currentMap from disk when a no-op patch sees concurrent updates from another instance", () => {
    const file = path.join(mk(), "sessions.json");
    const storeA = createLocalSessionMetaStore(file);
    const storeB = createLocalSessionMetaStore(file);

    storeA.setSessionTitleOverride(sid("s-1"), "Alpha");
    storeB.setSessionColorOverride(sid("s-2"), "green");

    const renameSpy = vi.spyOn(fs, "renameSync");
    storeA.setSessionTitleOverride(sid("s-1"), "Alpha");
    expect(renameSpy).not.toHaveBeenCalled();
    expect(storeA.getSessionMeta(sid("s-2"))).toEqual({ color: "green" });
    expect(storeA.getAll()).toEqual({
      "s-1": { title: "Alpha" },
      "s-2": { color: "green" },
    });
  });

  it.each([
    { key: "__proto__", usable: false },
    { key: "constructor", usable: false },
    { key: "prototype", usable: false },
    { key: "toString", usable: true },
    { key: "valueOf", usable: true },
    { key: "hasOwnProperty", usable: true },
  ])("session id $key is a plain key only when it is not a prototype key", ({ key, usable }) => {
    const dir = mk();
    const empty = createLocalSessionMetaStore(path.join(dir, "empty.json"));
    if (usable) expect(empty.getSessionMeta(sid(key))).toBeUndefined();

    const file = path.join(dir, "sessions.json");
    fs.writeFileSync(file, `{${JSON.stringify(key)}:{"title":"x"},"s-1":{"title":"ok"}}`);
    const store = createLocalSessionMetaStore(file);
    if (usable) {
      const id = sid(key);
      expect(store.getSessionMeta(id)).toEqual({ title: "x" });
      store.setSessionMeta(id, { title: "Safe" });
      expect(store.getSessionMeta(id)).toEqual({ title: "Safe" });
    }
    expect(Object.keys(loadSessionMeta(file))).toEqual(usable ? [key, "s-1"] : ["s-1"]);
    expect(({} as Record<string, unknown>).title).toBeUndefined();
  });

  it("Review Focus #3: setSessionMeta batches full patch into 1 RMW rename while preserving another instance's entries", () => {
    const file = path.join(mk(), "sessions.json");
    const storeA = createLocalSessionMetaStore(file);
    const storeB = createLocalSessionMetaStore(file);
    storeB.setSessionTitleOverride(sid("other"), "Sibling session");

    const renameSpy = vi.spyOn(fs, "renameSync");
    storeA.setSessionMeta(sid("s1"), {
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

    renameSpy.mockClear();
    const mapBefore = storeA.getAll();
    expect(storeA.setSessionColorOverride(sid("other"), undefined)).toBe(mapBefore);
    expect(storeA.setSessionMeta(sid("s1"), { title: "Batched title" })).toBe(mapBefore);
    expect(renameSpy).not.toHaveBeenCalled();
  });
});

describe("auto-compact", () => {
  it.each([
    { raw: "300000", expected: { kind: "tokens", tokens: 300_000, normalized: "300000" } },
    { raw: "  250000  ", expected: { kind: "tokens", tokens: 250_000, normalized: "250000" } },
    { raw: "300k", expected: { kind: "tokens", tokens: 300_000, normalized: "300K" } },
    { raw: "300K", expected: { kind: "tokens", tokens: 300_000, normalized: "300K" } },
    { raw: "0.5k", expected: { kind: "tokens", tokens: 500, normalized: "0.5K" } },
    { raw: "0.5m", expected: { kind: "tokens", tokens: 500_000, normalized: "0.5M" } },
    { raw: "1M", expected: { kind: "tokens", tokens: 1_000_000, normalized: "1M" } },
    { raw: "80%", expected: { kind: "percent", percent: 80, normalized: "80%" } },
    { raw: "1%", expected: { kind: "percent", percent: 1, normalized: "1%" } },
    { raw: "100%", expected: { kind: "percent", percent: 100, normalized: "100%" } },
    ...[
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
    ].map((raw) => ({ raw: raw as unknown, expected: null })),
  ])("parseAutoCompactOverride($raw)", ({ raw, expected }) => {
    expect(parseAutoCompactOverride(raw)).toEqual(expected);
  });

  it.each([
    { model: 1_048_576, override: null, expected: { windowTokens: 400_000, label: "400K", isOverride: false } },
    { model: 200_000, override: null, expected: { windowTokens: 200_000, label: "200K", isOverride: false } },
    { model: 1_048_576, override: "off", expected: { windowTokens: 400_000, label: "400K", isOverride: false } },
    { model: 0, override: null, expected: { windowTokens: 0, label: "0K", isOverride: false } },
    {
      model: 1_048_576,
      override: "80%",
      expected: { windowTokens: Math.round(1_048_576 * 0.8), label: "80%", isOverride: true },
    },
    { model: 1_048_576, override: "600K", expected: { windowTokens: 600_000, label: "600K", isOverride: true } },
    { model: 200_000, override: "600K", expected: { windowTokens: 200_000, label: "600K", isOverride: true } },
    { model: 0, override: "600K", expected: { windowTokens: 600_000, label: "600K", isOverride: true } },
  ])("resolveAutoCompactWindow($model, $override)", ({ model, override, expected }) => {
    expect(resolveAutoCompactWindow(model, parseAutoCompactOverride(override))).toEqual(expected);
  });

  it.each([
    { used: 300_000, window: 600_000, percent: 50 },
    { used: 40_000, window: 400_000, percent: 10 },
    { used: 600_000, window: 400_000, percent: 150 },
    { used: 100, window: 0, percent: 0 },
    { used: 100, window: -5, percent: 0 },
  ])("computeAutoCompactPercent($used, $window) = $percent", ({ used, window, percent }) => {
    expect(computeAutoCompactPercent(used, window)).toBe(percent);
  });
});

describe("local-open-sessions (open-sessions.json)", () => {
  it("isolates workspaces, preserves concurrent writes, deduplicates, and guards prototype keys", () => {
    const file = path.join(mk(), "open-sessions.json");
    fs.writeFileSync(
      file,
      '{"__proto__":[{"sessionId":"bad","cwd":"/x"}],"toString":[{"sessionId":"bad","cwd":"toString"}],"relative/ws":[{"sessionId":"bad","cwd":"/x"}],"/ws/a":[{"sessionId":"s-1","cwd":"/ws/a","title":"One"}]}',
    );
    expect(Object.keys(loadOpenSessions(file))).toEqual(["/ws/a"]);

    const storeA = createLocalOpenSessionsStore(file);
    const storeB = createLocalOpenSessionsStore(file);

    storeA.upsert(wsRoot("/ws/a"), {
      sessionId: sid("s-1"),
      cwd: absPath("/ws/a"),
      title: "Alpha",
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
      modeId: "plan",
    });

    storeB.upsert(wsRoot("/ws/b"), {
      sessionId: sid("s-b1"),
      cwd: absPath("/ws/b"),
      firstPrompt: "Build beta",
    });

    const reloaded = createLocalOpenSessionsStore(file);
    expect(reloaded.getForWorkspace(wsRoot("/ws/a"))).toEqual([
      {
        sessionId: "s-1",
        cwd: "/ws/a",
        title: "Alpha",
        modelId: "gemini-4-neon",
        thoughtLevel: "high",
        modeId: "plan",
      },
    ]);
    expect(reloaded.getForWorkspace(wsRoot("/ws/b"))).toEqual([
      {
        sessionId: "s-b1",
        cwd: "/ws/b",
        firstPrompt: "Build beta",
      },
    ]);

    reloaded.upsert(wsRoot("/ws/a"), { sessionId: sid("s-2"), cwd: absPath("/ws/a"), title: "Two" });
    reloaded.upsert(wsRoot("/ws/a"), { sessionId: sid("s-1"), cwd: absPath("/ws/a"), title: "Alpha v2" });
    expect(reloaded.getForWorkspace(wsRoot("/ws/a")).map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
    expect(reloaded.getForWorkspace(wsRoot("/ws/a"))[0]?.title).toBe("Alpha v2");

    reloaded.remove(wsRoot("/ws/a"), sid("s-1"));
    expect(reloaded.getForWorkspace(wsRoot("/ws/a")).map((s) => s.sessionId)).toEqual(["s-2"]);
    expect(reloaded.getForWorkspace(wsRoot("/ws/b")).map((s) => s.sessionId)).toEqual(["s-b1"]);

    const mem = createInMemoryOpenSessionsStore({
      "/ws/m": [{ sessionId: sid("m-1"), cwd: absPath("/ws/m"), title: "Mem" }],
    });
    expect(mem.getForWorkspace(wsRoot("/ws/m"))).toHaveLength(1);
    mem.remove(wsRoot("/ws/m"), sid("m-1"));
    expect(mem.getForWorkspace(wsRoot("/ws/m"))).toEqual([]);
    saveOpenSessions({}, file);
    expect(loadOpenSessions(file)).toEqual({});
  });

  it("caps each workspace at 50 on load and upsert, skips no-op writes and drops empty workspaces", () => {
    const file = path.join(mk(), "open-sessions.json");
    const entry = (i: number) => ({ sessionId: sid(`s-${i}`), cwd: absPath("/ws") });
    fs.writeFileSync(
      file,
      JSON.stringify({
        "/ws": [
          entry(0),
          entry(0),
          { sessionId: " ", cwd: "/ws" },
          { sessionId: "__proto__", cwd: "/ws" },
          { sessionId: "bad\nid", cwd: "/ws" },
          { sessionId: "rel-cwd", cwd: "relative/path" },
          "x",
          ...Array.from({ length: 60 }, (_, i) => entry(i)),
        ],
        "/empty": [{ cwd: "/empty" }],
        "/not-a-list": { sessionId: "s", cwd: "/x" },
      }),
    );
    const loaded = loadOpenSessions(file);
    expect(Object.keys(loaded)).toEqual(["/ws"]);
    expect(loaded["/ws"]!.map((e) => e.sessionId)).toEqual(Array.from({ length: 50 }, (_, i) => `s-${i}`));

    const store = createLocalOpenSessionsStore(file);
    for (let i = 100; i < 105; i += 1) store.upsert(wsRoot("/ws"), entry(i));
    const list = store.getForWorkspace(wsRoot("/ws")).map((e) => e.sessionId);
    expect(list).toHaveLength(50);
    expect(list.slice(0, 2)).toEqual(["s-104", "s-103"]);
    expect(list.at(-1)).toBe("s-44");

    const renameSpy = vi.spyOn(fs, "renameSync");
    store.upsert(wsRoot("/ws"), entry(104));
    store.remove(wsRoot("/ws"), sid("missing"));
    expect(renameSpy).not.toHaveBeenCalled();
    renameSpy.mockRestore();

    store.upsert(wsRoot("/one"), entry(1));
    store.remove(wsRoot("/one"), sid("s-1"));
    expect("/one" in loadOpenSessions(file)).toBe(false);
  });
});

const historyRun = (n: number, cwd: (i: number) => string, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ text: `e-${from + i}`, ts: from + i, cwd: cwd(from + i) }));

const HISTORY_CAP_ROWS = [
  {
    row: "more than 500 entries in one workspace",
    entries: historyRun(600, () => "/a"),
    expected: historyRun(500, () => "/a", 100),
  },
  {
    row: "more than 500 entries in one workspace beside a quiet one",
    entries: [{ text: "keep-b", ts: 0, cwd: "/b" }, ...historyRun(510, () => "/a")],
    expected: [{ text: "keep-b", ts: 0, cwd: "/b" }, ...historyRun(500, () => "/a", 10)],
  },
  {
    row: "more than the overall ceiling across many workspaces",
    entries: historyRun(MAX_HISTORY_ENTRIES + 120, (i) => `/ws/tmp-${i}`),
    expected: historyRun(MAX_HISTORY_ENTRIES, (i) => `/ws/tmp-${i}`, 120),
  },
];

describe("local-history (history.json)", () => {
  it("filters by cwd, deduplicates consecutive entries, caps each workspace at 500 without evicting others, and merges session prompts", () => {
    const file = path.join(mk(), "history.json");
    let now = 1000;
    const store = createLocalHistoryStore(file, () => ++now);
    store.record("   ", "/ws/a");
    store.record("first prompt", "/ws/a");
    store.record("first prompt", "/ws/a");
    store.record("other workspace", "/ws/b");
    store.record("second prompt", "/ws/a");
    store.flushSync?.();

    const reloaded = createLocalHistoryStore(file);
    expect(reloaded.list("/ws/a").map((e) => e.text)).toEqual(["first prompt", "second prompt"]);
    expect(reloaded.list("/ws/b").map((e) => e.text)).toEqual(["other workspace"]);
    expect(reloaded.list().map((e) => e.text)).toEqual(["first prompt", "other workspace", "second prompt"]);

    expect(mergePromptHistory(reloaded.list("/ws/a"), ["second prompt", "third prompt", "third prompt"])).toEqual([
      "first prompt",
      "second prompt",
      "third prompt",
    ]);

    const totalCapEntries = MAX_HISTORY_ENTRIES_PER_CWD + 25;
    const seededCapCount = MAX_HISTORY_ENTRIES_PER_CWD - 3;
    const seededEntries = [
      ...reloaded.list(),
      ...Array.from({ length: seededCapCount }, (_, idx) => {
        const i = idx + (totalCapEntries - MAX_HISTORY_ENTRIES_PER_CWD - 3);
        return { text: `entry-${i}`, ts: 2000 + i, cwd: "/ws/cap" };
      }),
    ];
    fs.writeFileSync(file, JSON.stringify(seededEntries));
    const boundary = createLocalHistoryStore(file, () => ++now);
    for (let i = totalCapEntries - 6; i < totalCapEntries; i += 1) {
      boundary.record(`entry-${i}`, "/ws/cap");
    }
    boundary.record("third prompt", "/ws/a");
    boundary.flushSync?.();
    const capped = loadPromptHistory(file);
    const capEntries = capped.filter((e) => e.cwd === "/ws/cap");
    expect(capEntries).toHaveLength(MAX_HISTORY_ENTRIES_PER_CWD);
    expect(capEntries[0]?.text).toBe("entry-25");
    expect(capEntries[capEntries.length - 1]?.text).toBe(`entry-${MAX_HISTORY_ENTRIES_PER_CWD + 24}`);
    expect(capped.filter((e) => e.cwd !== "/ws/cap").map((e) => [e.cwd, e.text])).toEqual([
      ["/ws/a", "first prompt"],
      ["/ws/b", "other workspace"],
      ["/ws/a", "second prompt"],
      ["/ws/a", "third prompt"],
    ]);
    expect(capped[3]).toMatchObject({ cwd: "/ws/cap", text: "entry-25" });
    expect(capped[capped.length - 1]).toMatchObject({ cwd: "/ws/a", text: "third prompt" });
  });

  it.each([
    {
      row: "a subfolder recalls its own prompts and the project root's, in file order",
      sessionCwd: "/repo/pkg",
      root: "/repo",
      expected: ["root-old", "pkg-old", "root-new"],
    },
    {
      row: "the project root never shows a subfolder's prompts",
      sessionCwd: "/repo",
      root: "/repo",
      expected: ["root-old", "root-new"],
    },
    {
      row: "a sibling folder with the same prefix is not under the root",
      sessionCwd: "/repo-other/pkg",
      root: "/repo",
      expected: [],
    },
    { row: "a session outside the root reads only its own", sessionCwd: "/elsewhere", root: "/repo", expected: ["x"] },
  ])("list(historyReadKeys(...)): $row", ({ sessionCwd, root, expected }) => {
    const file = path.join(mk(), "history.json");
    const store = createLocalHistoryStore(file);
    for (const [text, cwd] of [
      ["root-old", "/repo"],
      ["pkg-old", "/repo/pkg"],
      ["other-old", "/repo/other"],
      ["root-new", "/repo"],
      ["x", "/elsewhere"],
    ] as const) {
      store.record(text, cwd);
    }
    expect(store.list(historyReadKeys(sessionCwd, root)).map((e) => e.text)).toEqual(expected);
  });

  it("historyReadKeys compares Windows paths case-insensitively", () => {
    withPlatform("win32", () => {
      expect(historyReadKeys("C:\\repo\\pkg", "c:\\repo")).toEqual(["C:\\repo\\pkg", "c:\\repo"]);
      expect(historyReadKeys("C:\\repo", "c:\\repo")).toEqual(["C:\\repo"]);
    });
  });

  it.each([
    {
      row: "invalid entries",
      entries: [
        { text: " ok ", ts: 1, cwd: "/a" },
        { text: "  " },
        { text: 5 },
        "x",
        null,
        { text: "bare", ts: "t", cwd: 3 },
      ],
      expected: [
        { text: "ok", ts: 1, cwd: "/a" },
        { text: "bare", ts: 0, cwd: "" },
      ],
    },
    ...HISTORY_CAP_ROWS,
  ])("loadPromptHistory sanitizes $row", ({ entries, expected }) => {
    const file = path.join(mk(), "history.json");
    fs.writeFileSync(file, JSON.stringify(entries));
    expect(loadPromptHistory(file)).toEqual(expected);
  });

  it("re-reads and merges history.json on record() so concurrent stores do not clobber each other", () => {
    const file = path.join(mk(), "history.json");
    let now = 1000;
    const storeA = createLocalHistoryStore(file, () => ++now);
    const storeB = createLocalHistoryStore(file, () => ++now);

    storeA.record("from A", "/ws/a");
    storeA.flushSync?.();
    storeB.record("from B", "/ws/b");
    storeB.flushSync?.();

    expect(loadPromptHistory(file).map((e) => e.text)).toEqual(["from A", "from B"]);
    expect(storeB.list().map((e) => e.text)).toEqual(["from A", "from B"]);

    storeA.record("from B", "/ws/b");
    storeA.flushSync?.();
    expect(loadPromptHistory(file).map((e) => e.text)).toEqual(["from A", "from B"]);
    expect(storeA.list().map((e) => e.text)).toEqual(["from A", "from B"]);
  });
});

const STATE_FILES = ["config.json", "history.json", "open-sessions.json", "sessions.json", "stats.jsonl"];

function writeEveryStore(env: NodeJS.ProcessEnv): void {
  createLocalConfigStore(resolveConfigPath(env)).setDefaultEffort("low");
  const meta = createLocalSessionMetaStore(resolveSessionsMetaPath(env));
  meta.setSessionTitleOverride(sid("s-1"), "Renamed");
  meta.setSessionSettings(sid("s-1"), { modelId: "gemini-4-neon", modeId: "plan" });
  createLocalOpenSessionsStore(resolveOpenSessionsPath(env)).upsert(wsRoot("/ws"), {
    sessionId: sid("s-1"),
    cwd: absPath("/ws"),
  });
  const history = createLocalHistoryStore(resolveHistoryPath(env), () => 7);
  history.record("hello", "/ws");
  history.flushSync?.();
  const stats = createLocalStatsStore(resolveStatsPath(env));
  stats.recordTurn({
    ts: 1,
    sessionId: sid("s-1"),
    modelId: "gemini-4-neon",
    effort: "low",
    usage: { inputTokens: 3 },
  });
  stats.flushSync();
}

describe("state files that cannot be written", () => {
  const openSession = (sessionId: string) => ({ sessionId: sid(sessionId), cwd: absPath("/w") });
  it.each([
    [
      "history.json",
      (file: string) => {
        const store = createLocalHistoryStore(file);
        return {
          put: (text: string) => {
            store.record(text, "/w");
            store.flushSync?.();
          },
          held: () => store.list("/w").map((entry) => entry.text),
          saved: () => loadPromptHistory(file).map((entry) => entry.text),
        };
      },
    ],
    [
      "sessions.json",
      (file: string) => {
        const store = createLocalSessionMetaStore(file);
        return {
          put: (id: string) => store.setSessionSettings(sid(id), { modelId: "m" }),
          held: () => Object.keys(store.getAll()),
          saved: () => Object.keys(loadSessionMeta(file)),
        };
      },
    ],
    [
      "open-sessions.json",
      (file: string) => {
        const store = createLocalOpenSessionsStore(file);
        const ids = (list: Array<{ sessionId: string }> = []) => list.map((s) => s.sessionId).reverse();
        return {
          put: (id: string) => store.upsert(wsRoot("/w"), openSession(id)),
          held: () => ids(store.getForWorkspace(wsRoot("/w"))),
          saved: () => ids(loadOpenSessions(file)["/w"]),
        };
      },
    ],
  ])("%s keeps changes in memory, reports once, and saves them all when it can", (name, open) => {
    const dir = path.join(mk(), "state");
    fs.writeFileSync(dir, "");
    const messages: string[] = [];
    const stop = onStateWriteError((message) => messages.push(message));
    try {
      const store = open(path.join(dir, name));
      store.put("one");
      store.put("two");
      expect(store.held()).toEqual(["one", "two"]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(name);

      fs.rmSync(dir);
      store.put("three");
      expect(store.saved()).toEqual(["one", "two", "three"]);
      expect(messages).toHaveLength(1);
    } finally {
      stop();
    }
  });
});

describe("state dir round trip", () => {
  it("migrates the legacy dir, then every store writes there and reloads what was written", () => {
    const xdg = mk();
    const env = { XDG_STATE_HOME: xdg };
    fs.mkdirSync(path.join(xdg, "anti-friction"));
    fs.writeFileSync(path.join(xdg, "anti-friction", "config.json"), '{"quotaEnabled":false}');
    expect(migrateLegacyStateDir(env).status).toBe("migrated");

    writeEveryStore(env);

    expect(createLocalConfigStore(resolveConfigPath(env)).get()).toEqual({
      ...CONFIG_DEFAULTS,
      quotaEnabled: false,
      defaultEffort: "low",
    });
    expect(createLocalSessionMetaStore(resolveSessionsMetaPath(env)).getSessionMeta(sid("s-1"))).toEqual({
      title: "Renamed",
      modelId: "gemini-4-neon",
      modeId: "plan",
    });
    expect(createLocalOpenSessionsStore(resolveOpenSessionsPath(env)).getForWorkspace(wsRoot("/ws"))).toEqual([
      { sessionId: "s-1", cwd: "/ws" },
    ]);
    expect(createLocalHistoryStore(resolveHistoryPath(env)).list("/ws")).toEqual([
      { text: "hello", ts: 7, cwd: "/ws" },
    ]);
    expect(loadLocalStats(resolveStatsPath(env))).toMatchObject([{ sessionId: "s-1", inputTokens: 3, totalTokens: 3 }]);
    expect(fs.readdirSync(resolveStateDir(env)).sort()).toEqual(STATE_FILES);
    expect(fs.readdirSync(xdg)).toEqual(["supergravity"]);
  });

  describe.runIf(isPosix)("file modes", () => {
    it("every state file is 0600 in a freshly created 0700 dir, and an overwrite replaces a 0644 file with 0600", () => {
      const env = { XDG_STATE_HOME: path.join(mk(), "nested", "xdg") };
      writeEveryStore(env);
      const stateDir = resolveStateDir(env);
      expect(mode(stateDir)).toBe(0o700);
      expect(fs.readdirSync(stateDir).sort()).toEqual(STATE_FILES);
      for (const name of STATE_FILES) expect(mode(path.join(stateDir, name))).toBe(0o600);

      const loose = path.join(stateDir, "loose.json");
      fs.writeFileSync(loose, "old", { mode: 0o644 });
      writeFileAtomic(loose, "new");
      expect(mode(loose)).toBe(0o600);
    });
  });
});

describe("local-history (history.json)", () => {
  const entry = (text: string) => ({ text, ts: 0, cwd: "/ws" });

  it("does not repeat session prompts that already sit at the persisted tail", () => {
    expect(mergePromptHistory([entry("old"), entry("A"), entry("B")], ["A", "B"])).toEqual(["old", "A", "B"]);
    expect(mergePromptHistory([entry("old"), entry("A")], ["A", "B"])).toEqual(["old", "A", "B"]);
    expect(mergePromptHistory([entry("A"), entry("old")], ["A", "B"])).toEqual(["A", "old", "B"]);
  });

  it("does not repeat this session's prompts when another session in the workspace recorded in between", () => {
    expect(mergePromptHistory([entry("a"), entry("c"), entry("b")], ["a", "b"])).toEqual(["a", "c", "b"]);
  });

  it("drops image chips from session prompts", () => {
    expect(mergePromptHistory([entry("describe")], ["[Image #1] describe"])).toEqual(["describe"]);
  });

  it("skips oversized session prompts so they don't break the seam", () => {
    const long = "x".repeat(MAX_HISTORY_ENTRY_LENGTH + 1);
    expect(mergePromptHistory([entry("a"), entry("b")], ["a", long, "b"])).toEqual(["a", "b"]);
  });

  it("caps the total bytes of history text, keeping the newest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-hist-bytes-"));
    try {
      const file = path.join(dir, "history.json");
      const big = "y".repeat(MAX_HISTORY_ENTRY_LENGTH - 10);
      const recorded = Math.ceil(MAX_HISTORY_BYTES / big.length) + 10;
      const seededCount = Math.max(0, Math.floor(MAX_HISTORY_BYTES / (big.length + 5)) - 2);
      const seeded = Array.from({ length: seededCount }, (_, i) => ({
        text: `${i} ${big}`,
        ts: i + 1,
        cwd: `/ws/${i}`,
      }));
      fs.writeFileSync(file, JSON.stringify(seeded));
      const history = createLocalHistoryStore(file);
      for (let i = seededCount; i < recorded; i += 1) {
        history.record(`${i} ${big}`, `/ws/${i}`);
      }
      history.flushSync?.();

      const texts = createLocalHistoryStore(file)
        .list()
        .map((entry) => entry.text);
      const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
      expect(bytes).toBeLessThanOrEqual(MAX_HISTORY_BYTES);
      expect(texts[0]?.startsWith("0 ")).toBe(false);
      expect(texts.at(-1)?.startsWith(`${recorded - 1} `)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps history per workspace and skips oversized prompts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-hist-cap-"));
    try {
      const file = path.join(dir, "history.json");
      const recorded = MAX_HISTORY_ENTRIES_PER_CWD + 100;
      const liveStart = recorded - 6;
      const seedStart = liveStart - (MAX_HISTORY_ENTRIES_PER_CWD - 2);
      const seeded = [
        { text: "kept elsewhere", ts: 1, cwd: "/b" },
        ...Array.from({ length: liveStart - seedStart }, (_, idx) => {
          const i = seedStart + idx;
          return { text: `prompt ${i}`, ts: i + 2, cwd: "/a" };
        }),
      ];
      fs.writeFileSync(file, JSON.stringify(seeded));
      const history = createLocalHistoryStore(file);
      for (let i = liveStart; i < recorded; i += 1) {
        history.record(`prompt ${i}`, "/a");
      }
      history.record("x".repeat(MAX_HISTORY_ENTRY_LENGTH + 1), "/a");
      history.flushSync?.();

      const reloaded = createLocalHistoryStore(file);
      expect(reloaded.list("/a")).toHaveLength(MAX_HISTORY_ENTRIES_PER_CWD);
      expect(reloaded.list("/a")[0]?.text).toBe(`prompt ${recorded - MAX_HISTORY_ENTRIES_PER_CWD}`);
      expect(reloaded.list("/a").at(-1)?.text).toBe(`prompt ${recorded - 1}`);
      expect(reloaded.list("/b").map((entry) => entry.text)).toEqual(["kept elsewhere"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("concurrent state-file transactions (§1.1)", () => {
  it.each([
    [
      "history.json",
      (file: string) => {
        const a = createLocalHistoryStore(file, () => 100);
        const b = createLocalHistoryStore(file, () => 200);
        return {
          writeA1: () => {
            a.record("from-a-1", "/w");
            a.flushSync?.();
          },
          writeB: () => {
            b.record("from-b", "/w");
            b.flushSync?.();
          },
          writeA2: () => {
            a.record("from-a-2", "/w");
            a.flushSync?.();
          },
          readAll: () => loadPromptHistory(file).map((e) => e.text),
          expected: ["from-b", "from-a-1", "from-a-2"],
        };
      },
    ],
    [
      "sessions.json",
      (file: string) => {
        const a = createLocalSessionMetaStore(file);
        const b = createLocalSessionMetaStore(file);
        return {
          writeA1: () =>
            a.setSessionMeta(sid("s-1"), { title: "Title A", modeId: undefined, pinned: true, archived: true }),
          writeB: () => {
            b.setSessionMeta(sid("s-1"), { color: "blue", modeId: "plan" });
            b.setSessionMeta(sid("s-2"), { title: "From B" });
          },
          writeA2: () => a.setSessionMeta(sid("s-1"), { thoughtLevel: "high" }),
          readAll: () => loadSessionMeta(file),
          expected: {
            "s-1": { title: "Title A", color: "blue", thoughtLevel: "high", pinned: true, archived: true },
            "s-2": { title: "From B" },
          },
        };
      },
    ],
    [
      "open-sessions.json",
      (file: string) => {
        const a = createLocalOpenSessionsStore(file);
        const b = createLocalOpenSessionsStore(file);
        return {
          writeA1: () => a.upsert(wsRoot("/w"), { sessionId: sid("s-a1"), cwd: absPath("/w") }),
          writeB: () => {
            b.upsert(wsRoot("/w"), { sessionId: sid("s-closed"), cwd: absPath("/w") });
            b.upsert(wsRoot("/w"), { sessionId: sid("s-b"), cwd: absPath("/w") });
            b.remove(wsRoot("/w"), sid("s-closed"));
          },
          writeA2: () => a.upsert(wsRoot("/w"), { sessionId: sid("s-a2"), cwd: absPath("/w") }),
          readAll: () => (loadOpenSessions(file)["/w"] ?? []).map((s) => s.sessionId),
          expected: ["s-a2", "s-a1", "s-b"],
        };
      },
    ],
  ])("%s preserves another writer's commit after a failed save instead of clobbering it", (name, setup) => {
    const file = path.join(mk(), name);
    const messages: string[] = [];
    const stop = onStateWriteError((m) => messages.push(m));
    try {
      const ctx = setup(file);
      const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        throw errno("ENOSPC");
      });
      ctx.writeA1();
      spy.mockRestore();
      expect(messages).toHaveLength(1);

      ctx.writeB();

      ctx.writeA2();
      expect(ctx.readAll()).toEqual(ctx.expected);
    } finally {
      stop();
    }
  });

  it.each([
    [
      "history.json",
      (file: string) => {
        const store = createLocalHistoryStore(file, () => 100);
        return {
          mutate: (v: string) => {
            store.record(v, "/w");
            store.flushSync?.();
          },
          held: () => store.list("/w").map((e) => e.text),
          readDisk: () => loadPromptHistory(file).map((e) => e.text),
          validSeed: JSON.stringify([{ text: "disk-entry", ts: 1, cwd: "/w" }]),
          expectedAfterRepair: ["disk-entry", "pending-1", "pending-2"],
        };
      },
    ],
    [
      "sessions.json",
      (file: string) => {
        const store = createLocalSessionMetaStore(file);
        return {
          mutate: (v: string) => store.setSessionMeta(sid(v), { title: v }),
          held: () => Object.keys(store.getAll()),
          readDisk: () => Object.keys(loadSessionMeta(file)).sort(),
          validSeed: JSON.stringify({ "disk-entry": { title: "Disk" } }),
          expectedAfterRepair: ["disk-entry", "pending-1", "pending-2"],
        };
      },
    ],
    [
      "open-sessions.json",
      (file: string) => {
        const store = createLocalOpenSessionsStore(file);
        return {
          mutate: (v: string) => store.upsert(wsRoot("/w"), { sessionId: sid(v), cwd: absPath("/w") }),
          held: () =>
            store
              .getForWorkspace(wsRoot("/w"))
              .map((s) => s.sessionId)
              .reverse(),
          readDisk: () => (loadOpenSessions(file)["/w"] ?? []).map((s) => s.sessionId).sort(),
          validSeed: JSON.stringify({ "/w": [{ sessionId: "disk-entry", cwd: "/w" }] }),
          expectedAfterRepair: ["disk-entry", "pending-1", "pending-2"],
        };
      },
    ],
  ])(
    "%s uses strict transaction reads: corrupt JSON or non-ENOENT read errors never clobber disk and preserve pending changes",
    (name, open) => {
      const file = path.join(mk(), name);
      const corruptContent = "secret-private-token";
      fs.writeFileSync(file, corruptContent, "utf8");
      const messages: string[] = [];
      const stop = onStateWriteError((m) => messages.push(m));
      try {
        const store = open(file);
        store.mutate("pending-1");
        expect(fs.readFileSync(file, "utf8")).toBe(corruptContent);
        expect(store.held()).toEqual(["pending-1"]);
        expect(messages).toHaveLength(1);
        expect(messages[0]).not.toContain("secret-private-token");
        expect(messages[0]).toContain(`Invalid JSON in ${name}`);

        fs.writeFileSync(file, store.validSeed, "utf8");
        const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (String(target) === file) throw errno("EACCES");
          return (fs.readFileSync as unknown as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
        });
        readSpy.mockRestore();
        const origReadFileSync = fs.readFileSync;
        const eaccesSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (String(target) === file) throw errno("EACCES");
          return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
        });
        try {
          store.mutate("pending-2");
        } finally {
          eaccesSpy.mockRestore();
        }
        expect(fs.readFileSync(file, "utf8")).toBe(store.validSeed);
        expect(store.held()).toEqual(["pending-1", "pending-2"]);
        expect(messages).toHaveLength(1);

        store.mutate("pending-2");
        expect(store.readDisk()).toEqual(store.expectedAfterRepair);
      } finally {
        stop();
      }
    },
  );

  it.runIf(isPosix).each([
    [
      "history.json",
      (file: string) => {
        const store = createLocalHistoryStore(file, () => 1);
        return {
          mutate: (v: string) => {
            store.record(v, "/w");
            store.flushSync?.();
          },
          dispose: () => store.dispose?.(),
        };
      },
    ],
    [
      "sessions.json",
      (file: string) => {
        const store = createLocalSessionMetaStore(file);
        return {
          mutate: (v: string) => store.setSessionTitleOverride(sid("s-1"), v),
          dispose: () => store.dispose?.(),
        };
      },
    ],
    [
      "open-sessions.json",
      (file: string) => {
        const store = createLocalOpenSessionsStore(file);
        return {
          mutate: (v: string) => store.upsert(wsRoot("/w"), { sessionId: sid(v), cwd: absPath("/w") }),
          dispose: () => store.dispose?.(),
        };
      },
    ],
  ])("%s strict transaction reads refuse to overwrite a dangling symlink", (name, open) => {
    const linkFile = path.join(mk(), name);
    fs.symlinkSync(path.join(mk(), "unmounted-target.json"), linkFile);
    const messages: string[] = [];
    const stop = onStateWriteError((m) => messages.push(m));
    const store = open(linkFile);
    try {
      store.mutate("pending-link");
      expect(fs.lstatSync(linkFile).isSymbolicLink()).toBe(true);
      expect(messages).toHaveLength(1);
    } finally {
      store.dispose();
      stop();
    }
  });

  it.each([
    [
      "history.json",
      (file: string) => {
        const a = createLocalHistoryStore(file, () => 100, { retryDelaysMs: [10, 20, 40] });
        a.record("seed", "/w");
        a.flushSync?.();
        const b = createLocalHistoryStore(file, () => 200, { retryDelaysMs: [10, 20, 40] });
        return {
          writerB: () => {
            b.record("from-b", "/w");
            b.record("from-b", "/w");
          },
          heldB: () => b.list("/w").map((e) => e.text),
          expectedHeldB: ["seed", "from-b"],
          commitAWhileHoldingLock: () => {
            const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ text: string; ts: number; cwd: string }>;
            raw.push({ text: "from-a", ts: 150, cwd: "/w" });
            writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
          },
          flushB: () => b.flush!(500),
          readDisk: () => loadPromptHistory(file).map((e) => e.text),
          expectedDisk: ["seed", "from-a", "from-b"],
        };
      },
    ],
    [
      "sessions.json",
      (file: string) => {
        const a = createLocalSessionMetaStore(file, { retryDelaysMs: [10, 20, 40] });
        a.setSessionMeta(sid("s-1"), { title: "Initial", color: "red", modeId: "plan" });
        const b = createLocalSessionMetaStore(file, { retryDelaysMs: [10, 20, 40] });
        return {
          writerB: () => {
            b.setSessionMeta(sid("s-1"), { color: undefined, thoughtLevel: "high" });
            b.setSessionMeta(sid("s-b"), { title: "Only B" });
          },
          heldB: () => b.getAll(),
          expectedHeldB: {
            "s-1": { title: "Initial", modeId: "plan", thoughtLevel: "high" },
            "s-b": { title: "Only B" },
          },
          commitAWhileHoldingLock: () => {
            const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
            raw["s-1"] = { ...raw["s-1"], title: "Updated by A" };
            raw["s-a"] = { title: "Only A" };
            writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
          },
          flushB: () => b.flush!(500),
          readDisk: () => loadSessionMeta(file),
          expectedDisk: {
            "s-1": { title: "Updated by A", modeId: "plan", thoughtLevel: "high" },
            "s-a": { title: "Only A" },
            "s-b": { title: "Only B" },
          },
        };
      },
    ],
    [
      "open-sessions.json",
      (file: string) => {
        const a = createLocalOpenSessionsStore(file, { retryDelaysMs: [10, 20, 40] });
        a.upsert(wsRoot("/w"), { sessionId: sid("s-closed"), cwd: absPath("/w") });
        a.upsert(wsRoot("/w"), { sessionId: sid("s-keep"), cwd: absPath("/w") });
        const b = createLocalOpenSessionsStore(file, { retryDelaysMs: [10, 20, 40] });
        return {
          writerB: () => {
            b.upsert(wsRoot("/w"), { sessionId: sid("s-b"), cwd: absPath("/w") });
            b.upsert(
              wsRoot("/w"),
              { sessionId: sid("s-closed"), cwd: absPath("/w"), title: "Stale title" },
              { ifPresent: true },
            );
          },
          heldB: () => b.getForWorkspace(wsRoot("/w")).map((s) => s.sessionId),
          expectedHeldB: ["s-closed", "s-b", "s-keep"],
          commitAWhileHoldingLock: () => {
            const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
              string,
              Array<{ sessionId: string; cwd: string }>
            >;
            raw["/w"] = [
              { sessionId: "s-a", cwd: "/w" },
              ...(raw["/w"] ?? []).filter((s) => s.sessionId !== "s-closed"),
            ];
            writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
          },
          flushB: () => b.flush!(500),
          readDisk: () => (loadOpenSessions(file)["/w"] ?? []).map((s) => s.sessionId),
          expectedDisk: ["s-b", "s-a", "s-keep"],
        };
      },
    ],
  ])("%s preserves both writers' changes across a held lock barrier without blocking", async (name, setup) => {
    const file = path.join(mk(), name);
    const ctx = setup(file);

    const lockA = tryAcquireFileLock(file);
    expect(lockA.status).toBe("acquired");
    if (lockA.status !== "acquired") return;

    try {
      ctx.writerB();
      expect(ctx.heldB()).toEqual(ctx.expectedHeldB);

      ctx.commitAWhileHoldingLock();
    } finally {
      expect(lockA.handle.release()).toBe(true);
    }

    expect(await ctx.flushB()).toBe(true);
    expect(ctx.readDisk()).toEqual(ctx.expectedDisk);
    expect(fs.readdirSync(path.dirname(file))).toEqual([name]);
  });

  it("exhausted lock retries retain pending ops, report once, and commit on the next mutation", async () => {
    const file = path.join(mk(), "history.json");
    const messages: string[] = [];
    const stop = onStateWriteError((m) => messages.push(m));
    const held = tryAcquireFileLock(file);
    expect(held.status).toBe("acquired");
    if (held.status !== "acquired") return;

    try {
      const store = createLocalHistoryStore(file, () => 100, { retryDelaysMs: [5, 5] });
      store.record("first", "/w");
      store.record("second", "/w");
      expect(store.list("/w").map((e) => e.text)).toEqual(["first", "second"]);

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages[0]).toContain("history.json");

      expect(await store.flush!(30)).toBe(false);

      held.handle.release();
      store.record("third", "/w");
      store.flushSync?.();
      expect(loadPromptHistory(file).map((e) => e.text)).toEqual(["first", "second", "third"]);
      expect(messages).toHaveLength(1);
    } finally {
      held.handle.release();
      stop();
    }
  });

  it("coalesces history bursts on a single 25ms timer without starvation, handles concurrency, contention, failures, flush, and disposal, while keeping metadata/open-sessions immediate", async () => {
    vi.useFakeTimers();
    try {
      const dir = mk();
      const histFile = path.join(dir, "history.json");
      const metaFile = path.join(dir, "sessions.json");
      const openFile = path.join(dir, "open-sessions.json");

      const meta = createLocalSessionMetaStore(metaFile);
      meta.setSessionTitleOverride(sid("s-1"), "Immediate");
      expect(loadSessionMeta(metaFile)[sid("s-1")]?.title).toBe("Immediate");
      const open = createLocalOpenSessionsStore(openFile);
      open.upsert(wsRoot("/w"), { sessionId: sid("s-1"), cwd: absPath("/w") });
      expect(loadOpenSessions(openFile)["/w"]?.map((s) => s.sessionId)).toEqual(["s-1"]);

      const writes: number[] = [];
      let now = 1000;
      const store = createLocalHistoryStore(histFile, () => ++now, {
        hooks: { beforeWrite: () => writes.push(Date.now()) },
      });
      store.record("p1", "/w");
      expect(store.list("/w").map((e) => e.text)).toEqual(["p1"]);
      expect(fs.existsSync(histFile)).toBe(false);
      expect(writes).toHaveLength(0);

      vi.advanceTimersByTime(10);
      store.record("p2", "/w");
      vi.advanceTimersByTime(10);
      store.record("p3", "/w");
      expect(store.list("/w").map((e) => e.text)).toEqual(["p1", "p2", "p3"]);
      expect(writes).toHaveLength(0);

      vi.advanceTimersByTime(5);
      expect(writes).toHaveLength(1);
      expect(loadPromptHistory(histFile).map((e) => e.text)).toEqual(["p1", "p2", "p3"]);
      expect(vi.getTimerCount()).toBe(0);

      const storeB = createLocalHistoryStore(histFile, () => ++now);
      store.record("from-a", "/w");
      vi.advanceTimersByTime(10);
      storeB.record("from-b", "/w");
      vi.advanceTimersByTime(15);
      expect(loadPromptHistory(histFile).map((e) => e.text)).toEqual(["p1", "p2", "p3", "from-a"]);
      vi.advanceTimersByTime(10);
      expect(loadPromptHistory(histFile).map((e) => e.text)).toEqual(["p1", "p2", "p3", "from-a", "from-b"]);
      expect(vi.getTimerCount()).toBe(0);

      const writesBeforeFlush = writes.length;
      store.record("before-sync-flush", "/w");
      expect(vi.getTimerCount()).toBe(1);
      expect(store.flushSync?.()).toBe(true);
      expect(writes).toHaveLength(writesBeforeFlush + 1);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(50);
      expect(writes).toHaveLength(writesBeforeFlush + 1);

      store.record("before-async-flush", "/w");
      expect(vi.getTimerCount()).toBe(1);
      expect(await store.flush?.(500)).toBe(true);
      expect(writes).toHaveLength(writesBeforeFlush + 2);
      expect(vi.getTimerCount()).toBe(0);

      const held = tryAcquireFileLock(histFile);
      expect(held.status).toBe("acquired");
      if (held.status !== "acquired") return;
      store.record("contended", "/w");
      vi.advanceTimersByTime(25);
      expect(loadPromptHistory(histFile).map((e) => e.text)).not.toContain("contended");
      held.handle.release();
      vi.advanceTimersByTime(15);
      expect(loadPromptHistory(histFile).map((e) => e.text)).toContain("contended");

      const heldForFlush = tryAcquireFileLock(histFile);
      expect(heldForFlush.status).toBe("acquired");
      if (heldForFlush.status !== "acquired") return;
      store.record("contended-after-flush-timeout", "/w");
      const flushPromise = store.flush?.(30);
      vi.advanceTimersByTime(30);
      expect(await flushPromise).toBe(false);
      expect(loadPromptHistory(histFile).map((e) => e.text)).not.toContain("contended-after-flush-timeout");
      heldForFlush.handle.release();
      vi.advanceTimersByTime(15);
      expect(loadPromptHistory(histFile).map((e) => e.text)).toContain("contended-after-flush-timeout");

      const errors: string[] = [];
      const stopErrors = onStateWriteError((m) => errors.push(m));
      try {
        const failSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
          throw errno("ENOSPC");
        });
        store.record("failed-first", "/w");
        vi.advanceTimersByTime(25);
        failSpy.mockRestore();
        expect(errors).toHaveLength(1);
        expect(loadPromptHistory(histFile).map((e) => e.text)).not.toContain("failed-first");

        store.record("retry-second", "/w");
        vi.advanceTimersByTime(25);
        expect(
          loadPromptHistory(histFile)
            .map((e) => e.text)
            .slice(-2),
        ).toEqual(["failed-first", "retry-second"]);
      } finally {
        stopErrors();
      }

      const writesBeforeDispose = writes.length;
      store.record("dropped-on-dispose", "/w");
      expect(vi.getTimerCount()).toBe(1);
      store.dispose?.();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(100);
      store.record("after-dispose", "/w");
      expect(store.flushSync?.()).toBe(false);
      expect(await store.flush?.(100)).toBe(false);
      vi.advanceTimersByTime(100);
      expect(writes).toHaveLength(writesBeforeDispose);
      expect(loadPromptHistory(histFile).map((e) => e.text)).not.toContain("dropped-on-dispose");
      expect(loadPromptHistory(histFile).map((e) => e.text)).not.toContain("after-dispose");

      storeB.dispose?.();
      meta.dispose?.();
      open.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit bounded flush keeps Node alive through completion and deadline while ordinary retry timers stay unref'd", async () => {
    const runChild = (
      script: string,
      onStdout?: (chunk: string) => void,
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (buf: Buffer) => {
          const text = buf.toString("utf8");
          stdout += text;
          onStdout?.(text);
        });
        child.stderr.on("data", (buf: Buffer) => {
          stderr += buf.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const deadlineFile = path.join(mk(), "history.json");
    const deadlineLock = tryAcquireFileLock(deadlineFile);
    expect(deadlineLock.status).toBe("acquired");
    if (deadlineLock.status !== "acquired") return;
    try {
      const res = await runChild(`
        import { createLocalHistoryStore } from "./src/store/local-history.ts";
        const store = createLocalHistoryStore(${JSON.stringify(deadlineFile)}, () => 1, { retryDelaysMs: [10] });
        store.record("deadline-entry", "/w");
        const ok = await store.flush(80);
        process.stdout.write("FLUSH:" + ok + "\\n");
      `);
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("FLUSH:false");
    } finally {
      deadlineLock.handle.release();
    }

    const commitFile = path.join(mk(), "history.json");
    const commitLock = tryAcquireFileLock(commitFile);
    expect(commitLock.status).toBe("acquired");
    if (commitLock.status !== "acquired") return;
    let released = false;
    try {
      const res = await runChild(
        `
          import { createLocalHistoryStore } from "./src/store/local-history.ts";
          const store = createLocalHistoryStore(${JSON.stringify(commitFile)}, () => 1, { retryDelaysMs: [10] });
          store.record("committed-on-flush", "/w");
          process.stdout.write("WAITING\\n");
          const ok = await store.flush(5000);
          process.stdout.write("FLUSH:" + ok + "\\n");
        `,
        (chunk) => {
          if (!released && chunk.includes("WAITING")) {
            released = true;
            commitLock.handle.release();
          }
        },
      );
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("FLUSH:true");
      expect(loadPromptHistory(commitFile).map((e) => e.text)).toEqual(["committed-on-flush"]);
    } finally {
      commitLock.handle.release();
    }

    const unrefFile = path.join(mk(), "history.json");
    const unrefLock = tryAcquireFileLock(unrefFile);
    expect(unrefLock.status).toBe("acquired");
    if (unrefLock.status !== "acquired") return;
    try {
      const res = await runChild(`
        import { createLocalHistoryStore } from "./src/store/local-history.ts";
        const store = createLocalHistoryStore(${JSON.stringify(unrefFile)}, () => 1, { retryDelaysMs: [60000] });
        store.record("unref-entry", "/w");
        process.stdout.write("APPLIED\\n");
      `);
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("APPLIED");
    } finally {
      unrefLock.handle.release();
    }
  });
});

describe("per-file state lock (state-lock.ts)", () => {
  const LOCK_PIDS = [101, 102, 103] as const;
  const LOCK_GRACE_MS = 500;
  const CLOCK_STEPS = [1, 249, 250, 499, 500] as const;
  const LIVENESS_STATES = [true, false, undefined] as const;

  type LockOwnerModel =
    | { kind: "valid"; pid: number; token: string; handle: FileLockHandle; createdAt: number }
    | { kind: "incomplete"; createdAt: number }
    | null;

  interface LockModel {
    pids: Map<number, boolean | undefined>;
    owner: LockOwnerModel;
    staleHandles: FileLockHandle[];
    writes: string[];
    executed: number;
    trace: string[];
    clock: ReturnType<typeof modelClock>;
  }

  function lockOptions(model: LockModel, pid: number) {
    return {
      pid,
      now: model.clock.now,
      creatingGraceMs: LOCK_GRACE_MS,
      isPidAlive: (candidate: number) => model.pids.get(candidate),
    };
  }

  function lockCommand(
    pidIndex: number,
    choice: number,
  ): fc.Command<LockModel, string> & { [fc.cloneMethod](): fc.Command<LockModel, string> } {
    let label = "";
    return {
      [fc.cloneMethod]: () => lockCommand(pidIndex, choice),
      check: () => true,
      toString: () => label,
      run(model, file) {
        const pid = LOCK_PIDS[pidIndex % LOCK_PIDS.length]!;
        const options: string[] = ["acquire", "setLiveness", "advanceClock"];
        if (model.owner === null) {
          options.push("acquire", "writeIncomplete");
        } else if (model.owner.kind === "valid") {
          options.push("release", "acquire");
          if (model.pids.get(model.owner.pid) === true) options.push("writeData");
          if (model.pids.get(model.owner.pid) === false) options.push("reclaimReplace", "reclaimReplace");
        } else if (model.clock.now() - model.owner.createdAt >= LOCK_GRACE_MS) {
          options.push("acquire", "reclaimReplace", "reclaimReplace");
        }
        if (model.staleHandles.length > 0) options.push("releaseStale");

        const action = options[choice % options.length]!;
        label = `${action}(${pid},${choice})`;
        model.executed++;
        model.trace.push(label);

        switch (action) {
          case "acquire": {
            const res = tryAcquireFileLock(file, lockOptions(model, pid));
            const canReclaim =
              model.owner === null ||
              (model.owner.kind === "valid" && model.pids.get(model.owner.pid) === false) ||
              (model.owner.kind === "incomplete" && model.clock.now() - model.owner.createdAt >= LOCK_GRACE_MS);
            if (canReclaim) {
              assert.equal(res.status, "acquired");
              if (model.owner?.kind === "valid") model.staleHandles.push(model.owner.handle);
              model.owner = {
                kind: "valid",
                pid,
                token: res.handle.token,
                handle: res.handle,
                createdAt: model.clock.now(),
              };
            } else {
              assert.equal(res.status, "busy");
              if (model.owner?.kind === "valid") assert.equal(res.ownerPid, model.owner.pid);
            }
            break;
          }
          case "release": {
            assert.equal(model.owner?.kind, "valid");
            assert.equal(model.owner.handle.release(), true);
            model.staleHandles.push(model.owner.handle);
            model.owner = null;
            break;
          }
          case "releaseStale": {
            const stale = model.staleHandles[choice % model.staleHandles.length]!;
            assert.equal(stale.release(), false);
            break;
          }
          case "setLiveness": {
            const state = LIVENESS_STATES[choice % LIVENESS_STATES.length];
            model.pids.set(pid, state);
            break;
          }
          case "advanceClock": {
            model.clock.advance(CLOCK_STEPS[choice % CLOCK_STEPS.length]!);
            break;
          }
          case "writeIncomplete": {
            const lock = lockPathFor(file);
            fs.writeFileSync(lock, "");
            const created = new Date(model.clock.now());
            fs.utimesSync(lock, created, created);
            model.owner = { kind: "incomplete", createdAt: model.clock.now() };
            break;
          }
          case "reclaimReplace": {
            const excludePid = model.owner?.kind === "valid" ? model.owner.pid : -1;
            const contenders = LOCK_PIDS.filter((candidate) => candidate !== excludePid);
            const loserPid = contenders[0]!;
            const winnerPid = contenders[1]!;
            const replace = vi.fn(() => {
              model.pids.set(winnerPid, true);
              return tryAcquireFileLock(file, lockOptions(model, winnerPid));
            });
            const loser = tryAcquireFileLock(file, {
              ...lockOptions(model, loserPid),
              beforeReclaim: replace,
            });
            assert.equal(loser.status, "busy");
            assert.equal(replace.mock.results.length, 1);
            const winner = replace.mock.results[0]!.value;
            assert.equal(winner.status, "acquired");
            if (model.owner?.kind === "valid") model.staleHandles.push(model.owner.handle);
            model.owner = {
              kind: "valid",
              pid: winnerPid,
              token: winner.handle.token,
              handle: winner.handle,
              createdAt: model.clock.now(),
            };
            break;
          }
          case "writeData": {
            assert.equal(model.owner?.kind, "valid");
            const entry = `${model.owner.pid}:${model.executed}`;
            const current: string[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
            current.push(entry);
            writeFileAtomic(file, JSON.stringify(current));
            model.writes.push(entry);
            assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), model.writes);
            break;
          }
        }

        if (model.owner === null) {
          assert.equal(fs.existsSync(lockPathFor(file)), false);
        } else if (model.owner.kind === "valid") {
          assert.deepEqual(readOwner(file), {
            pid: model.owner.pid,
            token: model.owner.token,
            createdAt: model.owner.createdAt,
          });
        } else {
          assert.equal(fs.existsSync(lockPathFor(file)), true);
        }
      },
    };
  }

  it("matches an independent model of file lock ownership, reclaim and cleanup", () => {
    const command = fc
      .tuple(fc.nat(LOCK_PIDS.length - 1), fc.nat(41))
      .map(([pidIndex, choice]) => lockCommand(pidIndex, choice));
    const counts: number[] = [];
    const traces: string[][] = [];
    const runModel = (options: ReturnType<typeof modelRunOptions>) =>
      fc.assert(
        fc.property(longCommands(command), (commands) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-lock-model-"));
          const file = path.join(dir, "state.json");
          const clock = modelClock();
          const model: LockModel = {
            pids: new Map(LOCK_PIDS.map((pid) => [pid, true])),
            owner: null,
            staleHandles: [],
            writes: [],
            executed: 0,
            trace: [],
            clock,
          };
          try {
            fc.modelRun(() => ({ model, real: file }), commands);
            if (model.owner?.kind === "valid") {
              assert.equal(model.owner.handle.release(), true);
            } else if (model.owner?.kind === "incomplete") {
              model.clock.advance(LOCK_GRACE_MS);
              const cleanup = tryAcquireFileLock(file, lockOptions(model, LOCK_PIDS[0]));
              assert.equal(cleanup.status, "acquired");
              assert.equal(cleanup.handle.release(), true);
            }
            assert.deepEqual(fs.readdirSync(dir), model.writes.length > 0 ? ["state.json"] : []);
            counts.push(model.executed);
            traces.push(model.trace);
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }),
        options,
      );
    runModel(modelRunOptions());
    if (!process.env.FC_PATH) {
      expect(Math.min(...counts)).toBeGreaterThanOrEqual(50);
      expect(Math.max(...counts)).toBeLessThanOrEqual(100);
      const firstTrace = traces[0];
      traces.length = 0;
      runModel(modelRunOptions({ numRuns: 1 }));
      expect(traces[0]).toEqual(firstTrace);
    }
  });

  it("rejects an old handle after the same PID acquires a new token", () => {
    const file = path.join(mk(), "sessions.json");
    const clock = modelClock();
    const first = tryAcquireFileLock(file, { now: clock.now });
    assert.equal(first.status, "acquired");
    fs.rmSync(first.handle.lockPath, { recursive: true });
    const replacement = tryAcquireFileLock(file, { now: clock.now });
    assert.equal(replacement.status, "acquired");
    expect(first.handle.release()).toBe(false);
    expect(readOwner(file)).toMatchObject({ pid: process.pid, token: replacement.handle.token });
    expect(replacement.handle.release()).toBe(true);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  function readOwner(file: string) {
    const lock = lockPathFor(file);
    return JSON.parse(fs.readFileSync(fs.statSync(lock).isDirectory() ? path.join(lock, "owner") : lock, "utf8"));
  }

  function lockFixture(incomplete: boolean) {
    const file = path.join(mk(), "history.json");
    const lock = lockPathFor(file);
    const clock = modelClock();
    const owner = { pid: 4242, token: "original", createdAt: clock.now() };
    fs.writeFileSync(lock, incomplete ? "" : JSON.stringify(owner));
    const created = new Date(clock.now());
    fs.utimesSync(lock, created, created);
    const options = { now: clock.now, creatingGraceMs: 500, isPidAlive: (pid: number) => pid !== owner.pid };
    return { file, clock, options, owner };
  }

  it.each([true, undefined])("keeps an old lock when PID liveness is %s", (alive) => {
    const { file, clock, options, owner } = lockFixture(false);
    clock.advance(365 * 24 * 60 * 60 * 1000);
    const result = tryAcquireFileLock(file, { ...options, isPidAlive: () => alive });
    expect(result).toEqual({ status: "busy", ownerPid: owner.pid });
    expect(readOwner(file)).toEqual(owner);
  });

  it.each(["dead", "incomplete"])("reclaims a %s lock at the first eligible instant", (kind) => {
    const { file, clock, options } = lockFixture(kind === "incomplete");
    if (kind === "incomplete") {
      clock.advance(options.creatingGraceMs - 1);
      expect(tryAcquireFileLock(file, options)).toEqual({ status: "busy" });
      clock.advance(1);
    }
    const result = tryAcquireFileLock(file, options);
    assert.equal(result.status, "acquired");
    expect(readOwner(file)).toMatchObject({ token: result.handle.token, createdAt: clock.now() });
    expect(result.handle.release()).toBe(true);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it.each(["dead", "incomplete"])("preserves a replacement published during reclaim of a %s lock", (kind) => {
    const { file, clock, options } = lockFixture(kind === "incomplete");
    clock.advance(options.creatingGraceMs);
    const replace = vi.fn(() => tryAcquireFileLock(file, { ...options, pid: 1111 }));
    const loser = tryAcquireFileLock(file, { ...options, pid: 2222, beforeReclaim: replace });
    expect(loser.status).toBe("busy");
    expect(replace).toHaveBeenCalledOnce();
    const winner = replace.mock.results[0]!.value;
    assert.equal(winner.status, "acquired");
    expect(readOwner(file)).toEqual({ pid: 1111, token: winner.handle.token, createdAt: clock.now() });
    expect(winner.handle.release()).toBe(true);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it("publishes complete owner metadata atomically when hardlinks are unsupported and fails closed if rename is also unsupported", () => {
    const file = path.join(mk(), "sessions.json");
    const lockPath = lockPathFor(file);

    const linkSpy = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw errno("ENOTSUP");
    });
    const origWriteSync = fs.writeSync;
    const competitorBox: { result: ReturnType<typeof tryAcquireFileLock> | null } = { result: null };
    let intercepted = false;
    const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation((...args) => {
      if (!intercepted) {
        intercepted = true;
        competitorBox.result = tryAcquireFileLock(file, {
          pid: 2222,
          now: () => 2000,
          creatingGraceMs: 500,
          isPidAlive: () => true,
        });
      }
      return (origWriteSync as (...a: unknown[]) => number).apply(fs, args);
    });

    try {
      const owner1 = tryAcquireFileLock(file, {
        pid: 1111,
        now: () => 1000,
        creatingGraceMs: 500,
        isPidAlive: () => true,
      });

      expect(owner1.status === "acquired" && competitorBox.result?.status === "acquired").toBe(false);
      expect(competitorBox.result?.status).toBe("acquired");
      expect(owner1).toEqual({ status: "busy", ownerPid: 2222 });

      if (competitorBox.result?.status === "acquired") {
        expect(fs.lstatSync(lockPath).isDirectory()).toBe(true);
        const laterContender = tryAcquireFileLock(file, {
          pid: 3333,
          now: () => 100_000,
          creatingGraceMs: 500,
          isPidAlive: () => true,
        });
        expect(laterContender).toEqual({ status: "busy", ownerPid: 2222 });
        expect(competitorBox.result.handle.release()).toBe(true);
        expect(fs.existsSync(lockPath)).toBe(false);
      }

      const deadDirOwner = tryAcquireFileLock(file, { pid: 777777, now: () => 1000 });
      expect(deadDirOwner.status).toBe("acquired");
      const reclaimed = tryAcquireFileLock(file, {
        pid: 4444,
        now: () => 1001,
        isPidAlive: (p) => p !== 777777,
      });
      expect(reclaimed.status).toBe("acquired");
      if (reclaimed.status === "acquired") {
        expect(reclaimed.handle.release()).toBe(true);
      }

      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
        throw errno("ENOTSUP");
      });
      const messages: string[] = [];
      const stop = onStateWriteError((m) => messages.push(m));
      try {
        const histFile = path.join(mk(), "history.json");
        const store = createLocalHistoryStore(histFile, () => 1);
        store.record("unsaved-entry", "/w");
        store.flushSync?.();
        expect(store.list("/w").map((e) => e.text)).toEqual(["unsaved-entry"]);
        expect(fs.existsSync(histFile)).toBe(false);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain("history.json");
      } finally {
        stop();
        renameSpy.mockRestore();
      }
    } finally {
      writeSpy.mockRestore();
      linkSpy.mockRestore();
    }
  });

  it("recovers a dead reclaim gate without deleting a newer live gate via check-unlink races", () => {
    const dir = mk();
    const file = path.join(dir, "open-sessions.json");
    const lockPath = lockPathFor(file);
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 888888, token: "stale-dead", createdAt: 1 })}\n`);

    const origUnlinkSync = fs.unlinkSync;
    const crashSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      const p = String(target);
      if (p === lockPath || (p.includes(".reclaim.") && !p.endsWith(".tmp"))) {
        throw errno("EIO");
      }
      return origUnlinkSync.call(fs, target);
    });
    try {
      expect(() => tryAcquireFileLock(file, { pid: 777777, isPidAlive: (p) => p !== 888888 })).toThrow();
    } finally {
      crashSpy.mockRestore();
    }

    const gateEntry = fs.readdirSync(dir).find((name) => name.includes(".reclaim.") && !name.endsWith(".tmp"));
    expect(gateEntry).toBeDefined();
    const gatePath = path.join(dir, gateEntry!);
    const deadGateRaw = fs.readFileSync(gatePath, "utf8");
    expect(JSON.parse(deadGateRaw).pid).toBe(777777);

    const liveGatePayload = `${JSON.stringify({ pid: 4444, token: "live-gate-d", createdAt: Date.now() })}\n`;
    let swapped = false;
    const res = tryAcquireFileLock(file, {
      pid: 3333,
      isPidAlive: (p) => p !== 888888 && p !== 777777,
      beforeReclaim: (target?: string) => {
        if (target === gatePath && !swapped) {
          swapped = true;
          fs.writeFileSync(gatePath, liveGatePayload, "utf8");
        }
      },
    });
    expect(swapped).toBe(true);
    expect(res.status).toBe("busy");
    expect(fs.existsSync(gatePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(gatePath, "utf8")).token).toBe("live-gate-d");

    fs.writeFileSync(gatePath, deadGateRaw, "utf8");
    const recovered = tryAcquireFileLock(file, {
      pid: 5555,
      isPidAlive: (p) => p !== 888888 && p !== 777777,
    });
    expect(recovered.status).toBe("acquired");
    if (recovered.status === "acquired") {
      expect(recovered.handle.release()).toBe(true);
    }
  });

  it.runIf(isPosix)("treats dangling and live symlinks at lockPath as corrupt and reclaims them after grace", () => {
    const dir = mk();
    const file = path.join(dir, "sessions.json");
    const lockPath = lockPathFor(file);

    fs.symlinkSync(path.join(dir, "nonexistent-target"), lockPath);
    const danglingMtime = fs.lstatSync(lockPath).mtimeMs;
    expect(tryAcquireFileLock(file, { now: () => danglingMtime + 100, creatingGraceMs: 500 }).status).toBe("busy");
    const afterDangling = tryAcquireFileLock(file, { now: () => danglingMtime + 1000, creatingGraceMs: 500 });
    expect(afterDangling.status).toBe("acquired");
    if (afterDangling.status === "acquired") {
      expect(afterDangling.handle.release()).toBe(true);
    }

    const decoy = path.join(dir, "decoy.json");
    fs.writeFileSync(decoy, `${JSON.stringify({ pid: process.pid, token: "decoy", createdAt: 1 })}\n`, "utf8");
    fs.symlinkSync(decoy, lockPath);
    const liveLinkMtime = fs.lstatSync(lockPath).mtimeMs;
    const afterLiveLink = tryAcquireFileLock(file, {
      now: () => liveLinkMtime + 1000,
      creatingGraceMs: 500,
      isPidAlive: () => true,
    });
    expect(afterLiveLink.status).toBe("acquired");
    expect(fs.existsSync(decoy)).toBe(true);
    if (afterLiveLink.status === "acquired") {
      expect(afterLiveLink.handle.release()).toBe(true);
    }
  });

  it("treats EISDIR/ENOTDIR races during lock inspection as busy instead of throwing", () => {
    const file = path.join(mk(), "history.json");
    const lockPath = lockPathFor(file);
    fs.writeFileSync(lockPath, "placeholder", "utf8");

    const origReadFileSync = fs.readFileSync;
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
      if (String(target) === lockPath) {
        throw errno("EISDIR");
      }
      return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
    });
    try {
      expect(tryAcquireFileLock(file)).toEqual({ status: "busy" });
    } finally {
      readSpy.mockRestore();
    }
  });

  it("retries Windows directory-lock release on transient EPERM/EBUSY and treats EBUSY contention as busy", () => {
    withPlatform("win32", () => {
      const file = path.join(mk(), "open-sessions.json");
      const lockPath = lockPathFor(file);
      const linkSpy = vi.spyOn(fs, "linkSync").mockImplementation(() => {
        throw errno("EPERM");
      });
      const origRenameSync = fs.renameSync;
      try {
        const acquired = tryAcquireFileLock(file, { pid: 1111, isPidAlive: () => true });
        expect(acquired.status).toBe("acquired");
        if (acquired.status !== "acquired") return;

        let releaseAttempts = 0;
        const releaseSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (String(from) === lockPath && releaseAttempts < 2) {
            releaseAttempts += 1;
            throw errno(releaseAttempts === 1 ? "EBUSY" : "EPERM");
          }
          return origRenameSync.call(fs, from, to);
        });
        try {
          expect(acquired.handle.release()).toBe(true);
          expect(releaseAttempts).toBe(2);
          expect(fs.existsSync(lockPath)).toBe(false);
        } finally {
          releaseSpy.mockRestore();
        }

        vi.useFakeTimers();
        const slow = tryAcquireFileLock(file);
        expect(slow.status).toBe("acquired");
        if (slow.status !== "acquired") return;
        const blocked = vi.spyOn(fs, "renameSync").mockImplementation(() => {
          throw errno("EACCES");
        });
        try {
          expect(slow.handle.release()).toBe(false);
          expect(fs.existsSync(lockPath)).toBe(true);
        } finally {
          blocked.mockRestore();
        }
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
        expect(fs.existsSync(lockPath)).toBe(false);

        const held = tryAcquireFileLock(file, { pid: 2222, isPidAlive: () => true });
        expect(held.status).toBe("acquired");
        if (held.status !== "acquired") return;
        const busySpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (String(to) === lockPath) {
            throw errno("EBUSY");
          }
          return origRenameSync.call(fs, from, to);
        });
        try {
          expect(tryAcquireFileLock(file, { pid: 3333, isPidAlive: () => true })).toEqual({
            status: "busy",
            ownerPid: 2222,
          });
        } finally {
          busySpy.mockRestore();
          expect(held.handle.release()).toBe(true);
        }

        const dead = tryAcquireFileLock(file, { pid: 999999 });
        expect(dead.status).toBe("acquired");
        const reclaimBusySpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (String(from) === lockPath) {
            throw errno("EBUSY");
          }
          return origRenameSync.call(fs, from, to);
        });
        try {
          expect(tryAcquireFileLock(file, { pid: 4444, isPidAlive: (p) => p !== 999999 })).toEqual({
            status: "busy",
            ownerPid: 999999,
          });
        } finally {
          reclaimBusySpy.mockRestore();
        }
        const reclaimed = tryAcquireFileLock(file, { pid: 4444, isPidAlive: (p) => p !== 999999 });
        expect(reclaimed.status).toBe("acquired");
        if (reclaimed.status === "acquired") {
          expect(reclaimed.handle.release()).toBe(true);
        }
      } finally {
        linkSpy.mockRestore();
      }
    });
  });

  it("bounds Windows releaseOwnedLock retries to 30s for transient inspection, busy removal, and reclaim gates while rechecking ownership", () => {
    withPlatform("win32", () => {
      vi.useFakeTimers();
      try {
        const file1 = path.join(mk(), "eventual.json");
        const lock1 = lockPathFor(file1);
        const h1 = tryAcquireFileLock(file1, { pid: 1001 });
        expect(h1.status).toBe("acquired");
        if (h1.status !== "acquired") return;

        const origReadFileSync = fs.readFileSync;
        const origUnlinkSync = fs.unlinkSync;
        let transientReads = 2;
        let busyUnlinks = 5;
        const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (String(target) === lock1 && transientReads > 0) {
            transientReads -= 1;
            throw errno("EBUSY");
          }
          return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
        });
        const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
          if (String(target) === lock1 && busyUnlinks > 0) {
            busyUnlinks -= 1;
            throw errno("EPERM");
          }
          return origUnlinkSync.call(fs, target);
        });
        try {
          expect(h1.handle.release()).toBe(false);
          expect(vi.getTimerCount()).toBe(1);
          vi.advanceTimersByTime(1000);
          expect(fs.existsSync(lock1)).toBe(false);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          readSpy.mockRestore();
          unlinkSpy.mockRestore();
        }

        const file2 = path.join(mk(), "replaced.json");
        const lock2 = lockPathFor(file2);
        const h2 = tryAcquireFileLock(file2, { pid: 2001 });
        expect(h2.status).toBe("acquired");
        if (h2.status !== "acquired") return;
        const blockRead = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (String(target) === lock2) throw errno("EBUSY");
          return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
        });
        try {
          expect(h2.handle.release()).toBe(false);
          expect(vi.getTimerCount()).toBe(1);
        } finally {
          blockRead.mockRestore();
        }
        const replacementOwner = { pid: 2002, token: "replacement-token", createdAt: Date.now() };
        fs.writeFileSync(lock2, `${JSON.stringify(replacementOwner)}\n`, "utf8");
        vi.advanceTimersByTime(100);
        expect(JSON.parse(fs.readFileSync(lock2, "utf8"))).toEqual(replacementOwner);
        expect(vi.getTimerCount()).toBe(0);

        const file3 = path.join(mk(), "perm-inspect.json");
        const lock3 = lockPathFor(file3);
        const h3 = tryAcquireFileLock(file3, { pid: 3001 });
        expect(h3.status).toBe("acquired");
        if (h3.status !== "acquired") return;
        const permRead = vi.spyOn(fs, "readFileSync").mockImplementation((target, ...rest) => {
          if (String(target) === lock3) throw errno("EBUSY");
          return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, target, ...rest) as string;
        });
        try {
          expect(h3.handle.release()).toBe(false);
          vi.advanceTimersByTime(29_999);
          expect(vi.getTimerCount()).toBe(1);
          vi.advanceTimersByTime(1);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          permRead.mockRestore();
        }

        const file4 = path.join(mk(), "perm-remove.json");
        const lock4 = lockPathFor(file4);
        const h4 = tryAcquireFileLock(file4, { pid: 4001 });
        expect(h4.status).toBe("acquired");
        if (h4.status !== "acquired") return;
        const permUnlink = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
          if (String(target) === lock4) throw errno("EACCES");
          return origUnlinkSync.call(fs, target);
        });
        try {
          expect(h4.handle.release()).toBe(false);
          vi.advanceTimersByTime(29_999);
          expect(vi.getTimerCount()).toBe(1);
          vi.advanceTimersByTime(1);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          permUnlink.mockRestore();
        }

        const file5 = path.join(mk(), "perm-gate.json");
        const lock5 = lockPathFor(file5);
        fs.writeFileSync(lock5, `${JSON.stringify({ pid: 999991, token: "dead-owner", createdAt: 1 })}\n`, "utf8");
        const gateUnlink = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
          if (String(target).includes(".reclaim.") && !String(target).endsWith(".tmp")) {
            throw errno("EBUSY");
          }
          return origUnlinkSync.call(fs, target);
        });
        try {
          const reclaimed = tryAcquireFileLock(file5, { pid: 5001, isPidAlive: (p) => p !== 999991 });
          expect(reclaimed.status).toBe("acquired");
          expect(vi.getTimerCount()).toBe(1);
          vi.advanceTimersByTime(29_999);
          expect(vi.getTimerCount()).toBe(1);
          vi.advanceTimersByTime(1);
          expect(vi.getTimerCount()).toBe(0);
          if (reclaimed.status === "acquired") {
            expect(reclaimed.handle.release()).toBe(true);
          }
        } finally {
          gateUnlink.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
