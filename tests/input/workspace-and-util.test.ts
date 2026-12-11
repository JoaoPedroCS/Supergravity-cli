import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  filterSessionsByRoot,
  resolveWorkspaceRoot,
} from "../../src/acp/workspace.js";
import {
  clearWorkspaceFileCache,
  filterWorkspaceEntries,
  findActiveMention,
  formatMentionInsertion,
  listWorkspaceEntries,
  type WorkspaceEntry,
} from "../../src/input/workspace-files.js";
import { fuzzyFilter, fuzzyScore } from "../../src/util/fuzzy.js";
import { compareSemver, extractVersion, parseSemver } from "../../src/util/semver.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import { workspaceRelativePath } from "../../src/util/workspace-path.js";

// ---- workspace-files ----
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

describe("resolveWorkspaceRoot", () => {
  it("resolves a standard .git directory without spawning git", async () => {
    const root = makeTempDir("sgy-workspace-root-");
    const nested = path.join(root, "packages", "cli");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });

    await expect(
      resolveWorkspaceRoot(nested, async () => {
        throw new Error("git should not be spawned");
      }),
    ).resolves.toBe(fs.realpathSync(root));
  });

  it("uses the bounded git fallback for a .git worktree file", async () => {
    const root = makeTempDir("sgy-worktree-root-");
    const worktree = path.join(root, "worktree");
    fs.mkdirSync(worktree, { recursive: true });
    writeFile(worktree, ".git", "gitdir: ../.git/worktrees/worktree\n");
    const gitRunner = vi.fn(async () => fs.realpathSync(root));

    await expect(resolveWorkspaceRoot(worktree, gitRunner)).resolves.toBe(
      fs.realpathSync(root),
    );
    expect(gitRunner).toHaveBeenCalledWith(worktree, 5_000);
  });
});

describe("filterSessionsByRoot", () => {
  it("resolves the root once and memoizes repeated session cwd realpaths", () => {
    const parent = makeTempDir("sgy-session-root-");
    const root = path.join(parent, "workspace");
    const cwd = path.join(root, "child");
    const sibling = path.join(parent, "workspace-other");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sibling);

    const realpath = vi.spyOn(fs, "realpathSync");
    const sessions = [
      { cwd, sessionId: "one" },
      { cwd, sessionId: "two" },
      { cwd: sibling, sessionId: "other" },
    ];
    expect(filterSessionsByRoot(sessions, root)).toEqual(sessions.slice(0, 2));
    expect(realpath.mock.calls.filter(([arg]) => arg === root)).toHaveLength(1);
    expect(realpath.mock.calls.filter(([arg]) => arg === cwd)).toHaveLength(1);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it("filters 10,000 paths in a single fast pass for empty and multi-character queries", () => {
    const entries = Array.from({ length: 10_000 }, (_, i) => ({
      path: `src/module-${i % 50}/sub-${i % 20}/file-${i}.ts`,
      isDir: false,
    }));
    const start = performance.now();
    const empty = filterWorkspaceEntries(entries, "", 50);
    const filtered = filterWorkspaceEntries(entries, "mod12/f1", 50);
    expect(performance.now() - start).toBeLessThan(50);
    expect(empty).toHaveLength(50);
    expect(filtered.length).toBeGreaterThan(0);
  });
});

describe("listWorkspaceEntries", () => {
  it("uses maxEntries as part of the workspace cache key", async () => {
    const dir = makeTempDir("sgy-ws-cache-limit-");
    for (let i = 0; i < 5; i += 1) {
      writeFile(dir, `file-${i}.txt`);
    }

    await expect(listWorkspaceEntries(dir, { maxEntries: 2 })).resolves.toHaveLength(2);
    await expect(listWorkspaceEntries(dir, { maxEntries: 10 })).resolves.toHaveLength(5);
  });

  it("uses the resolved workspace root as part of the cache key", async () => {
    const first = makeTempDir("sgy-ws-root-cache-a-");
    const second = makeTempDir("sgy-ws-root-cache-b-");
    writeFile(first, "first.txt");
    writeFile(second, "second.txt");

    await listWorkspaceEntries(first, { maxEntries: 10 });
    await expect(listWorkspaceEntries(second, { maxEntries: 10 })).resolves.toContainEqual(
      expect.objectContaining({ path: "second.txt", isDir: false }),
    );
  });

  it("does not cache a timed-out partial listing", async () => {
    const dir = makeTempDir("sgy-ws-timeout-");
    writeFile(dir, "present.txt");

    await expect(listWorkspaceEntries(dir, { timeoutMs: 0 })).resolves.toEqual([]);
    await expect(listWorkspaceEntries(dir, { timeoutMs: 5_000 })).resolves.toContainEqual(
      expect.objectContaining({ path: "present.txt", isDir: false }),
    );
  });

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
    expect(entries).toContainEqual(expect.objectContaining({ path: "src", isDir: true }));
    expect(entries).toContainEqual(expect.objectContaining({ path: "src/ui", isDir: true }));
    expect(entries).toContainEqual(
      expect.objectContaining({
        path: "src/ui/App.tsx",
        isDir: false,
        lowerPath: "src/ui/app.tsx",
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ path: "src/cli.ts", isDir: false }),
    );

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
    expect(entries).toContainEqual(expect.objectContaining({ path: "docs", isDir: true }));
    expect(entries).toContainEqual(
      expect.objectContaining({ path: "docs/guide.md", isDir: false }),
    );

    const paths = entries.map((e) => e.path);
    expect(paths.some((p) => p.includes(".git"))).toBe(false);
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
  });

  it("unrefs readdir timeout timers and skips launching a batch when deadline has expired", async () => {
    const dir = makeTempDir("sgy-ws-deadline-");
    writeFile(dir, "a.txt", "a");

    const unrefSpies: ReturnType<typeof vi.fn>[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(fn, ms, ...args);
      const unrefSpy = vi.spyOn(timer, "unref");
      unrefSpies.push(unrefSpy);
      return timer;
    }) as typeof setTimeout);

    await listWorkspaceEntries(dir, { timeoutMs: 5_000 });
    expect(unrefSpies.length).toBeGreaterThan(0);
    expect(unrefSpies.every((spy) => spy.mock.calls.length > 0)).toBe(true);
    setTimeoutSpy.mockRestore();

    clearWorkspaceFileCache();
    const readdirSpy = vi.spyOn(fs.promises, "readdir");
    let dateCalls = 0;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      dateCalls += 1;
      if (dateCalls <= 5) {
        return 1_000;
      }
      if (dateCalls === 6) {
        return 1_004;
      }
      return 1_005;
    });
    try {
      await expect(listWorkspaceEntries(dir, { timeoutMs: 5 })).resolves.toEqual([]);
      expect(readdirSpy).not.toHaveBeenCalled();
    } finally {
      dateNowSpy.mockRestore();
      readdirSpy.mockRestore();
    }
  });
});

