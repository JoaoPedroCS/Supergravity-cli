import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VALID_EFFORT_LEVELS, type EffortLevel } from "../../src/domain/models.js";
import {
  createLocalConfigStore,
  loadLocalConfig,
  resolveConfigPath,
  saveLocalConfig,
} from "../../src/store/local-config.js";

describe("local-config", () => {
  const roots: string[] = [];
  const mk = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-cfg-"));
    roots.push(d);
    return d;
  };
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  it("resolves config path under supergravity", () => {
    expect(resolveConfigPath({ XDG_STATE_HOME: "/x" })).toBe("/x/supergravity/config.json");
    expect(resolveConfigPath({}, "/home/a")).toBe(
      path.join("/home/a", ".local", "state", "supergravity", "config.json"),
    );
  });

  it("defaults to quotaEnabled true and stickyHeader true for missing/invalid content", () => {
    const dir = mk();
    const f = path.join(dir, "config.json");
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    for (const content of ["", "{nope", "[]", '{"quotaEnabled":"no","stickyHeader":"nope"}']) {
      fs.writeFileSync(f, content);
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    }
    fs.writeFileSync(f, '{"quotaEnabled":false,"stickyHeader":false}');
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false, stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed" });
  });

  it("saves atomically with 0700 dir and 0600 file", () => {
    const dir = path.join(mk(), "nested", "supergravity");
    const f = path.join(dir, "config.json");
    saveLocalConfig({ quotaEnabled: false, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" }, f);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(["config.json"]);
  });

  it("store persists across reloads", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    expect(store.get()).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    expect(store.setQuotaEnabled(false)).toEqual({ quotaEnabled: false, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: false, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    store.setQuotaEnabled(true);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
  });

  it("loads valid defaultEffort values and ignores invalid strings/numbers", () => {
    const f = path.join(mk(), "config.json");
    for (const effort of VALID_EFFORT_LEVELS) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: true, defaultEffort: effort }));
      expect(loadLocalConfig(f)).toEqual({
        quotaEnabled: true,
        stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
        defaultEffort: effort,
      });
    }
    for (const invalid of ["turbo", "", "HIGH", 42, null, true, {}]) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: false, defaultEffort: invalid }));
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    }
  });

  it("setDefaultEffort preserves quotaEnabled, setQuotaEnabled preserves defaultEffort, and undefined removes defaultEffort", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);

    expect(store.setDefaultEffort("high" as EffortLevel)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "high",
    });

    expect(store.setQuotaEnabled(false)).toEqual({
      quotaEnabled: false,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "high",
    });

    // Simulate an external sibling update before calling setDefaultEffort.
    saveLocalConfig({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed", defaultEffort: "high" }, f);
    expect(store.setDefaultEffort(undefined)).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    const rawOnDisk = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(rawOnDisk).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    expect("defaultEffort" in rawOnDisk).toBe(false);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
  });

  it("persists stickyHeader and autoCompactOverride, ignores invalid overrides, and preserves all fields across read-merge-write", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);

    expect(store.get().stickyHeader).toBe(true);
    expect(store.get().autoCompactOverride).toBeUndefined();

    expect(store.setStickyHeader(false)).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
    });
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
    });

    expect(store.setAutoCompactOverride("600k")).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      autoCompactOverride: "600K",
    });
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      autoCompactOverride: "600K",
    });

    // Invalid overrides via JSON or setter are ignored without clobbering valid values.
    for (const bad of ["off", "0", "-50", "0%", "150%", "50.5%", "abc", ""]) {
      expect(store.setAutoCompactOverride(bad)).toEqual({
        quotaEnabled: true,
        stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
        autoCompactOverride: "600K",
      });
    }

    fs.writeFileSync(
      f,
      JSON.stringify({
        quotaEnabled: false,
        stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
        defaultEffort: "medium",
        autoCompactOverride: "off",
      }),
    );
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "medium",
    });

    fs.writeFileSync(
      f,
      JSON.stringify({
        quotaEnabled: false,
        stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
        defaultEffort: "medium",
        autoCompactOverride: "150%",
      }),
    );
    expect(loadLocalConfig(f)).toEqual({
      quotaEnabled: false,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "medium",
    });

    // Simulate external sibling updates before each setter to verify read-merge-write preservation.
    saveLocalConfig(
      {
        quotaEnabled: false,
        stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
        defaultEffort: "high",
        autoCompactOverride: "80%",
      },
      f,
    );
    expect(store.setQuotaEnabled(true)).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "high",
      autoCompactOverride: "80%",
    });
    expect(store.setDefaultEffort("xhigh")).toEqual({
      quotaEnabled: true,
      stickyHeader: false, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "xhigh",
      autoCompactOverride: "80%",
    });
    expect(store.setStickyHeader(true)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "xhigh",
      autoCompactOverride: "80%",
    });
    expect(store.setAutoCompactOverride(undefined)).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "xhigh",
    });
    const rawAfterClear = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(rawAfterClear).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "xhigh",
    });
    expect("autoCompactOverride" in rawAfterClear).toBe(false);
    expect(createLocalConfigStore(f).get()).toEqual({
      quotaEnabled: true,
      stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed",
      defaultEffort: "xhigh",
    });
  });

  it("keeps the previous effort when setDefaultEffort receives an invalid value", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    store.setDefaultEffort("high");
    expect(store.setDefaultEffort("bogus" as never).defaultEffort).toBe("high");
    expect(createLocalConfigStore(f).get().defaultEffort).toBe("high");
  });

  it("keeps the previous override when setAutoCompactOverride receives 150%", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    store.setAutoCompactOverride("80%");
    expect(store.setAutoCompactOverride("150%").autoCompactOverride).toBe("80%");
  });

  it("loads a hand-edited autoCompactOverride of off as absent", () => {
    const f = path.join(mk(), "config.json");
    fs.writeFileSync(f, JSON.stringify({ autoCompactOverride: "off" }));
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, stickyHeader: true, fileIcons: "unicode", chatDetail: "detailed" });
    expect(createLocalConfigStore(f).get().autoCompactOverride).toBeUndefined();
  });

  it("loads invalid fileIcons/chatDetail as defaults and persists setters at 0600", () => {
    const f = path.join(mk(), "config.json");
    fs.writeFileSync(f, '{"fileIcons":"emoji","chatDetail":"loud"}');
    expect(loadLocalConfig(f)).toMatchObject({ fileIcons: "unicode", chatDetail: "detailed" });
    const store = createLocalConfigStore(f);
    store.setFileIcons("nerd");
    store.setChatDetail("focused");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(loadLocalConfig(f)).toMatchObject({ fileIcons: "nerd", chatDetail: "focused" });
  });
});
