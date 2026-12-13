import fs from "node:fs";
import path from "node:path";
import { gitEnvForFolder } from "../acp/workspace.js";
import { runGit, type GitResult } from "./git-command.js";

/** Which comparison a change belongs to: index vs HEAD, work tree vs index, or not tracked. */
export type DiffSide = "staged" | "unstaged" | "untracked";

export interface ChangedFile {
  /** Repository-relative path, exactly as Git reported it (for lookups; escape it to display). */
  path: string;
  /** The source path of a rename or copy. */
  origPath?: string;
  side: DiffSide;
  /** `M`, `A`, `D`, `R`, `C`, `T` (type change), `U` (unmerged) or `?` (untracked). */
  kind: string;
  added: number | null;
  removed: number | null;
  /** A conflict: `XY` of the unmerged entry, e.g. `UU` or `AA`. */
  conflict?: string;
  /** The work tree side of this path goes through a configured Git filter, so it isn't read. */
  filtered?: boolean;
  /**
   * Its name (or its rename source) isn't valid UTF-8: `path` shows the bad bytes as U+FFFD,
   * so Git can't be asked about it by name.
   */
  notUtf8?: boolean;
}

export type WorkingTreeStatus =
  | {
      kind: "repo";
      root: string;
      branch: string | null;
      files: ChangedFile[];
      /** Changed files past the list cap, not listed. */
      omitted: number;
      /** Why the line counts are missing, when Git couldn't give them. */
      countsError?: string;
    }
  | { kind: "not-a-repo"; folder: string }
  | { kind: "error"; message: string };

export interface DiffLine {
  kind: "context" | "add" | "del" | "meta";
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export type FileDiff = { kind: "patch"; hunks: DiffHunk[] } | { kind: "notice"; message: string };

/** Each read (the list, or one file's diff) gets this long for all of its Git commands together. */
const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_BYTES = 8 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 5_000;
const DIFF_MAX_BYTES = 4 * 1024 * 1024;
const UNTRACKED_MAX_BYTES = 1024 * 1024;
const MAX_LISTED_FILES = 5_000;
/** Git's empty tree: the base of a staged diff on an unborn branch. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/**
 * Diffs use the plumbing commands `diff-index` and `diff-files`: unlike `git diff`, they never
 * refresh and rewrite the index (`--no-optional-locks` doesn't stop that in git 2.25), and they
 * read no porcelain diff config. No user-configured program, color or prefix either.
 */
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];
const PATCH_ARGS = [...DIFF_ARGS, "-p", "--src-prefix=a/", "--dst-prefix=b/"];
const GIT_PATH_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];

/** A failed run, with why in words. */
type GitFailure = Extract<GitResult, { ok: false }> & { message: string };
type GitRun = { ok: true; stdout: Buffer } | GitFailure;

interface Repository {
  root: string;
  /** Configured filter drivers, all switched off for these reads. */
  filters: readonly string[];
  /** git from the root, with every filter switched off, in what is left of this read's time. */
  git(args: readonly string[], maxBytes: number, input?: string): Promise<GitRun>;
}

function describeFailure(result: Extract<GitResult, { ok: false }>, what: string, budgetMs: number): string {
  switch (result.reason) {
    case "missing-git":
      return "git was not found";
    case "timeout":
      return `${what} timed out after ${budgetMs / 1000} s`;
    case "too-large":
      return `${what} printed too much to show`;
    default:
      return `${what} failed: ${result.stderr.trim().split("\n")[0] ?? ""}`.trim();
  }
}

/**
 * Inherited Git location variables may be relative to the session folder; the reads run from
 * the repository root, so anchor them first.
 */
function anchoredEnv(env: NodeJS.ProcessEnv, folder: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, LC_ALL: "C" };
  for (const name of GIT_PATH_VARIABLES) {
    const value = out[name];
    if (value && !path.isAbsolute(value)) out[name] = path.resolve(folder, value);
  }
  return out;
}

/**
 * `--no-ext-diff` and `--no-textconv` don't stop a `filter.<name>.clean` program, which Git runs
 * when it compares a work tree file. Every configured driver is switched off for these reads;
 * the work tree side of a path that uses one is then not shown (`filtered`).
 */
