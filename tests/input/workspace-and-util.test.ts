import { prepareDiffAction, stageFile, unstageFile, discardFile } from "../../src/git/diff-actions.js";
import {
  createCheckpointService,
  hashWorkspaceRoot,
  isSafeRelativeCheckpointPath,
  sanitizePromptSnippet,
  scrubGitEnv,
} from "../../src/git/checkpoints.js";
import { parseCheckpointRecord, parseCheckpointSummary } from "../../src/git/checkpoint-fs.js";
import {
  applyRestore,
  findBlockingSessions,
  formatBlockingSessionsMessage,
  previewRestore,
} from "../../src/git/checkpoint-restore.js";
import { createSessionState } from "../../src/store/session-transitions.js";
import { absPath, sid } from "../helpers/ids.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filterSessionsByRoot, resolveWorkspaceRoot } from "../../src/acp/workspace.js";
import {
  clearWorkspaceFileCache,
  filterWorkspaceEntries,
  findActiveMention,
  formatMentionInsertion,
  buildEntriesFromFiles,
  listWorkspaceEntries,
  matchWorkspaceListing,
  normalizeDirtyPathsForWorkspace,
  parseMentionRange,
  probeWorkspacePath,
  readWorkspaceFileLineCount,
  suggestWorkspaceDirectories,
  type ActiveMention,
  type MentionRange,
  type ParsedMentionQuery,
  type WorkspaceEntry,
  type WorkspaceListing,
} from "../../src/input/workspace-files.js";
import { readCheckout, type CheckoutInfo } from "../../src/acp/git-checkout.js";
import {
  readRefDiffStatus,
  readRefFileDiff,
  readFileDiff,
  readWorkingTreeStatus,
  type ChangedFile,
  type FileDiff,
} from "../../src/git/working-tree.js";
import { fuzzyFilter, fuzzyMatch, fuzzyScore } from "../../src/util/fuzzy.js";
import { compareSemver, extractVersion, parseSemver } from "../../src/util/semver.js";
import { gitEnvFor, hasCommand, isPosix, withPlatform } from "../helpers/env.js";
import { GIT_OVERRIDE_ROWS, gitOverrideArea } from "../helpers/git-override-rows.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import {
  formatAddDirArg,
  parseAddDirArg,
  resolveUserPath,
  unquoteAddDirQuery,
  workspaceRelativePath,
} from "../../src/util/workspace-path.js";
import { editedDraftText, editTextInEditor, resolveEditor, splitCommandLine } from "../../src/input/external-editor.js";
import {
  resolvePermissionTarget,
  resolveSupervisedPermissionSubject,
  type SupervisedPermissionPolicy,
} from "../../scripts/lib/live-session.js";
import { createProbeGitFixture, inspectProbeDiskLocations } from "../../scripts/lib/probe-workspace.js";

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

    await expect(resolveWorkspaceRoot(worktree, gitRunner)).resolves.toBe(fs.realpathSync(root));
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
    ["full token for a cursor inside the token", "@abc def", 3, { start: 0, end: 4, query: "abc" }],
    ["full token for a cursor mid-range", "@src/a.ts#L2-4 next", 6, { start: 0, end: 14, query: "src/a.ts#L2-4" }],
    [
      "quoted path with a line range",
      'open @"my file.ts"#L3-9 now',
      23,
      { start: 5, end: 23, query: '"my file.ts"#L3-9' },
    ],
    [
      "quoted path with cursor right after closing quote",
      'open @"my dir/a.ts" now',
      19,
      { start: 5, end: 19, query: '"my dir/a.ts"' },
    ],
    ["unclosed quote before prose", '@"my fi now', 7, { start: 0, end: 7, query: '"my fi' }],
    ["unclosed quote mid-word", '@"my file now', 6, { start: 0, end: 9, query: '"my file' }],
    ["with a cursor past the end clamped", "@ab", 99, { start: 0, end: 3, query: "ab" }],
    [
      "quoted with spaces, for folder drill-down",
      'open @"my dir/',
      undefined,
      { start: 5, end: 14, query: '"my dir/' },
    ],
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
  it.each<[WorkspaceEntry, MentionRange | undefined, string]>([
    [{ path: "src/ui", isDir: true }, undefined, "@src/ui/"],
    [{ path: "src/ui", isDir: true }, { start: 2, end: 4, raw: "#L2-4" }, "@src/ui/"],
    [{ path: "src/cli.ts", isDir: false }, undefined, "@src/cli.ts "],
    [{ path: "src/cli.ts", isDir: false }, { start: 10, end: 20, raw: "#L10-20" }, "@src/cli.ts#L10-20 "],
    [{ path: "my dir/a b.ts", isDir: false }, undefined, '@"my dir/a b.ts" '],
    [{ path: "my dir/a b.ts", isDir: false }, { start: 3, end: 9, raw: "#L3-9" }, '@"my dir/a b.ts"#L3-9 '],
    [{ path: "my dir", isDir: true }, undefined, '@"my dir/"'],
  ])("formats %o with %o as %j", (entry, range, expected) => {
    expect(formatMentionInsertion(entry, range)).toBe(expected);
  });
});

