import fs from "node:fs";
import path from "node:path";
import { gitEnvForFolder } from "../acp/workspace.js";
import { runGit, type GitResult } from "./git-command.js";

export type DiffSide = "staged" | "unstaged" | "untracked";

export interface ChangedFile {
  path: string;
  origPath?: string;
  side: DiffSide;
  kind: string;
  added: number | null;
  removed: number | null;
  conflict?: string;
  filtered?: boolean;
  notUtf8?: boolean;
}

export type WorkingTreeStatus =
  | {
      kind: "repo";
      root: string;
      baseId?: string;
      branch: string | null;
      files: ChangedFile[];
      omitted: number;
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

const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_BYTES = 8 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 5_000;
const DIFF_MAX_BYTES = 4 * 1024 * 1024;
const UNTRACKED_MAX_BYTES = 1024 * 1024;
const MAX_LISTED_FILES = 5_000;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/**
 * Use plumbing `diff-index`/`diff-files`: unlike `git diff`, they never refresh/rewrite the index
 * (`--no-optional-locks` doesn't stop that in git 2.25).
 */
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];
const PATCH_ARGS = [...DIFF_ARGS, "-p", "--src-prefix=a/", "--dst-prefix=b/"];
const GIT_PATH_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];

type GitFailure = Extract<GitResult, { ok: false }> & { message: string };
type GitRun = { ok: true; stdout: Buffer } | GitFailure;

export interface Repository {
  root: string;
  filters: readonly string[];
  git(args: readonly string[], maxBytes: number, input?: string, indexFile?: string): Promise<GitRun>;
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

function anchoredEnv(env: NodeJS.ProcessEnv, folder: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, LC_ALL: "C" };
  for (const name of GIT_PATH_VARIABLES) {
    const value = out[name];
    if (value && !path.isAbsolute(value)) out[name] = path.resolve(folder, value);
  }
  return out;
}

/** `--no-ext-diff` and `--no-textconv` don't stop `filter.<name>.clean` programs, so disable every configured driver. */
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
    args.push(
      "-c",
      `filter.${name}.smudge=`,
      "-c",
      `filter.${name}.clean=`,
      "-c",
      `filter.${name}.process=`,
      "-c",
      `filter.${name}.required=false`,
    );
  }
  return { names: [...names], args };
}

export async function openRepository(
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
    indexFile?: string,
  ): Promise<GitRun> => {
    const result = await runGit([...prefix, ...args], {
      cwd,
      env: indexFile ? { ...env, GIT_INDEX_FILE: indexFile } : env,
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
    git: (args, maxBytes, input, indexFile) => run(root, args, maxBytes, input, overrides.args, indexFile),
  };
}

async function stagedBase(repo: Repository): Promise<string | GitFailure> {
  const head = await repo.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1024);
  if (head.ok) return "HEAD";
  return head.exitCode === 1 ? EMPTY_TREE : head;
}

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
    if (file.text === "") {
      file = fields[i + 2] ?? { text: "", exact: false };
      i += 2;
    }
    if (!file.exact) continue;
    counts.set(file.text, {
      added: match[1] === "-" ? null : Number(match[1]),
      removed: match[2] === "-" ? null : Number(match[2]),
    });
  }
  return counts;
}

const named = (valid: boolean): Pick<ChangedFile, "notUtf8"> => (valid ? {} : { notUtf8: true });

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

async function filteredPaths(repo: Repository, paths: readonly string[]): Promise<Set<string>> {
  const filtered = new Set<string>();
  if (paths.length === 0 || repo.filters.length === 0) return filtered;
  const result = await repo.git(
    ["check-attr", "-z", "--stdin", "filter"],
    STATUS_MAX_BYTES,
    paths.map((p) => `${p}\0`).join(""),
  );
  if (!result.ok) return new Set(paths);
  const fields = result.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (repo.filters.includes(fields[i + 2]!)) filtered.add(fields[i]!);
  }
  return filtered;
}

