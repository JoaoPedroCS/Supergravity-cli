import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  type ActiveMention,
  type WorkspaceEntry,
} from "../../src/input/workspace-files.js";
import { fuzzyFilter, fuzzyScore } from "../../src/util/fuzzy.js";
import { compareSemver, extractVersion, parseSemver } from "../../src/util/semver.js";
import { gitEnvFor, hasCommand } from "../helpers/env.js";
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
  clearWorkspaceFileCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("findActiveMention", () => {
  it.each<[string, string, number | undefined, ActiveMention | null]>([
    ["at the start of input", "@src/ui", undefined, { start: 0, end: 7, query: "src/ui" }],
    ["after whitespace", "check @app.ts", undefined, { start: 6, end: 13, query: "app.ts" }],
    ["empty query right after @", "open @", undefined, { start: 5, end: 6, query: "" }],
    ["up to a cursor inside the token", "@abc def", 3, { start: 0, end: 3, query: "ab" }],
    ["with a cursor past the end clamped", "@ab", 99, { start: 0, end: 3, query: "ab" }],
    ["quoted with spaces, for folder drill-down", 'open @"my dir/', undefined, { start: 5, end: 14, query: '"my dir/' }],
    ["quoted on a later line", 'line one\n@"my dir', undefined, { start: 9, end: 17, query: '"my dir' }],
    ["none for a quote left open on an earlier line", 'see @"old\nnew text', undefined, null],
    ["none once the quote is closed", 'open @"my dir/a.ts" now', undefined, null],
    ["none in an email address", "user@example.com", undefined, null],
    ["none for a mid-word @", "foo@bar", undefined, null],
    ["none after a space closes the mention", "@src/cli.ts next", undefined, null],
  ])("%s", (_name, value, cursor, expected) => {
    expect(findActiveMention(value, cursor ?? value.length)).toEqual(expected);
  });
});

