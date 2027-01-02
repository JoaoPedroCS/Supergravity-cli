import { createHash } from "node:crypto";
import { devNull } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import {
  openRepository,
  readWorkingTreeStatus,
  type ChangedFile,
  type WorkingTreeStatus,
  type Repository,
} from "./working-tree.js";

type Status = Extract<WorkingTreeStatus, { kind: "repo" }>;
const LIMIT = 4 * 1024 * 1024;

function reject(): never {
  throw new Error("Unsafe or stale change. Refresh with r.");
}

async function output(repo: Repository, args: string[]) {
  const result = await repo.git(["--literal-pathspecs", ...args], LIMIT);
  if (!result.ok) throw new Error(result.message);
  return result.stdout;
}

function validateText(bytes: Buffer) {
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("Binary or invalid UTF-8 file");
}

async function identity(root: string, name: string) {
  if (
    !name ||
    path.isAbsolute(name) ||
    name.split(/[\\/]/).some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  )
    reject();
  const full = path.join(root, name);
  if ((await fs.promises.realpath(path.dirname(full))) !== path.dirname(full)) reject();
  const stat = await fs.promises.lstat(full, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > LIMIT || stat.nlink !== 1n) reject();
  const handle = await fs.promises.open(
    full,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.ctimeNs !== stat.ctimeNs) reject();
    const data = Buffer.alloc(Number(stat.size) + 1);
    let total = 0;
    while (total < data.length) {
      const { bytesRead } = await handle.read(data, total, data.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== Number(stat.size)) reject();
    const bytes = data.subarray(0, total);
    validateText(bytes);
    const fingerprint = createHash("sha256").update(bytes).digest("hex");
    return {
      changed: stat.ctimeNs.toString(),
      version: [stat.dev, stat.ino, stat.mtimeNs, stat.size, stat.mode, fingerprint].join(":"),
    };
  } finally {
    await handle.close();
  }
}

export interface DiffAction {
  folder: string;
  root: string;
  file: ChangedFile;
  evidence: string;
}

async function indexVersion(file: string) {
  const stat = await fs.promises.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) reject();
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

async function inspect(folder: string, status: Status, file: ChangedFile) {
  if (
    status.baseId ||
    status.omitted ||
    status.countsError ||
    !status.files.includes(file) ||
    file.filtered ||
    file.notUtf8 ||
    file.conflict ||
    !["M", "A", "D", "R", "?"].includes(file.kind)
  )
    reject();
  const repo = await openRepository(folder, 5000);
  if (
    "kind" in repo ||
    repo.root !== status.root ||
    path.normalize(await fs.promises.realpath(repo.root)) !== path.normalize(status.root)
  )
    reject();
  const names = file.origPath ? [file.path, file.origPath] : [file.path];
  const attrs = await output(repo, ["check-attr", "-z", "filter", "working-tree-encoding", "--", ...names]);
  const values = attrs.toString().split("\0");
  if (
    values.length !== names.length * 6 + 1 ||
    values.some((v, i) => i % 3 === 2 && (repo.filters.includes(v) || (v !== "unspecified" && v !== "unset")))
  )
    reject();
  const head = await repo.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1024);
  if (!head.ok && head.exitCode !== 1) reject();
  const base = head.ok ? head.stdout.toString().trim() : null;
  const rawIndexPath = await output(repo, ["rev-parse", "--git-path", "index"]);
  if (!isUtf8(rawIndexPath)) reject();
  const indexPath = path.resolve(repo.root, rawIndexPath.toString().replace(/\r?\n$/, ""));
  const version = await indexVersion(indexPath);
  const parents = new Set(
    names.flatMap((name) => {
      const parts = name.split("/");
      return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
    }),
  );
  if (parents.size) {
    const entries = await output(repo, ["ls-files", "--stage", "-z", "--", ...parents]);
    for (const row of entries.toString().split("\0")) {
      if (parents.has(row.slice(row.indexOf("\t") + 1))) reject();
    }
    if (base) {
      const tree = await output(repo, ["ls-tree", "-z", base, "--", ...parents]);
      for (const row of tree.toString().split("\0")) {
        if (parents.has(row.slice(row.indexOf("\t") + 1)) && !row.startsWith("040000 tree ")) reject();
      }
    }
  }
  const entries = await output(repo, ["ls-files", "--stage", "-z", "--", ...names]);
  if (!isUtf8(entries)) reject();
  const index = entries.toString();
  const tree = base ? (await output(repo, ["ls-tree", "-z", base, "--", ...names])).toString() : "";
  for (const row of [...index.split("\0"), ...tree.split("\0")]) {
    if (!row) continue;
    const m = /^100(?:644|755) (?:blob )?([a-f0-9]+)(?: 0)?\t/.exec(row);
    if (!m || !names.includes(row.slice(m[0].length))) reject();
    validateText(await output(repo, ["cat-file", "blob", m[1]!]));
  }
  const ids = await Promise.all(names.map((n) => identity(repo.root, n)));
  if (file.kind === "R" && ids[1] !== null) reject();
  const evidence = JSON.stringify([base, indexPath, version, index, tree, ids, file]);
  return { repo, base, names, evidence, indexPath, version, ids, index };
}

