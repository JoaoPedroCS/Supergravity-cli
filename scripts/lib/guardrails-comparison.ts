import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../src/git/git-command.js";
import { isRecord } from "../../src/util/guards.js";
import { isReviewMarkdownPath } from "./receipts.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BYTES = 32 * 1024 * 1024;
const ZERO_SHA = "0".repeat(40);
const HEX_40_RE = /^[0-9a-f]{40}$/i;

export type ComparisonMode = "explicit" | "pull_request" | "push" | "local";

export type ComparisonTarget =
  | { readonly kind: "working-tree"; readonly headSha: string }
  | { readonly kind: "commit"; readonly headSha: string; readonly isSyntheticMerge: boolean };

export type ResolvedComparison =
  | {
      readonly ok: true;
      readonly mode: ComparisonMode;
      readonly baseRefLabel: string;
      readonly baseSha: string;
      readonly target: ComparisonTarget;
    }
  | {
      readonly ok: false;
      readonly mode: ComparisonMode;
      readonly reason: string;
      readonly instructions: string;
    };

export interface ChangedFile {
  readonly status: "A" | "M" | "D" | "R" | "C" | "T";
  readonly path: string;
  readonly oldPath?: string;
  readonly untracked?: boolean;
}

export interface GuardrailCheckOptions {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly base?: string;
  readonly head?: string;
  readonly allowStaleReceiptFiles?: ReadonlySet<string>;
}

function splitNul(buf: Buffer): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      out.push(buf.subarray(start, i).toString("utf8"));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start).toString("utf8"));
  return out;
}

async function gitText(repoRoot: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  const res = await runGit(args, { cwd: repoRoot, env, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES });
  if (!res.ok) return null;
  return res.stdout.toString("utf8").trim();
}

async function resolveCommitSha(repoRoot: string, ref: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const sha = await gitText(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], env);
  return sha && HEX_40_RE.test(sha) ? sha.toLowerCase() : null;
}

async function resolveMergeBase(
  repoRoot: string,
  a: string,
  b: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const sha = await gitText(repoRoot, ["merge-base", a, b], env);
  return sha && HEX_40_RE.test(sha) ? sha.toLowerCase() : null;
}

