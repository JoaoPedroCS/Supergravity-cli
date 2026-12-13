import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { gitEnvFor } from "./env.js";

/**
 * One table for the two Git lookups of a folder: the `@` mention listing (IN-023,
 * `listWorkspaceEntries`) and the project root (ACP-142, `resolveLaunchFolders`). Both owners
 * run every row, so the rule they share cannot drift: inherited Git variables apply only when
 * `GIT_DIR` is set and the work tree it selects contains the folder.
 */
export interface GitOverrideRow {
  row: string;
  /** Builds the repositories under `tmp` (a real path), stubs the env, returns the expectations. */
  setup(tmp: string): {
    sessionFolder: string;
    /** Every listed path, relative to the session folder (order not asserted). */
    listing: string[];
    projectRoot: string;
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    env: { ...gitEnvFor(cwd), GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
    stdio: "ignore",
  });
}

function write(root: string, rel: string, content = ""): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

/** A repo with `pkg/local.txt` and an ignored `pkg/debug.log`, and another with `pkg/foreign.txt`. */
function twoRepos(tmp: string): { repo: string; other: string } {
  const repo = path.join(tmp, "repo");
  const other = path.join(tmp, "other");
  for (const dir of [repo, other]) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
  }
  write(repo, ".gitignore", "*.log\n");
  write(repo, "pkg/local.txt");
  write(repo, "pkg/debug.log");
  write(other, "pkg/foreign.txt");
  git(other, "add", "pkg/foreign.txt");
  return { repo, other };
}

export const GIT_OVERRIDE_ROWS: GitOverrideRow[] = [
  {
    row: "GIT_DIR and GIT_WORK_TREE point at another repository",
    setup: (tmp) => {
      const { repo, other } = twoRepos(tmp);
      vi.stubEnv("GIT_DIR", path.join(other, ".git"));
      vi.stubEnv("GIT_WORK_TREE", other);
      const pkg = path.join(repo, "pkg");
      return { sessionFolder: pkg, listing: ["local.txt"], projectRoot: pkg };
    },
  },
  {
    row: "GIT_INDEX_FILE alone points at another repository's index",
    setup: (tmp) => {
      const { repo, other } = twoRepos(tmp);
      vi.stubEnv("GIT_INDEX_FILE", path.join(other, ".git", "index"));
      return { sessionFolder: path.join(repo, "pkg"), listing: ["local.txt"], projectRoot: repo };
    },
  },
  {
    row: "a separate git dir whose work tree contains the folder (dotfiles)",
    setup: (tmp) => {
      const home = path.join(tmp, "home");
      const bare = path.join(tmp, "dotfiles.git");
      const proj = path.join(home, "proj");
      fs.mkdirSync(home, { recursive: true });
      git(tmp, "init", "-q", "--bare", bare);
      write(proj, ".gitignore", "*.log\n");
      write(proj, "top.txt");
      write(proj, "nested/deep.txt");
      write(proj, "debug.log");
      write(proj, "scratch.txt");
      git(
        home,
        `--git-dir=${bare}`,
        `--work-tree=${home}`,
        "add",
        "proj/.gitignore",
        "proj/top.txt",
        "proj/nested/deep.txt",
      );
      vi.stubEnv("GIT_DIR", bare);
      vi.stubEnv("GIT_WORK_TREE", home);
      return {
        sessionFolder: proj,
        // Tracked files, the nested folder, and untracked files that are not ignored.
        listing: [".gitignore", "nested", "nested/deep.txt", "scratch.txt", "top.txt"],
        projectRoot: home,
      };
    },
  },
  {
    row: "GIT_DIR alone points at another repository",
    setup: (tmp) => {
      // Git takes the current folder as that repository's work tree and lists its index.
      const { repo, other } = twoRepos(tmp);
      vi.stubEnv("GIT_DIR", path.join(other, ".git"));
      return { sessionFolder: path.join(repo, "pkg"), listing: ["local.txt"], projectRoot: repo };
    },
  },
  {
    row: "GIT_DIR alone names a separate git dir whose core.worktree contains the folder",
    setup: (tmp) => {
      const tree = path.join(tmp, "tree");
      const sep = path.join(tmp, "sep.git");
      fs.mkdirSync(tree, { recursive: true });
      git(tmp, "init", "-q", "--bare", sep);
      git(tmp, `--git-dir=${sep}`, "config", "core.bare", "false");
      git(tmp, `--git-dir=${sep}`, "config", "core.worktree", tree);
      write(tree, ".gitignore", "*.log\n");
      write(tree, "sub/kept.txt");
      write(tree, "sub/debug.log");
      vi.stubEnv("GIT_DIR", sep);
      return { sessionFolder: path.join(tree, "sub"), listing: ["kept.txt"], projectRoot: tree };
    },
  },
  {
    row: "GIT_WORK_TREE without GIT_DIR cannot redirect a linked checkout",
    setup: (tmp) => {
      const { repo, other } = twoRepos(tmp);
      const gitDir = path.join(tmp, "store.git");
      fs.renameSync(path.join(repo, ".git"), gitDir);
      write(repo, ".git", `gitdir: ${gitDir}\n`);
      vi.stubEnv("GIT_WORK_TREE", other);
      return { sessionFolder: path.join(repo, "pkg"), listing: ["local.txt"], projectRoot: repo };
    },
  },
  {
    row: "no Git variables",
    setup: (tmp) => {
      const { repo } = twoRepos(tmp);
      return { sessionFolder: path.join(repo, "pkg"), listing: ["local.txt"], projectRoot: repo };
    },
  },
];

/** A real temp area whose Git never walks above it, with no inherited Git variables. */
export function gitOverrideArea(makeDir: () => string): string {
  const tmp = fs.realpathSync.native(makeDir());
  vi.stubEnv("GIT_CEILING_DIRECTORIES", gitEnvFor(path.join(tmp, "x")).GIT_CEILING_DIRECTORIES);
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
    vi.stubEnv(name, undefined);
  }
  return tmp;
}
