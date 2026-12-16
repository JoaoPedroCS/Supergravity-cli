import fs from "node:fs";
import path from "node:path";
import { runGit as runBoundedGit } from "../git/git-command.js";
import { gitEnvForFolder } from "./workspace.js";

export type CheckoutInfo =
  | {
      kind: "git";
      cwd: string;
      toplevel: string;
      commonDir: string;
      branch: string | null;
      head: string | null;
    }
  | { kind: "folder"; cwd: string }
  | { kind: "unavailable"; cwd: string; reason: "missing" | "bare" | "git-dir" | "failed" };

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

type GitResult = { ok: true; stdout: string } | { ok: false; stderr: string; missingGit: boolean };

async function runGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<GitResult> {
  const result = await runBoundedGit(args, { cwd, env, timeoutMs, maxBytes: MAX_OUTPUT_BYTES });
  return result.ok
    ? { ok: true, stdout: result.stdout.toString("utf8") }
    : { ok: false, stderr: result.stderr, missingGit: result.reason === "missing-git" };
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function readCheckout(
  cwd: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CheckoutInfo> {
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const left = () => deadline - Date.now();
  let real: string;
  try {
    real = await fs.promises.realpath(cwd);
    if (!(await fs.promises.stat(real)).isDirectory()) {
      return { kind: "unavailable", cwd: path.resolve(cwd), reason: "missing" };
    }
  } catch {
    return { kind: "unavailable", cwd: path.resolve(cwd), reason: "missing" };
  }
  const failed: CheckoutInfo = { kind: "unavailable", cwd: real, reason: "failed" };
  try {
    const git = await gitEnvForFolder(real, options.env ?? process.env, left());
    // The non-repository diagnostic below is localized by Git.
    const env = { ...git.env, LC_ALL: "C" };
    const probe = await runGit(
      ["rev-parse", "--is-bare-repository", "--is-inside-git-dir", "--git-common-dir"],
      real,
      env,
      left(),
    );
    if (!probe.ok) {
      return !probe.missingGit && /not a git repository/i.test(probe.stderr) ? { kind: "folder", cwd: real } : failed;
    }
    const [bare, insideGitDir, commonDirRaw] = probe.stdout.split(/\r?\n/);
    if (bare === "true") return { kind: "unavailable", cwd: real, reason: "bare" };
    if (insideGitDir === "true") return { kind: "unavailable", cwd: real, reason: "git-dir" };
    if (!commonDirRaw) return failed;
    const top = await runGit(["rev-parse", "--show-toplevel"], real, env, left());
    const toplevel = top.ok ? top.stdout.replace(/\r?\n$/, "") : "";
    if (!toplevel) return failed;
    const [branch, head] = await Promise.all([
      runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], real, env, left()),
      runGit(["rev-parse", "--verify", "--quiet", "--short", "HEAD^{commit}"], real, env, left()),
    ]);
    if (left() <= 0) return failed;
    return {
      kind: "git",
      cwd: real,
      toplevel: realOrResolved(toplevel),
      commonDir: realOrResolved(path.resolve(real, commonDirRaw)),
      branch: branch.ok && branch.stdout.trim() ? branch.stdout.trim() : null,
      head: head.ok && head.stdout.trim() ? head.stdout.trim() : null,
    };
  } catch {
    return failed;
  }
}
