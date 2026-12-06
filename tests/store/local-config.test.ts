import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VALID_EFFORT_LEVELS,
  createLocalConfigStore,
  loadLocalConfig,
  resolveConfigPath,
  saveLocalConfig,
  type EffortLevel,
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

  it("defaults to quotaEnabled true for missing/invalid content", () => {
    const dir = mk();
    const f = path.join(dir, "config.json");
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true });
    for (const content of ["", "{nope", "[]", '{"quotaEnabled":"no"}']) {
      fs.writeFileSync(f, content);
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true });
    }
    fs.writeFileSync(f, '{"quotaEnabled":false}');
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false });
  });

  it("saves atomically with 0700 dir and 0600 file", () => {
    const dir = path.join(mk(), "nested", "supergravity");
    const f = path.join(dir, "config.json");
    saveLocalConfig({ quotaEnabled: false }, f);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(["config.json"]);
  });

  it("store persists across reloads", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);
    expect(store.get()).toEqual({ quotaEnabled: true });
    expect(store.setQuotaEnabled(false)).toEqual({ quotaEnabled: false });
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: false });
    store.setQuotaEnabled(true);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true });
  });

  it("loads valid defaultEffort values and ignores invalid strings/numbers", () => {
    const f = path.join(mk(), "config.json");
    for (const effort of VALID_EFFORT_LEVELS) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: true, defaultEffort: effort }));
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, defaultEffort: effort });
    }
    for (const invalid of ["turbo", "", "HIGH", 42, null, true, {}]) {
      fs.writeFileSync(f, JSON.stringify({ quotaEnabled: false, defaultEffort: invalid }));
      expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false });
    }
  });

  it("setDefaultEffort preserves quotaEnabled, setQuotaEnabled preserves defaultEffort, and undefined removes defaultEffort", () => {
    const f = path.join(mk(), "config.json");
    const store = createLocalConfigStore(f);

    expect(store.setDefaultEffort("high" as EffortLevel)).toEqual({
      quotaEnabled: true,
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: true, defaultEffort: "high" });

    expect(store.setQuotaEnabled(false)).toEqual({
      quotaEnabled: false,
      defaultEffort: "high",
    });
    expect(loadLocalConfig(f)).toEqual({ quotaEnabled: false, defaultEffort: "high" });

    // Simulate an external sibling update before calling setDefaultEffort.
    saveLocalConfig({ quotaEnabled: true, defaultEffort: "high" }, f);
    expect(store.setDefaultEffort(undefined)).toEqual({ quotaEnabled: true });
    const rawOnDisk = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    expect(rawOnDisk).toEqual({ quotaEnabled: true });
    expect("defaultEffort" in rawOnDisk).toBe(false);
    expect(createLocalConfigStore(f).get()).toEqual({ quotaEnabled: true });
  });
});