export async function readWorkingTreeStatus(
  folder: string,
  budgetMs = STATUS_TIMEOUT_MS,
  side?: DiffSide,
): Promise<WorkingTreeStatus> {
  try {
    const repo = await openRepository(folder, budgetMs);
    if ("kind" in repo) return repo;
    if (side === "staged") {
      const base = await stagedBase(repo);
      if (typeof base !== "string") return { kind: "error", message: base.message };
      return await compareIndex(repo, base, null);
    }
    const status = await repo.git(
      ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"],
      STATUS_MAX_BYTES,
    );
    if (!status.ok) return { kind: "error", message: status.message };
    const { branch, files: all } = parseStatus(status.stdout);
    const files = side ? all.filter((file) => file.side === side) : all;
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
const FILE_NOTE =
  /^(Binary files|old mode|new mode|new file mode|deleted file mode|Subproject commit|similarity index|rename from|rename to)/;

export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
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
  const ownFolder = path.join(await fs.promises.realpath(root), path.dirname(file));
  const throughOwnFolders = async () => (await fs.promises.realpath(path.dirname(full))) === ownFolder;
  const outside: FileDiff = { kind: "notice", message: "Not shown: a folder in its path is now a link" };
  if (!(await throughOwnFolders())) return outside;
  const stat = await fs.promises.lstat(full);
  if (stat.isSymbolicLink()) {
    const target = await fs.promises.readlink(full);
    return { kind: "patch", hunks: [{ header: "", lines: [{ kind: "meta", text: `Symbolic link to ${target}` }] }] };
  }
  if (!stat.isFile()) return { kind: "notice", message: "Not a regular file" };
  const handle = await fs.promises.open(full, UNTRACKED_OPEN_FLAGS);
  try {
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

async function compareIndex(repo: Repository, baseId: string, ref: string | null): Promise<WorkingTreeStatus> {
  const compare = (format: string) =>
    repo.git(
      ["diff-index", ...(ref === null ? ["--cached"] : []), format, "-z", ...DIFF_ARGS, baseId, "--"],
      STATUS_MAX_BYTES,
    );
  const [names, stats] = await Promise.all([compare("--name-status"), compare("--numstat")]);
  if (!names.ok) return { kind: "error", message: names.message };
  if (!stats.ok) return { kind: "error", message: stats.message };
  const counts = parseNumstat(stats.stdout);
  const fields = splitFields(names.stdout);
  const files: ChangedFile[] = [];
  for (let i = 0; i < fields.length; ) {
    const kind = fields[i++]!.text[0]!;
    const orig = kind === "R" || kind === "C" ? fields[i++] : undefined;
    const file = fields[i++]!;
    const exact = file.exact && (orig?.exact ?? true);
    const count = counts.get(file.text);
    if (exact && !count) continue;
    files.push({
      path: file.text,
      kind,
      side: ref === null ? "staged" : "unstaged",
      added: null,
      removed: null,
      ...count,
      ...named(exact),
      ...(orig ? { origPath: orig.text } : {}),
      ...(kind === "U" ? { conflict: "U" } : {}),
    });
  }
  const filtered =
    ref === null
      ? new Set<string>()
      : await filteredPaths(
          repo,
          files.map((f) => f.path),
        );
  for (const f of files) if (filtered.has(f.path)) f.filtered = true;
  return {
    kind: "repo",
    root: repo.root,
    branch: ref,
    ...(ref === null ? {} : { baseId }),
    files: files.slice(0, MAX_LISTED_FILES),
    omitted: Math.max(0, files.length - MAX_LISTED_FILES),
  };
}

export async function readRefDiffStatus(
  folder: string,
  ref: string,
  budgetMs = STATUS_TIMEOUT_MS,
): Promise<WorkingTreeStatus> {
  try {
    const repo = await openRepository(folder, budgetMs);
    if ("kind" in repo) return repo;
    const resolved = await repo.git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], 1024);
    if (!resolved.ok) return { kind: "error", message: resolved.message };
    const baseId = resolved.stdout.toString().trim();
    return await compareIndex(repo, baseId, ref);
  } catch (error) {
    return { kind: "error", message: String(error) };
  }
}

export function readRefFileDiff(folder: string, file: ChangedFile, baseId: string): Promise<FileDiff> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseId))
    return Promise.resolve({ kind: "notice", message: "Invalid commit" });
  return readFileDiff(folder, file, DIFF_TIMEOUT_MS, baseId);
}

export async function readFileDiff(
  folder: string,
  file: ChangedFile,
  budgetMs = DIFF_TIMEOUT_MS,
  baseId?: string,
): Promise<FileDiff> {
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
    const command = baseId
      ? ["diff-index", ...PATCH_ARGS, baseId]
      : base !== null
        ? ["diff-index", "--cached", ...PATCH_ARGS, base]
        : ["diff-files", ...PATCH_ARGS];
    const result = await repo.git(["--literal-pathspecs", ...command, "--", ...paths], DIFF_MAX_BYTES);
    if (!result.ok) return { kind: "notice", message: result.message };
    const hunks = parsePatch(result.stdout.toString("utf8"));
    return hunks.length > 0 ? { kind: "patch", hunks } : { kind: "notice", message: "No changes left in this file" };
  } catch (error) {
    return { kind: "notice", message: error instanceof Error ? error.message : String(error) };
  }
}