describe("formatMentionInsertion", () => {
  it.each([
    [{ path: "src/ui", isDir: true }, "@src/ui/"],
    [{ path: "src/cli.ts", isDir: false }, "@src/cli.ts "],
    [{ path: "my dir/a b.ts", isDir: false }, '@"my dir/a b.ts" '],
    [{ path: "my dir", isDir: true }, '@"my dir/"'],
  ])("formats %o as %j", (entry, expected) => {
    expect(formatMentionInsertion(entry)).toBe(expected);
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
    { path: "my dir/a b.ts", isDir: false },
    { path: "other.ts", isDir: false },
  ];

  it.each<[string, string, number | undefined, string[]]>([
    ["a trailing / puts direct children, then deeper ones, first (limit after reordering)", "src/", 3, ["src/ui", "src/cli.ts", "src/ui/App.tsx"]],
    ["a leading quote is stripped", '"my', undefined, ["my dir/a b.ts"]],
    ["an empty query keeps input order", "", undefined, entries.map((entry) => entry.path)],
    ["an empty query with a limit slices", "", 2, ["README.md", "src"]],
    ["a plain query honors the limit", "ui", 1, ["src/ui"]],
  ])("%s", (_name, query, limit, expected) => {
    expect(filterWorkspaceEntries(entries, query, limit).map((entry) => entry.path)).toEqual(expected);
  });

  it("filters 10,000 paths for empty and multi-character queries", () => {
    const many = Array.from({ length: 10_000 }, (_, i) => ({
      path: `src/module-${i % 50}/sub-${i % 20}/file-${i}.ts`,
      isDir: false,
    }));
    expect(filterWorkspaceEntries(many, "", 50)).toEqual(many.slice(0, 50));
    const filtered = filterWorkspaceEntries(many, "mod12/f1", 50);
    expect(filtered).toHaveLength(50);
    expect(filtered.every((entry) => fuzzyScore("mod12/f1", entry.path) !== null)).toBe(true);
  });
});

describe("listWorkspaceEntries", () => {
  beforeEach(() => {
    // Temp dirs must never be read as part of an enclosing repo when TMPDIR is inside one.
    const tmp = os.tmpdir();
    vi.stubEnv("GIT_CEILING_DIRECTORIES", [tmp, fs.realpathSync(tmp)].join(path.delimiter));
  });

  it.each<[string, () => Promise<void>]>([
    [
      "maxEntries is part of the key",
      async () => {
        const dir = makeTempDir("sgy-ws-cache-limit-");
        for (let i = 0; i < 5; i += 1) writeFile(dir, `file-${i}.txt`);
        await expect(listWorkspaceEntries(dir, { maxEntries: 2 })).resolves.toHaveLength(2);
        await expect(listWorkspaceEntries(dir, { maxEntries: 10 })).resolves.toHaveLength(5);
      },
    ],
    [
      "the resolved workspace root is part of the key",
      async () => {
        const first = makeTempDir("sgy-ws-root-cache-a-");
        const second = makeTempDir("sgy-ws-root-cache-b-");
        writeFile(first, "first.txt");
        writeFile(second, "second.txt");
        await listWorkspaceEntries(first, { maxEntries: 10 });
        await expect(listWorkspaceEntries(second, { maxEntries: 10 })).resolves.toEqual([
          expect.objectContaining({ path: "second.txt", isDir: false }),
        ]);
      },
    ],
    ...(["miss", "hit"] as const).map((call): [string, () => Promise<void>] => [
      `a ${call} returns a copy, so changing it leaves the cached listing alone`,
      async () => {
        const dir = makeTempDir(`sgy-ws-cache-copy-${call}-`);
        writeFile(dir, "a.txt");
        const miss = await listWorkspaceEntries(dir);
        const returned = call === "miss" ? miss : await listWorkspaceEntries(dir);
        returned.push({ path: "injected", isDir: false });
        writeFile(dir, "b.txt");
        // Within the TTL the cached listing is served (no b.txt), untouched by the caller's push.
        await expect(listWorkspaceEntries(dir)).resolves.toEqual([
          expect.objectContaining({ path: "a.txt", isDir: false }),
        ]);
      },
    ]),
    [
      "an empty root lists nothing",
      async () => {
        await expect(listWorkspaceEntries("")).resolves.toEqual([]);
      },
    ],
  ])("cache: %s", async (_name, scenario) => {
    await scenario();
  });

  it("does not cache a timed-out partial listing", async () => {
    const dir = makeTempDir("sgy-ws-timeout-");
    writeFile(dir, "present.txt");

    await expect(listWorkspaceEntries(dir, { timeoutMs: 0 })).resolves.toEqual([]);
    await expect(listWorkspaceEntries(dir, { timeoutMs: 5_000 })).resolves.toContainEqual(
      expect.objectContaining({ path: "present.txt", isDir: false }),
    );
  });

  it.runIf(hasCommand("git")).each(["work tree", "index"])(
    "lists only the session folder when the shell points Git at a different %s",
    async (override) => {
      const repo = makeTempDir("sgy-ws-override-");
      const other = makeTempDir("sgy-ws-other-");
      for (const dir of [repo, other]) {
        execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnvFor(dir) });
      }
      writeFile(repo, ".gitignore", "*.log\n");
      writeFile(repo, "pkg/local.txt");
      writeFile(repo, "pkg/debug.log");
      writeFile(other, "pkg/foreign.txt");
      execFileSync("git", ["add", "pkg/foreign.txt"], { cwd: other, env: gitEnvFor(other) });
      if (override === "work tree") {
        vi.stubEnv("GIT_DIR", path.join(other, ".git"));
        vi.stubEnv("GIT_WORK_TREE", other);
      } else {
        vi.stubEnv("GIT_INDEX_FILE", path.join(other, ".git", "index"));
      }

      const entries = await listWorkspaceEntries(path.join(repo, "pkg"));
      expect(entries.map((entry) => entry.path)).toEqual(["local.txt"]);
    },
  );

  it.runIf(hasCommand("git"))(
    "respects .gitignore, skips .git and node_modules, includes parent dirs and caps a git repo listing",
    async () => {
      const repo = makeTempDir("sgy-ws-git-");
      execFileSync("git", ["init", "-q"], { cwd: repo, env: gitEnvFor(repo) });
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

      await expect(listWorkspaceEntries(repo, { maxEntries: 2 })).resolves.toHaveLength(2);
    },
  );

  it("falls back to readdir in a non-git dir, skips .git and node_modules and does not follow symlinks", async () => {
    const dir = makeTempDir("sgy-ws-nongit-");
    writeFile(dir, "docs/guide.md", "# guide\n");
    writeFile(dir, ".git/HEAD", "ref: refs/heads/main\n");
    writeFile(dir, "node_modules/dep/index.js", "");
    // git never lists an empty directory, so seeing it proves the readdir path ran.
    fs.mkdirSync(path.join(dir, "empty"));
    // "junction" lets this run unprivileged on Windows; POSIX ignores the type.
    fs.symlinkSync(path.join(dir, "docs"), path.join(dir, "docs-link"), "junction");

    const entries = await listWorkspaceEntries(dir);
    expect(entries).toContainEqual(expect.objectContaining({ path: "docs", isDir: true }));
    expect(entries).toContainEqual(
      expect.objectContaining({ path: "docs/guide.md", isDir: false }),
    );
    expect(entries).toContainEqual(expect.objectContaining({ path: "empty", isDir: true }));
    expect(entries).toContainEqual(expect.objectContaining({ path: "docs-link", isDir: false }));

    const paths = entries.map((e) => e.path);
    expect(paths.some((p) => p.startsWith("docs-link/"))).toBe(false);
    expect(paths.some((p) => p.includes(".git"))).toBe(false);
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
  });

  it("unrefs its readdir timers and drops listings that finish after the deadline without caching them", async () => {
    const dir = makeTempDir("sgy-ws-deadline-");
    writeFile(dir, "a.txt", "a");

    const realSetTimeout = globalThis.setTimeout;
    const unrefSpies: Array<ReturnType<typeof vi.fn>> = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(fn, ms, ...args);
      unrefSpies.push(vi.spyOn(timer, "unref"));
      return timer;
    }) as typeof setTimeout);
    await listWorkspaceEntries(dir, { timeoutMs: 5_000 });
    expect(unrefSpies.length).toBeGreaterThan(0);
    expect(unrefSpies.every((spy) => spy.mock.calls.length > 0)).toBe(true);
    vi.mocked(globalThis.setTimeout).mockRestore();

    // The clock passes the deadline while the root readdir is in flight.
    clearWorkspaceFileCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    const readdir = fs.promises.readdir;
    vi.spyOn(fs.promises, "readdir").mockImplementationOnce((async (...args: Parameters<typeof readdir>) => {
      const dirents = await readdir(...args);
      vi.setSystemTime(Date.now() + 60_000);
      return dirents;
    }) as typeof readdir);
    await expect(listWorkspaceEntries(dir, { timeoutMs: 1_000 })).resolves.toEqual([]);

    vi.useRealTimers();
    await expect(listWorkspaceEntries(dir, { timeoutMs: 1_000 })).resolves.toContainEqual(
      expect.objectContaining({ path: "a.txt", isDir: false }),
    );
  });
});

