import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { filterSessionsByRoot, isUnderRoot, resolveWorkspaceRoot } from "../../src/acp/workspace.js";

describe("workspace root & filtering", () => {
  it("resolves git toplevel inside repo and falls back to cwd outside git", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "af-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      const nested = path.join(repo, "docs", "deep");
      fs.mkdirSync(nested, { recursive: true });
      expect(await resolveWorkspaceRoot(nested)).toBe(fs.realpathSync(repo));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "af-nongit-"));
    expect(await resolveWorkspaceRoot(nonGit)).toBe(fs.realpathSync(nonGit));
    fs.rmSync(nonGit, { recursive: true, force: true });
  });

  it("treats a symlinked session cwd as under its real workspace root", () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-real-")));
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-link-"));
    const link = path.join(linkParent, "ws");
    try {
      fs.mkdirSync(path.join(real, "sub"));
      fs.symlinkSync(real, link);
      expect(isUnderRoot(path.join(link, "sub"), real)).toBe(true);
      expect(isUnderRoot(real, link)).toBe(true);
      expect(isUnderRoot(path.join(linkParent, "missing"), real)).toBe(false);
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
      fs.rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it("matches exact root and nested paths while rejecting prefix collisions", () => {
    const root = "/proj/Supergravity-cli";
    expect(isUnderRoot("/proj/Supergravity-cli", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli/src", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli-other", root)).toBe(false);
    expect(isUnderRoot("/proj", root)).toBe(false);
    const filtered = filterSessionsByRoot(
      [{ cwd: "/proj/Supergravity-cli" }, { cwd: "/proj/Supergravity-cli-other" }, { cwd: "/proj/Supergravity-cli/sub" }],
      root
    );
    expect(filtered).toHaveLength(2);
  });

  it("handles default cwd, trailing slashes, dot-prefixed subdirs, and preserves session fields", async () => {
    expect(await resolveWorkspaceRoot()).toBe(await resolveWorkspaceRoot(process.cwd()));
    const root = "/proj/Supergravity-cli/";
    expect(isUnderRoot("/proj/Supergravity-cli/..foo", root)).toBe(true);
    expect(isUnderRoot("/proj/Supergravity-cli/", "/proj/Supergravity-cli")).toBe(true);
    const sessions = [
      { id: "s1", cwd: "/proj/Supergravity-cli", title: "Root" },
      { id: "s2", cwd: "/proj/other", title: "Other" },
    ];
    expect(filterSessionsByRoot(sessions, root)).toEqual([
      { id: "s1", cwd: "/proj/Supergravity-cli", title: "Root" },
    ]);
  });
});