async function resolveDefaultTargetBranch(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ refLabel: string; sha: string } | null> {
  const currentBranch = await gitText(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], env);

  const originHead = await gitText(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], env);
  if (originHead) {
    const sha = await resolveCommitSha(repoRoot, originHead, env);
    if (sha) {
      return { refLabel: originHead.replace(/^refs\/remotes\//, ""), sha };
    }
  }

  for (const remoteCandidate of ["origin/master", "origin/main"]) {
    const sha = await resolveCommitSha(repoRoot, `refs/remotes/${remoteCandidate}`, env);
    if (sha) return { refLabel: remoteCandidate, sha };
  }

  const upstream = await gitText(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], env);
  if (upstream) {
    const upstreamBranch = upstream.replace(/^[^/]+\//, "");
    const isTargetUpstream =
      upstreamBranch === "master" ||
      upstreamBranch === "main" ||
      currentBranch === "master" ||
      currentBranch === "main" ||
      (currentBranch !== null && upstreamBranch !== currentBranch);
    if (isTargetUpstream) {
      const sha = await resolveCommitSha(repoRoot, upstream, env);
      if (sha) return { refLabel: upstream, sha };
    }
  }

  for (const localCandidate of ["master", "main"]) {
    if (currentBranch === localCandidate) continue;
    const sha = await resolveCommitSha(repoRoot, `refs/heads/${localCandidate}`, env);
    if (sha) return { refLabel: localCandidate, sha };
  }

  return null;
}

function readGithubEvent(env: NodeJS.ProcessEnv): Record<string, unknown> | null {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(eventPath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function resolveComparison(options: GuardrailCheckOptions = {}): Promise<ResolvedComparison> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const explicitBase = options.base ?? env.SGY_GUARDRAILS_BASE;
  const explicitHead = options.head ?? env.SGY_GUARDRAILS_HEAD;

  const actualHead = await resolveCommitSha(repoRoot, "HEAD", env);
  if (!actualHead) {
    return {
      ok: false,
      mode: explicitBase ? "explicit" : "local",
      reason: "Repository has no commits at HEAD",
      instructions: "Run inside a Git repository with at least one commit or supply --base <ref>.",
    };
  }

  if (explicitBase) {
    const baseCommit = await resolveCommitSha(repoRoot, explicitBase, env);
    if (!baseCommit) {
      return {
        ok: false,
        mode: "explicit",
        reason: `Explicit base ref "${explicitBase}" could not be resolved`,
        instructions: `Fetch the missing ref (e.g. \`git fetch origin ${explicitBase}\`) or pass a valid --base <ref>.`,
      };
    }
    if (explicitHead) {
      const headCommit = await resolveCommitSha(repoRoot, explicitHead, env);
      if (!headCommit) {
        return {
          ok: false,
          mode: "explicit",
          reason: `Explicit head ref "${explicitHead}" could not be resolved`,
          instructions: `Fetch the missing head ref or pass a valid --head <ref>.`,
        };
      }
      const mergeBase = await resolveMergeBase(repoRoot, baseCommit, headCommit, env);
      if (!mergeBase) {
        return {
          ok: false,
          mode: "explicit",
          reason: `No common merge-base between ${explicitBase} and ${explicitHead}`,
          instructions: "Fetch full history (`git fetch --unshallow`) so merge-base can be computed.",
        };
      }
      return {
        ok: true,
        mode: "explicit",
        baseRefLabel: explicitBase,
        baseSha: mergeBase,
        target: { kind: "commit", headSha: headCommit, isSyntheticMerge: headCommit !== actualHead },
      };
    }
    const mergeBase = await resolveMergeBase(repoRoot, baseCommit, actualHead, env);
    if (!mergeBase) {
      return {
        ok: false,
        mode: "explicit",
        reason: `No common merge-base between ${explicitBase} and HEAD`,
        instructions: "Fetch full history (`git fetch --unshallow`) or pass an ancestor commit as --base <ref>.",
      };
    }
    return {
      ok: true,
      mode: "explicit",
      baseRefLabel: explicitBase,
      baseSha: mergeBase,
      target: { kind: "working-tree", headSha: actualHead },
    };
  }

  const eventName = env.GITHUB_EVENT_NAME;
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    const payload = readGithubEvent(env);
    const pr = payload && isRecord(payload.pull_request) ? payload.pull_request : null;
    const baseObj = pr && isRecord(pr.base) ? pr.base : null;
    const headObj = pr && isRecord(pr.head) ? pr.head : null;
    const baseRaw = typeof baseObj?.sha === "string" ? baseObj.sha : env.GITHUB_BASE_SHA;
    const headRaw = typeof headObj?.sha === "string" ? headObj.sha : env.GITHUB_HEAD_SHA;
    if (!baseRaw || !headRaw) {
      return {
        ok: false,
        mode: "pull_request",
        reason: "Pull request event is missing pull_request.base.sha or pull_request.head.sha",
        instructions:
          "Ensure GITHUB_EVENT_PATH points to the GitHub Actions pull_request payload or pass --base <sha>.",
      };
    }
    const baseCommit = await resolveCommitSha(repoRoot, baseRaw, env);
    const headCommit = await resolveCommitSha(repoRoot, headRaw, env);
    if (!baseCommit || !headCommit) {
      return {
        ok: false,
        mode: "pull_request",
        reason: `Missing PR commit in local history (base=${baseRaw.slice(0, 12)}, head=${headRaw.slice(0, 12)})`,
        instructions: `Run \`git fetch origin ${baseRaw} ${headRaw}\` with full history (fetch-depth: 0).`,
      };
    }
    const mergeBase = await resolveMergeBase(repoRoot, baseCommit, headCommit, env);
    if (!mergeBase) {
      return {
        ok: false,
        mode: "pull_request",
        reason: `Cannot compute merge-base between PR base ${baseCommit.slice(0, 12)} and PR head ${headCommit.slice(0, 12)}`,
        instructions: "Fetch full history (`fetch-depth: 0` or `git fetch --unshallow`) in CI.",
      };
    }
    return {
      ok: true,
      mode: "pull_request",
      baseRefLabel: `pr-base:${baseCommit.slice(0, 12)}`,
      baseSha: mergeBase,
      target: {
        kind: "commit",
        headSha: headCommit,
        isSyntheticMerge: headCommit !== actualHead,
      },
    };
  }

  if (eventName === "push") {
    const payload = readGithubEvent(env);
    const beforeRaw = typeof payload?.before === "string" ? payload.before : env.GITHUB_EVENT_BEFORE;
    const afterRaw = typeof payload?.after === "string" ? payload.after : (env.GITHUB_SHA ?? actualHead);
    const afterCommit = afterRaw ? await resolveCommitSha(repoRoot, afterRaw, env) : null;
    if (!afterCommit) {
      return {
        ok: false,
        mode: "push",
        reason: `Push event after SHA "${String(afterRaw)}" is missing from local history`,
        instructions: "Fetch full history (`fetch-depth: 0`) so push commits are available.",
      };
    }
    if (beforeRaw && HEX_40_RE.test(beforeRaw) && beforeRaw !== ZERO_SHA) {
      const beforeCommit = await resolveCommitSha(repoRoot, beforeRaw, env);
      if (!beforeCommit) {
        return {
          ok: false,
          mode: "push",
          reason: `Push event before SHA ${beforeRaw.slice(0, 12)} is missing from local history`,
          instructions: `Run \`git fetch origin ${beforeRaw}\` with fetch-depth: 0 so multi-commit pushes are not reduced to the last commit.`,
        };
      }
      return {
        ok: true,
        mode: "push",
        baseRefLabel: `push-before:${beforeCommit.slice(0, 12)}`,
        baseSha: beforeCommit,
        target: { kind: "commit", headSha: afterCommit, isSyntheticMerge: afterCommit !== actualHead },
      };
    }

    const fallbackTarget = await resolveDefaultTargetBranch(repoRoot, env);
    if (fallbackTarget && fallbackTarget.sha !== afterCommit) {
      const mergeBase = await resolveMergeBase(repoRoot, fallbackTarget.sha, afterCommit, env);
      if (mergeBase) {
        return {
          ok: true,
          mode: "push",
          baseRefLabel: fallbackTarget.refLabel,
          baseSha: mergeBase,
          target: { kind: "commit", headSha: afterCommit, isSyntheticMerge: afterCommit !== actualHead },
        };
      }
    }
    return {
      ok: false,
      mode: "push",
      reason: "Push event has no prior commit (all-zero before SHA) and no trustworthy target branch",
      instructions: "Supply an explicit comparison base via --base <ref> or SGY_GUARDRAILS_BASE=<ref>.",
    };
  }

  const localTarget = await resolveDefaultTargetBranch(repoRoot, env);
  if (!localTarget) {
    return {
      ok: false,
      mode: "local",
      reason:
        "Incomplete comparison: no trustworthy target branch ref (origin/HEAD, origin/master, origin/main, or base branch) was found",
      instructions:
        "Supply an explicit comparison base with `--base <ref>` or `SGY_GUARDRAILS_BASE=<ref>`, or configure a tracked target branch (e.g. `git remote set-head origin -a`).",
    };
  }
  const mergeBase = await resolveMergeBase(repoRoot, localTarget.sha, actualHead, env);
  if (!mergeBase) {
    return {
      ok: false,
      mode: "local",
      reason: `No common merge-base between ${localTarget.refLabel} and HEAD`,
      instructions: `Fetch shared history or pass an explicit base commit with --base <ref>.`,
    };
  }
  return {
    ok: true,
    mode: "local",
    baseRefLabel: localTarget.refLabel,
    baseSha: mergeBase,
    target: { kind: "working-tree", headSha: actualHead },
  };
}

function parseNameStatusZ(buf: Buffer): ChangedFile[] {
  const tokens = splitNul(buf);
  const files: ChangedFile[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!token) continue;
    const code = token[0]!;
    if (code === "R" || code === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (oldPath && newPath) {
        files.push({ status: code, oldPath, path: newPath });
      }
    } else if (code === "A" || code === "M" || code === "D" || code === "T") {
      const filePath = tokens[i + 1];
      i += 1;
      if (filePath) {
        files.push({ status: code, path: filePath });
      }
    }
  }
  return files;
}

