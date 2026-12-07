import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearWorkspaceFileCache,
  filterWorkspaceEntries,
  findActiveMention,
  formatMentionInsertion,
  listWorkspaceEntries,
  type WorkspaceEntry,
} from "../../src/input/workspace-files.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content = ""): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

afterEach(() => {
  clearWorkspaceFileCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("findActiveMention", () => {
  it("finds mention at start of input", () => {
    expect(findActiveMention("@src/ui", 7)).toEqual({
      start: 0,
      end: 7,
      query: "src/ui",
    });
  });

  it("finds mention after whitespace", () => {
    expect(findActiveMention("check @app.ts", 13)).toEqual({
      start: 6,
      end: 13,
      query: "app.ts",
    });
  });

  it("finds empty query right after @", () => {
    expect(findActiveMention("open @", 6)).toEqual({
      start: 5,
      end: 6,
      query: "",
    });
  });

  it("keeps a quoted mention with spaces active for folder drill-down", () => {
    const value = 'open @"my dir/';
    expect(findActiveMention(value, value.length)).toEqual({
      start: 5,
      end: value.length,
      query: '"my dir/',
    });
    const closed = 'open @"my dir/a.ts" now';
    expect(findActiveMention(closed, closed.length)).toBeNull();
  });

  it("returns null for email addresses and mid-word @", () => {
    expect(findActiveMention("user@example.com", 16)).toBeNull();
    expect(findActiveMention("foo@bar", 7)).toBeNull();
  });

  it("returns null after a space closes the mention", () => {
    expect(findActiveMention("@src/cli.ts next", 16)).toBeNull();
  });
});

describe("formatMentionInsertion", () => {
  it("formats directories with trailing slash and no space", () => {
    expect(formatMentionInsertion({ path: "src/ui", isDir: true })).toBe("@src/ui/");
  });

  it("formats files with trailing space", () => {
    expect(formatMentionInsertion({ path: "src/cli.ts", isDir: false })).toBe("@src/cli.ts ");
  });

  it("quotes paths containing whitespace", () => {
    expect(formatMentionInsertion({ path: "my dir/a b.ts", isDir: false })).toBe(
      '@"my dir/a b.ts" ',
    );
    expect(formatMentionInsertion({ path: "my dir", isDir: true })).toBe('@"my dir/"');
  });
});

describe("filterWorkspaceEntries", () => {
  const entries: WorkspaceEntry[] = [
    { path: "README.md", isDir: false },
    { path: "src", isDir: true },
    { path: "src/ui", isDir: true },
    { path: "src/ui/App.tsx", isDir: false },
    { path: "src/cli.ts", isDir: false },
    { path: "tests/src/helper.ts", isDir: false },
  ];

  it("surfaces direct children first when query ends with /", () => {
    const filtered = filterWorkspaceEntries(entries, "src/");
    const paths = filtered.map((e) => e.path);
    expect(paths.slice(0, 2)).toEqual(["src/ui", "src/cli.ts"]);
    expect(paths).toContain("src/ui/App.tsx");
  });

  it("strips a leading quote when filtering", () => {
    const quotedEntries: WorkspaceEntry[] = [
      { path: "my dir/a b.ts", isDir: false },
      { path: "other.ts", isDir: false },
    ];
    expect(filterWorkspaceEntries(quotedEntries, '"my')).toEqual([
      { path: "my dir/a b.ts", isDir: false },
    ]);
  });
});

describe("listWorkspaceEntries", () => {
  it("respects .gitignore, skips .git and node_modules, and includes parent dirs in a git repo", async () => {
    const repo = makeTempDir("sgy-ws-git-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFile(repo, ".gitignore", "dist/\n*.log\n");
    writeFile(repo, "src/ui/App.tsx", "export {};\n");
    writeFile(repo, "src/cli.ts", "export {};\n");
    writeFile(repo, "dist/bundle.js", "");
    writeFile(repo, "debug.log", "");
    writeFile(repo, "node_modules/pkg/index.js", "");

    const entries = await listWorkspaceEntries(repo);
    expect(entries).toContainEqual({ path: "src", isDir: true });
    expect(entries).toContainEqual({ path: "src/ui", isDir: true });
    expect(entries).toContainEqual({ path: "src/ui/App.tsx", isDir: false });
    expect(entries).toContainEqual({ path: "src/cli.ts", isDir: false });

    const paths = entries.map((e) => e.path);
    expect(paths.some((p) => p.startsWith("dist"))).toBe(false);
    expect(paths).not.toContain("debug.log");
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(paths.some((p) => p.includes(".git/"))).toBe(false);
  });

  it("falls back to readdir in a non-git dir and still skips .git and node_modules", async () => {
    const dir = makeTempDir("sgy-ws-nongit-");
    writeFile(dir, "docs/guide.md", "# guide\n");
    writeFile(dir, ".git/HEAD", "ref: refs/heads/main\n");
    writeFile(dir, "node_modules/dep/index.js", "");

    const entries = await listWorkspaceEntries(dir);
    expect(entries).toContainEqual({ path: "docs", isDir: true });
    expect(entries).toContainEqual({ path: "docs/guide.md", isDir: false });

    const paths = entries.map((e) => e.path);
    expect(paths.some((p) => p.includes(".git"))).toBe(false);
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
  });
});