describe("parseMentionRange", () => {
  it.each<[string, string, ParsedMentionQuery]>([
    ["single line range", "a.ts#L3", { pathQuery: "a.ts", range: { start: 3, raw: "#L3" }, literalQuery: "a.ts#L3" }],
    [
      "start-end line range",
      "a.ts#L3-9",
      { pathQuery: "a.ts", range: { start: 3, end: 9, raw: "#L3-9" }, literalQuery: "a.ts#L3-9" },
    ],
    [
      "quoted path with line range",
      '"a b.ts"#L1-2',
      { pathQuery: "a b.ts", range: { start: 1, end: 2, raw: "#L1-2" }, literalQuery: "a b.ts#L1-2" },
    ],
    ["partial hash", "a.ts#", { pathQuery: "a.ts", partialRange: true, literalQuery: "a.ts#" }],
    ["partial #L", "a.ts#L", { pathQuery: "a.ts", partialRange: true, literalQuery: "a.ts#L" }],
    ["partial #L10-", "a.ts#L10-", { pathQuery: "a.ts", partialRange: true, literalQuery: "a.ts#L10-" }],
    ["non-numeric suffix rejected", "a.ts#Lx", { pathQuery: "a.ts#Lx", literalQuery: "a.ts#Lx" }],
    [
      "overflow rejected",
      "a#L9007199254740992",
      { pathQuery: "a#L9007199254740992", literalQuery: "a#L9007199254740992" },
    ],
    ["zero line rejected", "a.ts#L0", { pathQuery: "a.ts#L0", literalQuery: "a.ts#L0" }],
    ["reversed range rejected", "a.ts#L9-3", { pathQuery: "a.ts#L9-3", literalQuery: "a.ts#L9-3" }],
  ])("%s (%s)", (_label, query, expected) => {
    expect(parseMentionRange(query)).toEqual(expected);
  });

  it("lets an exact literal filename containing #L win over range parsing", async () => {
    const entries: WorkspaceEntry[] = [
      { path: "x", isDir: false, lowerPath: "x" },
      { path: "x#L1", isDir: false, lowerPath: "x#l1" },
    ];
    const listing: WorkspaceListing = { entries, complete: true, source: "git" };
    expect(matchWorkspaceListing(listing, "x#L1", 10).map((e) => e.path)).toEqual(["x#L1"]);

    const dir = makeTempDir("sgy-ws-literal-range-");
    writeFile(dir, "x#L1", "literal\n");
    await expect(probeWorkspacePath(dir, "x#L1")).resolves.toMatchObject({ path: "x#L1", isDir: false });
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
    [
      "a trailing / puts direct children, then deeper ones, first (limit after reordering)",
      "src/",
      3,
      ["src/ui", "src/cli.ts", "src/ui/App.tsx"],
    ],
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

  it("ranks basename matches ahead of shallow path-only matches and boosts dirty paths before top-k cutoff", () => {
    const candidates: WorkspaceEntry[] = [
      { path: "app-docs/readme.md", isDir: false },
      { path: "src/app/index.ts", isDir: false },
      { path: "src/ui/App.tsx", isDir: false },
    ];
    expect(filterWorkspaceEntries(candidates, "app").map((e) => e.path)[0]).toBe("src/ui/App.tsx");

    const manySame = Array.from({ length: 40 }, (_, i) => ({
      path: `pkg/dir-${String(i).padStart(2, "0")}/item.ts`,
      isDir: false,
    }));
    const dirty = new Set(["pkg/dir-35/item.ts"]);
    const top5 = filterWorkspaceEntries(manySame, "item", 5, { dirtyPaths: dirty });
    expect(top5).toHaveLength(5);
    expect(top5[0]?.path).toBe("pkg/dir-35/item.ts");

    const emptyTop = filterWorkspaceEntries(manySame, "", 3, { dirtyPaths: dirty });
    expect(emptyTop[0]?.path).toBe("pkg/dir-35/item.ts");
    expect(filterWorkspaceEntries(manySame, "", 0, { dirtyPaths: dirty })).toEqual([]);
    expect(filterWorkspaceEntries(manySame, "item", 0, { dirtyPaths: dirty })).toEqual([]);

    const normalized = normalizeDirtyPathsForWorkspace(
      "/repo",
      [{ path: "packages/cli/src/App.tsx" }, { path: "other/file.ts" }],
      "/repo/packages/cli",
    );
    expect(Array.from(normalized)).toEqual(["src/App.tsx"]);
  });
});

const listEntries = async (...args: Parameters<typeof listWorkspaceEntries>): Promise<WorkspaceEntry[]> =>
  (await listWorkspaceEntries(...args)).entries;

describe("listWorkspaceEntries", () => {
  beforeEach(() => {
    const tmp = os.tmpdir();
    vi.stubEnv("GIT_CEILING_DIRECTORIES", [tmp, fs.realpathSync(tmp)].join(path.delimiter));
  });

  it.each<[string, () => Promise<void>]>([
    [
      "maxEntries is part of the key",
      async () => {
        const dir = makeTempDir("sgy-ws-cache-limit-");
        for (let i = 0; i < 5; i += 1) writeFile(dir, `file-${i}.txt`);
        await expect(listEntries(dir, { maxEntries: 2 })).resolves.toHaveLength(2);
        await expect(listEntries(dir, { maxEntries: 10 })).resolves.toHaveLength(5);
      },
    ],
    [
      "the resolved workspace root is part of the key",
      async () => {
        const first = makeTempDir("sgy-ws-root-cache-a-");
        const second = makeTempDir("sgy-ws-root-cache-b-");
        writeFile(first, "first.txt");
        writeFile(second, "second.txt");
        await listEntries(first, { maxEntries: 10 });
        await expect(listEntries(second, { maxEntries: 10 })).resolves.toEqual([
          expect.objectContaining({ path: "second.txt", isDir: false }),
        ]);
      },
    ],
    ...(["miss", "hit"] as const).map((call): [string, () => Promise<void>] => [
      `a ${call} returns a copy, so changing it leaves the cached listing alone`,
      async () => {
        const dir = makeTempDir(`sgy-ws-cache-copy-${call}-`);
        writeFile(dir, "a.txt");
        const miss = await listEntries(dir);
        const returned = call === "miss" ? miss : await listEntries(dir);
        returned.push({ path: "injected", isDir: false });
        writeFile(dir, "b.txt");
        await expect(listEntries(dir)).resolves.toEqual([expect.objectContaining({ path: "a.txt", isDir: false })]);
      },
    ]),
    [
      "an empty root lists nothing",
      async () => {
        await expect(listEntries("")).resolves.toEqual([]);
      },
    ],
  ])("cache: %s", async (_name, scenario) => {
    await scenario();
  });

  it.each<[string, () => { files: string[]; cap: number }, { entries: number; complete: boolean; rest: string[] }]>([
    [
      "10,001 paths: the last one waits in the remainder",
      () => ({
        files: [...Array.from({ length: 10_000 }, (_, i) => `${String(i).padStart(4, "0")}.ts`), "z-last.ts"],
        cap: 10_000,
      }),
      { entries: 10_000, complete: false, rest: ["z-last.ts"] },
    ],
    [
      "exactly full is complete",
      () => ({ files: Array.from({ length: 10_000 }, (_, i) => `${String(i).padStart(4, "0")}.ts`), cap: 10_000 }),
      { entries: 10_000, complete: true, rest: [] },
    ],
    [
      "a file that fits without its parent folder is incomplete",
      () => ({ files: ["a/b/c.ts"], cap: 2 }),
      { entries: 2, complete: false, rest: [] },
    ],
    [
      "skipped segments never reach the remainder",
      () => ({ files: ["a.ts", "node_modules/x.js", ".git/HEAD", "b.ts"], cap: 1 }),
      { entries: 1, complete: false, rest: ["b.ts"] },
    ],
  ])("buildEntriesFromFiles: %s", (_row, input, expected) => {
    const { files, cap } = input();
    const built = buildEntriesFromFiles(files, cap);
    expect(built.entries).toHaveLength(expected.entries);
    expect(built.complete).toBe(expected.complete);
    expect([...(built.rest ?? [])]).toEqual(expected.rest);
  });

  it.runIf(hasCommand("git"))("marks a capped git listing incomplete and keeps the files past the cap", async () => {
    const repo = makeTempDir("sgy-ws-git-rest-");
    execFileSync("git", ["init", "-q"], { cwd: repo, env: gitEnvFor(repo) });
    for (const name of ["a.ts", "b.ts", "c.ts", "z-last.ts"]) writeFile(repo, name, "");
    const listing = await listWorkspaceEntries(repo, { maxEntries: 3 });
    expect(listing.source).toBe("git");
    expect(listing.complete).toBe(false);
    expect(listing.rest).toContain("z-last.ts");
    expect((await listWorkspaceEntries(repo, { maxEntries: 10 })).complete).toBe(true);
  });

  it("marks a readdir listing incomplete only when it skipped work", async () => {
    const dir = makeTempDir("sgy-ws-readdir-full-");
    for (let i = 0; i < 5; i += 1) writeFile(dir, `f${i}.txt`);
    const formatListing = (label: string, listing: Awaited<ReturnType<typeof listWorkspaceEntries>>) =>
      `[${label}] source=${listing.source} complete=${String(listing.complete)} entries.length=${listing.entries.length}`;

    const exact = await listWorkspaceEntries(dir, { maxEntries: 5 });
    expect(exact, formatListing("exact-cap", exact)).toMatchObject({ source: "readdir", complete: true });
    clearWorkspaceFileCache();
    writeFile(dir, "f5.txt");
    const overCap = await listWorkspaceEntries(dir, { maxEntries: 5 });
    expect(overCap.complete, formatListing("over-cap", overCap)).toBe(false);
    clearWorkspaceFileCache();
    const timedOut = await listWorkspaceEntries(dir, { timeoutMs: 0 });
    expect(timedOut.complete, formatListing("timeout-0", timedOut)).toBe(false);
  });

  it("does not cache a timed-out partial listing", async () => {
    const dir = makeTempDir("sgy-ws-timeout-");
    writeFile(dir, "present.txt");

    const first = await listWorkspaceEntries(dir, { timeoutMs: 0 });
    expect(
      first.entries,
      `[timeout-0] source=${first.source} complete=${String(first.complete)} entries.length=${first.entries.length}`,
    ).toEqual([]);
    const second = await listWorkspaceEntries(dir, { timeoutMs: 5_000 });
    expect(
      second.entries,
      `[retry-present.txt] source=${second.source} complete=${String(second.complete)} entries.length=${second.entries.length}`,
    ).toContainEqual(expect.objectContaining({ path: "present.txt", isDir: false }));
  });

  it.runIf(hasCommand("git")).each(GIT_OVERRIDE_ROWS)(
    "applies inherited Git variables only when their work tree contains the folder: $row",
    async ({ setup }) => {
      const { sessionFolder, listing } = setup(gitOverrideArea(() => makeTempDir("sgy-ws-override-")));
      const entries = await listEntries(sessionFolder);
      expect(entries.map((entry) => entry.path).sort()).toEqual([...listing].sort());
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

      const entries = await listEntries(repo);
      expect(entries).toContainEqual(expect.objectContaining({ path: "src", isDir: true }));
      expect(entries).toContainEqual(expect.objectContaining({ path: "src/ui", isDir: true }));
      expect(entries).toContainEqual(
        expect.objectContaining({
          path: "src/ui/App.tsx",
          isDir: false,
          lowerPath: "src/ui/app.tsx",
        }),
      );
      expect(entries).toContainEqual(expect.objectContaining({ path: "src/cli.ts", isDir: false }));

      const paths = entries.map((e) => e.path);
      expect(paths.some((p) => p.startsWith("dist"))).toBe(false);
      expect(paths).not.toContain("debug.log");
      expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
      expect(paths.some((p) => p.includes(".git/"))).toBe(false);

      await expect(listEntries(repo, { maxEntries: 2 })).resolves.toHaveLength(2);
    },
  );

  it("falls back to readdir in a non-git dir, skips .git and node_modules and does not follow symlinks", async () => {
    const dir = makeTempDir("sgy-ws-nongit-");
    writeFile(dir, "docs/guide.md", "# guide\n");
    writeFile(dir, ".git/HEAD", "ref: refs/heads/main\n");
    writeFile(dir, "node_modules/dep/index.js", "");
    fs.mkdirSync(path.join(dir, "empty"));
    // "junction" lets this run unprivileged on Windows; POSIX ignores the type.
    fs.symlinkSync(path.join(dir, "docs"), path.join(dir, "docs-link"), "junction");

    const entries = await listEntries(dir);
    expect(entries).toContainEqual(expect.objectContaining({ path: "docs", isDir: true }));
    expect(entries).toContainEqual(expect.objectContaining({ path: "docs/guide.md", isDir: false }));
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
    await listEntries(dir, { timeoutMs: 5_000 });
    expect(unrefSpies.length).toBeGreaterThan(0);
    expect(unrefSpies.every((spy) => spy.mock.calls.length > 0)).toBe(true);
    vi.mocked(globalThis.setTimeout).mockRestore();

    clearWorkspaceFileCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    const readdir = fs.promises.readdir;
    vi.spyOn(fs.promises, "readdir").mockImplementationOnce((async (...args: Parameters<typeof readdir>) => {
      const dirents = await readdir(...args);
      vi.setSystemTime(Date.now() + 60_000);
      return dirents;
    }) as typeof readdir);
    await expect(listEntries(dir, { timeoutMs: 1_000 })).resolves.toEqual([]);

    vi.useRealTimers();
    await expect(listEntries(dir, { timeoutMs: 1_000 })).resolves.toContainEqual(
      expect.objectContaining({ path: "a.txt", isDir: false }),
    );
  });
});

describe("matching a partial listing", () => {
  const entry = (p: string, isDir = false): WorkspaceEntry => ({ path: p, isDir, lowerPath: p.toLowerCase() });
  const fuzzyFodder = Array.from({ length: 60 }, (_, i) => entry(`zz-last-${i}.ts`));
  const partial = (rest: string[]): WorkspaceListing => ({
    entries: fuzzyFodder,
    complete: false,
    source: "git",
    rest,
  });

  it.each<[string, WorkspaceListing, string, string]>([
    ["an exact basename beats 50 fuzzy matches", partial(["deep/z-last.ts"]), "z-last.ts", "deep/z-last.ts"],
    ["an exact path beats them too", partial(["deep/z-last.ts"]), "deep/z-last.ts", "deep/z-last.ts"],
    ["a quoted query matches the same way", partial(["deep/z last.ts"]), '"z last.ts', "deep/z last.ts"],
    [
      "a directory query drills into its children",
      { entries: [entry("src", true), entry("src/ui.ts")], complete: false, source: "git", rest: ["src-other.ts"] },
      "src/",
      "src/ui.ts",
    ],
    [
      "a directory with only late children",
      { entries: [entry("src", true)], complete: false, source: "git", rest: ["src/z.ts", "src/a/b", "src.ts"] },
      "src/",
      "src/z.ts",
    ],
    ["exact spelling wins on case-sensitive disks", partial(["Test.ts", "test.ts"]), "test.ts", "test.ts"],
    [
      "a substring of the remainder fills the list",
      { entries: [entry("a.ts")], complete: false, source: "git", rest: ["lib/needle-long-name.ts", "needle.ts"] },
      "needle",
      "needle.ts",
    ],
  ])("%s", (_row, listing, query, first) => {
    const matches = matchWorkspaceListing(listing, query, 50);
    expect(matches[0]?.path).toBe(first);
    expect(matches.length).toBeLessThanOrEqual(50);
    expect(new Set(matches.map((m) => m.path)).size).toBe(matches.length);
  });

  it("keeps the shortest distinct remainder matches even when they arrive last", () => {
    const rest = [
      ...Array.from({ length: 100 }, (_, i) => `needle/long-file-${i}`),
      "needle/b",
      "needle/b",
      "needle/a",
    ];
    expect(matchWorkspaceListing(partial(rest), "needle", 2).map((e) => e.path)).toEqual(["needle/a", "needle/b"]);
  });

  it("matches a complete listing exactly as before", () => {
    const listing: WorkspaceListing = { entries: fuzzyFodder, complete: true, source: "git" };
    expect(matchWorkspaceListing(listing, "zz", 5)).toEqual(filterWorkspaceEntries(fuzzyFodder, "zz", 5));
  });
});

describe("probeWorkspacePath", () => {
  it("finds a file or a folder by its exact relative path", async () => {
    const dir = makeTempDir("sgy-ws-probe-");
    writeFile(dir, "deep/inside/Makefile", "");
    writeFile(dir, "..notes", "");
    await expect(probeWorkspacePath(dir, "..notes")).resolves.toMatchObject({ path: "..notes" });
    await expect(probeWorkspacePath(dir, "./deep/inside/Makefile")).resolves.toBeNull();
    await expect(probeWorkspacePath(dir, "deep/inside/Makefile")).resolves.toEqual(
      expect.objectContaining({ path: "deep/inside/Makefile", isDir: false }),
    );
    await expect(probeWorkspacePath(dir, "deep/inside/")).resolves.toEqual(
      expect.objectContaining({ path: "deep/inside", isDir: true }),
    );
    await expect(probeWorkspacePath(dir, "deep/missing.ts")).resolves.toBeNull();
  });

  it.each([
    "../outside.txt",
    "/etc/hosts",
    "C:/Windows/win.ini",
    "node_modules/x.js",
    ".git/HEAD",
    "a/../../outside.txt",
    ".sgy/worktrees/w/a.ts",
    "",
  ])("rejects %j", async (query) => {
    const dir = makeTempDir("sgy-ws-probe-reject-");
    writeFile(dir, "node_modules/x.js", "");
    writeFile(dir, ".git/HEAD", "");
    writeFile(dir, ".sgy/worktrees/w/a.ts", "");
    await expect(probeWorkspacePath(dir, query)).resolves.toBeNull();
  });

  it.each([".git", "node_modules", ".sgy/worktrees"])("rejects aliases into %s", async (skipped) => {
    const dir = makeTempDir("sgy-ws-probe-alias-");
    writeFile(dir, `${skipped}/file`, "");
    fs.symlinkSync(path.join(dir, skipped), path.join(dir, "alias"), "junction");
    await expect(probeWorkspacePath(dir, "alias/file")).resolves.toBeNull();
  });

  it("rejects a symlink that leads outside the workspace", async () => {
    const outside = makeTempDir("sgy-ws-probe-out-");
    writeFile(outside, "secret.txt", "");
    const dir = makeTempDir("sgy-ws-probe-link-");
    fs.symlinkSync(outside, path.join(dir, "escape"), "junction");
    await expect(probeWorkspacePath(dir, "escape/secret.txt")).resolves.toBeNull();
  });
});

describe("suggestWorkspaceDirectories", () => {
  it("times out even when the initial realpath stalls", async () => {
    vi.useFakeTimers();
    const root = vi.spyOn(fs.promises, "realpath").mockImplementationOnce(() => new Promise(() => {}));
    try {
      const result = suggestWorkspaceDirectories("/ws", "", { timeoutMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      expect(await Promise.race([result, Promise.resolve("pending")])).toEqual([]);
    } finally {
      root.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lists workspace subdirectories for relative, absolute, and home-relative spellings", async () => {
    const fakeHome = makeTempDir("sgy-adddir-home-");
    const ws = path.join(fakeHome, "proj");
    fs.mkdirSync(path.join(ws, "src", "ui"), { recursive: true });
    fs.mkdirSync(path.join(ws, "my dir", "nested"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".hidden"), { recursive: true });
    fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
    writeFile(ws, "README.md", "hi");
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("USERPROFILE", fakeHome);

    await expect(suggestWorkspaceDirectories(ws, "")).resolves.toEqual(["my dir", "src"]);
    await expect(suggestWorkspaceDirectories(ws, "s")).resolves.toEqual(["src"]);
    await expect(suggestWorkspaceDirectories(ws, "src/")).resolves.toEqual(["src/ui"]);
    await expect(suggestWorkspaceDirectories(ws, `${ws}/s`)).resolves.toEqual([`${ws}/src`]);
    await expect(suggestWorkspaceDirectories(ws, "~/proj/s")).resolves.toEqual(["~/proj/src"]);
    await expect(suggestWorkspaceDirectories(ws, "~/proj/src/")).resolves.toEqual(["~/proj/src/ui"]);
  });

  it("rejects hidden paths, symlinks, and outside-workspace paths before enumeration", async () => {
    const outside = makeTempDir("sgy-adddir-out-");
    fs.mkdirSync(path.join(outside, "secret-dir"), { recursive: true });
    const ws = makeTempDir("sgy-adddir-ws-");
    fs.mkdirSync(path.join(ws, "real", "child"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".secret", "inner"), { recursive: true });
    fs.symlinkSync(outside, path.join(ws, "link-out"), "junction");
    fs.symlinkSync(path.join(ws, "real"), path.join(ws, "link-in"), "junction");

    const readdirSpy = vi.spyOn(fs.promises, "readdir");
    await expect(suggestWorkspaceDirectories(ws, "../")).resolves.toEqual([]);
    await expect(suggestWorkspaceDirectories(ws, outside + "/")).resolves.toEqual([]);
    await expect(suggestWorkspaceDirectories(ws, ".sec")).resolves.toEqual([]);
    await expect(suggestWorkspaceDirectories(ws, ".secret/")).resolves.toEqual([]);
    await expect(suggestWorkspaceDirectories(ws, "link-out/")).resolves.toEqual([]);
    await expect(suggestWorkspaceDirectories(ws, "link-in/")).resolves.toEqual([]);
    expect(readdirSpy).not.toHaveBeenCalled();

    const top = await suggestWorkspaceDirectories(ws, "");
    expect(top).toEqual(["real"]);
  });

  it("returns empty suggestions when a nested directory is missing or readdir fails", async () => {
    const ws = makeTempDir("sgy-adddir-err-");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    await expect(suggestWorkspaceDirectories(ws, "missing/")).resolves.toEqual([]);
    const readdirSpy = vi.spyOn(fs.promises, "readdir").mockRejectedValueOnce(new Error("EACCES"));
    try {
      await expect(suggestWorkspaceDirectories(ws, "src/")).resolves.toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it.runIf(isPosix)(
    "formats special directory names so every candidate resolves to the exact directory and excludes unrepresentable names",
    async () => {
      const fakeHome = makeTempDir("sgy-adddir-special-home-");
      const ws = path.join(fakeHome, "ws");
      const specialNames = ["a\\b", "ab", '"dest"', "dest", "'single'", '"a\'b"', "~"];
      for (const name of specialNames) {
        fs.mkdirSync(path.join(ws, name, "child"), { recursive: true });
      }
      fs.mkdirSync(path.join(ws, "bad\ndir"), { recursive: true });
      vi.stubEnv("HOME", fakeHome);
      vi.stubEnv("USERPROFILE", fakeHome);

      for (const name of ["src\x07", "src"]) fs.mkdirSync(path.join(ws, name, "child"), { recursive: true });
      await expect(suggestWorkspaceDirectories(ws, "src", { limit: 1 })).resolves.toEqual(["src"]);
      const suggested = await suggestWorkspaceDirectories(ws, "");
      expect(suggested).not.toContain("src\x07");
      expect(suggested).not.toContain("bad\ndir");
      expect(suggested).toContain("./~");
      expect(suggested).not.toContain("~");

      const resolvedPaths = new Set<string>();
      for (const candidate of suggested) {
        const enterFormatted = formatAddDirArg(candidate);
        const enterResolved = resolveUserPath(parseAddDirArg(enterFormatted.text), ws);
        resolvedPaths.add(enterResolved);

        const tabFormatted = formatAddDirArg(candidate, { trailingSlash: true });
        const tabQuery = unquoteAddDirQuery(tabFormatted.text).query;
        expect(resolveUserPath(tabQuery, ws)).toBe(enterResolved);
        const children = await suggestWorkspaceDirectories(ws, tabQuery);
        expect(children).toHaveLength(1);
        const childEnter = formatAddDirArg(children[0]!);
        expect(resolveUserPath(parseAddDirArg(childEnter.text), ws)).toBe(path.join(enterResolved, "child"));
      }

      for (const name of specialNames) {
        expect(resolvedPaths.has(path.join(ws, name))).toBe(true);
      }
      expect(resolvedPaths.has(fakeHome)).toBe(false);
    },
  );

  it("ranks exact-case directory matches ahead of case-insensitive siblings across all filesystems", async () => {
    const ws = makeTempDir("sgy-adddir-case-");
    const makeDirent = (name: string) =>
      ({
        name,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }) as fs.Dirent;
    const readdirSpy = vi
      .spyOn(fs.promises, "readdir")
      .mockResolvedValue([makeDirent("SRC"), makeDirent("src"), makeDirent("src-extra")] as never);
    try {
      await expect(suggestWorkspaceDirectories(ws, "src", { limit: 1 })).resolves.toEqual(["src"]);
      await expect(suggestWorkspaceDirectories(ws, "SRC", { limit: 1 })).resolves.toEqual(["SRC"]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it("handles explicit quotes, quote flipping, trailing slashes, and Windows path rules in add-dir helpers", () => {
    expect(formatAddDirArg("~", { trailingSlash: true })).toEqual({ text: "./~/", cursorOffset: 4 });
    expect(formatAddDirArg('has "quote"', { quote: '"', trailingSlash: true })).toEqual({
      text: "'has \"quote\"/'",
      cursorOffset: 13,
    });
    expect(formatAddDirArg("has 'quote'", { quote: "'", trailingSlash: false })).toEqual({
      text: "\"has 'quote'\"",
      cursorOffset: 13,
    });
    withPlatform("win32", () => {
      expect(resolveUserPath("~\\docs", "C:\\ws")).toContain("docs");
      expect(resolveUserPath("sub", () => "/fallback")).toContain("sub");
      expect(unquoteAddDirQuery("dir\\ name").query).toBe("dir name");
      expect(unquoteAddDirQuery('"open').query).toBe("open");
      expect(parseAddDirArg("dir\\ name")).toBe("dir name");
      expect(formatAddDirArg("a\\b\\", { trailingSlash: true })).toEqual({ text: "a\\b\\", cursorOffset: 4 });
    });
  });
});

describe("readWorkspaceFileLineCount", () => {
  it.each<[string, string, number]>([
    ["empty file", "", 0],
    ["single line without trailing newline", "a", 1],
    ["single line with trailing newline", "a\n", 1],
    ["two lines with trailing newline", "a\nb\n", 2],
    ["two lines without trailing newline", "a\nb", 2],
    ["CRLF lines", "a\r\nb\r\nc\r\n", 3],
  ])("counts %s", async (_label, content, expected) => {
    const dir = makeTempDir("sgy-ws-lines-");
    writeFile(dir, "sample.txt", content);
    await expect(readWorkspaceFileLineCount(dir, "sample.txt")).resolves.toBe(expected);
  });

  it("returns null for files larger than 1 MiB, outside symlinks, excluded targets, and non-regular files", async () => {
    const dir = makeTempDir("sgy-ws-lines-guard-");
    const outside = makeTempDir("sgy-ws-lines-out-");
    writeFile(outside, "secret.txt", "a\nb\n");
    writeFile(dir, "big.txt", "x".repeat(1024 * 1024 + 1));
    writeFile(dir, ".git/HEAD", "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(dir, "subdir"));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "escape.txt"));
    fs.symlinkSync(path.join(dir, ".git"), path.join(dir, "git-alias"), "junction");

    await expect(readWorkspaceFileLineCount(dir, "big.txt")).resolves.toBeNull();
    await expect(readWorkspaceFileLineCount(dir, "escape.txt")).resolves.toBeNull();
    await expect(readWorkspaceFileLineCount(dir, "git-alias/HEAD")).resolves.toBeNull();
    await expect(readWorkspaceFileLineCount(dir, "subdir")).resolves.toBeNull();
    await expect(readWorkspaceFileLineCount(dir, "../outside.txt")).resolves.toBeNull();
  });
});

describe.runIf(hasCommand("git"))("readCheckout", () => {
  // Match fs.promises.realpath in readCheckout. On Windows the temp directory
  // can contain an 8.3 alias (RUNNER~1) that non-native realpathSync preserves.
  const real = (p: string) => fs.realpathSync.native(p);

  beforeEach(() => {
    const tmp = os.tmpdir();
    vi.stubEnv("GIT_CEILING_DIRECTORIES", [tmp, real(tmp)].join(path.delimiter));
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) vi.stubEnv(name, undefined);
  });

  const identity = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: { ...gitEnvFor(cwd), ...identity }, encoding: "utf8" }).trim();
  const committedRepo = (prefix: string): string => {
    const repo = real(makeTempDir(prefix));
    git(repo, "init", "-q");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFile(repo, "a.txt", "a");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "first");
    return repo;
  };

  it.each<[string, () => { cwd: string; expected: Partial<CheckoutInfo> & Record<string, unknown> }]>([
    [
      "a main checkout",
      () => {
        const repo = committedRepo("sgy-co-main-");
        return {
          cwd: repo,
          expected: { kind: "git", toplevel: repo, commonDir: real(path.join(repo, ".git")), branch: "main" },
        };
      },
    ],
    [
      "a subfolder",
      () => {
        const repo = committedRepo("sgy-co-sub-");
        fs.mkdirSync(path.join(repo, "pkg"));
        return { cwd: path.join(repo, "pkg"), expected: { kind: "git", toplevel: repo, branch: "main" } };
      },
    ],
    [
      "a linked worktree",
      () => {
        const repo = committedRepo("sgy-co-linked-");
        const wt = path.join(path.dirname(repo), `${path.basename(repo)}-wt`);
        tempDirs.push(wt);
        git(repo, "worktree", "add", "-q", "-b", "feat", wt);
        return {
          cwd: wt,
          expected: { kind: "git", toplevel: real(wt), commonDir: real(path.join(repo, ".git")), branch: "feat" },
        };
      },
    ],
    [
      "a detached HEAD",
      () => {
        const repo = committedRepo("sgy-co-detached-");
        git(repo, "checkout", "-q", "--detach");
        return { cwd: repo, expected: { kind: "git", branch: null, head: git(repo, "rev-parse", "--short", "HEAD") } };
      },
    ],
    [
      "a separate Git directory",
      () => {
        const parent = real(makeTempDir("sgy-co-separate-"));
        const work = path.join(parent, "work");
        git(parent, "init", "-q", `--separate-git-dir=${path.join(parent, "store.git")}`, work);
        return {
          cwd: work,
          expected: { kind: "git", toplevel: work, commonDir: path.join(parent, "store.git"), head: null },
        };
      },
    ],
    [
      "an unborn branch",
      () => {
        const repo = real(makeTempDir("sgy-co-unborn-"));
        git(repo, "init", "-q");
        git(repo, "symbolic-ref", "HEAD", "refs/heads/first");
        return { cwd: repo, expected: { kind: "git", branch: "first", head: null } };
      },
    ],
    [
      "a bare repository",
      () => {
        const bare = real(makeTempDir("sgy-co-bare-"));
        git(bare, "init", "-q", "--bare");
        return { cwd: bare, expected: { kind: "unavailable", reason: "bare" } };
      },
    ],
    [
      "a missing folder",
      () => ({
        cwd: path.join(makeTempDir("sgy-co-gone-"), "missing"),
        expected: { kind: "unavailable", reason: "missing" },
      }),
    ],
    [
      "a folder outside Git",
      () => {
        const dir = real(makeTempDir("sgy-co-plain-"));
        return { cwd: dir, expected: { kind: "folder", cwd: dir } };
      },
    ],
  ])("%s", async (_row, setup) => {
    const { cwd, expected } = setup();
    const info = await readCheckout(cwd);
    expect(info).toMatchObject(expected);
    if (info.kind === "git" && expected.head === undefined) expect(info.head).toMatch(/^[0-9a-f]{4,}$/);
  });

  it.runIf(isPosix)("distinguishes checkouts whose paths differ by trailing whitespace", async () => {
    const parent = real(makeTempDir("sgy-co-spaces-"));
    for (const name of ["repo", "repo "]) {
      const cwd = path.join(parent, name);
      fs.mkdirSync(cwd);
      git(cwd, "init", "-q");
      await expect(readCheckout(cwd)).resolves.toMatchObject({ kind: "git", toplevel: cwd });
    }
  });

  it("reads a worktree under .sgy/worktrees from its own metadata, not the parent's inherited Git variables", async () => {
    const repo = committedRepo("sgy-co-managed-");
    const wt = path.join(repo, ".sgy", "worktrees", "w1");
    git(repo, "worktree", "add", "-q", "-b", "sgy/w1", wt);
    writeFile(wt, "only-in-wt.txt", "");
    vi.stubEnv("GIT_DIR", path.join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);

    await expect(readCheckout(wt)).resolves.toMatchObject({ kind: "git", toplevel: real(wt), branch: "sgy/w1" });
    await expect(readCheckout(repo)).resolves.toMatchObject({ kind: "git", toplevel: repo, branch: "main" });
    await expect(resolveWorkspaceRoot(wt)).resolves.toBe(real(wt));
    const fromParent = (await listWorkspaceEntries(repo)).entries.map((e) => e.path);
    expect(fromParent.some((p) => p.startsWith(".sgy"))).toBe(false);
    const fromWorktree = (await listWorkspaceEntries(wt)).entries.map((e) => e.path);
    expect(fromWorktree).toContain("only-in-wt.txt");
    expect(fromWorktree).toContain("a.txt");
  });

  it("never lists a managed worktree from its parent when it falls back to readdir", async () => {
    const dir = real(makeTempDir("sgy-co-readdir-"));
    writeFile(dir, ".sgy/worktrees/w/inner.ts", "");
    writeFile(dir, ".sgy/notes.md", "");
    const paths = (await listWorkspaceEntries(dir)).entries.map((e) => e.path);
    expect(paths).toContain(".sgy/notes.md");
    expect(paths.some((p) => p.startsWith(".sgy/worktrees"))).toBe(false);
  });
});

describe.runIf(hasCommand("git"))("/diff working-tree reader", () => {
  const real = (p: string) => fs.realpathSync.native(p);
  beforeEach(() => {
    const tmp = os.tmpdir();
    vi.stubEnv("GIT_CEILING_DIRECTORIES", [tmp, real(tmp)].join(path.delimiter));
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const identity = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd,
      env: { ...gitEnvFor(cwd), ...identity },
      encoding: "utf8",
    });
  const repoWith = (files: Record<string, string> = {}): string => {
    const repo = real(makeTempDir("sgy-diff-"));
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "false");
    writeFile(repo, "a.txt", "1\n2\n3\n");
    writeFile(repo, "b.txt", "b\n");
    for (const [name, content] of Object.entries(files)) writeFile(repo, name, content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    return repo;
  };
  it.each(["ancestor", "descendant", "unborn"] as const)("rejects index path collisions (%s)", async (collision) => {
    const repo = repoWith();
    if (collision === "unborn") git(repo, "checkout", "-q", "--orphan", "fresh");
    const indexed = collision === "ancestor" ? "d" : "d/file";
    const target = collision === "ancestor" ? "d/file" : "d";
    writeFile(repo, indexed, "staged");
    git(repo, "add", indexed);
    fs.rmSync(path.join(repo, "d"), { recursive: true });
    writeFile(repo, target, "replacement");
    const before = git(repo, "ls-files", "--stage");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const file = status.files.find((f) => f.path === target && f.side === "untracked");
    expect(file).toBeDefined();
    await expect(prepareDiffAction(repo, status, file!)).rejects.toThrow();
    expect(git(repo, "ls-files", "--stage")).toBe(before);
  });

  it.each(["deleted", "renamed"])("refuses to restore a %s path over staged descendants", async (kind) => {
    const repo = repoWith();
    if (kind === "renamed") git(repo, "mv", "a.txt", "moved");
    else git(repo, "rm", "a.txt");
    writeFile(repo, "a.txt/child", "unrelated");
    git(repo, "add", "a.txt/child");
    fs.rmSync(path.join(repo, "a.txt"), { recursive: true });
    const before = git(repo, "ls-files", "--stage");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const file = status.files.find((f) => f.side === "staged" && (f.origPath ?? f.path) === "a.txt");
    expect(file?.kind).toBe(kind === "renamed" ? "R" : "D");
    await expect(prepareDiffAction(repo, status, file!)).rejects.toThrow();
    expect(git(repo, "ls-files", "--stage")).toBe(before);
  });

  it.each(["modified", "deleted"])("preserves a replacement at discard publication (%s)", async (kind) => {
    const repo = repoWith();
    const dest = path.join(repo, "a.txt");
    if (kind === "modified") writeFile(repo, "a.txt", "working");
    else fs.unlinkSync(dest);
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const action = await prepareDiffAction(repo, status, status.files.find((f) => f.path === "a.txt")!);
    const before = git(repo, "show", ":a.txt");
    let checks = 0;
    await expect(
      discardFile(action, () => {
        if (++checks === 2) {
          writeFile(repo, "replacement", "new work");
          fs.renameSync(path.join(repo, "replacement"), dest);
        }
        return true;
      }),
    ).rejects.toThrow();
    expect(fs.readFileSync(dest, "utf8")).toBe("new work");
    expect(git(repo, "show", ":a.txt")).toBe(before);
    expect(fs.existsSync(path.join(repo, ".git/index.lock"))).toBe(false);
  });

  it("keeps both files when a writer fills the destination during discard", async () => {
    const repo = repoWith();
    const dest = path.join(repo, "a.txt");
    writeFile(repo, "a.txt", "working");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const action = await prepareDiffAction(repo, status, status.files.find((f) => f.path === "a.txt")!);
    const link = fs.promises.link;
    const spy = vi.spyOn(fs.promises, "link").mockImplementationOnce(async (source, target) => {
      fs.writeFileSync(dest, "new work", { flag: "wx" });
      await link(source, target);
    });
    try {
      await expect(discardFile(action)).rejects.toThrow(/original/i);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(dest, "utf8")).toBe("new work");
    const saved = fs.readdirSync(repo).find((name) => name.startsWith(".sgy-discard-"));
    expect(fs.readFileSync(path.join(repo, saved!, "original"), "utf8")).toBe("working");
    expect(fs.existsSync(path.join(repo, ".git/index.lock"))).toBe(false);
  });

  it.each([stageFile, unstageFile, discardFile])("rejects an intervening index write for %s", async (apply) => {
    const repo = repoWith();
    writeFile(repo, "a.txt", "index");
    git(repo, "add", "a.txt");
    writeFile(repo, "a.txt", "working");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const action = await prepareDiffAction(
      repo,
      status,
      status.files.find((f) => f.side === (apply === unstageFile ? "staged" : "unstaged"))!,
    );
    const other = git(repo, "rev-parse", ":b.txt").trim();
    let changed = false;
    await expect(
      apply(action, () => {
        if (!changed) git(repo, "update-index", "--cacheinfo", "100644," + other + ",a.txt");
        changed = true;
        return true;
      }),
    ).rejects.toThrow();
    expect(changed).toBe(true);
    expect(git(repo, "show", ":a.txt")).toBe("b\n");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("working");
    expect(fs.existsSync(path.join(repo, ".git/index.lock"))).toBe(false);
  });

  it("stages and unstages on an unborn branch and respects an existing index lock", async () => {
    const repo = real(makeTempDir("sgy-diff-"));
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "false");
    writeFile(repo, "folder/nested/file", "hello");
    const target = async () => {
      const status = await readWorkingTreeStatus(repo);
      if (status.kind !== "repo") throw Error("not repo");
      return prepareDiffAction(repo, status, status.files[0]!);
    };
    await stageFile(await target());
    const action = await target();
    const lock = path.join(repo, ".git/index.lock");
    fs.writeFileSync(lock, "busy");
    await expect(unstageFile(action)).rejects.toThrow();
    expect(fs.readFileSync(lock, "utf8")).toBe("busy");
    expect(git(repo, "show", ":folder/nested/file")).toBe("hello");
    fs.unlinkSync(lock);
    await unstageFile(action);
    expect(git(repo, "ls-files")).toBe("");
  });

  it("reviews staged changes when working tree enumeration fails", async () => {
    const repo = repoWith();
    git(repo, "mv", "a.txt", "renamed");
    const { reviewPrompt } = await import("../../src/ui/app/review-command.js");
    const commands = await import("../../src/git/git-command.js");
    const run = commands.runGit;
    const spy = vi
      .spyOn(commands, "runGit")
      .mockImplementation((args, opts) =>
        args.includes("status") || args.includes("diff-files")
          ? Promise.resolve({ ok: false, reason: "too-large", stderr: "" })
          : run(args, opts),
      );
    try {
      await expect(reviewPrompt(repo, "staged")).resolves.toContain("a.txt → renamed");
      await expect(reviewPrompt(repo, "uncommitted")).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it("stages literal paths, unstages renames and discards only the unstaged side", async () => {
    const repo = repoWith({ "[x]": "first\n", "dir/file": "sibling", "dir/nested/file": "original" });
    const target = async (name: string, side: ChangedFile["side"]) => {
      const status = await readWorkingTreeStatus(repo);
      if (status.kind !== "repo") throw Error("not repo");
      return prepareDiffAction(repo, status, status.files.find((f) => f.path === name && f.side === side)!);
    };
    writeFile(repo, "dir/nested/file", "updated");
    await stageFile(await target("dir/nested/file", "unstaged"));
    expect(git(repo, "show", ":dir/nested/file")).toBe("updated");
    await unstageFile(await target("dir/nested/file", "staged"));
    writeFile(repo, "[x]", "second\n");
    writeFile(repo, "x", "untouched");
    await stageFile(await target("[x]", "unstaged"));
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("[x]");
    writeFile(repo, "[x]", "third\n");
    const stale = await target("[x]", "unstaged");
    writeFile(repo, "[x]", "fourth\n");
    await expect(discardFile(stale)).rejects.toThrow();
    expect(fs.readFileSync(path.join(repo, "[x]"), "utf8")).toBe("fourth\n");
    await discardFile(await target("[x]", "unstaged"));
    expect(fs.readFileSync(path.join(repo, "[x]"), "utf8")).toBe("second\n");
    expect(git(repo, "show", ":[x]")).toBe("second\n");
    git(repo, "mv", "b.txt", "renamed");
    await unstageFile(await target("renamed", "staged"));
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("[x]");
    expect(fs.existsSync(path.join(repo, "renamed"))).toBe(true);
    await stageFile(await target("x", "untracked"));
    expect(git(repo, "show", ":x")).toBe("untouched");
  });

  it.runIf(isPosix)("refuses binary, filtered, non-UTF-8, linked and incomplete action targets", async () => {
    const repo = repoWith();
    writeFile(repo, ".gitattributes", "a.txt filter=unsafe\n");
    append(repo, "a.txt", "changed");
    fs.writeFileSync(path.join(repo, "binary"), Buffer.from([0, 1]));
    fs.writeFileSync(path.join(repo, "invalid"), Buffer.from([255]));
    fs.symlinkSync("b.txt", path.join(repo, "link"));
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    for (const name of ["a.txt", "binary", "invalid", "link"]) {
      await expect(prepareDiffAction(repo, status, status.files.find((f) => f.path === name)!)).rejects.toThrow();
    }
    await expect(
      prepareDiffAction(repo, { ...status, omitted: 1 }, status.files.find((f) => f.path === ".gitattributes")!),
    ).rejects.toThrow();
  });

  it("pins moving refs, rejects option-like revisions and compares local bytes without refreshing the index", async () => {
    const repo = repoWith();
    git(repo, "branch", "base");
    writeFile(repo, "a.txt", "second\n");
    git(repo, "commit", "-qam", "second");
    writeFile(repo, "a.txt", "local\n");
    const index = () => fs.readFileSync(path.join(repo, ".git/index"));
    const before = index();
    expect(await readRefDiffStatus(repo, "--help")).toMatchObject({ kind: "error" });
    const status = await readRefDiffStatus(repo, "base");
    if (status.kind !== "repo" || !status.baseId) throw Error("missing base");
    git(repo, "branch", "-f", "base", "HEAD");
    const patch = diffText(await readRefFileDiff(repo, status.files[0]!, status.baseId));
    expect(patch).toContain("-1");
    expect(patch).toContain("+local");
    expect(index()).toEqual(before);
    expect(await readRefDiffStatus(repo, "base")).not.toMatchObject({ baseId: status.baseId });
    expect(await readRefFileDiff(repo, status.files[0]!, "not-a-sha")).toEqual({
      kind: "notice",
      message: "Invalid commit",
    });
    const outside = real(makeTempDir("sgy-outside-"));
    expect(await readRefDiffStatus(outside, "HEAD")).toEqual({ kind: "not-a-repo", folder: outside });
    expect(await readWorkingTreeStatus(repo, 0)).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/timed out/i),
    });
  });

  it("rejects mismatched action sides, disappeared targets and invalid repo roots", async () => {
    const repo = repoWith();
    writeFile(repo, "a.txt", "staged\n");
    git(repo, "add", "a.txt");
    writeFile(repo, "b.txt", "unstaged\n");
    writeFile(repo, "u.txt", "untracked\n");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const staged = await prepareDiffAction(
      repo,
      status,
      status.files.find((f) => f.path === "a.txt" && f.side === "staged")!,
    );
    const unstaged = await prepareDiffAction(
      repo,
      status,
      status.files.find((f) => f.path === "b.txt" && f.side === "unstaged")!,
    );
    const untracked = await prepareDiffAction(
      repo,
      status,
      status.files.find((f) => f.path === "u.txt" && f.side === "untracked")!,
    );
    await expect(stageFile(staged)).rejects.toThrow();
    await expect(unstageFile(unstaged)).rejects.toThrow();
    await expect(discardFile(staged)).rejects.toThrow();
    await expect(discardFile(untracked)).rejects.toThrow();
    const outside = real(makeTempDir("sgy-outside-"));
    await expect(prepareDiffAction(outside, status, status.files[0]!)).rejects.toThrow();
    await expect(stageFile({ ...unstaged, folder: outside })).rejects.toThrow();
    git(repo, "checkout", "--", "b.txt");
    await expect(stageFile(unstaged)).rejects.toThrow();
    expect(fs.existsSync(path.join(repo, ".git/index.lock"))).toBe(false);
  });

  it("rejects HEAD blob ancestors and occupied rename origins", async () => {
    const repo = repoWith({ d: "committed\n" });
    git(repo, "rm", "-q", "d");
    writeFile(repo, "d/file", "nested\n");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const nested = status.files.find((f) => f.path === "d/file");
    expect(nested).toBeDefined();
    await expect(prepareDiffAction(repo, status, nested!)).rejects.toThrow();
    git(repo, "mv", "a.txt", "moved");
    writeFile(repo, "a.txt", "recreated\n");
    const renamedStatus = await readWorkingTreeStatus(repo);
    if (renamedStatus.kind !== "repo") throw Error("not repo");
    const moved = renamedStatus.files.find((f) => f.path === "moved" && f.side === "staged");
    expect(moved?.kind).toBe("R");
    await expect(prepareDiffAction(repo, renamedStatus, moved!)).rejects.toThrow();
  });

  it("aborts stage and discard cleanly on cancellation or concurrent file edits", async () => {
    const repo = repoWith();
    writeFile(repo, "a.txt", "working\n");
    const prepare = async () => {
      const status = await readWorkingTreeStatus(repo);
      if (status.kind !== "repo") throw Error("not repo");
      return prepareDiffAction(repo, status, status.files.find((f) => f.path === "a.txt")!);
    };
    for (const cancelAt of [2, 3]) {
      let checks = 0;
      await expect(stageFile(await prepare(), () => ++checks < cancelAt)).rejects.toThrow();
      expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("");
    }
    let discardChecks = 0;
    await expect(discardFile(await prepare(), () => ++discardChecks < 2)).rejects.toThrow();
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("working\n");
    let edited = false;
    await expect(
      stageFile(await prepare(), () => {
        if (!edited) {
          edited = true;
          writeFile(repo, "a.txt", "changed-in-flight\n");
        }
        return true;
      }),
    ).rejects.toThrow();
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("");
    expect(fs.existsSync(path.join(repo, ".git/index.lock"))).toBe(false);
  });

  it.runIf(isPosix)("rejects a symlinked parent directory swapped in before staging", async () => {
    const repo = repoWith({ "sub/f.txt": "orig\n", "other/f.txt": "changed\n" });
    writeFile(repo, "sub/f.txt", "changed\n");
    const status = await readWorkingTreeStatus(repo);
    if (status.kind !== "repo") throw Error("not repo");
    const action = await prepareDiffAction(repo, status, status.files.find((f) => f.path === "sub/f.txt")!);
    let swapped = false;
    await expect(
      stageFile(action, () => {
        if (!swapped) {
          swapped = true;
          fs.rmSync(path.join(repo, "sub"), { recursive: true });
          fs.symlinkSync(path.join(repo, "other"), path.join(repo, "sub"));
        }
        return true;
      }),
    ).rejects.toThrow();
    expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("");
  });
  const append = (repo: string, rel: string, text: string) => fs.appendFileSync(path.join(repo, rel), text);
  const diffText = (diff: FileDiff): string =>
    diff.kind === "notice"
      ? diff.message
      : diff.hunks
          .flatMap((h) => h.lines.map((l) => `${{ add: "+", del: "-", context: " ", meta: "" }[l.kind]}${l.text}`))
          .join("\n");
  const numberedLines = (diff: FileDiff): string[] =>
    diff.kind === "notice"
      ? [diff.message]
      : diff.hunks.flatMap((h) => [
          ...(h.header ? [h.header] : []),
          ...h.lines.map((l) =>
            l.kind === "meta"
              ? l.text
              : `${l.oldNo ?? "_"} ${l.newNo ?? "_"} ${{ add: "+", del: "-", context: " " }[l.kind]}${l.text}`,
          ),
        ]);
  const stageLink = (repo: string, file: string, target: string) => {
    fs.writeFileSync(path.join(repo, ".git", "link-target"), target);
    const blob = git(repo, "hash-object", "-w", path.join(".git", "link-target")).trim();
    git(repo, "update-index", "--cacheinfo", `120000,${blob},${file}`);
  };

  type Expected = Pick<ChangedFile, "side" | "path"> &
    Partial<ChangedFile> & { has?: string[]; lacks?: string[]; lines?: string[] };
  it.each<[string, () => { folder: string; files: Expected[]; afterList?: () => void }]>([
    [
      "one file with staged and unstaged hunks is listed twice, each with its own diff",
      () => {
        const repo = repoWith();
        append(repo, "a.txt", "4\n");
        git(repo, "add", "a.txt");
        append(repo, "a.txt", "5\n");
        return {
          folder: repo,
          files: [
            { side: "staged", path: "a.txt", kind: "M", added: 1, removed: 0, has: ["+4"], lacks: ["+5"] },
            { side: "unstaged", path: "a.txt", kind: "M", added: 1, removed: 0, has: ["+5", " 4"], lacks: ["+4"] },
          ],
        };
      },
    ],
    [
      "a staged rename keeps its source path",
      () => {
        const repo = repoWith();
        git(repo, "mv", "b.txt", "c.txt");
        return {
          folder: repo,
          files: [{ side: "staged", path: "c.txt", kind: "R", origPath: "b.txt", has: ["rename from b.txt"] }],
        };
      },
    ],
    [
      "an unstaged deletion",
      () => {
        const repo = repoWith();
        fs.rmSync(path.join(repo, "b.txt"));
        return {
          folder: repo,
          files: [{ side: "unstaged", path: "b.txt", kind: "D", added: 0, removed: 1, has: ["-b"] }],
        };
      },
    ],
    [
      "untracked text and binary files, from a subfolder",
      () => {
        const repo = repoWith();
        writeFile(repo, "sub/new.txt", "x\ny\n");
        fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([1, 0, 2]));
        return {
          folder: path.join(repo, "sub"),
          files: [
            { side: "untracked", path: "sub/new.txt", kind: "?", has: ["+x", "+y"] },
            { side: "untracked", path: "bin.dat", has: ["Binary file"] },
          ],
        };
      },
    ],
    [
      "paths with a space, and a wildcard name next to the file it would match",
      () => {
        const repo = repoWith({ "sp ace.txt": "s\n", "[a].txt": "w\n" });
        append(repo, "sp ace.txt", "more\n");
        append(repo, "[a].txt", "wild\n");
        append(repo, "a.txt", "plain\n");
        return {
          folder: repo,
          files: [
            { side: "unstaged", path: "sp ace.txt", has: ["+more"] },
            { side: "unstaged", path: "[a].txt", has: ["+wild"], lacks: ["+plain"] },
          ],
        };
      },
    ],
    [
      "an unborn branch with a staged file",
      () => {
        const repo = real(makeTempDir("sgy-diff-unborn-"));
        git(repo, "init", "-q");
        writeFile(repo, "first.txt", "one\n");
        git(repo, "add", "first.txt");
        return { folder: repo, files: [{ side: "staged", path: "first.txt", kind: "A", added: 1, has: ["+one"] }] };
      },
    ],
    [
      "a conflict gets a summary, not a two-column diff",
      () => {
        const repo = repoWith();
        git(repo, "checkout", "-q", "-b", "other");
        append(repo, "a.txt", "other\n");
        git(repo, "commit", "-q", "-am", "other");
        git(repo, "checkout", "-q", "-");
        append(repo, "a.txt", "mine\n");
        git(repo, "commit", "-q", "-am", "mine");
        try {
          git(repo, "merge", "-q", "other");
        } catch {}
        return { folder: repo, files: [{ side: "unstaged", path: "a.txt", kind: "U", conflict: "UU", has: ["UU"] }] };
      },
    ],
    [
      "a staged type change from a file to a link is a deletion, then an addition, each numbered on its own",
      () => {
        const repo = repoWith();
        stageLink(repo, "b.txt", "target");
        return {
          folder: repo,
          files: [
            {
              side: "staged",
              path: "b.txt",
              kind: "T",
              lines: [
                "deleted file mode 100644",
                "@@ -1 +0,0 @@",
                "1 _ -b",
                "new file mode 120000",
                "@@ -0,0 +1 @@",
                "_ 1 +target",
                "\\ No newline at end of file",
              ],
            },
          ],
        };
      },
    ],
    [
      "an empty file staged as new, and an empty file deleted, say so instead of claiming no changes",
      () => {
        const repo = repoWith({ "empty-old": "" });
        writeFile(repo, "empty-new", "");
        git(repo, "add", "empty-new");
        fs.rmSync(path.join(repo, "empty-old"));
        return {
          folder: repo,
          files: [
            { side: "staged", path: "empty-new", kind: "A", has: ["new file mode"], lacks: ["No changes"] },
            { side: "unstaged", path: "empty-old", kind: "D", has: ["deleted file mode"], lacks: ["No changes"] },
          ],
        };
      },
    ],
    [
      "a change undone after the list was read",
      () => {
        const repo = repoWith();
        append(repo, "a.txt", "4\n");
        return {
          folder: repo,
          files: [{ side: "unstaged", path: "a.txt", has: ["No changes left"] }],
          afterList: () => git(repo, "checkout", "--", "a.txt"),
        };
      },
    ],
    [
      "an untracked file over the size cap",
      () => {
        const repo = repoWith();
        fs.writeFileSync(path.join(repo, "big.txt"), "x".repeat(1024 * 1024 + 1));
        return { folder: repo, files: [{ side: "untracked", path: "big.txt", has: ["limit"], lacks: ["+x"] }] };
      },
    ],
    [
      "a session folder inside a work tree Git finds through inherited relative variables",
      () => {
        const parent = real(makeTempDir("sgy-diff-inherited-"));
        const work = path.join(parent, "work");
        git(parent, "init", "-q", `--separate-git-dir=${path.join(parent, "store.git")}`, work);
        fs.rmSync(path.join(work, ".git"));
        writeFile(work, "sub/kept.txt", "k\n");
        vi.stubEnv("GIT_DIR", path.join(parent, "store.git"));
        vi.stubEnv("GIT_WORK_TREE", work);
        git(work, "add", "-A");
        git(work, "commit", "-q", "-m", "i");
        append(work, "sub/kept.txt", "changed\n");
        vi.stubEnv("GIT_DIR", path.join("..", "..", "store.git"));
        vi.stubEnv("GIT_WORK_TREE", "..");
        return {
          folder: path.join(work, "sub"),
          files: [{ side: "unstaged", path: "sub/kept.txt", has: ["+changed"] }],
        };
      },
    ],
  ])("%s", async (_row, setup) => {
    const { folder, files, afterList } = setup();
    const status = await readWorkingTreeStatus(folder);
    expect(status.kind).toBe("repo");
    if (status.kind !== "repo") return;
    afterList?.();
    for (const expected of files) {
      const { has = [], lacks = [], lines, ...fields } = expected;
      const file = status.files.find((f) => f.side === expected.side && f.path === expected.path);
      expect(file, `${expected.side} ${expected.path} in ${JSON.stringify(status.files)}`).toMatchObject(fields);
      if (file?.conflict || file?.notUtf8) await expect(prepareDiffAction(folder, status, file)).rejects.toThrow();
      const diff = await readFileDiff(folder, file!);
      const text = diffText(diff);
      for (const needle of has) expect(text).toContain(needle);
      for (const needle of lacks) expect(text).not.toContain(needle);
      if (lines) expect(numberedLines(diff)).toEqual(lines);
    }
  });

  it.runIf(isPosix)(
    "lists a path with a newline, and never reads an untracked file through a link, at its end or on its way",
    async () => {
      const repo = repoWith();
      writeFile(repo, "two\nlines.txt", "n\n");
      writeFile(repo, "dir/test", "inside\n");
      const outsideDir = real(makeTempDir("sgy-diff-outside-"));
      const outside = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(outside, "outside-content\n");
      fs.writeFileSync(path.join(outsideDir, "test"), "outside-content\n");
      fs.symlinkSync(outside, path.join(repo, "link"));
      const status = await readWorkingTreeStatus(repo);
      expect(status.kind === "repo" && status.files.map((f) => f.path).sort()).toEqual([
        "dir/test",
        "link",
        "two\nlines.txt",
      ]);
      if (status.kind !== "repo") return;
      const open = async (name: string) =>
        diffText(await readFileDiff(repo, status.files.find((f) => f.path === name)!));
      const link = await open("link");
      expect(link).toContain(outside);
      expect(link).not.toContain("outside-content");
      expect(await open("two\nlines.txt")).toContain("+n");
      fs.rmSync(path.join(repo, "dir"), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(repo, "dir"));
      expect(await open("dir/test")).not.toContain("outside-content");
    },
  );

  it.runIf(process.platform === "linux")(
    "keeps two file names that aren't UTF-8 apart from each other and from a name with U+FFFD",
    async () => {
      const repo = repoWith();
      const named = (bytes: number[]) =>
        Buffer.concat([Buffer.from(`${repo}/a`), Buffer.from(bytes), Buffer.from(".txt")]);
      fs.writeFileSync(named([0xff]), "ff\n");
      fs.writeFileSync(named([0xfe]), "fe\n");
      fs.writeFileSync(path.join(repo, "a\ufffd.txt"), "literal\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "names");
      fs.appendFileSync(named([0xff]), "ff2\nff3\nff4\n");
      fs.appendFileSync(named([0xfe]), "fe2\nfe3\n");
      fs.appendFileSync(path.join(repo, "a\ufffd.txt"), "literal2\n");
      const status = await readWorkingTreeStatus(repo);
      expect(status.kind).toBe("repo");
      if (status.kind !== "repo") return;
      const named3 = status.files.filter((f) => f.path === "a\ufffd.txt");
      expect(named3).toHaveLength(3);
      const literal = named3.filter((f) => !f.notUtf8);
      expect(literal).toMatchObject([{ added: 1, removed: 0 }]);
      expect(diffText(await readFileDiff(repo, literal[0]!))).toContain("+literal2");
      for (const file of named3.filter((f) => f.notUtf8)) {
        expect(file).toMatchObject({ added: null, removed: null });
        expect(diffText(await readFileDiff(repo, file))).toMatch(/UTF-8/);
      }
    },
  );

  it("never runs a configured clean filter, and says which files it can't show", async () => {
    const repo = repoWith();
    const marker = path.join(real(makeTempDir("sgy-diff-marker-")), "ran");
    const script = path.join(path.dirname(marker), "clean.cjs");
    fs.writeFileSync(
      script,
      `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x"); process.stdin.pipe(process.stdout);`,
    );
    git(repo, "config", "filter.log.clean", `"${process.execPath}" "${script}"`);
    git(repo, "config", "filter.log.required", "true");
    writeFile(repo, ".gitattributes", "a.txt filter=log\n");
    append(repo, "a.txt", "staged\n");
    git(repo, "add", "-A");
    append(repo, "a.txt", "unstaged\n");
    append(repo, "b.txt", "plain\n");
    fs.rmSync(marker, { force: true });

    const status = await readWorkingTreeStatus(repo);
    expect(status.kind).toBe("repo");
    if (status.kind !== "repo") return;
    const unstaged = status.files.find((f) => f.side === "unstaged" && f.path === "a.txt")!;
    expect(unstaged).toMatchObject({ filtered: true, added: null });
    expect(diffText(await readFileDiff(repo, unstaged))).toMatch(/filter/);
    expect(
      diffText(await readFileDiff(repo, status.files.find((f) => f.side === "staged" && f.path === "a.txt")!)),
    ).toContain("+staged");
    const plain = status.files.find((f) => f.path === "b.txt")!;
    expect(diffText(await readFileDiff(repo, plain))).toContain("+plain");
    const before = fs.readFileSync(path.join(repo, ".git/index"));
    await expect(prepareDiffAction(repo, status, unstaged)).rejects.toThrow();
    const ref = await readRefDiffStatus(repo, "HEAD");
    if (ref.kind !== "repo" || !ref.baseId) throw Error("missing commit");
    expect(await readRefFileDiff(repo, ref.files.find((f) => f.path === "a.txt")!, ref.baseId)).toMatchObject({
      kind: "notice",
    });
    expect(fs.readFileSync(path.join(repo, ".git/index"))).toEqual(before);
    expect(fs.existsSync(marker)).toBe(false);

    fs.appendFileSync(path.join(repo, ".git", "config"), `[filter "pad"]\n\tsmudge = ${"x".repeat(1024 * 1024 + 1)}\n`);
    expect(await readWorkingTreeStatus(repo)).toMatchObject({ kind: "error" });
    expect(await readFileDiff(repo, plain)).toMatchObject({ kind: "notice" });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("reads while .git/index.lock exists, without writing the index or leaving a lock", async () => {
    const repo = repoWith();
    append(repo, "a.txt", "4\n");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(repo, "b.txt"), later, later);
    const index = path.join(repo, ".git", "index");
    const before = fs.readFileSync(index);
    fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
    const status = await readWorkingTreeStatus(repo);
    expect(status).toMatchObject({ kind: "repo", files: [{ side: "unstaged", path: "a.txt" }] });
    expect(fs.readFileSync(index).equals(before)).toBe(true);
    fs.rmSync(path.join(repo, ".git", "index.lock"));
    await readWorkingTreeStatus(repo);
    expect(fs.existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
    expect(fs.readFileSync(index).equals(before)).toBe(true);
  });

  it.each([
    ["a folder outside Git", () => ({ folder: real(makeTempDir("sgy-diff-plain-")) }), { kind: "not-a-repo" }],
    [
      "no git on PATH",
      () => {
        vi.stubEnv("PATH", real(makeTempDir("sgy-diff-nopath-")));
        return { folder: real(makeTempDir("sgy-diff-nogit-")) };
      },
      { kind: "error", message: "git was not found" },
    ],
  ] as const)("%s", async (_row, setup, expected) => {
    await expect(readWorkingTreeStatus(setup().folder)).resolves.toMatchObject(expected);
  });

  it.runIf(isPosix).each([
    [
      "one time limit covers every Git command of a read",
      "*--show-toplevel*|*status*",
      0.6,
      { kind: "error", message: expect.stringMatching(/git status timed out/) },
    ],
    [
      "line counts that time out are reported, not left blank",
      "*--numstat*",
      2,
      { kind: "repo", countsError: expect.stringMatching(/timed out/) },
    ],
  ] as const)("%s", async (_row, slowCommands, seconds, expected) => {
    const repo = repoWith();
    append(repo, "a.txt", "4\n");
    const bin = real(makeTempDir("sgy-diff-slowgit-"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$*" in ${slowCommands}) sleep ${seconds} </dev/null >/dev/null 2>&1;; esac\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    await expect(readWorkingTreeStatus(repo, 1_000)).resolves.toMatchObject(expected);
  });
});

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

  it("exposes matching character indices in fuzzyMatch with scores matching fuzzyScore", () => {
    expect(fuzzyMatch("", "abc")).toEqual({ score: 0, indices: [] });
    expect(fuzzyMatch("xyz", "abc")).toBeNull();

    for (const [query, candidate, expectedIndices] of [
      ["app", "app", [0, 1, 2]],
      ["app", "app.tsx", [0, 1, 2]],
      ["x", "src/ui/x.ts", [7]],
      ["app", "src/ui/App.tsx", [7, 8, 9]],
      ["sat", "src/ui/App.tsx", [0, 7, 11]],
      ["x", "İx", [1]],
    ] as const) {
      const result = fuzzyMatch(query, candidate);
      expect(result, `${query} in ${candidate}`).not.toBeNull();
      expect(result!.score).toBe(fuzzyScore(query, candidate));
      expect(result!.indices).toEqual(expectedIndices);
    }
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
    expect(result.map((i) => i.name)).toEqual(["plan", "plan-mode", "my-plan", "p_l_a_n"]);
  });

  it("ranks lowercase-expanding matches with their full folded length", () => {
    const items = [{ name: "İx" }, { name: "abcx" }];
    expect(fuzzyFilter(items, "x", (item) => item.name).map((item) => item.name)).toEqual(["İx", "abcx"]);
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
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 3)).toEqual(ranked.slice(0, 3));
    expect(fuzzyFilter(items, "", (item) => item.name, undefined, 2)).toEqual(items.slice(0, 2));
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 0)).toEqual([]);
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 2.7)).toEqual(ranked.slice(0, 2));
    expect(fuzzyFilter(items, "s", (item) => item.name, undefined, 0.5)).toEqual([]);
    expect(fuzzyFilter(items, "", (item) => item.name, undefined, 2.7)).toEqual(items.slice(0, 2));
  });
});

describe("semver", () => {
  it("compares numerically", () => {
    expect(compareSemver("1.5.22", "1.5.3")).toBeGreaterThan(0);
    expect(compareSemver("1.5.3", "1.5.22")).toBeLessThan(0);
    expect(compareSemver("1.5.3", "1.5.3")).toBe(0);
    expect(compareSemver("x", "1.0.0")).toBeNull();
    expect(compareSemver("v1.5.20", "1.5.22")).toBeLessThan(0);
    expect(compareSemver("1.5.0-rc.1", "1.5.0")).toBeLessThan(0);
    expect(compareSemver("1.5.0", "1.5.0-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("1.5.0-alpha", "1.5.0-alpha.1")).toBeLessThan(0);
    expect(compareSemver("1.5.0-alpha.2", "1.5.0-alpha.10")).toBeLessThan(0);
    expect(compareSemver("1.5.0-alpha.1", "1.5.0-alpha.beta")).toBeLessThan(0);
    expect(compareSemver("1.5.0-beta.2", "1.5.0-beta.11")).toBeLessThan(0);
    expect(compareSemver("1.5.0-beta.11", "1.5.0-rc.1")).toBeLessThan(0);
    expect(compareSemver("1.5.0+build.1", "1.5.0+build.2")).toBe(0);
    expect(parseSemver("v1.5.20")).toEqual([1, 5, 20]);
  });
  it("parses and extracts", () => {
    expect(parseSemver(" 1.2.3-beta")).toEqual([1, 2, 3]);
    expect(parseSemver("1.5.25-0a")).toEqual([1, 5, 25]);
    expect(parseSemver("1.5.25-0")).toEqual([1, 5, 25]);
    expect(parseSemver("1.5.25+001")).toEqual([1, 5, 25]);
    expect(parseSemver("01.5.25")).toBeNull();
    expect(parseSemver("1.05.25")).toBeNull();
    expect(parseSemver("1.5.05")).toBeNull();
    expect(parseSemver("1.5.25-01")).toBeNull();
    expect(parseSemver("1.5.25-rc.01")).toBeNull();
    expect(parseSemver("nope")).toBeNull();
    expect(parseSemver("")).toBeNull();
    expect(extractVersion("agy v1.5.22 ok")).toBe("1.5.22");
    expect(extractVersion("agy 1.5.0-rc.1")).toBe("1.5.0-rc.1");
    expect(extractVersion("agy 1.5.22-rc.1")).toBe("1.5.22-rc.1");
    expect(extractVersion("agy v1.5.25+build.7 ok")).toBe("1.5.25+build.7");
    expect(extractVersion("version: 1.5.0-rc.1")).toBe("1.5.0-rc.1");
    expect(extractVersion("agy 1.5.25.4")).toBeUndefined();
    expect(extractVersion("agy 1.5.25oops")).toBeUndefined();
    expect(extractVersion("agy 01.5.25")).toBeUndefined();
    expect(extractVersion("agy 1.5.25-01")).toBeUndefined();
    expect(extractVersion("agy vv1.5.25")).toBeUndefined();
    expect(extractVersion("none")).toBeUndefined();
    expect(extractVersion("")).toBeUndefined();
  });
});

describe("stripTerminalControls", () => {
  it("removes escape sequences and C0/C1 controls from untrusted text", () => {
    const hostile = "a\u001b[31mred\u001b[0m\u001b]0;title\u0007\u0007b\u009bc\u0000d";
    expect(stripTerminalControls(hostile)).toBe("aredbd");
  });

  it("keeps newlines and tabs only when asked", () => {
    expect(stripTerminalControls("x\n\ty\r")).toBe("xy");
    expect(stripTerminalControls("x\n\ty\r", { keepLayout: true })).toBe("x\n\ty");
  });

  it.each(["\u001b]a", "\u001bPa", "\u0090a"])("stays linear on many unterminated %j openers", (opener) => {
    expect(stripTerminalControls(opener.repeat(100_000), { keepLayout: true })).toBe("a".repeat(100_000));
  });

  it("removes OSC 8 links and an OSC 52 nested inside them", () => {
    const text = "x\u001b]8;;\u001b]52;c;ZXZpbA==\u0007\u001b\\link\u001b]8;;\u001b\\y";
    expect(stripTerminalControls(text)).toBe("xlinky");
  });

  it("keeps the text after a stray OSC opener", () => {
    expect(stripTerminalControls("Edit \u001b]x src/evil.ts\u0007 README.md")).toBe("Edit x src/evil.ts README.md");
  });

  it("stops an unterminated OSC at the end of its line", () => {
    expect(stripTerminalControls("a\u001b]0;t\nline2\nline3", { keepLayout: true })).toBe("a\nline2\nline3");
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

describe("external editor (Ctrl+G)", () => {
  it.each([
    ["code --wait", ["code", "--wait"]],
    ['"C:\\Program Files\\ed.exe" --wait', ["C:\\Program Files\\ed.exe", "--wait"]],
    ["'my editor'  -f", ["my editor", "-f"]],
    ['emacs ""', ["emacs", ""]],
    ["  ", []],
  ])("splitCommandLine(%j)", (line, words) => {
    expect(splitCommandLine(line)).toEqual(words);
  });

  it.each([
    ["VISUAL wins over EDITOR", { VISUAL: "code --wait", EDITOR: "nano" }, "linux", { cmd: "code", args: ["--wait"] }],
    ["a blank VISUAL falls through to EDITOR", { VISUAL: "  ", EDITOR: "nano" }, "linux", { cmd: "nano", args: [] }],
    ["nothing set → vi", {}, "darwin", { cmd: "vi", args: [] }],
    ["nothing set on Windows → notepad.exe", {}, "win32", { cmd: "notepad.exe", args: [] }],
  ] as const)("resolveEditor: %s", (_name, env, platform, expected) => {
    expect(resolveEditor({ ...env }, platform)).toEqual(expected);
  });

  it.each([
    ["the same bytes", "draft", "draft", { kind: "unchanged" }],
    ["only an added final newline", "draft", "draft\n", { kind: "unchanged" }],
    ["CRLF line endings", "a\nb", "a\r\nb\r\nc\r\n", { kind: "edited", text: "a\nb\nc" }],
    ["a kept final newline", "a\n", "a\nb\n", { kind: "edited", text: "a\nb\n" }],
    ["one added newline only (a blank last line stays)", "a", "a\n\n", { kind: "edited", text: "a\n" }],
    ["an emptied file", "draft", "", { kind: "edited", text: "" }],
  ] as const)("editedDraftText: %s", (_name, original, saved, expected) => {
    expect(editedDraftText(original, saved)).toEqual(expected);
  });

  function fakeEditorEnv(mode: string, report?: string): NodeJS.ProcessEnv {
    const dir = makeTempDir("sg-fake-editor-");
    const script = path.join(dir, "edit.mjs");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
import path from "node:path";
const file = process.argv.at(-1);
const mode = process.env.FAKE_EDIT;
if (process.env.FAKE_REPORT) {
  fs.writeFileSync(process.env.FAKE_REPORT, JSON.stringify({
    argv: process.argv.slice(2),
    fileMode: fs.statSync(file).mode & 0o777,
    dirMode: fs.statSync(path.dirname(file)).mode & 0o777,
    file,
  }));
}
if (mode === "append") fs.appendFileSync(file, " edited\\n");
if (mode === "fail") process.exit(3);
`,
    );
    return {
      ...process.env,
      VISUAL: `"${process.execPath}" "${script}"`,
      FAKE_EDIT: mode,
      ...(report ? { FAKE_REPORT: report } : {}),
    };
  }

  it.each([
    ["an edit comes back without the editor's final newline", "append", { kind: "edited", text: "draft edited" }],
    ["a file left alone is unchanged", "none", { kind: "unchanged" }],
  ] as const)("editTextInEditor: %s", async (_name, mode, expected) => {
    await expect(editTextInEditor("draft", { env: fakeEditorEnv(mode) })).resolves.toEqual(expected);
  });

  it("a failing editor leaves the draft alone and says how it ended", async () => {
    const result = await editTextInEditor("draft", { env: fakeEditorEnv("fail") });
    expect(result).toMatchObject({ kind: "failed", message: expect.stringContaining("exited with code 3") });
  });

  it("an editor that can't start names VISUAL and EDITOR", async () => {
    const env = { ...process.env, VISUAL: path.join(makeTempDir("sg-no-editor-"), "missing-editor") };
    const result = await editTextInEditor("draft", { env });
    expect(result).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(/Couldn't start .*Set VISUAL or EDITOR/),
    });
  });

  async function editorSees(text: string) {
    const report = path.join(makeTempDir("sg-editor-report-"), "report.json");
    await editTextInEditor(text, { env: fakeEditorEnv("none", report) });
    return JSON.parse(fs.readFileSync(report, "utf8")) as {
      argv: string[];
      fileMode: number;
      dirMode: number;
      file: string;
    };
  }

  it("the draft travels only in a file that is removed afterwards", async () => {
    const seen = await editorSees("private draft text");
    expect(seen.argv).toEqual([seen.file]);
    expect(fs.existsSync(path.dirname(seen.file))).toBe(false);
  });

  it.runIf(isPosix)("the draft file is 0600 in a 0700 folder", async () => {
    const seen = await editorSees("private draft text");
    expect([seen.fileMode, seen.dirMode]).toEqual([0o600, 0o700]);
  });
});

describe("probe workspace and permission target checks", () => {
  it.runIf(hasCommand("git"))(
    "creates a disposable git repo with subfolder and managed worktree and removes owned folders on cleanup",
    async () => {
      const fixture = await createProbeGitFixture();
      expect(fixture.available).toBe(true);
      if (!fixture.available) return;
      const { rootDir, subDir, worktreeDir, inheritedGitEnv } = fixture;
      try {
        expect(rootDir).toBe(fs.realpathSync.native(rootDir));
        expect(fs.existsSync(path.join(rootDir, ".git"))).toBe(true);
        expect(fs.existsSync(subDir)).toBe(true);
        expect(fs.existsSync(worktreeDir)).toBe(true);
        expect(inheritedGitEnv.GIT_DIR).toBe(path.join(rootDir, ".git"));
        expect(inheritedGitEnv.GIT_WORK_TREE).toBe(rootDir);

        fs.writeFileSync(path.join(worktreeDir, "sgy-probe.txt"), "PROBE\n", "utf8");
        const disk = inspectProbeDiskLocations({ rootDir, subDir, worktreeDir });
        expect(disk.observedWrites).toEqual([{ location: "worktree", regularFile: true, matchesWord: true }]);
      } finally {
        await fixture.cleanup();
      }
      expect(fs.existsSync(rootDir)).toBe(false);
    },
  );

  it("reports unavailable git cleanly without leaving temp directories behind", async () => {
    const fixture = await createProbeGitFixture({
      runGitImpl: async () => ({ ok: false, reason: "missing-git", stderr: "not found" }),
    });
    expect(fixture).toEqual({ available: false, reason: "git_unavailable" });
  });

  it.each([
    ["regular workspace file", () => ({ rawInput: { path: "sgy-probe.txt" } }), true, undefined],
    [
      "agy uppercase rawInput.Path",
      () => ({ rawInput: { Path: "hello.txt", Content: "hello", Overwrite: true } }),
      true,
      undefined,
    ],
    [
      "equivalent relative and absolute paths",
      (ws: string) => ({
        rawInput: { Path: path.join(ws, "hello.txt") },
        content: [{ kind: "diff" as const, path: "./hello.txt", oldText: null, newText: "hello" }],
      }),
      true,
      undefined,
    ],
    [
      "equivalent lowercase path and relative diff",
      (ws: string) => ({
        rawInput: { path: path.join(ws, "hello.txt") },
        content: [{ kind: "diff" as const, path: "hello.txt", oldText: null, newText: "hello" }],
      }),
      true,
      undefined,
    ],
    [
      "conflicting rawInput.Path and diff.path",
      () => ({
        rawInput: { Path: "other.txt" },
        content: [{ kind: "diff" as const, path: "hello.txt", oldText: null, newText: "hello" }],
      }),
      false,
      "ambiguous_path",
    ],
    ["escaping parent traversal", () => ({ rawInput: { path: "../outside.txt" } }), false, "escaping_path"],
    [
      "ambiguous multiple paths",
      () => ({ rawInput: { path: "sgy-probe.txt", targetFile: "other.txt" } }),
      false,
      "ambiguous_path",
    ],
    ["missing concrete path", () => ({ rawInput: { note: "hello" } }), false, "ambiguous_path"],
    [
      "shell command never inferred from cwd",
      () => ({ name: "run_command", rawInput: { command: "echo PROBE > sgy-probe.txt", cwd: "." } }),
      false,
      "shell_not_inferred",
    ],
    [
      "underscore shell tool name rejected",
      () => ({ name: "exec_command", rawInput: { Path: "hello.txt" } }),
      false,
      "shell_not_inferred",
    ],
    [
      "title referencing .sh file is not misclassified as shell",
      () => ({ title: "File backup.sh", rawInput: { path: "backup.sh" } }),
      true,
      undefined,
    ],
    [
      "title referencing .cmd file is not misclassified as shell",
      () => ({ title: "File setup.cmd", rawInput: { path: "setup.cmd" } }),
      true,
      undefined,
    ],
    [
      "title with standalone shell word is rejected when name is empty",
      () => ({ title: "Run bash command", rawInput: { path: "backup.sh" } }),
      false,
      "shell_not_inferred",
    ],
    [
      "array shell command input is rejected",
      () => ({ rawInput: { command: ["echo", "hi"], path: "a.txt" } }),
      false,
      "shell_not_inferred",
    ],
    [
      "empty shell input key is rejected",
      () => ({ rawInput: { command: "", path: "a.txt" } }),
      false,
      "shell_not_inferred",
    ],
    [
      "non-string shell input key is rejected",
      () => ({ rawInput: { script: 42, path: "a.txt" } }),
      false,
      "shell_not_inferred",
    ],
    [
      "call_mcp_tool wrapper is rejected as mcp_not_inferred",
      () => ({ name: "call_mcp_tool", rawInput: { serverName: "neon", toolName: "run_sql", path: "a.txt" } }),
      false,
      "mcp_not_inferred",
    ],
    [
      "prefixed mcp__ tool is rejected as mcp_not_inferred",
      () => ({ name: "mcp__neon__run_sql", rawInput: { path: "a.txt" } }),
      false,
      "mcp_not_inferred",
    ],
    [
      "colon-prefixed MCP tool is rejected as mcp_not_inferred",
      () => ({ name: "neon:run_sql", rawInput: { path: "a.txt" } }),
      false,
      "mcp_not_inferred",
    ],
    [
      "explicit MCP keys on non-wrapper tool rejected as mcp_not_inferred",
      () => ({ name: "write_file", rawInput: { serverName: "neon", path: "a.txt" } }),
      false,
      "mcp_not_inferred",
    ],
    ["non-string path value is rejected", () => ({ rawInput: { path: 123 } }), false, "ambiguous_path"],
    ["empty path value is rejected", () => ({ rawInput: { path: "   " } }), false, "ambiguous_path"],
    [
      "empty diff path is rejected",
      () => ({
        rawInput: { path: "a.txt" },
        content: [{ kind: "diff" as const, path: "   ", oldText: null, newText: "x" }],
      }),
      false,
      "ambiguous_path",
    ],
    [
      "file request with cwd at workspace root is accepted",
      () => ({ rawInput: { path: "a.txt", cwd: "." } }),
      true,
      undefined,
    ],
    [
      "file request with subdir cwd is rejected as ambiguous_path",
      (ws: string) => {
        fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
        return { rawInput: { path: "a.txt", cwd: "sub" } };
      },
      false,
      "ambiguous_path",
    ],
    [
      "file request with escaping cwd is rejected as escaping_path",
      () => ({ rawInput: { path: "a.txt", cwd: "../outside" } }),
      false,
      "escaping_path",
    ],
  ] as const)("resolvePermissionTarget: %s", (_name, makePartial, ok, reason) => {
    const ws = makeTempDir("sgy-perm-target-");
    const result = resolvePermissionTarget(
      {
        sessionId: "s1",
        requestId: "r1",
        toolCallId: "t1",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        proposal: {
          sessionId: "s1" as never,
          toolCallId: "t1",
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        },
        ...makePartial(ws),
      },
      ws,
    );
    expect(result.ok).toBe(ok);
    if (!result.ok) {
      expect(result.reason).toBe(reason);
    }
  });

  it.each<
    [
      string,
      (ws: string) => {
        partial: Record<string, unknown>;
        policy: SupervisedPermissionPolicy;
        workspaceDir?: string;
      },
      (ws: string) => Record<string, unknown>,
    ]
  >([
    [
      "empty policy rejects file requests",
      () => ({ partial: { name: "write_file", rawInput: { path: "a.txt" } }, policy: {} }),
      () => ({ ok: false, reason: "files_not_allowed" }),
    ],
    [
      "empty policy rejects shell requests",
      () => ({ partial: { name: "run_command", rawInput: { command: "ls" } }, policy: {} }),
      () => ({ ok: false, reason: "shell_not_allowed" }),
    ],
    [
      "empty policy rejects MCP wrapper requests",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: "neon", toolName: "run_sql" } },
        policy: {},
      }),
      () => ({ ok: false, reason: "mcp_not_allowed" }),
    ],
    [
      "empty policy rejects prefixed MCP requests",
      () => ({ partial: { name: "mcp__neon__run_sql", rawInput: {} }, policy: {} }),
      () => ({ ok: false, reason: "mcp_not_allowed" }),
    ],
    [
      "empty policy rejects generic tool requests",
      () => ({ partial: { name: "search_web", rawInput: { query: "vitest" } }, policy: {} }),
      () => ({ ok: false, reason: "tool_not_allowed" }),
    ],
    [
      "file policy allows workspace file and checks allowedRelativePaths",
      () => ({
        partial: { name: "write_file", rawInput: { path: "sgy-probe.txt" } },
        policy: { allowFiles: true, allowedRelativePaths: ["sgy-probe.txt"] },
      }),
      (ws) => ({
        ok: true,
        subject: {
          kind: "file",
          resolvedPath: path.join(fs.realpathSync(ws), "sgy-probe.txt"),
          relativePath: "sgy-probe.txt",
        },
      }),
    ],
    [
      "file policy rejects disallowed relative path",
      () => ({
        partial: { name: "write_file", rawInput: { path: "other.txt" } },
        policy: { allowFiles: true, allowedRelativePaths: ["sgy-probe.txt"] },
      }),
      () => ({ ok: false, reason: "disallowed_path" }),
    ],
    [
      "file policy rejects subdir cwd as ambiguous_path",
      (ws) => {
        fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
        return {
          partial: { name: "write_file", rawInput: { path: "a.txt", cwd: "sub" } },
          policy: { allowFiles: true },
        };
      },
      () => ({ ok: false, reason: "ambiguous_path" }),
    ],
    [
      "file policy rejects escaping cwd as escaping_cwd",
      () => ({
        partial: { name: "write_file", rawInput: { path: "a.txt", cwd: "../outside" } },
        policy: { allowFiles: true },
      }),
      () => ({ ok: false, reason: "escaping_cwd" }),
    ],
    [
      "file policy rejects invalid workspace",
      (ws) => ({
        partial: { name: "write_file", rawInput: { path: "a.txt" } },
        policy: { allowFiles: true },
        workspaceDir: path.join(ws, "missing-dir"),
      }),
      () => ({ ok: false, reason: "invalid_workspace" }),
    ],
    [
      "file policy returns ambiguous_path when no file signal is present",
      () => ({
        partial: { name: "search_web", rawInput: { query: "hi" } },
        policy: { allowFiles: true },
      }),
      () => ({ ok: false, reason: "ambiguous_path" }),
    ],
    [
      "shell policy allows string command without cwd",
      () => ({
        partial: { name: "run_command", rawInput: { command: "git status" } },
        policy: { allowShell: true },
      }),
      () => ({ ok: true, subject: { kind: "shell", command: "git status" } }),
    ],
    [
      "shell policy allows string command with valid subdir cwd",
      (ws) => {
        fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
        return {
          partial: { name: "run_command", rawInput: { command: "git status", cwd: "sub" } },
          policy: { allowShell: true },
        };
      },
      (ws) => ({
        ok: true,
        subject: {
          kind: "shell",
          command: "git status",
          cwd: path.join(fs.realpathSync(ws), "sub"),
          relativeCwd: "sub",
        },
      }),
    ],
    [
      "shell policy allows root cwd",
      () => ({
        partial: { name: "run_command", rawInput: { command: "pwd", workdir: "." } },
        policy: { allowShell: true },
      }),
      (ws) => ({
        ok: true,
        subject: {
          kind: "shell",
          command: "pwd",
          cwd: fs.realpathSync(ws),
          relativeCwd: ".",
        },
      }),
    ],
    [
      "shell policy formats argv command with quoting for whitespace, quotes, backslash, and empty arg",
      () => ({
        partial: {
          name: "exec",
          rawInput: { command: ["git", "commit", "-m", "hello world", "", "a\\b", 'say "hi"'] },
        },
        policy: { allowShell: true },
      }),
      () => ({
        ok: true,
        subject: {
          kind: "shell",
          command: 'git commit -m "hello world" "" "a\\\\b" "say \\"hi\\""',
          argv: ["git", "commit", "-m", "hello world", "", "a\\b", 'say "hi"'],
        },
      }),
    ],
    [
      "shell policy rejects missing command",
      () => ({ partial: { name: "run_command", rawInput: {} }, policy: { allowShell: true } }),
      () => ({ ok: false, reason: "shell_missing_command" }),
    ],
    [
      "shell policy rejects blank argv[0]",
      () => ({ partial: { name: "run_command", rawInput: { command: ["   ", "arg"] } }, policy: { allowShell: true } }),
      () => ({ ok: false, reason: "shell_missing_command" }),
    ],
    [
      "shell policy rejects conflicting command keys",
      () => ({
        partial: { name: "run_command", rawInput: { command: "ls", cmd: "pwd" } },
        policy: { allowShell: true },
      }),
      () => ({ ok: false, reason: "shell_conflicting_command" }),
    ],
    [
      "shell policy rejects mixed string and argv command keys",
      () => ({
        partial: { name: "run_command", rawInput: { command: "git status", cmd: ["git", "status"] } },
        policy: { allowShell: true },
      }),
      () => ({ ok: false, reason: "shell_conflicting_command" }),
    ],
    [
      "shell policy rejects path keys as shell_conflicting_input",
      () => ({
        partial: { name: "run_command", rawInput: { command: "ls", path: "a.txt" } },
        policy: { allowShell: true },
      }),
      () => ({ ok: false, reason: "shell_conflicting_input" }),
    ],
    [
      "shell policy rejects diff content as shell_conflicting_input",
      () => ({
        partial: {
          name: "run_command",
          rawInput: { command: "ls" },
          content: [{ kind: "diff" as const, path: "a.txt", oldText: null, newText: "x" }],
        },
        policy: { allowShell: true },
      }),
      () => ({ ok: false, reason: "shell_conflicting_input" }),
    ],
    [
      "shell policy rejects escaping cwd",
      () => ({
        partial: { name: "run_command", rawInput: { command: "ls", cwd: "../outside" } },
        policy: { allowShell: true },
      }),
      () => ({ ok: false, reason: "escaping_cwd" }),
    ],
    [
      "shell policy rejects conflicting cwd keys",
      (ws) => {
        fs.mkdirSync(path.join(ws, "a"), { recursive: true });
        fs.mkdirSync(path.join(ws, "b"), { recursive: true });
        return {
          partial: { name: "run_command", rawInput: { command: "ls", cwd: "a", workdir: "b" } },
          policy: { allowShell: true },
        };
      },
      () => ({ ok: false, reason: "ambiguous_cwd" }),
    ],
    [
      "shell policy rejects invalid workspace",
      (ws) => ({
        partial: { name: "run_command", rawInput: { command: "ls", cwd: "." } },
        policy: { allowShell: true },
        workspaceDir: path.join(ws, "does-not-exist"),
      }),
      () => ({ ok: false, reason: "invalid_workspace" }),
    ],
    [
      "MCP wrapper allows allowlisted server and tool",
      () => ({
        partial: {
          name: "call_mcp_tool",
          rawInput: { serverName: "t3-code", toolName: "delegate_task", arguments: { task: "hi" } },
        },
        policy: { mcp: { servers: { "t3-code": ["delegate_task"] } } },
      }),
      () => ({ ok: true, subject: { kind: "mcp", server: "t3-code", tool: "delegate_task", via: "wrapper" } }),
    ],
    [
      "MCP wrapper accepts server/tool aliases",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { server: "neon", tool: "run_sql", args: {} } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: true, subject: { kind: "mcp", server: "neon", tool: "run_sql", via: "wrapper" } }),
    ],
    [
      "MCP wrapper never falls back to directTools",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: "t3-code", toolName: "delegate_task" } },
        policy: { mcp: { directTools: ["delegate_task"] } },
      }),
      () => ({ ok: false, reason: "mcp_not_allowed" }),
    ],
    [
      "MCP wrapper rejects multiple arg keys",
      () => ({
        partial: {
          name: "call_mcp_tool",
          rawInput: { serverName: "neon", toolName: "run_sql", arguments: {}, args: {} },
        },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "MCP wrapper rejects path keys",
      () => ({
        partial: {
          name: "call_mcp_tool",
          rawInput: { serverName: "neon", toolName: "run_sql", path: "a.txt" },
        },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "MCP wrapper rejects whitespace-padded server",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: " neon ", toolName: "run_sql" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_invalid" }),
    ],
    [
      "MCP wrapper rejects __proto__ server",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: "__proto__", toolName: "run_sql" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_invalid" }),
    ],
    [
      "MCP wrapper blocks prototype property toString via Object.hasOwn",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: "toString", toolName: "call" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_not_allowed" }),
    ],
    [
      "MCP allowlist never treats asterisk as wildcard",
      () => ({
        partial: { name: "call_mcp_tool", rawInput: { serverName: "neon", toolName: "run_sql" } },
        policy: { mcp: { servers: { "*": ["*"], neon: ["*"] } } },
      }),
      () => ({ ok: false, reason: "mcp_not_allowed" }),
    ],
    [
      "prefixed mcp__ tool allows path arguments when allowlisted",
      () => ({
        partial: { name: "mcp__neon__run_sql", rawInput: { path: "query.sql" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: true, subject: { kind: "mcp", server: "neon", tool: "run_sql", via: "prefixed" } }),
    ],
    [
      "colon-prefixed MCP tool allowed when allowlisted",
      () => ({
        partial: { name: "t3-code:delegate_task", rawInput: { task: "x" } },
        policy: { mcp: { servers: { "t3-code": ["delegate_task"] } } },
      }),
      () => ({ ok: true, subject: { kind: "mcp", server: "t3-code", tool: "delegate_task", via: "prefixed" } }),
    ],
    [
      "malformed mcp__ tool rejected as mcp_invalid",
      () => ({
        partial: { name: "mcp__onlyserver", rawInput: {} },
        policy: { mcp: { servers: { onlyserver: ["x"] } } },
      }),
      () => ({ ok: false, reason: "mcp_invalid" }),
    ],
    [
      "malformed colon tool rejected as mcp_invalid",
      () => ({
        partial: { name: "a:b", rawInput: {} },
        policy: { mcp: { servers: { a: ["b"] } } },
      }),
      () => ({ ok: false, reason: "mcp_invalid" }),
    ],
    [
      "prefixed MCP rejects shell input key as mcp_conflicting_input",
      () => ({
        partial: { name: "mcp__neon__run_sql", rawInput: { command: "ls" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "prefixed MCP rejects explicit serverName key as mcp_conflicting_input",
      () => ({
        partial: { name: "neon:run_sql", rawInput: { serverName: "other" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "non-wrapper named tool with explicit serverName rejected as mcp_conflicting_input when mcp configured",
      () => ({
        partial: { name: "delegate_task", rawInput: { serverName: "neon", toolName: "run_sql" } },
        policy: { mcp: { directTools: ["delegate_task"], servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "unnamed tool with explicit serverName rejected as mcp_invalid when mcp configured",
      () => ({
        partial: { rawInput: { serverName: "neon", toolName: "run_sql" } },
        policy: { mcp: { servers: { neon: ["run_sql"] } } },
      }),
      () => ({ ok: false, reason: "mcp_invalid" }),
    ],
    [
      "unqualified directTools match allowed",
      () => ({
        partial: { name: "delegate_task", rawInput: { task: "run tests" } },
        policy: { mcp: { directTools: ["delegate_task"] } },
      }),
      () => ({ ok: true, subject: { kind: "mcp", tool: "delegate_task", via: "direct" } }),
    ],
    [
      "directTools rejects shell tool name as mcp_conflicting_input",
      () => ({
        partial: { name: "run_command", rawInput: { task: "x" } },
        policy: { mcp: { directTools: ["run_command"] } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "directTools rejects shell input key as mcp_conflicting_input",
      () => ({
        partial: { name: "delegate_task", rawInput: { command: "rm -rf /" } },
        policy: { mcp: { directTools: ["delegate_task"] } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "directTools rejects diff content as mcp_conflicting_input",
      () => ({
        partial: {
          name: "delegate_task",
          rawInput: { task: "x" },
          content: [{ kind: "diff" as const, path: "a.txt", oldText: null, newText: "y" }],
        },
        policy: { mcp: { directTools: ["delegate_task"] } },
      }),
      () => ({ ok: false, reason: "mcp_conflicting_input" }),
    ],
    [
      "allowedTools matches exact raw tool name without file signal",
      () => ({
        partial: { name: "search_web", rawInput: { query: "vitest" } },
        policy: { allowedTools: ["search_web"] },
      }),
      () => ({ ok: true, subject: { kind: "tool", toolName: "search_web" } }),
    ],
    [
      "allowedTools validates optional subdir cwd",
      (ws) => {
        fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
        return {
          partial: { name: "search_web", rawInput: { query: "vitest", cwd: "sub" } },
          policy: { allowedTools: ["search_web"] },
        };
      },
      (ws) => ({
        ok: true,
        subject: {
          kind: "tool",
          toolName: "search_web",
          cwd: path.join(fs.realpathSync(ws), "sub"),
          relativeCwd: "sub",
        },
      }),
    ],
    [
      "allowedTools rejects whitespace-padded tool name",
      () => ({
        partial: { name: " search_web ", rawInput: { query: "vitest" } },
        policy: { allowedTools: ["search_web"] },
      }),
      () => ({ ok: false, reason: "tool_not_allowed" }),
    ],
    [
      "allowedTools never treats asterisk as wildcard",
      () => ({
        partial: { name: "search_web", rawInput: { query: "vitest" } },
        policy: { allowedTools: ["*"] },
      }),
      () => ({ ok: false, reason: "tool_not_allowed" }),
    ],
    [
      "allowedTools cannot bypass shell classification",
      () => ({
        partial: { name: "run_command", rawInput: { command: "ls" } },
        policy: { allowedTools: ["run_command"] },
      }),
      () => ({ ok: false, reason: "shell_not_allowed" }),
    ],
    [
      "allowedTools cannot bypass file classification",
      () => ({
        partial: { name: "write_file", rawInput: { path: "a.txt" } },
        policy: { allowedTools: ["write_file"] },
      }),
      () => ({ ok: false, reason: "files_not_allowed" }),
    ],
  ])("resolveSupervisedPermissionSubject: %s", (_label, setup, expected) => {
    const ws = makeTempDir("sgy-sup-subject-");
    const { partial, policy, workspaceDir } = setup(ws);
    const result = resolveSupervisedPermissionSubject(
      {
        sessionId: "s1",
        requestId: "r1",
        toolCallId: "t1",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        proposal: {
          sessionId: "s1" as never,
          toolCallId: "t1",
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        },
        ...partial,
      },
      workspaceDir ?? ws,
      policy,
    );
    expect(result).toEqual(expected(ws));
  });

  it.runIf(isPosix)(
    "resolvePermissionTarget and resolveSupervisedPermissionSubject reject symlinked targets and symlinked cwd",
    () => {
      const ws = makeTempDir("sgy-perm-link-");
      const outside = makeTempDir("sgy-perm-outside-");
      fs.writeFileSync(path.join(outside, "target.txt"), "x", "utf8");
      fs.writeFileSync(path.join(ws, "regular.txt"), "x", "utf8");
      fs.symlinkSync(path.join(outside, "target.txt"), path.join(ws, "sgy-probe.txt"));
      fs.symlinkSync(outside, path.join(ws, "linked-dir"));

      const makeReq = (overrides: Record<string, unknown>) => ({
        sessionId: "s1",
        requestId: "r1",
        toolCallId: "t1",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" as const }],
        proposal: {
          sessionId: "s1" as never,
          toolCallId: "t1",
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" as const }],
        },
        ...overrides,
      });

      expect(resolvePermissionTarget(makeReq({ rawInput: { path: "sgy-probe.txt" } }), ws)).toMatchObject({
        ok: false,
        reason: "linked_path",
      });
      expect(resolvePermissionTarget(makeReq({ rawInput: { path: "linked-dir/new.txt" } }), ws)).toMatchObject({
        ok: false,
        reason: "linked_path",
      });
      expect(
        resolvePermissionTarget(makeReq({ rawInput: { path: "regular.txt", cwd: "linked-dir" } }), ws),
      ).toMatchObject({
        ok: false,
        reason: "linked_path",
      });
      expect(
        resolveSupervisedPermissionSubject(makeReq({ rawInput: { path: "sgy-probe.txt" } }), ws, { allowFiles: true }),
      ).toEqual({ ok: false, reason: "linked_path" });
      expect(
        resolveSupervisedPermissionSubject(
          makeReq({ name: "run_command", rawInput: { command: "ls", cwd: "linked-dir" } }),
          ws,
          { allowShell: true },
        ),
      ).toEqual({ ok: false, reason: "linked_cwd" });
      expect(
        resolveSupervisedPermissionSubject(
          makeReq({ name: "search_web", rawInput: { query: "x", cwd: "linked-dir" } }),
          ws,
          { allowedTools: ["search_web"] },
        ),
      ).toEqual({ ok: false, reason: "linked_cwd" });
    },
  );

  it("rejects regular-file ancestor components and NUL bytes across path and cwd checks", () => {
    const ws = makeTempDir("sgy-perm-path-");
    fs.writeFileSync(path.join(ws, "regular.txt"), "ok\n", "utf8");

    const makeReq = (overrides: Record<string, unknown>) => ({
      sessionId: "s1",
      requestId: "r1",
      toolCallId: "t1",
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" as const }],
      proposal: {
        sessionId: "s1" as never,
        toolCallId: "t1",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" as const }],
      },
      ...overrides,
    });

    expect(
      resolveSupervisedPermissionSubject(
        makeReq({ name: "run_command", rawInput: { command: "ls", cwd: "regular.txt" } }),
        ws,
        { allowShell: true },
      ),
    ).toEqual({ ok: false, reason: "ambiguous_cwd" });
    expect(
      resolveSupervisedPermissionSubject(
        makeReq({ name: "run_command", rawInput: { command: "ls", cwd: "regular.txt/sub" } }),
        ws,
        { allowShell: true },
      ),
    ).toEqual({ ok: false, reason: "ambiguous_cwd" });
    expect(
      resolveSupervisedPermissionSubject(
        makeReq({ name: "run_command", rawInput: { command: "ls", cwd: "bad\0dir" } }),
        ws,
        { allowShell: true },
      ),
    ).toEqual({ ok: false, reason: "ambiguous_cwd" });
    expect(
      resolvePermissionTarget(makeReq({ name: "write_file", rawInput: { path: "regular.txt/sub/file.txt" } }), ws),
    ).toEqual({ ok: false, reason: "ambiguous_path" });
    expect(resolvePermissionTarget(makeReq({ name: "write_file", rawInput: { path: "bad\0.txt" } }), ws)).toEqual({
      ok: false,
      reason: "ambiguous_path",
    });
  });
});

describe("file checkpoints shadow-Git store", () => {
  const missingTargetError = process.platform === "linux" ? /disappeared/i : /directory-bound restore is unavailable/i;
  function initRepo(dir: string, env: NodeJS.ProcessEnv): void {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
  }

  function commitAll(dir: string, env: NodeJS.ProcessEnv, message = "init"): void {
    execFileSync("git", ["add", "-A"], { cwd: dir, env });
    execFileSync("git", ["commit", "-m", message], { cwd: dir, env });
  }

  function checkpointFixture(limits = {}, inTree = false) {
    const cwd = makeTempDir("sgy-cp-guard-");
    const env = gitEnvFor(cwd);
    initRepo(cwd, env);
    const stateDir = inTree ? path.join(cwd, ".state") : makeTempDir("sgy-cp-state-");
    let enabled = true;
    const options = { stateDir, env, isEnabled: () => enabled, limits };
    const service = createCheckpointService(options);
    const sessionId = sid("owner");
    const capture = (svc = service, signal?: AbortSignal) =>
      svc.captureBeforeTurn({ cwd, sessionId, turnId: "turn", promptText: "edit", signal });
    const create = async () => {
      const cap = await capture();
      if (cap.kind !== "captured") throw new Error(JSON.stringify(cap));
      return cap.handle;
    };
    const preview = async (checkpointId: string, svc = service) => {
      const result = await previewRestore({
        service: svc,
        checkpointId,
        cwd,
        ownerSessionId: sessionId,
        sessions: [],
        env,
      });
      if (!result.ok) throw new Error(result.message);
      return result.preview;
    };
    const apply = {
      cwd,
      service,
      expectedOwnerSessionId: sessionId,
      currentOwnerSessionId: () => sessionId,
      sessions: () => [],
      env,
    };
    const tool = {
      toolCallId: "tool",
      name: "edit",
      title: "Edit",
      kind: "edit",
      status: "completed",
    } as const;
    return {
      cwd,
      service,
      options,
      capture,
      create,
      preview,
      apply,
      tool: { ...tool, locations: [] },
      disable: () => {
        enabled = false;
      },
    };
  }

  it.runIf(isPosix)("accepts an aliased state ancestor but rejects redirected checkpoint directories", async () => {
    const { options, capture, cwd, tool, preview } = checkpointFixture();
    const alias = path.join(makeTempDir("sgy-alias-"), "var");
    fs.symlinkSync(options.stateDir, alias);
    const stateDir = path.join(alias, "nested", "state");
    const service = createCheckpointService({ ...options, stateDir });
    const cap = await capture(service);
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;
    const repoAlias = path.join(path.dirname(alias), "repo");
    fs.symlinkSync(cwd, repoAlias);
    writeFile(cwd, "added", "new");
    await service.recordPostTurnEvidence({
      handle: cap.handle,
      cwd: repoAlias,
      stopReason: "end_turn",
      toolCalls: [{ ...tool, diffs: [{ path: "added", oldText: null, newText: "new" }] }],
    });
    const result = await preview(cap.handle.checkpointId, service);
    expect(result.files).toMatchObject([{ path: "added", preselected: true }]);
    result.dispose();
    const base = path.join(stateDir, "checkpoints");
    fs.renameSync(base, base + ".orig");
    fs.symlinkSync(base + ".orig", base);
    expect((await capture(service)).kind).toBe("failed");
  });

  it.each(["disable", "retention"])(
    "removes unpublished Git objects after %s without pruning live refs",
    async (cause) => {
      const { cwd, service, create, capture, options, disable } = checkpointFixture({ maxCheckpoints: 1 });
      writeFile(cwd, "f", "keep");
      const first = await create();
      const record = await service.loadCheckpoint(first.workspaceHash, first.checkpointId);
      const release = service.pinCheckpoint(first.workspaceHash, first.checkpointId);
      writeFile(cwd, "f", "discard");
      const oid = execFileSync("git", ["hash-object", "f"], { cwd, env: options.env, encoding: "utf8" }).trim();
      const commands = await import("../../src/git/git-command.js");
      const run = commands.runGit;
      const spy = vi.spyOn(commands, "runGit").mockImplementation(async (args, opts) => {
        const result = await run(args, opts);
        if (cause === "disable" && args.includes("fast-import")) disable();
        return result;
      });
      try {
        expect((await capture()).kind).toBe("failed");
        expect(await service.verifyShadowSnapshot(record!)).toBe(true);
        expect((await service.readBlob(first.workspaceHash, record!.files.f!.oid)).toString()).toBe("keep");
        await expect(service.readBlob(first.workspaceHash, oid)).rejects.toThrow(/cat-file/);
      } finally {
        release();
        spy.mockRestore();
      }
    },
  );

  it.runIf(isPosix)("keeps shadow Git private under a group-writable umask", async () => {
    const { cwd, create, options } = checkpointFixture({ maxCheckpoints: 1 });
    writeFile(cwd, "f", "one");
    const old = process.umask(0o002);
    try {
      await create();
      writeFile(cwd, "f", "two");
      const handle = await create();
      const repo = path.join(options.stateDir, "checkpoints", handle.workspaceHash, "repo.git");
      for (const entry of fs.readdirSync(repo, { recursive: true, withFileTypes: true })) {
        expect(fs.statSync(path.join(entry.parentPath, entry.name)).mode & 0o077).toBe(0);
      }
    } finally {
      process.umask(old);
    }
  });

  it.each(["lock", "pin"])("recovers a dead checkpoint %s owner and protects live owners", async (kind) => {
    const { cwd, create, options, capture, service } = checkpointFixture({ maxCheckpoints: 1, timeoutMs: 1200 });
    writeFile(cwd, "f", "one");
    const first = await create();
    const root = path.join(options.stateDir, "checkpoints", first.workspaceHash);
    const ownerFile = (pid: number) =>
      kind === "lock"
        ? path.join(root, "write.lock")
        : path.join(root, "meta", first.checkpointId + ".json." + pid + ".abandoned.pin");
    const mark = (pid: number) => {
      fs.writeFileSync(ownerFile(pid), String(pid), { mode: 0o600 });
      fs.utimesSync(ownerFile(pid), 1, 1);
    };
    mark(process.pid);
    expect((await capture()).kind).toBe("failed");
    expect(fs.existsSync(ownerFile(process.pid))).toBe(true);
    fs.unlinkSync(ownerFile(process.pid));
    const dead = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
    mark(dead);
    await create();
    expect(fs.existsSync(ownerFile(dead))).toBe(false);
    expect(await service.loadCheckpoint(first.workspaceHash, first.checkpointId)).toBeNull();
  });

  it.runIf(process.platform === "linux")("restores exactly maxFiles without counting its temporary file", async () => {
    const { cwd, create, preview, apply } = checkpointFixture({ maxFiles: 1 });
    writeFile(cwd, "dir/f", "old");
    const handle = await create();
    writeFile(cwd, "dir/f", "new");
    const view = await preview(handle.checkpointId);
    expect(await applyRestore({ ...apply, preview: view, selectedPaths: ["dir/f"] })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(cwd, "dir/f"), "utf8")).toBe("old");
    view.dispose();
  });

  it.runIf(process.platform === "linux")(
    "never captures external bytes after a validated ancestor is swapped",
    async () => {
      const { cwd, service, create } = checkpointFixture();
      const external = makeTempDir("sgy-outside-");
      writeFile(cwd, "dir/a", "first");
      writeFile(cwd, "dir/b", "second");
      writeFile(external, "b", "external");
      const open = fs.promises.open;
      let swapped = false;
      const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (name, ...args) => {
        const file = await open(name, ...args);
        if (!swapped && path.basename(String(name)) === "a") {
          swapped = true;
          fs.renameSync(path.join(cwd, "dir"), path.join(cwd, "original"));
          fs.symlinkSync(external, path.join(cwd, "dir"));
        }
        return file;
      });
      try {
        const handle = await create();
        expect(swapped).toBe(true);
        const record = await service.loadCheckpoint(handle.workspaceHash, handle.checkpointId);
        expect(record?.omitted).toContain("dir/b");
        expect(record?.files["dir/b"]).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.runIf(process.platform === "linux").each(["published", "evicted"])(
    "rejects stale deletion after an overlapping turn is %s",
    async (phase) => {
      const { cwd, service, options, create, preview, apply, tool } = checkpointFixture({ maxCheckpoints: 2 });
      const first = await create();
      writeFile(cwd, "f", "created");
      const evidence = { cwd, stopReason: "end_turn" };
      const edit = (oldText: string | null, newText: string) => ({ ...tool, diffs: [{ path: "f", oldText, newText }] });
      await service.recordPostTurnEvidence({ ...evidence, handle: first, toolCalls: [edit(null, "created")] });
      const view = await preview(first.checkpointId);
      expect(view.files[0]).toMatchObject({ confidence: "proven", preselected: true });
      const other = await create();
      writeFile(cwd, "f", "changed");
      writeFile(cwd, "f", "created");
      await service.recordPostTurnEvidence({
        ...evidence,
        handle: other,
        toolCalls: [edit("created", "changed"), edit("changed", "created")],
      });
      if (phase === "evicted") {
        const third = await create();
        await service.recordPostTurnEvidence({ ...evidence, handle: third, toolCalls: [] });
        expect(await service.loadCheckpoint(other.workspaceHash, other.checkpointId)).toBeNull();
      }
      const reopened = await preview(first.checkpointId, createCheckpointService(options));
      expect(reopened.files[0]).toMatchObject({ confidence: "overlapping", preselected: false });
      reopened.dispose();
      expect(await applyRestore({ ...apply, preview: view, selectedPaths: ["f"] })).toMatchObject({
        ok: false,
        restored: [],
      });
      expect(fs.readFileSync(path.join(cwd, "f"), "utf8")).toBe("created");
      view.dispose();
    },
  );

  it("never turns malformed summaries into eviction paths or trusts a manifest missing a pinned blob", async () => {
    const { cwd, service, options, create } = checkpointFixture({ maxCheckpoints: 1 });
    writeFile(cwd, "keep", "old");
    const handle = await create();
    const dir = path.join(options.stateDir, "checkpoints", handle.workspaceHash);
    const index = path.join(dir, "index.json");
    const summary = (await service.listCheckpoints(cwd))[0]!;
    const victim = path.join(options.stateDir, "victim.json");
    fs.writeFileSync(victim, "private");
    fs.writeFileSync(
      index,
      JSON.stringify({ checkpoints: [{ ...summary, id: "../../../victim", lastAccessedAt: 0 }, summary] }),
    );
    const next = await create();
    expect(fs.readFileSync(victim, "utf8")).toBe("private");
    const record = (await service.loadCheckpoint(next.workspaceHash, next.checkpointId))!;
    for (const patch of [{ treeOid: "--help" }, { refName: "HEAD" }, { workspaceHash: "../bad" }, { id: "../bad" }]) {
      expect(parseCheckpointSummary({ ...record, ...patch })).toBeNull();
      expect(await service.verifyShadowSnapshot({ ...record, ...patch })).toBe(false);
    }
    expect(await service.verifyShadowSnapshot({ ...record, files: {}, fileCount: 0, totalBytes: 0 })).toBe(false);
    expect(await service.loadCheckpoint("../bad", next.checkpointId)).toBeNull();
    await expect(service.readBlob("../bad", record.files.keep!.oid)).rejects.toThrow();
  });

  it.runIf(isPosix)(
    "rejects redirected, unmarked and reconfigured shadow repositories and disables installed hooks",
    async () => {
      const { cwd, service, options, create, capture } = checkpointFixture({ maxCheckpoints: 1 });
      writeFile(cwd, "keep", "old");
      const first = await create();
      const record = (await service.loadCheckpoint(first.workspaceHash, first.checkpointId))!;
      const dir = path.join(options.stateDir, "checkpoints", first.workspaceHash, "repo.git");
      const marker = path.join(cwd, "hook-ran");
      writeFile(dir, "hooks/reference-transaction", `#!/bin/sh\ntouch "${marker}"\n`);
      fs.chmodSync(path.join(dir, "hooks/reference-transaction"), 0o755);
      await create();
      expect(fs.existsSync(marker)).toBe(false);
      fs.renameSync(dir, dir + ".orig");
      fs.symlinkSync(path.join(cwd, ".git"), dir);
      expect((await capture()).kind).toBe("failed");
      expect(await service.verifyShadowSnapshot(record)).toBe(false);
      await expect(service.readBlob(first.workspaceHash, record.files.keep!.oid)).rejects.toThrow();
      expect(execFileSync("git", ["for-each-ref"], { cwd, env: options.env, encoding: "utf8" })).toBe("");
      fs.unlinkSync(dir);
      execFileSync("git", ["init", "--bare", "-b", "main", dir], { env: options.env });
      expect((await capture()).kind).toBe("failed");
      fs.rmSync(dir, { recursive: true });
      fs.renameSync(dir + ".orig", dir);
      writeFile(dir, "commondir", path.join(cwd, ".git") + "\n");
      expect((await capture()).kind).toBe("failed");
      fs.unlinkSync(path.join(dir, "commondir"));
      fs.appendFileSync(path.join(dir, "config"), "\n[core]\n bare = false\n");
      expect((await capture()).kind).toBe("failed");
    },
  );

  it.each(["disable", "abort"])("rolls back a pending update-ref on %s", async (action) => {
    const { cwd, service, capture, options, disable } = checkpointFixture();
    const commands = await import("../../src/git/git-command.js");
    const run = commands.runGit;
    const controller = new AbortController();
    const spy = vi.spyOn(commands, "runGit").mockImplementation(async (args, opts) => {
      const result = await run(args, opts);
      if (args.includes("update-ref") && !args.includes("-d")) {
        if (action === "disable") disable();
        else controller.abort();
      }
      return result;
    });
    try {
      expect((await capture(service, controller.signal)).kind).not.toBe("captured");
      const root = path.join(options.stateDir, "checkpoints", hashWorkspaceRoot(fs.realpathSync.native(cwd)));
      expect(fs.readdirSync(path.join(root, "meta"))).toEqual([]);
      expect(
        execFileSync("git", ["for-each-ref"], {
          cwd: path.join(root, "repo.git"),
          env: scrubGitEnv(options.env),
          encoding: "utf8",
        }),
      ).toBe("");
    } finally {
      spy.mockRestore();
    }
  });

  it("coordinates LRU touches, simultaneous publications and pins across services", async () => {
    const { cwd, service, capture, create, options, preview } = checkpointFixture({ maxCheckpoints: 3 });
    writeFile(cwd, "file", "old");
    const peer = createCheckpointService(options);
    const first = await create();
    const results = await Promise.all([capture(), capture(peer)]);
    expect(results.map((x) => x.kind)).toEqual(["captured", "captured"]);
    expect(await service.listCheckpoints(cwd)).toHaveLength(3);
    (await preview(first.checkpointId)).dispose();
    await create();
    expect((await peer.listCheckpoints(cwd)).map((x) => x.id)).toContain(first.checkpointId);
    const release = service.pinCheckpoint(first.workspaceHash, first.checkpointId);
    const tiny = createCheckpointService({ ...options, limits: { maxCheckpoints: 1 } });
    expect((await capture(tiny)).kind).toBe("failed");
    release();
    expect(await service.loadCheckpoint(first.workspaceHash, first.checkpointId)).not.toBeNull();
  });

  it.each(["failed", "wrong new", "wrong old", "precomputed", "cancelled", "truncated", "overlap", "path only"])(
    "withholds proof for %s",
    async (reason) => {
      const { cwd, service, create, preview, tool } = checkpointFixture();
      writeFile(cwd, "file", "old");
      const first = await create();
      const handle = reason === "overlap" ? await create() : first;
      writeFile(cwd, "file", "new");
      const diff = {
        path: "file",
        oldText: reason === "wrong old" ? "different" : "old",
        newText: reason === "wrong new" ? "different" : "new",
        ...(reason === "precomputed" ? { precomputed: { added: 1, removed: 1, ops: [] } } : {}),
      };
      const call = {
        ...tool,
        diffPaths: ["file"],
        diffs: reason === "path only" ? [] : [diff],
        ...(reason === "failed" ? { status: "failed" as const } : {}),
        ...(reason === "truncated" ? { diffPathsTruncated: true as const } : {}),
      };
      const evidence = { cwd, stopReason: reason === "cancelled" ? "cancelled" : "end_turn", toolCalls: [call] };
      await service.recordPostTurnEvidence({ ...evidence, handle });
      if (reason === "overlap") await service.recordPostTurnEvidence({ ...evidence, handle: first });
      const result = await preview(handle.checkpointId);
      expect(result.files[0]?.preselected).toBe(false);
      result.dispose();
    },
  );

  it("excludes ignored, private, omitted and unrelated files even when tools name them", async () => {
    const { cwd, service, create, preview, tool } = checkpointFixture({}, true);
    writeFile(cwd, ".gitignore", "ignored\nomitted\n");
    writeFile(cwd, "omitted", "private");
    const handle = await create();
    writeFile(cwd, ".gitignore", "ignored\n");
    const names = ["ignored", "omitted", ".state/private", ".sgy/worktrees/x/file", "nested/file"];
    for (const name of names) writeFile(cwd, name, "new");
    initRepo(path.join(cwd, "nested"), gitEnvFor(path.join(cwd, "nested")));
    await service.recordPostTurnEvidence({
      cwd,
      handle,
      stopReason: "end_turn",
      toolCalls: [{ ...tool, diffs: names.map((path) => ({ path, oldText: null, newText: "new" })) }],
    });
    writeFile(cwd, "later", "new");
    const result = await preview(handle.checkpointId);
    expect(result.files.filter((f) => f.effect === "delete" && f.selectable)).toEqual([]);
    expect(Object.keys(result.record.postTurn!.files)).toEqual([".gitignore"]);
    result.dispose();
  });

  it.each(["file count", "bytes"])("marks incomplete scans at the %s budget", async (reason) => {
    const { service, cwd, create, preview, tool } = checkpointFixture({ maxFiles: 2, maxTotalBytes: 6 });
    writeFile(cwd, "a", "a");
    const handle = await create();
    writeFile(cwd, "a", "b");
    writeFile(cwd, "b", reason === "bytes" ? "123456" : "1");
    if (reason === "file count") writeFile(cwd, "c", "1");
    await service.recordPostTurnEvidence({
      cwd,
      handle,
      stopReason: "end_turn",
      toolCalls: [{ ...tool, diffs: [{ path: "a", oldText: "a", newText: "b" }] }],
    });
    const result = await preview(handle.checkpointId);
    expect(result.incompleteEvidence).toBe(true);
    expect(result.files.some((f) => f.preselected)).toBe(false);
    result.dispose();
  });

  it.runIf(process.platform === "linux")(
    "binds rename to the validated directory when an ancestor is swapped at the syscall",
    async () => {
      const { cwd, create, preview, apply } = checkpointFixture();
      const outside = makeTempDir("sgy-cp-race-");
      writeFile(cwd, "dir/file", "before");
      fs.chmodSync(path.join(cwd, "dir/file"), 0o600);
      const handle = await create();
      writeFile(cwd, "dir/file", "after");
      writeFile(outside, "file", "private");
      const view = await preview(handle.checkpointId);
      const rename = fs.promises.rename;
      const spy = vi.spyOn(fs.promises, "rename").mockImplementationOnce(async (from, to) => {
        fs.renameSync(path.join(cwd, "dir"), path.join(cwd, "moved"));
        fs.symlinkSync(outside, path.join(cwd, "dir"));
        fs.writeFileSync(path.join(outside, path.basename(String(from))), "decoy");
        await rename(from, to);
      });
      try {
        expect(await applyRestore({ ...apply, preview: view, selectedPaths: ["dir/file"] })).toMatchObject({
          ok: true,
        });
        expect(fs.readFileSync(path.join(cwd, "moved/file"), "utf8")).toBe("before");
        expect(spy).toHaveBeenCalled();
        expect(fs.readFileSync(path.join(outside, "file"), "utf8")).toBe("private");
        expect(fs.statSync(path.join(cwd, "moved/file")).mode & 0o777).toBe(0o600);
      } finally {
        spy.mockRestore();
        view.dispose();
      }
    },
  );

  it("rejects inconsistent manifests, wrong identities, and mismatched blob bytes before writing", async () => {
    const { cwd, service, create, preview, apply, options } = checkpointFixture();
    writeFile(cwd, "f", "old");
    const { checkpointId, workspaceHash } = await create();
    writeFile(cwd, "f", "new");
    const view = await preview(checkpointId);
    const { record } = view;
    for (const patch of [
      { omitted: ["../bad"] },
      { fileCount: 0 },
      { totalBytes: 1 },
      { files: { f: { ...record.files.f, oid: "../bad" } } },
      { postTurn: { recordedAt: 1, files: { "../bad": {} } } },
    ]) {
      expect(parseCheckpointRecord({ ...record, ...patch })).toBeNull();
    }
    const args = { cwd, service, checkpointId, ownerSessionId: null, sessions: [] };
    const badBlob = { ...service, readBlob: async () => Buffer.from("bad") };
    expect(await previewRestore({ ...args, service: badBlob })).toMatchObject({
      ok: false,
      reason: "snapshot-missing",
    });
    expect(await applyRestore({ ...apply, preview: view, service: badBlob, selectedPaths: ["f"] })).toMatchObject({
      ok: false,
      reason: "partial-failure",
    });
    expect(
      await previewRestore({
        ...args,
        service: { ...service, loadCheckpoint: async () => ({ ...record, workspaceRoot: options.stateDir }) },
      }),
    ).toMatchObject({ ok: false, reason: "checkout-mismatch" });
    fs.writeFileSync(
      path.join(options.stateDir, "checkpoints", workspaceHash, "meta", checkpointId + ".json"),
      JSON.stringify({ ...record, files: {}, fileCount: 0, totalBytes: 0 }),
    );
    expect(await previewRestore(args)).toMatchObject({ ok: false, reason: "snapshot-missing" });
    expect(fs.readFileSync(path.join(cwd, "f"), "utf8")).toBe("new");
    view.dispose();
  });

  it("stops disabled discovery before initialization and cancelled evidence before persistence", async () => {
    const { cwd, service, options, capture, disable } = checkpointFixture();
    const pending = capture();
    disable();
    expect(await pending).toEqual({ kind: "disabled" });
    expect(fs.existsSync(path.join(options.stateDir, "checkpoints"))).toBe(false);
    const live = createCheckpointService({ ...options, isEnabled: () => true });
    const cap = await capture(live);
    if (cap.kind !== "captured") throw new Error("capture failed");
    const { handle } = cap;
    const controller = new AbortController();
    const post = live.recordPostTurnEvidence({ handle, cwd, toolCalls: [], signal: controller.signal });
    controller.abort();
    await post;
    await service.recordPostTurnEvidence({ handle, cwd, toolCalls: [] });
    expect((await live.loadCheckpoint(handle.workspaceHash, handle.checkpointId))?.postTurn).toBeUndefined();
    expect(
      await previewRestore({
        service: live,
        signal: controller.signal,
        cwd,
        checkpointId: handle.checkpointId,
        ownerSessionId: null,
        sessions: [],
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects files newly ignored after preview and stale previews after pruning", async () => {
    const { cwd, service, create, preview, apply } = checkpointFixture({ maxCheckpoints: 1 });
    writeFile(cwd, "f", "old");
    const handle = await create();
    writeFile(cwd, "f", "new");
    const view = await preview(handle.checkpointId);
    writeFile(cwd, ".gitignore", "f\n");
    expect(await applyRestore({ ...apply, preview: view, selectedPaths: ["f"] })).toMatchObject({
      ok: false,
      restored: [],
    });
    expect(fs.readFileSync(path.join(cwd, "f"), "utf8")).toBe("new");
    view.dispose();
    await create();
    expect(
      await previewRestore({ cwd, service, checkpointId: handle.checkpointId, ownerSessionId: null, sessions: [] }),
    ).toMatchObject({ ok: false, reason: "not-found" });
  });

  it.runIf(process.platform === "linux")(
    "keeps delete, recreate and cleanup bound to an open directory during swaps",
    async () => {
      const { cwd, service, create, preview, apply, tool } = checkpointFixture();
      const outside = makeTempDir("sgy-cp-race-");
      writeFile(cwd, "gone/file", "old");
      writeFile(cwd, "remove/keep", "old");
      const handle = await create();
      fs.unlinkSync(path.join(cwd, "gone/file"));
      writeFile(cwd, "remove/file", "new");
      writeFile(outside, "file", "private");
      await service.recordPostTurnEvidence({
        cwd,
        handle,
        toolCalls: [{ ...tool, diffs: [{ path: "remove/file", oldText: null, newText: "new" }] }],
        stopReason: "end_turn",
      });
      const view = await preview(handle.checkpointId);
      function swap(dir: string) {
        fs.renameSync(path.join(cwd, dir), path.join(cwd, dir + "-moved"));
        fs.symlinkSync(outside, path.join(cwd, dir));
      }
      const unlink = fs.promises.unlink;
      const link = fs.promises.link;
      const deleting = vi.spyOn(fs.promises, "unlink").mockImplementationOnce(async (target) => {
        swap("remove");
        await unlink(target);
      });
      const recreating = vi.spyOn(fs.promises, "link").mockImplementationOnce(async (from, to) => {
        swap("gone");
        await link(from, to);
      });
      try {
        const result = await applyRestore({ ...apply, preview: view, selectedPaths: ["remove/file", "gone/file"] });
        expect(result.restored).toEqual(["remove/file", "gone/file"]);
        expect(fs.readFileSync(path.join(outside, "file"), "utf8")).toBe("private");
        expect(fs.readdirSync(path.join(cwd, "gone-moved"))).toEqual(["file"]);
        expect(fs.readdirSync(path.join(cwd, "remove-moved"))).toEqual(["keep"]);
      } finally {
        deleting.mockRestore();
        recreating.mockRestore();
        view.dispose();
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "verifies temp identity, current bytes and owner again at replacement",
    async () => {
      const { cwd, service, preview, apply, create } = checkpointFixture();
      writeFile(cwd, "f", "old");
      const handle = await create();
      writeFile(cwd, "f", "new");
      const view = await preview(handle.checkpointId);
      for (const change of ["temp", "owner", "rewrite", "chmod", "content"]) {
        let owned = true;
        const guarded = {
          ...service,
          verifyShadowSnapshot: async (record: typeof view.record) => {
            const valid = await service.verifyShadowSnapshot(record);
            const tmp = fs.readdirSync(cwd).find((name) => name.startsWith(".sgy-restore-"));
            if (tmp) {
              if (change === "temp") {
                fs.unlinkSync(path.join(cwd, tmp));
                writeFile(cwd, tmp, "bad");
              }
              if (change === "rewrite") writeFile(cwd, tmp, "bad");
              if (change === "chmod") fs.chmodSync(path.join(cwd, tmp), 0o666);
              if (change === "owner") owned = false;
              if (change === "content") writeFile(cwd, "f", "abc");
            }
            return valid;
          },
        };
        expect(
          await applyRestore({
            ...apply,
            preview: view,
            service: guarded,
            selectedPaths: ["f"],
            isCurrent: () => owned,
          }),
        ).toMatchObject({ ok: false, restored: [] });
        expect(fs.readFileSync(path.join(cwd, "f"), "utf8")).toBe(change === "content" ? "abc" : "new");
      }
      view.dispose();
    },
  );
  it.each(["--stage", "--others", "--ignored", "check-ignore", "ls-tree"])(
    "fails closed on %s discovery errors",
    async (operation) => {
      const { cwd, service, create, capture } = checkpointFixture();
      writeFile(cwd, "f", "old");
      const handle = await create();
      const commands = await import("../../src/git/git-command.js");
      const run = commands.runGit;
      const spy = vi
        .spyOn(commands, "runGit")
        .mockImplementation((args, opts) =>
          args.includes(operation)
            ? Promise.resolve({ ok: false, reason: "failed", stderr: "discovery error" })
            : run(args, opts),
        );
      try {
        if (operation === "ls-tree") {
          const record = await service.loadCheckpoint(handle.workspaceHash, handle.checkpointId);
          expect(await service.verifyShadowSnapshot(record!)).toBe(false);
        } else {
          expect((await capture()).kind).toBe("failed");
          await service.recordPostTurnEvidence({ cwd, handle, toolCalls: [], stopReason: "end_turn" });
          const record = await service.loadCheckpoint(handle.workspaceHash, handle.checkpointId);
          expect(record?.postTurn?.incomplete).toBe(true);
        }
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("excludes tracked private files and rechecks missing paths against current ignore rules", async () => {
    const { cwd, options, create, preview } = checkpointFixture({}, true);
    writeFile(cwd, ".state/secret", "private");
    writeFile(cwd, ".sgy/worktrees/checkout/file", "private");
    writeFile(cwd, "ignored", "private");
    writeFile(cwd, "removed", "old");
    commitAll(cwd, options.env);
    writeFile(cwd, ".gitignore", "ignored\n");
    const handle = await create();
    fs.unlinkSync(path.join(cwd, "removed"));
    writeFile(cwd, ".gitignore", "ignored\nremoved\n");
    const view = await preview(handle.checkpointId);
    expect(Object.keys(view.record.files).sort()).toEqual([".gitignore", "removed"]);
    expect(view.files.map((file) => file.path)).toEqual([".gitignore"]);
    view.dispose();
  });
  it("is a complete no-op when disabled and creates no checkpoint directory", async () => {
    const repo = makeTempDir("sgy-cp-off-repo-");
    const stateDir = makeTempDir("sgy-cp-off-state-");
    const env = gitEnvFor(repo);
    initRepo(repo, env);
    writeFile(repo, "a.txt", "hello\n");
    commitAll(repo, env);

    const svc = createCheckpointService({ isEnabled: () => false, stateDir, env });
    const outcome = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-1",
      cwd: repo,
      promptText: "edit a",
    });
    expect(outcome).toEqual({ kind: "disabled" });
    expect(fs.existsSync(path.join(stateDir, "checkpoints"))).toBe(false);
    expect(await svc.listCheckpoints(repo)).toEqual([]);
  });

  it("captures exact bytes and modes, persists across restart, keeps user Git untouched, and never runs filters or hooks", async () => {
    const repo = makeTempDir("sgy-cp-main-");
    const stateDir = makeTempDir("sgy-cp-state-");
    const markerFile = path.join(makeTempDir("sgy-cp-marker-"), "ran.txt");
    const env = gitEnvFor(repo);
    initRepo(repo, env);

    writeFile(repo, ".gitignore", "ignored.log\nsecret/\n");
    writeFile(repo, ".gitattributes", "*.txt filter=trap text=auto eol=lf\n");
    writeFile(repo, "crlf.txt", "line1\r\nline2\r\n");
    writeFile(repo, "script.sh", "#!/bin/sh\necho ok\n");
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0, 1, 2, 255, 13, 10]));
    commitAll(repo, env);

    execFileSync(
      "git",
      ["config", "filter.trap.clean", `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'clean')"`],
      {
        cwd: repo,
        env,
      },
    );
    execFileSync(
      "git",
      [
        "config",
        "filter.trap.smudge",
        `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'smudge')"`,
      ],
      {
        cwd: repo,
        env,
      },
    );

    // Uncommitted edits, untracked file, ignored file, nested repo, managed worktree, symlink
    writeFile(repo, "crlf.txt", "edited\r\nwith crlf\r\n");
    writeFile(repo, "untracked.txt", "new local note\n");
    writeFile(repo, "ignored.log", "ignore me\n");
    writeFile(repo, "secret/key.txt", "hidden\n");
    writeFile(repo, ".sgy/worktrees/wt1/file.txt", "managed worktree\n");

    const nestedRepo = path.join(repo, "nested-repo");
    fs.mkdirSync(nestedRepo, { recursive: true });
    initRepo(nestedRepo, env);
    writeFile(nestedRepo, "inside.txt", "nested\n");
    commitAll(nestedRepo, env);

    const outsideDir = makeTempDir("sgy-cp-outside-");
    writeFile(outsideDir, "escape.txt", "outside\n");

    const indexPath = path.join(repo, ".git", "index");
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
    const refsBefore = execFileSync("git", ["for-each-ref"], { cwd: repo, env, encoding: "utf8" });
    const indexBytesBefore = fs.readFileSync(indexPath);
    const reflogBefore = execFileSync("git", ["reflog"], { cwd: repo, env, encoding: "utf8" });

    // Inject hostile inherited Git overrides to prove scrubbing works
    const hostileEnv: NodeJS.ProcessEnv = {
      ...env,
      GIT_INDEX_FILE: path.join(outsideDir, "hostile-index"),
      GIT_OBJECT_DIRECTORY: path.join(outsideDir, "hostile-objs"),
      GIT_CONFIG_PARAMETERS: "'core.autocrlf=true'",
    };
    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env: hostileEnv });
    const captured = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "turn-1",
      cwd: repo,
      promptText: "Fix \u001b[31mcrlf\u001b[0m\nand script",
    });

    expect(captured.kind).toBe("captured");
    if (captured.kind !== "captured") return;

    // User Git state and filter/hook trap completely untouched
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(fs.readFileSync(indexPath).equals(indexBytesBefore)).toBe(true);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim()).toBe(headBefore);
    expect(execFileSync("git", ["for-each-ref"], { cwd: repo, env, encoding: "utf8" })).toBe(refsBefore);
    expect(execFileSync("git", ["reflog"], { cwd: repo, env, encoding: "utf8" })).toBe(reflogBefore);

    const cpDir = path.join(stateDir, "checkpoints", captured.handle.workspaceHash);

    // Restart with a fresh service instance
    const svc2 = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const list = await svc2.listCheckpoints(repo);
    expect(list).toHaveLength(1);
    expect(list[0]!.promptSnippet).toBe("Fix crlf and script");

    const record = await svc2.loadCheckpoint(captured.handle.workspaceHash, captured.handle.checkpointId);
    expect(record).not.toBeNull();
    expect(await svc2.verifyShadowSnapshot(record!)).toBe(true);

    // Included files with exact raw bytes and modes
    expect(record!.files["crlf.txt"]).toBeDefined();
    expect(record!.files["untracked.txt"]).toBeDefined();
    expect(record!.files["bin.dat"]).toBeDefined();
    expect(record!.files["script.sh"]?.mode).toBe("100644");
    expect((await svc2.readBlob(record!.workspaceHash, record!.files["crlf.txt"]!.oid)).toString("utf8")).toBe(
      "edited\r\nwith crlf\r\n",
    );
    expect(await svc2.readBlob(record!.workspaceHash, record!.files["bin.dat"]!.oid)).toEqual(
      Buffer.from([0, 1, 2, 255, 13, 10]),
    );

    // Exclusions
    expect(record!.files["ignored.log"]).toBeUndefined();
    expect(record!.files["secret/key.txt"]).toBeUndefined();
    expect(record!.files[".sgy/worktrees/wt1/file.txt"]).toBeUndefined();
    expect(record!.files["nested-repo/inside.txt"]).toBeUndefined();
    expect(record!.files["link.txt"]).toBeUndefined();
    expect(record!.files["link-dir/escape.txt"]).toBeUndefined();

    // Temp dir cleaned up
    expect(fs.readdirSync(path.join(cpDir, "tmp"))).toEqual([]);
  });

  it("isolates linked worktrees, supports concurrent captures, and excludes stateDir inside workspace", async () => {
    const repo = makeTempDir("sgy-cp-wt-main-");
    const wtDir = path.join(makeTempDir("sgy-cp-wt-linked-"), "linked");
    const stateDir = path.join(repo, ".local-state");
    const env = gitEnvFor(repo);
    initRepo(repo, env);
    writeFile(repo, "shared.txt", "main-v1\n");
    commitAll(repo, env);

    execFileSync("git", ["worktree", "add", "-b", "feature", wtDir], { cwd: repo, env });
    writeFile(wtDir, "shared.txt", "wt-v1\n");
    writeFile(stateDir, "secret-state.json", '{"token":"x"}\n');

    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const [capMain1, capMain2, capWt] = await Promise.all([
      svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-1", cwd: repo, promptText: "main-1" }),
      svc.captureBeforeTurn({ sessionId: sid("s-2"), turnId: "t-2", cwd: repo, promptText: "main-2" }),
      svc.captureBeforeTurn({ sessionId: sid("s-3"), turnId: "t-3", cwd: wtDir, promptText: "wt-1" }),
    ]);

    expect(capMain1.kind).toBe("captured");
    expect(capMain2.kind).toBe("captured");
    expect(capWt.kind).toBe("captured");
    if (capMain1.kind !== "captured" || capMain2.kind !== "captured" || capWt.kind !== "captured") return;

    expect(capMain1.handle.workspaceHash).toBe(capMain2.handle.workspaceHash);
    expect(capMain1.handle.workspaceHash).not.toBe(capWt.handle.workspaceHash);

    const mainList = await svc.listCheckpoints(repo);
    const wtList = await svc.listCheckpoints(wtDir);
    expect(mainList).toHaveLength(2);
    expect(wtList).toHaveLength(1);

    const mainRec = await svc.loadCheckpoint(capMain1.handle.workspaceHash, capMain1.handle.checkpointId);
    expect(mainRec!.files[".local-state/secret-state.json"]).toBeUndefined();
    expect((await svc.readBlob(mainRec!.workspaceHash, mainRec!.files["shared.txt"]!.oid)).toString("utf8")).toBe(
      "main-v1\n",
    );

    const wtRec = await svc.loadCheckpoint(capWt.handle.workspaceHash, capWt.handle.checkpointId);
    expect((await svc.readBlob(wtRec!.workspaceHash, wtRec!.files["shared.txt"]!.oid)).toString("utf8")).toBe(
      "wt-v1\n",
    );

    expect(fs.readdirSync(path.join(stateDir, "checkpoints", capMain1.handle.workspaceHash, "tmp"))).toEqual([]);
  });

  it("prunes LRU snapshots while preserving in-use pinned previews and cleans up on limits, abort, and non-Git folders", async () => {
    const repo = makeTempDir("sgy-cp-lru-repo-");
    const nonGit = makeTempDir("sgy-cp-nongit-");
    const stateDir = makeTempDir("sgy-cp-lru-state-");
    const env = gitEnvFor(repo);
    initRepo(repo, env);
    writeFile(repo, "f.txt", "v1\n");
    commitAll(repo, env);

    let tick = 1_000;
    const svc = createCheckpointService({
      isEnabled: () => true,
      stateDir,
      env,
      now: () => (tick += 100),
      limits: { maxCheckpoints: 2, maxFileBytes: 1024, maxTotalBytes: 4096, maxFiles: 10 },
    });

    expect(
      await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-0", cwd: nonGit, promptText: "non-git" }),
    ).toEqual({ kind: "not-a-repo" });

    const c1 = await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-1", cwd: repo, promptText: "first" });
    expect(c1.kind).toBe("captured");
    if (c1.kind !== "captured") return;

    // Pin c1 so LRU pruning cannot evict it while previewed
    const unpin1 = svc.pinCheckpoint(c1.handle.workspaceHash, c1.handle.checkpointId);

    writeFile(repo, "f.txt", "v2\n");
    const c2 = await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-2", cwd: repo, promptText: "second" });
    expect(c2.kind).toBe("captured");
    if (c2.kind !== "captured") return;

    writeFile(repo, "f.txt", "v3\n");
    const c3 = await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-3", cwd: repo, promptText: "third" });
    expect(c3.kind).toBe("captured");
    if (c3.kind !== "captured") return;

    // c2 (unpinned LRU) should be evicted; c1 (pinned) and c3 (newest) survive
    const afterPinPrune = await svc.listCheckpoints(repo);
    expect(afterPinPrune.map((item) => item.id).sort()).toEqual(
      [c1.handle.checkpointId, c3.handle.checkpointId].sort(),
    );
    const c1Rec = await svc.loadCheckpoint(c1.handle.workspaceHash, c1.handle.checkpointId);
    expect(c1Rec).not.toBeNull();
    expect(await svc.verifyShadowSnapshot(c1Rec!)).toBe(true);

    // Unpin c1 and add c4 -> now oldest unpinned (c3, since c1 was just accessed via loadCheckpoint!) is evicted
    unpin1();
    writeFile(repo, "f.txt", "v4\n");
    const c4 = await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-4", cwd: repo, promptText: "fourth" });
    expect(c4.kind).toBe("captured");
    const afterUnpin = await svc.listCheckpoints(repo);
    expect(afterUnpin).toHaveLength(2);
    expect(afterUnpin.some((item) => item.id === c1.handle.checkpointId)).toBe(true);

    // Exceed maxFileBytes -> fails cleanly with no leftover temp files
    writeFile(repo, "huge.bin", "x".repeat(2048));
    const tooLarge = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-5",
      cwd: repo,
      promptText: "too big",
    });
    expect(tooLarge).toMatchObject({ kind: "failed", warning: expect.stringMatching(/limit/i) });
    fs.unlinkSync(path.join(repo, "huge.bin"));

    // Aborted capture fails cleanly
    const abort = new AbortController();
    abort.abort();
    const aborted = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-6",
      cwd: repo,
      promptText: "aborted",
      signal: abort.signal,
    });
    expect(aborted.kind).toBe("failed");

    const cpDir = path.join(stateDir, "checkpoints", c1.handle.workspaceHash);
    expect(fs.readdirSync(path.join(cpDir, "tmp"))).toEqual([]);

    // Helpers sanity
    expect(isSafeRelativeCheckpointPath("../escape")).toBe(false);
    expect(isSafeRelativeCheckpointPath(".git/config")).toBe(false);
    expect(isSafeRelativeCheckpointPath(".sgy/worktrees/a/b.ts")).toBe(false);
    expect(isSafeRelativeCheckpointPath("src/ok.ts")).toBe(true);
    expect(sanitizePromptSnippet("  ")).toBe("(empty prompt)");
    expect(scrubGitEnv({ GIT_DIR: "/bad", PATH: "/usr/bin" })).toMatchObject({
      PATH: "/usr/bin",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    expect(scrubGitEnv({ GIT_DIR: "/bad" }).GIT_DIR).toBeUndefined();
    expect(hashWorkspaceRoot("/a/b")).toHaveLength(32);
  });

  it.runIf(process.platform === "linux")("classifies changes and restores edits without touching Git", async () => {
    const repo = makeTempDir("sgy-cp-restore-repo-");
    const stateDir = makeTempDir("sgy-cp-restore-state-");
    const outsideDir = makeTempDir("sgy-cp-restore-outside-");
    const env = gitEnvFor(repo);
    initRepo(repo, env);

    writeFile(repo, "edited.ts", "committed\n");
    writeFile(repo, "sub/deleted.ts", "keep me\n");
    writeFile(repo, "shell.ts", "orig-shell\n");
    writeFile(repo, "overlap.ts", "v0\n");
    writeFile(repo, "external.ts", "ext-0\n");
    writeFile(repo, "binary.dat", "\x00\x01\x02");
    commitAll(repo, env);

    // Earlier uncommitted user edit before turn (must be restored to THIS, not HEAD!)
    writeFile(repo, "edited.ts", "user-edit-before-turn\nline2\n");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();

    let tick = 10_000;
    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env, now: () => (tick += 1_000) });

    // Turn 1 capture
    const cap1 = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-1",
      cwd: repo,
      promptText: "turn 1 edits",
    });
    expect(cap1.kind).toBe("captured");
    if (cap1.kind !== "captured") return;

    // Preview BEFORE post-turn evidence -> ambiguous, nothing preselected
    writeFile(repo, "edited.ts", "agent-edit\nline2\nline3\n");
    const noEvidencePreview = await previewRestore({
      service: svc,
      checkpointId: cap1.handle.checkpointId,
      cwd: repo,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env,
    });
    expect(noEvidencePreview.ok).toBe(true);
    if (!noEvidencePreview.ok) return;
    expect(noEvidencePreview.preview.incompleteEvidence).toBe(true);
    expect(noEvidencePreview.preview.files.find((f) => f.path === "edited.ts")).toMatchObject({
      confidence: "ambiguous",
      preselected: false,
    });
    noEvidencePreview.preview.dispose();

    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    writeFile(repo, "created.ts", "brand new\n");
    writeFile(repo, "shell.ts", "changed-by-shell\n");
    writeFile(repo, "overlap.ts", "v1\n");
    fs.writeFileSync(path.join(repo, "binary.dat"), Buffer.from([0, 9, 9, 9]));

    await svc.recordPostTurnEvidence({
      handle: cap1.handle,
      cwd: repo,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [
            { path: "edited.ts", oldText: "user-edit-before-turn\nline2\n", newText: "agent-edit\nline2\nline3\n" },
            { path: "created.ts", oldText: null, newText: "brand new\n" },
            { path: "overlap.ts", oldText: "v0\n", newText: "v1\n" },
            { path: "binary.dat", oldText: "", newText: "" },
          ],
          diffPaths: ["sub/deleted.ts"],
        },
        {
          toolCallId: "tc-2",
          name: "run_command",
          title: "Run",
          kind: "execute",
          status: "completed",
          locations: [],
        },
      ],
    });

    // Turn 2 overlaps overlap.ts
    const cap2 = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-2",
      cwd: repo,
      promptText: "turn 2 overlap",
    });
    expect(cap2.kind).toBe("captured");
    if (cap2.kind !== "captured") return;
    writeFile(repo, "overlap.ts", "v2\n");
    await svc.recordPostTurnEvidence({
      handle: cap2.handle,
      cwd: repo,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "tc-3",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [{ path: "overlap.ts", oldText: "v1\n", newText: "v2\n" }],
        },
      ],
    });

    // External post-turn edit on external.ts (not in turn 1 postTurn)
    writeFile(repo, "external.ts", "ext-after\n");
    writeFile(outsideDir, "secret.txt", "outside\n");

    const previewRes = await previewRestore({
      service: svc,
      checkpointId: cap1.handle.checkpointId,
      cwd: repo,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env,
    });
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    const byPath = new Map(previewRes.preview.files.map((f) => [f.path, f]));
    expect(byPath.get("edited.ts")).toMatchObject({
      effect: "restore",
      confidence: "proven",
      preselected: true,
      added: 1,
      removed: 2,
    });
    expect(byPath.get("sub/deleted.ts")).toMatchObject({
      effect: "recreate",
      confidence: "ambiguous",
      preselected: false,
    });
    expect(byPath.get("created.ts")).toMatchObject({
      effect: "delete",
      confidence: "proven",
      preselected: true,
      removed: 2,
    });
    expect(byPath.get("binary.dat")).toMatchObject({
      effect: "restore",
      confidence: "ambiguous",
      preselected: false,
      isBinary: true,
    });
    expect(byPath.get("shell.ts")).toMatchObject({
      effect: "restore",
      confidence: "ambiguous",
      preselected: false,
    });
    expect(byPath.get("overlap.ts")).toMatchObject({
      effect: "restore",
      confidence: "overlapping",
      preselected: false,
    });
    expect(byPath.get("external.ts")).toMatchObject({
      effect: "restore",
      confidence: "external",
      preselected: false,
    });

    const selected = previewRes.preview.files.filter((f) => f.preselected).map((f) => f.path);
    const applied = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: [...selected, "binary.dat", "sub/deleted.ts"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    previewRes.preview.dispose();

    expect(applied.ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, "edited.ts"), "utf8")).toBe("user-edit-before-turn\nline2\n");
    expect(fs.readFileSync(path.join(repo, "sub/deleted.ts"), "utf8")).toBe("keep me\n");
    expect(fs.existsSync(path.join(repo, "created.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "binary.dat"))).toEqual(Buffer.from([0, 1, 2]));
    // Unselected files stayed untouched
    expect(fs.readFileSync(path.join(repo, "shell.ts"), "utf8")).toBe("changed-by-shell\n");
    expect(fs.readFileSync(path.join(repo, "external.ts"), "utf8")).toBe("ext-after\n");
    // Git index & HEAD untouched
    expect(fs.readFileSync(path.join(repo, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim()).toBe(headBefore);
  });

  it.runIf(process.platform === "linux")("blocks busy or unsafe restores and retries partial failures", async () => {
    const repo = makeTempDir("sgy-cp-adv-repo-");
    const otherRepo = makeTempDir("sgy-cp-adv-other-");
    const stateDir = makeTempDir("sgy-cp-adv-state-");
    const outsideDir = makeTempDir("sgy-cp-adv-outside-");
    const env = gitEnvFor(repo);
    initRepo(repo, env);
    initRepo(otherRepo, gitEnvFor(otherRepo));
    writeFile(repo, "ok.txt", "before-ok\n");
    writeFile(repo, "changed.txt", "before-changed\n");
    writeFile(repo, "swapped.txt", "before-swapped\n");
    writeFile(otherRepo, "other.txt", "other\n");
    commitAll(repo, env);
    commitAll(otherRepo, gitEnvFor(otherRepo));

    let enabled = true;
    const svc = createCheckpointService({ isEnabled: () => enabled, stateDir, env });
    const cap = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-1",
      cwd: repo,
      promptText: "edit three",
    });
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;

    writeFile(repo, "ok.txt", "after-ok\n");
    writeFile(repo, "changed.txt", "after-changed\n");
    writeFile(repo, "swapped.txt", "after-swapped\n");
    await svc.recordPostTurnEvidence({
      handle: cap.handle,
      cwd: repo,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [
            { path: "ok.txt", oldText: "before-ok\n", newText: "after-ok\n" },
            { path: "changed.txt", oldText: "before-changed\n", newText: "after-changed\n" },
            { path: "swapped.txt", oldText: "before-swapped\n", newText: "after-swapped\n" },
          ],
        },
      ],
    });

    const previewRes = await previewRestore({
      service: svc,
      checkpointId: cap.handle.checkpointId,
      cwd: repo,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env,
    });
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) return;

    // 1. Busy builder on same checkout blocks, busy session on other checkout does NOT block, unresolved fails closed
    const busyBuilder = {
      ...createSessionState(sid("b-1"), absPath(repo)),
      status: "working" as const,
      role: "builder" as const,
      parentSessionId: sid("s-1"),
      title: "Worker One",
    };
    const busyOther = {
      ...createSessionState(sid("s-other"), absPath(otherRepo)),
      status: "thinking" as const,
      title: "Other Repo",
    };
    const busyUnresolved = {
      ...createSessionState(sid("s-missing"), absPath(path.join(repo, "does-not-exist-subdir"))),
      status: "waiting_input" as const,
      title: "Ghost Session",
    };

    expect(
      await findBlockingSessions({ targetRoot: previewRes.preview.workspaceRoot, sessions: [busyOther], env }),
    ).toEqual([]);
    const blockers = await findBlockingSessions({
      targetRoot: previewRes.preview.workspaceRoot,
      sessions: [busyBuilder, busyOther, busyUnresolved],
      env,
    });
    expect(blockers.map((b) => b.sessionId)).toEqual(["b-1", "s-missing"]);
    expect(formatBlockingSessionsMessage(blockers)).toContain("Worker One (builder)");
    expect(formatBlockingSessionsMessage(blockers)).toContain("Ghost Session (unresolved checkout)");

    const blockedApply = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: ["ok.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [busyBuilder],
      env,
    });
    expect(blockedApply).toMatchObject({ ok: false, reason: "busy" });
    expect(fs.readFileSync(path.join(repo, "ok.txt"), "utf8")).toBe("after-ok\n");

    // 2. Reject path traversal, changed owner, disabled opt-in
    const badPath = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: ["../escape.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    expect(badPath).toMatchObject({ ok: false, reason: "invalid-path" });

    const wrongOwner = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: ["ok.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-2"),
      sessions: () => [],
      env,
    });
    expect(wrongOwner).toMatchObject({ ok: false, reason: "owner-changed" });

    enabled = false;
    const disabledApply = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: ["ok.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    expect(disabledApply).toMatchObject({ ok: false, reason: "disabled" });
    enabled = true;

    // 3. Mutate changed.txt after preview -> partial failure!
    writeFile(repo, "changed.txt", "modified-after-preview\n");
    writeFile(outsideDir, "victim.txt", "DO NOT TOUCH\n");

    const partial = await applyRestore({
      service: svc,
      preview: previewRes.preview,
      selectedPaths: ["ok.txt", "changed.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    previewRes.preview.dispose();

    expect(partial.ok).toBe(false);
    if (partial.ok) return;
    expect(partial.reason).toBe("partial-failure");
    expect(partial.restored).toEqual(["ok.txt"]);
    expect(partial.failed.map((f) => f.path)).toEqual(["changed.txt"]);
    expect(fs.readFileSync(path.join(repo, "ok.txt"), "utf8")).toBe("before-ok\n");
    expect(fs.readFileSync(path.join(repo, "changed.txt"), "utf8")).toBe("modified-after-preview\n");
    expect(fs.readFileSync(path.join(outsideDir, "victim.txt"), "utf8")).toBe("DO NOT TOUCH\n");

    // 4. Retry on fresh preview: changed.txt is now unselected (modified_after_turn), manual selection succeeds!
    const retryPreview = await previewRestore({
      service: svc,
      checkpointId: cap.handle.checkpointId,
      cwd: repo,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env,
    });
    expect(retryPreview.ok).toBe(true);
    if (!retryPreview.ok) return;
    expect(retryPreview.preview.files.find((f) => f.path === "changed.txt")).toMatchObject({
      confidence: "modified_after_turn",
      preselected: false,
      selectable: true,
    });
    const retryApply = await applyRestore({
      service: svc,
      preview: retryPreview.preview,
      selectedPaths: ["changed.txt"],
      cwd: repo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    retryPreview.preview.dispose();
    expect(retryApply).toMatchObject({ ok: true, restored: ["changed.txt"] });
    expect(fs.readFileSync(path.join(repo, "changed.txt"), "utf8")).toBe("before-changed\n");
  });

  it("handles preview/apply error guards, empty repos, truncated tool paths, unsafe ancestors, recreate/delete races, and limits", async () => {
    const emptyRepo = makeTempDir("sgy-cp-empty-repo-");
    const otherRepo = makeTempDir("sgy-cp-other-repo-");
    const nonGit = makeTempDir("sgy-cp-plain-");
    const stateDir = makeTempDir("sgy-cp-edge-state-");
    const env = gitEnvFor(emptyRepo);
    initRepo(emptyRepo, env);
    initRepo(otherRepo, gitEnvFor(otherRepo));
    writeFile(otherRepo, "x.txt", "x\n");
    commitAll(otherRepo, gitEnvFor(otherRepo));

    let enabled = true;
    const svc = createCheckpointService({
      isEnabled: () => enabled,
      stateDir,
      env,
      limits: { maxFileBytes: 512, maxTotalBytes: 700, maxFiles: 4, maxCheckpoints: 3 },
    });

    // Empty repo captures empty tree cleanly
    const emptyCap = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-empty",
      cwd: emptyRepo,
      promptText: "a".repeat(140),
    });
    expect(emptyCap.kind).toBe("captured");
    if (emptyCap.kind !== "captured") return;
    expect(sanitizePromptSnippet("a".repeat(140)).endsWith("…")).toBe(true);

    // Invalid OID readBlob fails
    await expect(svc.readBlob(emptyCap.handle.workspaceHash, "not-a-sha")).rejects.toThrow(/Invalid checkpoint/);
    await expect(svc.readBlob(emptyCap.handle.workspaceHash, "a".repeat(40))).rejects.toThrow(/git cat-file failed/);

    // Non-existent cwd returns unavailable failure; listCheckpoints on non-Git returns []
    expect(
      await svc.captureBeforeTurn({
        sessionId: sid("s-1"),
        turnId: "t-missing-dir",
        cwd: path.join(nonGit, "nope"),
        promptText: "missing",
      }),
    ).toMatchObject({ kind: "failed", warning: expect.stringMatching(/unavailable/i) });
    expect(await svc.listCheckpoints(nonGit)).toEqual([]);

    // Double unpin and waiting on checkout restore lock
    const releaseDouble = svc.pinCheckpoint(emptyCap.handle.workspaceHash, emptyCap.handle.checkpointId);
    releaseDouble();
    releaseDouble();
    let releaseRestoreLock!: () => void;
    let enteredLock!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      enteredLock = resolve;
    });
    const lockP = svc.withCheckoutRestoreLock(emptyCap.handle.workspaceRoot, async () => {
      enteredLock();
      await new Promise<void>((resolve) => {
        releaseRestoreLock = resolve;
      });
    });
    await lockEntered;
    let waiterDone = false;
    const waitP = svc.waitForRestoreOnCheckout(emptyRepo).then(() => {
      waiterDone = true;
    });
    await Promise.resolve();
    expect(waiterDone).toBe(false);
    releaseRestoreLock();
    await Promise.all([lockP, waitP]);
    expect(waiterDone).toBe(true);

    // previewRestore error guards: disabled, not-a-repo, not-found
    enabled = false;
    expect(
      await previewRestore({
        service: svc,
        checkpointId: emptyCap.handle.checkpointId,
        cwd: emptyRepo,
        ownerSessionId: sid("s-1"),
        sessions: [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "disabled" });
    enabled = true;

    expect(
      await previewRestore({
        service: svc,
        checkpointId: emptyCap.handle.checkpointId,
        cwd: nonGit,
        ownerSessionId: sid("s-1"),
        sessions: [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "not-a-repo" });

    expect(
      await previewRestore({
        service: svc,
        checkpointId: "missing-id",
        cwd: emptyRepo,
        ownerSessionId: sid("s-1"),
        sessions: [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "not-found" });

    // Capture with real files, test maxTotalBytes and maxFiles limits
    writeFile(emptyRepo, "a.txt", "a".repeat(300));
    writeFile(emptyRepo, "b.txt", "b".repeat(300));
    writeFile(emptyRepo, "c.txt", "c".repeat(300));
    expect(
      await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-big", cwd: emptyRepo, promptText: "big" }),
    ).toMatchObject({ kind: "failed", warning: expect.stringMatching(/limit/i) });

    writeFile(emptyRepo, "a.txt", "a\n");
    writeFile(emptyRepo, "b.txt", "b\n");
    writeFile(emptyRepo, "c.txt", "c\n");
    writeFile(emptyRepo, "d.txt", "d\n");
    writeFile(emptyRepo, "e.txt", "e\n");
    expect(
      await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-many", cwd: emptyRepo, promptText: "many" }),
    ).toMatchObject({ kind: "failed", warning: expect.stringMatching(/file checkpoint limit/i) });

    fs.unlinkSync(path.join(emptyRepo, "d.txt"));
    fs.unlinkSync(path.join(emptyRepo, "e.txt"));
    writeFile(emptyRepo, "sub/del.txt", "sub-del\n");
    fs.unlinkSync(path.join(emptyRepo, "c.txt"));
    commitAll(emptyRepo, env);

    const cap = await svc.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-real",
      cwd: emptyRepo,
      promptText: "edit real",
    });
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;

    // Modify a.txt (diffPathsTruncated), delete sub/del.txt, create new.txt, and make b.txt too-large
    writeFile(emptyRepo, "a.txt", "a-edited\n");
    writeFile(emptyRepo, "b.txt", "x".repeat(600));
    writeFile(emptyRepo, "new.txt", "created\n");
    fs.unlinkSync(path.join(emptyRepo, "sub/del.txt"));

    await svc.recordPostTurnEvidence({
      handle: cap.handle,
      cwd: emptyRepo,
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffPathsTruncated: true,
          diffs: [{ path: "truncated.txt", pathTruncated: true, oldText: "", newText: "" }],
          diffPaths: ["sub/del.txt"],
        },
        {
          toolCallId: "tc-new",
          name: "edit_file",
          title: "Create",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [{ path: "new.txt", oldText: null, newText: "created\n" }],
        },
      ],
    });

    const prev = await previewRestore({
      service: svc,
      checkpointId: cap.handle.checkpointId,
      cwd: emptyRepo,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env,
    });
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;

    expect(prev.preview.files.find((f) => f.path === "a.txt")).toMatchObject({
      confidence: "ambiguous",
      preselected: false,
      reason: "Tool diff paths were truncated",
    });
    expect(prev.preview.files.find((f) => f.path === "b.txt")).toMatchObject({
      confidence: "unsafe",
      selectable: false,
    });

    // applyRestore error guards: nothing-selected, checkout-mismatch
    expect(
      await applyRestore({
        service: svc,
        preview: prev.preview,
        selectedPaths: [],
        cwd: emptyRepo,
        expectedOwnerSessionId: sid("s-1"),
        currentOwnerSessionId: () => sid("s-1"),
        sessions: () => [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "nothing-selected" });

    expect(
      await applyRestore({
        service: svc,
        preview: prev.preview,
        selectedPaths: ["new.txt"],
        cwd: otherRepo,
        expectedOwnerSessionId: sid("s-1"),
        currentOwnerSessionId: () => sid("s-1"),
        sessions: () => [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "checkout-mismatch" });

    // Delete new.txt after preview -> delete fails because file disappeared
    fs.unlinkSync(path.join(emptyRepo, "new.txt"));
    const delFail = await applyRestore({
      service: svc,
      preview: prev.preview,
      selectedPaths: ["new.txt"],
      cwd: emptyRepo,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env,
    });
    expect(delFail).toMatchObject({
      ok: false,
      reason: "partial-failure",
      failed: [{ path: "new.txt", reason: expect.stringMatching(missingTargetError) }],
    });

    // Corrupt shadow snapshot ref -> applyRestore rejects with snapshot-missing
    const repoGitDir = path.join(stateDir, "checkpoints", cap.handle.workspaceHash, "repo.git");
    execFileSync("git", ["update-ref", "-d", prev.preview.record.refName], {
      cwd: repoGitDir,
      env: scrubGitEnv(env),
    });
    expect(
      await applyRestore({
        service: svc,
        preview: prev.preview,
        selectedPaths: ["a.txt"],
        cwd: emptyRepo,
        expectedOwnerSessionId: sid("s-1"),
        currentOwnerSessionId: () => sid("s-1"),
        sessions: () => [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "snapshot-missing" });
    expect(
      await previewRestore({
        service: svc,
        checkpointId: cap.handle.checkpointId,
        cwd: emptyRepo,
        ownerSessionId: sid("s-1"),
        sessions: [],
        env,
      }),
    ).toMatchObject({ ok: false, reason: "snapshot-missing" });
    prev.preview.dispose();

    // Additional edge cases: recreate race (file appeared), hardlink rejection, nested repo ancestor, symlink ancestor, malformed metadata, win32 path normalization
    const repo2 = makeTempDir("sgy-cp-edge2-");
    const env2 = gitEnvFor(repo2);
    initRepo(repo2, env2);
    writeFile(repo2, "dir/gone.txt", "before-gone\n");
    writeFile(repo2, "hard.txt", "before-hard\n");
    writeFile(repo2, "nest/a.txt", "before-nest\n");
    writeFile(repo2, "linkdir/a.txt", "before-linkdir\n");
    commitAll(repo2, env2);

    const svc2 = createCheckpointService({ isEnabled: () => true, stateDir, env: env2 });
    const cap2 = await svc2.captureBeforeTurn({
      sessionId: sid("s-1"),
      turnId: "t-edge2",
      cwd: repo2,
      promptText: "edge2",
    });
    expect(cap2.kind).toBe("captured");
    if (cap2.kind !== "captured") return;

    fs.unlinkSync(path.join(repo2, "dir/gone.txt"));
    writeFile(repo2, "hard.txt", "after-hard\n");
    writeFile(repo2, "nest/a.txt", "after-nest\n");
    writeFile(repo2, "linkdir/a.txt", "after-linkdir\n");
    await svc2.recordPostTurnEvidence({
      handle: cap2.handle,
      cwd: repo2,
      toolCalls: [
        {
          toolCallId: "tc-local",
          name: "shell",
          title: "Local",
          kind: "execute",
          status: "completed",
          locations: [],
          local: true,
        },
        {
          toolCallId: "tc-edge2",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffPaths: ["dir/gone.txt", "hard.txt", "nest/a.txt", "linkdir/a.txt", "../outside-ignored.txt"],
        },
      ],
    });

    const p2 = await previewRestore({
      service: svc2,
      checkpointId: cap2.handle.checkpointId,
      cwd: repo2,
      ownerSessionId: sid("s-1"),
      sessions: [],
      env: env2,
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;

    // Introduce races AFTER preview:
    // 1. dir/gone.txt reappears
    writeFile(repo2, "dir/gone.txt", "raced-in\n");
    // 2. nest/ becomes a nested repo
    fs.mkdirSync(path.join(repo2, "nest/.git"), { recursive: true });

    const r2 = await applyRestore({
      service: svc2,
      preview: p2.preview,
      selectedPaths: ["dir/gone.txt", "dir/gone.txt", "nest/a.txt"],
      cwd: repo2,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env: env2,
    });
    expect(r2.ok).toBe(false);
    expect(r2.failed.map((f) => f.path)).toContain("dir/gone.txt");
    expect(r2.failed.map((f) => f.path)).toContain("nest/a.txt");

    const applyOptions = {
      preview: p2.preview,
      selectedPaths: ["hard.txt"],
      cwd: repo2,
      expectedOwnerSessionId: sid("s-1"),
      currentOwnerSessionId: () => sid("s-1"),
      sessions: () => [],
      env: env2,
    };
    expect(
      await applyRestore({
        ...applyOptions,
        service: svc2,
        expectedOwnerSessionId: sid("s-2"),
        currentOwnerSessionId: () => sid("s-2"),
      }),
    ).toMatchObject({ reason: "owner-changed" });
    for (const change of ["owner", "opt-in", "content"]) {
      let current = sid("s-1");
      let enabled = true;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const service = {
        ...svc2,
        isEnabled: () => enabled,
        readBlob: async (hash: string, oid: string) => {
          started.resolve();
          await release.promise;
          return svc2.readBlob(hash, oid);
        },
      };
      const pending = applyRestore({ ...applyOptions, service, currentOwnerSessionId: () => current });
      await started.promise;
      if (change === "owner") current = sid("s-2");
      if (change === "opt-in") enabled = false;
      if (change === "content") writeFile(repo2, "hard.txt", "newer");
      release.resolve();
      expect(await pending).toMatchObject({ ok: false, reason: "partial-failure", restored: [] });
      expect(fs.readFileSync(path.join(repo2, "hard.txt"), "utf8")).toBe(
        change === "content" ? "newer" : "after-hard\n",
      );
    }
    p2.preview.dispose();

    // Parser rejection on malformed JSON, tracked symlink exclusion, and win32 path normalization
    expect(parseCheckpointSummary(null)).toBeNull();
    expect(parseCheckpointSummary({ id: "x" })).toBeNull();
    expect(parseCheckpointRecord({ id: "x" })).toBeNull();
    expect(
      parseCheckpointRecord({
        id: "cp-1",
        workspaceRoot: repo2,
        workspaceHash: cap2.handle.workspaceHash,
        sessionId: "s-1",
        turnId: "t-1",
        createdAt: 1,
        lastAccessedAt: 1,
        promptSnippet: "hi",
        treeOid: "a".repeat(40),
        refName: "refs/sgy/checkpoints/cp-1",
        fileCount: 1,
        totalBytes: 1,
        files: { "a.txt": { path: "wrong.txt" } },
      }),
    ).toBeNull();
    expect(
      parseCheckpointRecord({
        id: "cp-1",
        workspaceRoot: repo2,
        workspaceHash: cap2.handle.workspaceHash,
        sessionId: "s-1",
        turnId: "t-1",
        createdAt: 1,
        lastAccessedAt: 1,
        promptSnippet: "hi",
        treeOid: "a".repeat(40),
        refName: "refs/sgy/checkpoints/cp-1",
        fileCount: 0,
        totalBytes: 0,
        files: {},
        postTurn: { recordedAt: 2, files: { "../bad": { existed: true }, "ok.txt": "bad" } },
      }),
    ).toBeNull();
    expect(isSafeRelativeCheckpointPath("/abs/path")).toBe(false);
    expect(isSafeRelativeCheckpointPath("C:/abs")).toBe(false);
    expect(withPlatform("win32", () => hashWorkspaceRoot("C:\\Repo\\A"))).toBe(
      withPlatform("win32", () => hashWorkspaceRoot("c:\\repo\\a")),
    );
    await svc2.waitForRestoreOnCheckout(repo2);
    expect(await svc2.loadCheckpoint(cap2.handle.workspaceHash, "missing")).toBeNull();
  });

  it.runIf(process.platform === "linux")(
    "enforces POSIX permissions (0700/0600), executable bits, symlink exclusions, symlink swaps, and hardlink rejections",
    async () => {
      const repo = makeTempDir("sgy-cp-posix-repo-");
      const stateDir = makeTempDir("sgy-cp-posix-state-");
      const outsideDir = makeTempDir("sgy-cp-posix-outside-");
      const env = gitEnvFor(repo);
      initRepo(repo, env);

      writeFile(outsideDir, "victim.txt", "DO NOT TOUCH\n");
      writeFile(repo, "exec.sh", "#!/bin/sh\necho v1\n");
      fs.chmodSync(path.join(repo, "exec.sh"), 0o755);
      writeFile(repo, "swapped.txt", "before-swap\n");
      writeFile(repo, "hard.txt", "before-hard\n");
      writeFile(repo, "linkdir/a.txt", "before-linkdir\n");
      writeFile(repo, "sub/del.txt", "before-sub\n");
      fs.symlinkSync("exec.sh", path.join(repo, "tracked-link.txt"));
      commitAll(repo, env);

      fs.symlinkSync(path.join(outsideDir, "victim.txt"), path.join(repo, "untracked-link.txt"));
      fs.symlinkSync(outsideDir, path.join(repo, "untracked-link-dir"));

      const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
      const cap = await svc.captureBeforeTurn({
        sessionId: sid("s-1"),
        turnId: "t-posix",
        cwd: repo,
        promptText: "posix checks",
      });
      expect(cap.kind).toBe("captured");
      if (cap.kind !== "captured") return;

      const cpDir = path.join(stateDir, "checkpoints", cap.handle.workspaceHash);
      expect(fs.statSync(path.join(stateDir, "checkpoints")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(cpDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(cpDir, "index.json")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(cpDir, "meta", `${cap.handle.checkpointId}.json`)).mode & 0o777).toBe(0o600);

      const rec = await svc.loadCheckpoint(cap.handle.workspaceHash, cap.handle.checkpointId);
      expect(rec?.files["exec.sh"]?.mode).toBe("100755");
      expect(rec?.files["tracked-link.txt"]).toBeUndefined();
      expect(rec?.files["untracked-link.txt"]).toBeUndefined();
      expect(rec?.files["untracked-link-dir/victim.txt"]).toBeUndefined();

      writeFile(repo, "exec.sh", "#!/bin/sh\necho v2\n");
      writeFile(repo, "swapped.txt", "after-swap\n");
      writeFile(repo, "hard.txt", "after-hard\n");
      writeFile(repo, "linkdir/a.txt", "after-linkdir\n");
      fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
      fs.symlinkSync(outsideDir, path.join(repo, "sub"));

      await svc.recordPostTurnEvidence({
        handle: cap.handle,
        cwd: repo,
        toolCalls: [
          {
            toolCallId: "tc-posix",
            name: "edit_file",
            title: "Edit",
            kind: "edit",
            status: "completed",
            locations: [],
            diffPaths: ["exec.sh", "swapped.txt", "hard.txt", "linkdir/a.txt", "sub/del.txt"],
          },
        ],
      });

      const prev = await previewRestore({
        service: svc,
        checkpointId: cap.handle.checkpointId,
        cwd: repo,
        ownerSessionId: sid("s-1"),
        sessions: [],
        env,
      });
      expect(prev.ok).toBe(true);
      if (!prev.ok) return;

      expect(prev.preview.files.find((f) => f.path === "sub/del.txt")).toMatchObject({
        confidence: "unsafe",
        selectable: false,
      });

      // Swap targets after preview: symlink target, hardlink, and symlinked ancestor dir
      fs.unlinkSync(path.join(repo, "swapped.txt"));
      fs.symlinkSync(path.join(outsideDir, "victim.txt"), path.join(repo, "swapped.txt"));
      fs.linkSync(path.join(repo, "hard.txt"), path.join(repo, "hard-alias.txt"));
      fs.rmSync(path.join(repo, "linkdir"), { recursive: true, force: true });
      fs.symlinkSync(outsideDir, path.join(repo, "linkdir"));

      const applied = await applyRestore({
        service: svc,
        preview: prev.preview,
        selectedPaths: ["exec.sh", "swapped.txt", "hard.txt", "linkdir/a.txt"],
        cwd: repo,
        expectedOwnerSessionId: sid("s-1"),
        currentOwnerSessionId: () => sid("s-1"),
        sessions: () => [],
        env,
      });
      prev.preview.dispose();

      expect(applied.ok).toBe(false);
      expect(applied.restored).toEqual(["exec.sh"]);
      expect(applied.failed.map((f) => f.path)).toEqual(["swapped.txt", "hard.txt", "linkdir/a.txt"]);
      expect(fs.readFileSync(path.join(repo, "exec.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
      expect(fs.statSync(path.join(repo, "exec.sh")).mode & 0o111).not.toBe(0);
      expect(fs.readFileSync(path.join(outsideDir, "victim.txt"), "utf8")).toBe("DO NOT TOUCH\n");
    },
  );
});