export async function collectChangedFiles(
  repoRoot: string,
  comparison: Extract<ResolvedComparison, { ok: true }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ChangedFile[]> {
  if (comparison.target.kind === "commit") {
    const res = await runGit(["diff", "--name-status", "-M", "-z", comparison.baseSha, comparison.target.headSha], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBytes: GIT_MAX_BYTES,
    });
    if (!res.ok) throw new Error(`git diff failed: ${res.stderr.trim() || res.reason}`);
    return parseNameStatusZ(res.stdout);
  }

  const [diffRes, cachedRes, untrackedRes] = await Promise.all([
    runGit(["diff", "--name-status", "-M", "-z", comparison.baseSha], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBytes: GIT_MAX_BYTES,
    }),
    runGit(["diff", "--cached", "--name-status", "-M", "-z", comparison.baseSha], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBytes: GIT_MAX_BYTES,
    }),
    runGit(["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBytes: GIT_MAX_BYTES,
    }),
  ]);
  if (!diffRes.ok) throw new Error(`git diff failed: ${diffRes.stderr.trim() || diffRes.reason}`);
  if (!cachedRes.ok) throw new Error(`git diff --cached failed: ${cachedRes.stderr.trim() || cachedRes.reason}`);
  if (!untrackedRes.ok) throw new Error(`git ls-files failed: ${untrackedRes.stderr.trim() || untrackedRes.reason}`);

  const changed = parseNameStatusZ(diffRes.stdout);
  const known = new Set(changed.map((item) => item.path));
  for (const cachedItem of parseNameStatusZ(cachedRes.stdout)) {
    if (cachedItem.status === "D" && !known.has(cachedItem.path)) {
      known.add(cachedItem.path);
      changed.push(cachedItem);
    }
  }
  for (const relPath of splitNul(untrackedRes.stdout)) {
    if (!relPath || known.has(relPath)) continue;
    known.add(relPath);
    changed.push({ status: "A", path: relPath, untracked: true });
  }
  return changed;
}

