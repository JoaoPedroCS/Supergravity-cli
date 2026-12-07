import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  migrateLegacyStateDir,
  resolveLegacyStateDir,
  resolveStateDir,
  resolveLegacyStatsPath,
  resolveStatsPath,
} from "../../src/store/state-dir.js";

describe("state-dir", () => {
  const roots: string[] = [];
  const mk = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-state-"));
    roots.push(d);
    return d;
  };
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  it("resolves under absolute XDG_STATE_HOME", () => {
    expect(resolveStateDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/supergravity");
    expect(resolveLegacyStateDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/anti-friction");
    expect(resolveStatsPath({ XDG_STATE_HOME: "/x/state" })).toBe(
      path.join("/x/state", "supergravity", "stats.jsonl"),
    );
    expect(resolveLegacyStatsPath({ XDG_STATE_HOME: "/x/state" })).toBe(
      path.join("/x/state", "supergravity", "stats.json"),
    );
  });

  it("falls back to ~/.local/state when unset, blank or relative", () => {
    const expected = path.join("/home/a", ".local", "state", "supergravity");
    expect(resolveStateDir({}, "/home/a")).toBe(expected);
    expect(resolveStateDir({ XDG_STATE_HOME: "  " }, "/home/a")).toBe(expected);
    expect(resolveStateDir({ XDG_STATE_HOME: "rel" }, "/home/a")).toBe(expected);
    expect(resolveStateDir({ HOME: "/home/b" })).toBe(
      path.join("/home/b", ".local", "state", "supergravity"),
    );
    expect(resolveStatsPath({}, "/home/a")).toBe(path.join(expected, "stats.jsonl"));
    expect(resolveStatsPath({ HOME: "/home/b" })).toBe(
      path.join("/home/b", ".local", "state", "supergravity", "stats.jsonl"),
    );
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