// ---- fuzzy ----
describe("fuzzyScore", () => {
  it("returns 0 for an empty query", () => {
    expect(fuzzyScore("", "compact")).toBe(0);
    expect(fuzzyScore("", "")).toBe(0);
  });

  it("matches case-insensitive subsequences and returns null on non-match", () => {
    expect(fuzzyScore("cmp", "compact")).not.toBeNull();
    expect(fuzzyScore("CMP", "compact")).not.toBeNull();
    expect(fuzzyScore("xyz", "compact")).toBeNull();
    expect(fuzzyScore("compact-extra", "compact")).toBeNull();
  });

  it("ranks exact > prefix > boundary > contiguous > sparse subsequence", () => {
    const exact = fuzzyScore("plan", "plan")!;
    const prefix = fuzzyScore("plan", "plan-mode")!;
    const boundary = fuzzyScore("plan", "my-plan")!;
    const contiguous = fuzzyScore("plan", "myplan")!;
    const sparse = fuzzyScore("plan", "p_l_a_n")!;

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(boundary);
    expect(boundary).toBeGreaterThan(contiguous);
    expect(contiguous).toBeGreaterThan(sparse);
  });

  it("prefers word/slash/hyphen boundary matches over earlier non-boundary matches", () => {
    const boundaryScore = fuzzyScore("plan", "ap-plan")!;
    const nonBoundaryScore = fuzzyScore("plan", "applan")!;
    expect(boundaryScore).toBeGreaterThan(nonBoundaryScore);
  });

  it("sizes scoring rows for lowercase expansions", () => {
    expect(fuzzyScore("x", "İx")).toBeGreaterThan(fuzzyScore("x", "abcx")!);
  });
});