// ---- fuzzy ----
describe("fuzzyScore", () => {
  it.each<[string, string, "zero" | "match" | null]>([
    ["", "compact", "zero"],
    ["", "", "zero"],
    ["cmp", "compact", "match"],
    ["CMP", "compact", "match"],
    ["xyz", "compact", null],
    ["compact-extra", "compact", null],
  ])("scores %j against %j: %s", (query, target, expected) => {
    const score = fuzzyScore(query, target);
    if (expected === "zero") expect(score).toBe(0);
    else if (expected === "match") expect(score).toEqual(expect.any(Number));
    else expect(score).toBeNull();
  });

  it("ranks exact > prefix > boundary > contiguous > sparse, and a later boundary over an earlier non-boundary", () => {
    const exact = fuzzyScore("plan", "plan")!;
    const prefix = fuzzyScore("plan", "plan-mode")!;
    const boundary = fuzzyScore("plan", "my-plan")!;
    const contiguous = fuzzyScore("plan", "myplan")!;
    const sparse = fuzzyScore("plan", "p_l_a_n")!;

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(boundary);
    expect(boundary).toBeGreaterThan(contiguous);
    expect(contiguous).toBeGreaterThan(sparse);
    expect(fuzzyScore("plan", "ap-plan")!).toBeGreaterThan(fuzzyScore("plan", "applan")!);
  });

  it("sizes scoring rows for lowercase expansions", () => {
    expect(fuzzyScore("x", "İx")).toBeGreaterThan(fuzzyScore("x", "abcx")!);
  });
});

describe("fuzzyFilter", () => {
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

    const all = fuzzyFilter(items, "", (item) => item.name);
    expect(all).toEqual(items);
    expect(all).not.toBe(items);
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
    expect(parseSemver("")).toBeNull();
    expect(extractVersion("agy v1.5.22 ok")).toBe("1.5.22");
    expect(extractVersion("none")).toBeUndefined();
    expect(extractVersion("")).toBeUndefined();
  });
});

describe("stripTerminalControls", () => {
  it("removes escape sequences and C0/C1 controls from untrusted text", () => {
    // `\u009bc` is a whole sequence: an 8-bit CSI and its final byte.
    const hostile = "a\u001b[31mred\u001b[0m\u001b]0;title\u0007\u0007b\u009bc\u0000d";
    expect(stripTerminalControls(hostile)).toBe("aredbd");
  });

  it("keeps newlines and tabs only when asked", () => {
    expect(stripTerminalControls("x\n\ty\r")).toBe("xy");
    expect(stripTerminalControls("x\n\ty\r", { keepLayout: true })).toBe("x\n\ty");
  });

  // Quadratic backtracking here would run into the test timeout.
  it.each(["\u001b]a", "\u001bPa", "\u0090a"])("stays linear on many unterminated %j openers", (opener) => {
    expect(stripTerminalControls(opener.repeat(100_000), { keepLayout: true })).toBe("a".repeat(100_000));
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