function filterOverrides(configOutput: string): { names: string[]; args: string[] } | null {
  const names = new Set<string>();
  for (const entry of configOutput.split("\0")) {
    const key = entry.split("\n", 1)[0]!;
    const match = /^filter\.(.+)\.[^.]+$/s.exec(key);
    if (match) names.add(match[1]!);
  }
  const args: string[] = [];
  for (const name of names) {
    // `-c` splits at the first `=`, so such a name can't be overridden.
    if (name.includes("=")) return null;
    args.push("-c", `filter.${name}.clean=`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`);
  }
  return { names: [...names], args };
}

async function openRepository(
  folder: string,
  budgetMs: number,
): Promise<Repository | Exclude<WorkingTreeStatus, { kind: "repo" }>> {
  const end = performance.now() + budgetMs;
  const timeLeft = () => Math.max(0, Math.floor(end - performance.now()));
  const { env: gitEnv } = await gitEnvForFolder(folder, process.env, timeLeft());
  const env = anchoredEnv(gitEnv, folder);
  const run = async (
    cwd: string,
    args: readonly string[],
    maxBytes: number,
    input?: string,
    prefix: readonly string[] = [],
  ): Promise<GitRun> => {
    const result = await runGit([...prefix, ...args], {
      cwd,
      env,
      timeoutMs: timeLeft(),
      maxBytes,
      ...(input !== undefined ? { input } : {}),
    });
    if (result.ok) return result;
    return { ...result, message: describeFailure(result, `git ${args.find((arg) => !arg.startsWith("-"))}`, budgetMs) };
  };
  const top = await run(folder, ["rev-parse", "--show-toplevel"], 64 * 1024);
  if (!top.ok) {
    if (top.reason === "failed" && /not a git repository/i.test(top.stderr)) return { kind: "not-a-repo", folder };
    return { kind: "error", message: top.message };
  }
  const root = top.stdout.toString("utf8").replace(/\r?\n$/, "");
  if (!root) return { kind: "not-a-repo", folder };
  const config = await run(root, ["config", "-z", "--get-regexp", "^filter\\."], 1024 * 1024);
  // Exit 1 means no filter is configured. Any other failure leaves the filters unknown, and a
  // comparison could then run one.
  if (!config.ok && config.exitCode !== 1) {
    return { kind: "error", message: `${config.message}, so /diff can't switch Git filters off` };
  }
  const overrides = filterOverrides(config.ok ? config.stdout.toString("utf8") : "");
  if (!overrides)
    return {
      kind: "error",
      message: "a configured Git filter can't be switched off, so /diff won't read the work tree",
    };
  return {
    root,
    filters: overrides.names,
    git: (args, maxBytes, input) => run(root, args, maxBytes, input, overrides.args),
  };
}

/** What staged changes compare against: `HEAD`, or the empty tree on an unborn branch. */
async function stagedBase(repo: Repository): Promise<string | GitFailure> {
  const head = await repo.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1024);
  if (head.ok) return "HEAD";
  // Exit 1: no commit yet.
  return head.exitCode === 1 ? EMPTY_TREE : head;
}

/**
 * A NUL-separated field of `-z` output, decoded. One whose bytes aren't valid UTF-8 is not
 * `exact`: its text has U+FFFD for them, like any other such name and a real U+FFFD.
 */
interface Field {
  text: string;
  exact: boolean;
}

function splitFields(output: Buffer): Field[] {
  const fields: Field[] = [];
  for (let start = 0; start < output.length; ) {
    const nul = output.indexOf(0, start);
    const end = nul === -1 ? output.length : nul;
    const bytes = output.subarray(start, end);
    const text = bytes.toString("utf8");
    fields.push({ text, exact: Buffer.from(text, "utf8").equals(bytes) });
    start = end + 1;
  }
  return fields;
}

function parseNumstat(output: Buffer): Map<string, { added: number | null; removed: number | null }> {
  const counts = new Map<string, { added: number | null; removed: number | null }>();
  const fields = splitFields(output);
  for (let i = 0; i < fields.length; i += 1) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(fields[i]!.text);
    if (!match) continue;
    let file: Field = { text: match[3]!, exact: fields[i]!.exact };
    // A rename prints an empty path, then the source and destination as their own fields.
    if (file.text === "") {
      file = fields[i + 2] ?? { text: "", exact: false };
      i += 2;
    }
    // Such a name would stand for every name that decodes the same way.
    if (!file.exact) continue;
    counts.set(file.text, {
      added: match[1] === "-" ? null : Number(match[1]),
      removed: match[2] === "-" ? null : Number(match[2]),
    });
  }
  return counts;
}

const named = (valid: boolean): Pick<ChangedFile, "notUtf8"> => (valid ? {} : { notUtf8: true });