describe("fuzzyFilter", () => {
  it("preserves input order on empty query", () => {
    const items = [{ name: "zebra" }, { name: "alpha" }, { name: "mango" }];
    const result = fuzzyFilter(items, "", (item) => item.name);
    expect(result).toEqual(items);
    expect(result).not.toBe(items);
  });

  it("filters and sorts by descending score with stable tie-breaking", () => {
    const items = [
      { name: "p_l_a_n" },
      { name: "my-plan" },
      { name: "other" },
      { name: "plan-mode" },
      { name: "plan" },
    ];
    const result = fuzzyFilter(items, "plan", (item) => item.name);
    expect(result.map((i) => i.name)).toEqual([
      "plan",
      "plan-mode",
      "my-plan",
      "p_l_a_n",
    ]);
  });

  it("ranks lowercase-expanding matches with their full folded length", () => {
    const items = [{ name: "İx" }, { name: "abcx" }];
    expect(fuzzyFilter(items, "x", (item) => item.name).map((item) => item.name)).toEqual([
      "İx",
      "abcx",
    ]);
  });

  it("limits ranked results without changing order or empty-query behavior", () => {
    const items = [
      { name: "src/alpha" },
      { name: "tests/src" },
      { name: "scripts" },
      { name: "packages" },
      { name: "source" },
    ];
    const ranked = fuzzyFilter(items, "s", (item) => item.name);

    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 3)).toEqual(
      ranked.slice(0, 3),
    );
    expect(fuzzyFilter(items, "", (item) => item.name, undefined, 2)).toEqual(
      items.slice(0, 2),
    );
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 0)).toEqual([]);
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 2.7)).toEqual(
      ranked.slice(0, 2),
    );
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 0.5)).toEqual([]);
    expect(fuzzyFilter(items, "", (item) => item.name, undefined, 2.7)).toEqual(
      items.slice(0, 2),
    );
  });
});

// ---- semver ----
describe("semver", () => {
  it("compares numerically", () => {
    expect(compareSemver("1.5.22", "1.5.3")).toBeGreaterThan(0);
    expect(compareSemver("1.5.3", "1.5.22")).toBeLessThan(0);
    expect(compareSemver("1.5.3", "1.5.3")).toBe(0);
    expect(compareSemver("x", "1.0.0")).toBeNull();
    // A leading "v" must not turn a version gate into "equal".
    expect(compareSemver("v1.5.20", "1.5.22")).toBeLessThan(0);
    expect(parseSemver("v1.5.20")).toEqual([1, 5, 20]);
  });
  it("parses and extracts", () => {
    expect(parseSemver(" 1.2.3-beta")).toEqual([1, 2, 3]);
    expect(parseSemver("nope")).toBeNull();
    expect(extractVersion("agy v1.5.22 ok")).toBe("1.5.22");
    expect(extractVersion("none")).toBeUndefined();
  });
});

describe("stripTerminalControls", () => {
  it("removes escape sequences and C0/C1 controls from untrusted text", () => {
    const hostile = "a\u001b[31mred\u001b[0m\u001b]0;title\u0007\u0007b\u009bc\u0000d";
    expect(stripTerminalControls(hostile)).toBe("aredbcd");
  });

  it("keeps newlines and tabs only when asked", () => {
    expect(stripTerminalControls("x\n\ty\r")).toBe("xy");
    expect(stripTerminalControls("x\n\ty\r", { keepLayout: true })).toBe("x\n\ty");
  });

  it("stays linear on many unterminated OSC openers", () => {
    const text = "\u001b]a".repeat(100_000);
    const start = performance.now();
    expect(stripTerminalControls(text, { keepLayout: true })).toBe("a".repeat(100_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("removes OSC 8 links and an OSC 52 nested inside them", () => {
    const text = "x\u001b]8;;\u001b]52;c;ZXZpbA==\u0007\u001b\\link\u001b]8;;\u001b\\y";
    expect(stripTerminalControls(text)).toBe("xlinky");
  });

  it("keeps the text after a stray OSC opener", () => {
    expect(stripTerminalControls("Edit \u001b]x src/evil.ts\u0007 README.md")).toBe(
      "Edit x src/evil.ts README.md",
    );
  });

  it("stops an unterminated OSC at the end of its line", () => {
    expect(stripTerminalControls("a\u001b]0;t\nline2\nline3", { keepLayout: true })).toBe(
      "a\nline2\nline3",
    );
    expect(stripTerminalControls("a\u001b]8;;\u001b]52;c;cHdu\u0007x\u001b]8;;\u001b\\")).toBe("ax");
  });
});

describe("workspaceRelativePath", () => {
  it("leaves a relative path alone instead of resolving it against the process cwd", () => {
    expect(workspaceRelativePath("src/a.ts", path.dirname(process.cwd()))).toBe("src/a.ts");
  });

  it("shortens absolute paths inside the workspace and keeps the rest", () => {
    const root = path.resolve("/work/repo");
    expect(workspaceRelativePath(path.join(root, "src", "a.ts"), root)).toBe(path.join("src", "a.ts"));
    expect(workspaceRelativePath(path.resolve("/other/b.ts"), root)).toBe(path.resolve("/other/b.ts"));
    expect(workspaceRelativePath(root, root)).toBe(root);
    expect(workspaceRelativePath(path.join(root, "c.ts"))).toBe(path.join(root, "c.ts"));
  });
});