export async function readBaseFileText(
  repoRoot: string,
  baseSha: string,
  relPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const res = await runGit(["show", `${baseSha}:${relPath}`], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBytes: GIT_MAX_BYTES,
  });
  return res.ok ? res.stdout.toString("utf8") : null;
}

export async function readTargetFileText(
  repoRoot: string,
  target: ComparisonTarget,
  relPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (target.kind === "commit") {
    return readBaseFileText(repoRoot, target.headSha, relPath, env);
  }
  const absPath = path.join(repoRoot, ...relPath.split("/"));
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile()) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

export async function listUnchangedReviewFiles(
  repoRoot: string,
  target: ComparisonTarget,
  changedReviewPaths: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<Array<{ relPath: string; content: string }>> {
  const out: Array<{ relPath: string; content: string }> = [];
  if (target.kind === "commit") {
    const res = await runGit(["ls-tree", "-r", "--name-only", "-z", target.headSha, "docs/workflow/reviews"], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBytes: GIT_MAX_BYTES,
    });
    if (!res.ok) return out;
    for (const relPath of splitNul(res.stdout)) {
      if (!relPath || !isReviewMarkdownPath(relPath) || changedReviewPaths.has(relPath)) continue;
      const content = await readTargetFileText(repoRoot, target, relPath, env);
      if (content !== null) out.push({ relPath, content });
    }
    return out;
  }

  const reviewsDir = path.join(repoRoot, "docs", "workflow", "reviews");
  if (!fs.existsSync(reviewsDir)) return out;
  for (const entry of fs.readdirSync(reviewsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const relPath = `docs/workflow/reviews/${entry.name}`;
    if (changedReviewPaths.has(relPath)) continue;
    const content = await readTargetFileText(repoRoot, target, relPath, env);
    if (content !== null) out.push({ relPath, content });
  }
  return out;
}

export async function readTargetPackageVersion(
  repoRoot: string,
  target: ComparisonTarget,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const raw = await readTargetFileText(repoRoot, target, "package.json", env);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) && typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}