/** Records of `git status --porcelain=v2 -z --branch`, without the counts. */
function parseStatus(output: Buffer): { branch: string | null; files: ChangedFile[] } {
  const fields = splitFields(output);
  const files: ChangedFile[] = [];
  let branch: string | null = null;
  for (let i = 0; i < fields.length; i += 1) {
    const { text: record, exact } = fields[i]!;
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length);
      branch = head === "(detached)" ? null : head;
    } else if (record.startsWith("1 ") || record.startsWith("2 ")) {
      const renamed = record.startsWith("2 ");
      const parts = record.split(" ");
      const xy = parts[1]!;
      // The path follows 8 fields, or 9 with a rename score.
      const file = parts.slice(renamed ? 9 : 8).join(" ");
      const orig = renamed ? fields[(i += 1)] : undefined;
      const name = named(exact && (orig?.exact ?? true));
      if (xy[0] !== ".") {
        files.push({
          path: file,
          side: "staged",
          kind: xy[0]!,
          added: null,
          removed: null,
          ...(orig ? { origPath: orig.text } : {}),
          ...name,
        });
      }
      if (xy[1] !== ".")
        files.push({ path: file, side: "unstaged", kind: xy[1]!, added: null, removed: null, ...name });
    } else if (record.startsWith("u ")) {
      const parts = record.split(" ");
      files.push({
        path: parts.slice(10).join(" "),
        side: "unstaged",
        kind: "U",
        added: null,
        removed: null,
        conflict: parts[1]!,
        ...named(exact),
      });
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), side: "untracked", kind: "?", added: null, removed: null, ...named(exact) });
    }
  }
  return { branch, files };
}

/** Paths whose `filter` attribute names one of the configured (now switched off) drivers. */
async function filteredPaths(repo: Repository, paths: readonly string[]): Promise<Set<string>> {
  const filtered = new Set<string>();
  if (paths.length === 0 || repo.filters.length === 0) return filtered;
  const result = await repo.git(
    ["check-attr", "-z", "--stdin", "filter"],
    STATUS_MAX_BYTES,
    paths.map((p) => `${p}\0`).join(""),
  );
  // Unknown: treat every path as filtered rather than read one through a filter.
  if (!result.ok) return new Set(paths);
  const fields = result.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (repo.filters.includes(fields[i + 2]!)) filtered.add(fields[i]!);
  }
  return filtered;
}

/**
 * The changes of the repository that contains `folder`: staged, unstaged and untracked, with
 * line counts. Read-only: no index refresh, no lock, no configured program. Never throws.
 */