export async function prepareDiffAction(folder: string, status: Status, file: ChangedFile): Promise<DiffAction> {
  const { evidence } = await inspect(folder, status, file);
  return { folder, root: status.root, file, evidence };
}

async function restoreFromIndex(
  repo: Repository,
  name: string,
  expected: Awaited<ReturnType<typeof identity>>,
  prefix: string[],
  index: string,
  current: () => boolean,
) {
  const destination = path.join(repo.root, name);
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(destination), ".sgy-discard-"));
  const checkout = path.join(dir, "checkout");
  const saved = path.join(dir, "original");
  let retained = false;
  try {
    const result = await repo.git(
      [...prefix, "checkout-index", "--prefix=" + checkout + "/", "--", name],
      LIMIT,
      undefined,
      index,
    );
    if (!result.ok) throw Error(result.message);
    if ((await fs.promises.realpath(dir)) !== dir || !current()) reject();
    if (expected) {
      await fs.promises.rename(destination, saved);
      retained = true;
    }
    try {
      if (expected && ((await identity(dir, "original"))?.version !== expected.version || !current())) reject();
      await fs.promises.link(path.join(checkout, name), destination);
    } catch (error) {
      if (retained) {
        try {
          await fs.promises.link(saved, destination);
          retained = false;
        } catch {
          throw new Error("Destination changed. Original retained at " + saved);
        }
      }
      throw error;
    }
    retained = false;
  } finally {
    if (retained) await fs.promises.rm(checkout, { recursive: true, force: true });
    else await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function apply(action: DiffAction, kind: "stage" | "unstage" | "discard", current: () => boolean) {
  const { folder, root, file } = action;
  if (
    (kind === "unstage") !== (file.side === "staged") ||
    (kind === "discard" && (file.side !== "unstaged" || !["M", "D"].includes(file.kind)))
  )
    reject();
  const status = await readWorkingTreeStatus(folder);
  if (status.kind !== "repo" || root !== status.root) reject();
  const live = status.files.find((f) => f.path === file.path && f.side === file.side);
  if (!live) reject();
  const { repo, base, names, evidence, indexPath, version, ids, index } = await inspect(folder, status, live);
  if (evidence !== action.evidence || !current()) reject();
  const command =
    kind === "stage" ? ["add"] : base ? ["restore", "--staged", "--source=" + base] : ["rm", "--cached", "-f"];
  const lock = indexPath + ".lock";
  const handle = await fs.promises.open(lock, "wx", 0o600);
  try {
    await handle.close();
    if ((await indexVersion(indexPath)) !== version) reject();
    const prefix = ["--literal-pathspecs", "-c", "core.hooksPath=" + devNull];
    const dir = await fs.promises.mkdtemp(indexPath + ".sgy-");
    try {
      const temp = path.join(dir, "index");
      if (kind === "discard") {
        const seeded = await repo.git([...prefix, "update-index", "-z", "--index-info"], LIMIT, index, temp);
        if (!seeded.ok) throw Error(seeded.message);
      } else if (version !== null) await fs.promises.copyFile(indexPath, temp);
      const unchanged = async () => {
        const latest = await Promise.all(names.map((name) => identity(root, name)));
        return latest.every((id, i) => id?.changed === ids[i]?.changed && id?.version === ids[i]?.version);
      };
      if (!(await unchanged())) reject();
      if (kind === "discard") {
        await restoreFromIndex(repo, file.path, ids[0] ?? null, prefix, temp, current);
        return;
      }
      if (!current()) reject();
      const result = await repo.git([...prefix, ...command, "--", ...names], LIMIT, undefined, temp);
      if (!result.ok) throw Error(result.message);
      if (!(await unchanged()) || (await indexVersion(indexPath)) !== version || !current()) reject();
      await fs.promises.rename(temp, indexPath);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  } finally {
    await fs.promises.unlink(lock);
  }
}

export const stageFile = (action: DiffAction, current = () => true) => apply(action, "stage", current);
export const unstageFile = (action: DiffAction, current = () => true) => apply(action, "unstage", current);
export const discardFile = (action: DiffAction, current = () => true) => apply(action, "discard", current);
