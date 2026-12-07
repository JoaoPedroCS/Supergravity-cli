import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonFile, writeFileAtomic } from "../../src/store/atomic-file.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("creates a 0600 file in a fresh 0700 dir", () => {
    const file = path.join(root, "state", "a.json");
    writeFileAtomic(file, "hello");
    expect(fs.readFileSync(file, "utf8")).toBe("hello");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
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
});

describe("readJsonFile", () => {
  it("returns undefined for missing, empty and malformed files", () => {
    expect(readJsonFile(path.join(root, "missing.json"))).toBeUndefined();
    const empty = path.join(root, "empty.json");
    fs.writeFileSync(empty, "");
    expect(readJsonFile(empty)).toBeUndefined();
    const bad = path.join(root, "bad.json");
    fs.writeFileSync(bad, "{");
    expect(readJsonFile(bad)).toBeUndefined();
  });

  it("parses valid JSON", () => {
    const file = path.join(root, "ok.json");
    fs.writeFileSync(file, '{"a":1}');
    expect(readJsonFile(file)).toEqual({ a: 1 });
  });
});