export async function readWorkingTreeStatus(folder: string, budgetMs = STATUS_TIMEOUT_MS): Promise<WorkingTreeStatus> {
  try {
    const repo = await openRepository(folder, budgetMs);
    if ("kind" in repo) return repo;
    const status = await repo.git(
      ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"],
      STATUS_MAX_BYTES,
    );
    if (!status.ok) return { kind: "error", message: status.message };
    const { branch, files } = parseStatus(status.stdout);
    const base = await stagedBase(repo);
    const [staged, unstaged] = await Promise.all([
      typeof base === "string"
        ? repo.git(["diff-index", "--cached", "--numstat", "-z", ...DIFF_ARGS, base], STATUS_MAX_BYTES)
        : base,
      repo.git(["diff-files", "--numstat", "-z", ...DIFF_ARGS], STATUS_MAX_BYTES),
    ]);
    const stagedCounts = staged.ok ? parseNumstat(staged.stdout) : new Map();
    const unstagedCounts = unstaged.ok ? parseNumstat(unstaged.stdout) : new Map();
    const countsFailure = !staged.ok ? staged : !unstaged.ok ? unstaged : null;
    const filtered = await filteredPaths(
      repo,
      files.filter((f) => f.side === "unstaged" && !f.notUtf8).map((f) => f.path),
    );
    for (const file of files) {
      if (file.side === "untracked" || file.notUtf8) continue;
      if (file.side === "unstaged" && filtered.has(file.path)) {
        file.filtered = true;
        continue;
      }
      const counts = (file.side === "staged" ? stagedCounts : unstagedCounts).get(file.path);
      if (counts) Object.assign(file, counts);
    }
    return {
      kind: "repo",
      root: repo.root,
      branch,
      files: files.slice(0, MAX_LISTED_FILES),
      omitted: Math.max(0, files.length - MAX_LISTED_FILES),
      ...(countsFailure ? { countsError: countsFailure.message } : {}),
    };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
/** What Git says about a file outside any hunk: binary, mode, type, rename and submodule changes. */
const FILE_NOTE =
  /^(Binary files|old mode|new mode|new file mode|deleted file mode|Subproject commit|similarity index|rename from|rename to)/;

/**
 * Hunks of one file's unified diff; file header lines are dropped, except the notes above, kept
 * in a hunk with no header. A type change is two patches, a deletion and then an addition.
 */
export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  // The lines the current hunk's header still promises: whatever they start with, they are its own.
  let oldLeft = 0;
  let newLeft = 0;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (current && line.startsWith("\\")) {
      current.lines.push({ kind: "meta", text: line });
      continue;
    }
    if (current && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("+")) {
        current.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
        newLeft -= 1;
      } else if (line.startsWith("-")) {
        current.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
        oldLeft -= 1;
      } else {
        current.lines.push({ kind: "context", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    const header = HUNK_HEADER.exec(line);
    if (header) {
      current = { header: line, lines: [] };
      hunks.push(current);
      oldNo = Number(header[1]);
      oldLeft = Number(header[2] ?? 1);
      newNo = Number(header[3]);
      newLeft = Number(header[4] ?? 1);
      continue;
    }
    current = null;
    if (FILE_NOTE.test(line)) {
      let notes = hunks.at(-1);
      if (!notes || notes.header !== "") {
        notes = { header: "", lines: [] };
        hunks.push(notes);
      }
      notes.lines.push({ kind: "meta", text: line });
    }
  }
  return hunks;
}

/** Opened without following a last link, and without blocking on a FIFO put in its place. */
const UNTRACKED_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

async function readAtMost(handle: fs.promises.FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(buffer, length, limit - length, null);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

function tooLarge(size: number): FileDiff {
  return { kind: "notice", message: `Not shown: ${size} bytes, over the 1 MiB limit` };
}

async function readUntracked(root: string, file: string): Promise<FileDiff> {
  const full = path.join(root, file);
  // A folder on the way may have become a link since the list was read: read only through
  // the checkout's own folders.
  const ownFolder = path.join(await fs.promises.realpath(root), path.dirname(file));
  const throughOwnFolders = async () => (await fs.promises.realpath(path.dirname(full))) === ownFolder;
  const outside: FileDiff = { kind: "notice", message: "Not shown: a folder in its path is now a link" };
  if (!(await throughOwnFolders())) return outside;
  // Never follow a link: show where it points instead.
  const stat = await fs.promises.lstat(full);
  if (stat.isSymbolicLink()) {
    const target = await fs.promises.readlink(full);
    return { kind: "patch", hunks: [{ header: "", lines: [{ kind: "meta", text: `Symbolic link to ${target}` }] }] };
  }
  if (!stat.isFile()) return { kind: "notice", message: "Not a regular file" };
  const handle = await fs.promises.open(full, UNTRACKED_OPEN_FLAGS);
  try {
    // Read only the file checked above, still reached through the checkout's own folders.
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev)
      return { kind: "notice", message: "Not shown: the file was replaced while it was opened" };
    if (!(await throughOwnFolders())) return outside;
    if (opened.size > UNTRACKED_MAX_BYTES) return tooLarge(opened.size);
    const bytes = await readAtMost(handle, UNTRACKED_MAX_BYTES + 1);
    if (bytes.length > UNTRACKED_MAX_BYTES) return tooLarge(bytes.length);
    if (bytes.includes(0))
      return { kind: "patch", hunks: [{ header: "", lines: [{ kind: "meta", text: "Binary file" }] }] };
    const lines = bytes.toString("utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return {
      kind: "patch",
      hunks: [
        {
          header: `@@ -0,0 +1,${lines.length} @@`,
          lines: lines.map((text, i) => ({ kind: "add", text, newNo: i + 1 })),
        },
      ],
    };
  } finally {
    await handle.close();
  }
}

/** One file's diff, read only when it is opened. Never throws. */
export async function readFileDiff(folder: string, file: ChangedFile, budgetMs = DIFF_TIMEOUT_MS): Promise<FileDiff> {
  try {
    if (file.conflict) {
      return {
        kind: "notice",
        message: `Unmerged (${file.conflict}): resolve the conflict, then /diff shows its changes`,
      };
    }
    if (file.filtered) {
      return {
        kind: "notice",
        message: "Not shown: this file goes through a configured Git filter, which /diff doesn't run",
      };
    }
    if (file.notUtf8) {
      return {
        kind: "notice",
        message: "Not shown: this file name isn't valid UTF-8, so /diff can't ask Git for it by name",
      };
    }
    const repo = await openRepository(folder, budgetMs);
    if ("kind" in repo)
      return { kind: "notice", message: repo.kind === "error" ? repo.message : "Not a Git repository any more" };
    if (file.side === "untracked") return await readUntracked(repo.root, file.path);
    const paths = file.origPath !== undefined ? [file.path, file.origPath] : [file.path];
    const base = file.side === "staged" ? await stagedBase(repo) : null;
    if (base !== null && typeof base !== "string") return { kind: "notice", message: base.message };
    const command = base !== null ? ["diff-index", "--cached", ...PATCH_ARGS, base] : ["diff-files", ...PATCH_ARGS];
    const result = await repo.git(["--literal-pathspecs", ...command, "--", ...paths], DIFF_MAX_BYTES);
    if (!result.ok) return { kind: "notice", message: result.message };
    const hunks = parsePatch(result.stdout.toString("utf8"));
    return hunks.length > 0 ? { kind: "patch", hunks } : { kind: "notice", message: "No changes left in this file" };
  } catch (error) {
    return { kind: "notice", message: error instanceof Error ? error.message : String(error) };
  }
}
