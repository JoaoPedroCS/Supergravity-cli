import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalSessionMetaStore,
  loadSessionMeta,
  resolveSessionsMetaPath,
  saveSessionMeta,
} from "../../src/store/local-session-meta.js";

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

  describe("resolveSessionsMetaPath", () => {
    it("uses XDG_STATE_HOME when non-empty and absolute", () => {
      expect(
        resolveSessionsMetaPath(
          { XDG_STATE_HOME: "  /custom/state  ", HOME: "/home/alice" },
          "/home/bob",
        ),
      ).toBe(path.join("/custom/state", "supergravity", "sessions.json"));
    });

    it("falls back to ~/.local/state/supergravity/sessions.json when XDG_STATE_HOME is unset, blank, or relative", () => {
      expect(resolveSessionsMetaPath({}, "/home/alice")).toBe(
        path.join("/home/alice", ".local", "state", "supergravity", "sessions.json"),
      );
      expect(
        resolveSessionsMetaPath({ XDG_STATE_HOME: "   " }, "/home/alice"),
      ).toBe(
        path.join("/home/alice", ".local", "state", "supergravity", "sessions.json"),
      );
      expect(
        resolveSessionsMetaPath({ XDG_STATE_HOME: "relative/state" }, "/home/alice"),
      ).toBe(
        path.join("/home/alice", ".local", "state", "supergravity", "sessions.json"),
      );
      expect(resolveSessionsMetaPath({ HOME: "/home/env-alice" })).toBe(
        path.join(
          "/home/env-alice",
          ".local",
          "state",
          "supergravity",
          "sessions.json",
        ),
      );
    });
  });

  describe("loadSessionMeta", () => {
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

  describe("saveSessionMeta", () => {
    it("creates parent directory with 0700 and writes file atomically with 0600 permissions", () => {
      const root = makeTempDir();
      const targetDir = path.join(root, "nested", "supergravity");
      const targetFile = path.join(targetDir, "sessions.json");

      saveSessionMeta(
        {
          "s-1": { title: "First session", color: "green" },
        },
        targetFile,
      );

      expect(fs.statSync(targetDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(targetFile).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(targetDir)).toEqual(["sessions.json"]);
      expect(loadSessionMeta(targetFile)).toEqual({
        "s-1": { title: "First session", color: "green" },
      });

      // Overwriting preserves 0600 permissions and leaves no temp files.
      saveSessionMeta(
        {
          "s-1": { title: "Renamed session", color: "green" },
          "s-2": { title: "Second" },
        },
        targetFile,
      );
      expect(fs.statSync(targetFile).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(targetDir)).toEqual(["sessions.json"]);
      expect(loadSessionMeta(targetFile)).toEqual({
        "s-1": { title: "Renamed session", color: "green" },
        "s-2": { title: "Second" },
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
});

describe("local-session-meta additionalDirectories", () => {
  it("persists additionalDirectories at 0600 and survives color reset and reload", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-meta-dirs-"));
    const file = path.join(dir, "sessions.json");
    const store = createLocalSessionMetaStore(file);
    store.setSessionAdditionalDirectories("s1", ["/a", "/b"]);
    store.setSessionColorOverride("s1", "red");
    store.setSessionColorOverride("s1", undefined);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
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
