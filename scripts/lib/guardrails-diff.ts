import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import { runGit } from "../../src/git/git-command.js";
import { errorMessage, isRecord } from "../../src/util/guards.js";
import {
  extractReviewMilestoneFromPath,
  isReviewMarkdownPath,
  validateReviewReceiptsDiff,
  type ReceiptDiffValidationResult,
  type ReviewFileDiffEntry,
} from "./receipts.js";
import { computeCommittedTreeHash, computeWorkingTreeHash } from "./working-tree-hash.js";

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

export interface GuardrailFinding {
  readonly ruleId: string;
  readonly path: string;
  readonly severity: "weakening" | "ambiguous";
  readonly message: string;
}

export interface GuardrailOverrideEntry {
  readonly filePath: string;
  readonly line: number;
  readonly rule: string;
  readonly change: string;
  readonly reason: string;
  readonly compensatingTest: string;
}

export interface GuardrailOverrideError {
  readonly filePath: string;
  readonly line: number;
  readonly message: string;
}

export interface GuardrailDiffReport {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly comparison: ResolvedComparison;
  readonly changedFiles: readonly ChangedFile[];
  readonly workingTreeHash?: string;
  readonly findings: readonly GuardrailFinding[];
  readonly overriddenFindings: readonly { finding: GuardrailFinding; override: GuardrailOverrideEntry }[];
  readonly unapprovedFindings: readonly GuardrailFinding[];
  readonly overrideErrors: readonly GuardrailOverrideError[];
  readonly receiptValidation?: ReceiptDiffValidationResult;
  readonly error?: string;
}

export interface GuardrailCheckOptions {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly base?: string;
  readonly head?: string;
  readonly allowStaleReceiptFiles?: ReadonlySet<string>;
}

const CHECKER_PATHS = new Set([
  "scripts/check-guardrails-diff.ts",
  "scripts/verify-live.ts",
  "scripts/lib/guardrails-diff.ts",
  "scripts/lib/working-tree-hash.ts",
  "scripts/lib/receipts.ts",
  "scripts/lib/verify-routes.ts",
]);

const PROTECTED_INVARIANT_PATHS = new Set([
  "src/store/session-invariants.ts",
  "src/acp/orchestrator-invariants.ts",
  "tests/helpers/setup.ts",
  "tests/helpers/fake-agy.ts",
  "tests/acp/subprocess-policy.test.ts",
]);

const PROTECTED_SCRIPTS = [
  "verify",
  "verify:live",
  "lint",
  "typecheck",
  "build",
  "test",
  "coverage",
  "probe:mcp",
  "smoke:pilot",
  "check:guardrails",
  "prepublishOnly",
] as const;

const JS_TS_RE = /\.[cm]?[jt]sx?$/;
const JSX_RE = /\.[cm]?[jt]sx$/;
const TEST_FILE_RE = /^tests\/.+\.test\.tsx?$/;
const INLINE_SUPPRESSION_RE =
  /(?:^|[^\w$])(?:biome-ignore(?:-(?:all|start|end))?|eslint-disable(?:-next-line|-line)?|@ts-(?:ignore|nocheck|expect-error))\b/;
const PLACEHOLDER_RE = /^(?:tbd|todo|n\/a|na|none|-|\.\.\.|placeholder|wip|fixme|later|\?+)$/i;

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
      const mergeBase = await resolveMergeBase(repoRoot, beforeCommit, afterCommit, env);
      if (!mergeBase) {
        return {
          ok: false,
          mode: "push",
          reason: `No merge-base between push before ${beforeCommit.slice(0, 12)} and after ${afterCommit.slice(0, 12)}`,
          instructions: "Fetch full history or supply an explicit --base <ref>.",
        };
      }
      return {
        ok: true,
        mode: "push",
        baseRefLabel: `push-before:${beforeCommit.slice(0, 12)}`,
        baseSha: mergeBase,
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

async function readBaseFileText(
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

async function readTargetFileText(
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

function severityRank(level: unknown): number | null {
  if (level === "off") return 0;
  if (level === "info") return 1;
  if (level === "warn") return 2;
  if (level === "error") return 3;
  if (isRecord(level) && typeof level.level === "string") return severityRank(level.level);
  return null;
}

function flattenBiomeRules(rules: unknown): Map<string, number> | null {
  if (!isRecord(rules)) return null;
  const map = new Map<string, number>();
  for (const [group, val] of Object.entries(rules)) {
    if (group === "recommended" || group === "all" || group === "preset") continue;
    if (!isRecord(val)) return null;
    for (const [ruleName, ruleVal] of Object.entries(val)) {
      const rank = severityRank(ruleVal);
      if (rank === null) return null;
      map.set(`${group}.${ruleName}`, rank);
    }
  }
  return map;
}

function checkBiomeDiff(baseText: string | null, targetText: string | null, filePath: string): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  if (targetText === null) {
    findings.push({
      ruleId: "biome.disabled",
      path: filePath,
      severity: "weakening",
      message: "biome.json was removed",
    });
    return findings;
  }
  if (baseText === null) return findings;

  let baseJson: unknown;
  let targetJson: unknown;
  try {
    baseJson = JSON.parse(baseText);
    targetJson = JSON.parse(targetText);
  } catch {
    findings.push({
      ruleId: "biome.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "biome.json could not be parsed as JSON",
    });
    return findings;
  }
  if (!isRecord(baseJson) || !isRecord(targetJson)) {
    findings.push({
      ruleId: "biome.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "biome.json root must be an object",
    });
    return findings;
  }

  const baseLinter = isRecord(baseJson.linter) ? baseJson.linter : {};
  const targetLinter = isRecord(targetJson.linter) ? targetJson.linter : {};
  if (baseLinter.enabled !== false && targetLinter.enabled === false) {
    findings.push({
      ruleId: "biome.disabled",
      path: filePath,
      severity: "weakening",
      message: "Biome linter was disabled",
    });
  }
  const baseFormatter = isRecord(baseJson.formatter) ? baseJson.formatter : {};
  const targetFormatter = isRecord(targetJson.formatter) ? targetJson.formatter : {};
  if (baseFormatter.enabled !== false && targetFormatter.enabled === false) {
    findings.push({
      ruleId: "biome.disabled",
      path: filePath,
      severity: "weakening",
      message: "Biome formatter was disabled",
    });
  }

  const baseRules = flattenBiomeRules(baseLinter.rules);
  const targetRules = flattenBiomeRules(targetLinter.rules);
  if (!baseRules || !targetRules) {
    findings.push({
      ruleId: "biome.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "Unable to compare effective Biome linter.rules",
    });
  } else {
    for (const [ruleKey, baseRank] of baseRules) {
      const targetRank = targetRules.get(ruleKey) ?? 0;
      if (targetRank < baseRank) {
        findings.push({
          ruleId: `biome.rule.${ruleKey}`,
          path: filePath,
          severity: "weakening",
          message: `Biome lint rule "${ruleKey}" was weakened or disabled`,
        });
      }
    }
  }

  const checkIncludesSection = (
    sectionName: string,
    rulePrefix: string,
    baseList: readonly string[],
    targetList: readonly string[],
  ) => {
    const baseExcludes = new Set(baseList.filter((entry) => entry.startsWith("!")));
    const targetExcludes = new Set(targetList.filter((entry) => entry.startsWith("!")));
    for (const excl of targetExcludes) {
      if (!baseExcludes.has(excl)) {
        findings.push({
          ruleId: `${rulePrefix}.exclude`,
          path: filePath,
          severity: "weakening",
          message: `New Biome ${sectionName} exclusion added: ${excl}`,
        });
      }
    }
    const targetPositives = new Set(targetList.filter((entry) => !entry.startsWith("!")));
    for (const inc of baseList.filter((entry) => !entry.startsWith("!"))) {
      if (!targetPositives.has(inc)) {
        findings.push({
          ruleId: `${rulePrefix}.include`,
          path: filePath,
          severity: "weakening",
          message: `Biome ${sectionName} included path removed: ${inc}`,
        });
      }
    }
  };

  const baseLinterRulesRaw = isRecord(baseLinter.rules) ? baseLinter.rules : {};
  const targetLinterRulesRaw = isRecord(targetLinter.rules) ? targetLinter.rules : {};
  if (
    (baseLinterRulesRaw.recommended === true && targetLinterRulesRaw.recommended !== true) ||
    (baseLinterRulesRaw.all === true && targetLinterRulesRaw.all !== true) ||
    (baseLinterRulesRaw.preset !== undefined && targetLinterRulesRaw.preset !== baseLinterRulesRaw.preset)
  ) {
    findings.push({
      ruleId: "biome.preset",
      path: filePath,
      severity: "weakening",
      message: "Biome linter rule preset/recommended/all setting was weakened or changed",
    });
  }

  const baseFilesObj = isRecord(baseJson.files) ? baseJson.files : {};
  const targetFilesObj = isRecord(targetJson.files) ? targetJson.files : {};
  if (typeof targetFilesObj.maxSize === "number") {
    const baseMaxSize = typeof baseFilesObj.maxSize === "number" ? baseFilesObj.maxSize : 1024 * 1024;
    if (targetFilesObj.maxSize < baseMaxSize) {
      findings.push({
        ruleId: "biome.files.maxSize",
        path: filePath,
        severity: "weakening",
        message: `Biome files.maxSize was lowered (${baseMaxSize} -> ${targetFilesObj.maxSize})`,
      });
    }
  }
  if (targetJson.extends !== undefined && JSON.stringify(targetJson.extends) !== JSON.stringify(baseJson.extends)) {
    findings.push({
      ruleId: "biome.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "Biome extends configuration changed and requires manual review",
    });
  }
  const baseVcs = isRecord(baseJson.vcs) ? baseJson.vcs : {};
  const targetVcs = isRecord(targetJson.vcs) ? targetJson.vcs : {};
  if (baseVcs.useIgnoreFile !== true && targetVcs.useIgnoreFile === true) {
    findings.push({
      ruleId: "biome.files.exclude",
      path: filePath,
      severity: "weakening",
      message: "Biome vcs.useIgnoreFile was enabled, expanding ignored files",
    });
  }

  const readIncludes = (obj: Record<string, unknown>) => (Array.isArray(obj.includes) ? obj.includes.map(String) : []);
  checkIncludesSection("files.includes", "biome.files", readIncludes(baseFilesObj), readIncludes(targetFilesObj));
  checkIncludesSection("linter.includes", "biome.linter", readIncludes(baseLinter), readIncludes(targetLinter));
  checkIncludesSection(
    "formatter.includes",
    "biome.formatter",
    readIncludes(baseFormatter),
    readIncludes(targetFormatter),
  );

  const baseOverrides = Array.isArray(baseJson.overrides) ? baseJson.overrides : [];
  const targetOverrides = Array.isArray(targetJson.overrides) ? targetJson.overrides : [];
  if (JSON.stringify(targetOverrides) !== JSON.stringify(baseOverrides)) {
    let weakenedOverride = false;
    for (const ov of targetOverrides) {
      if (!isRecord(ov)) {
        weakenedOverride = true;
        continue;
      }
      const ovLinter = isRecord(ov.linter) ? ov.linter : null;
      const ovFormatter = isRecord(ov.formatter) ? ov.formatter : null;
      if (ovLinter?.enabled === false || ovFormatter?.enabled === false) weakenedOverride = true;
      if (ovLinter?.includes !== undefined || ovFormatter?.includes !== undefined) weakenedOverride = true;
      const ovRules = ovLinter?.rules ? flattenBiomeRules(ovLinter.rules) : null;
      if (ovLinter?.rules && !ovRules) weakenedOverride = true;
      if (ovRules && baseRules) {
        for (const [k, rank] of ovRules) {
          if (rank < (baseRules.get(k) ?? 0)) weakenedOverride = true;
        }
      }
    }
    if (weakenedOverride) {
      findings.push({
        ruleId: "biome.overrides",
        path: filePath,
        severity: "weakening",
        message: "Biome overrides weaken or disable lint/format rules for matching files",
      });
    }
  }

  return findings;
}

function evalStaticValue(node: Node): { ok: true; value: unknown } | { ok: false } {
  if (node.type === "StringLiteral" || node.type === "NumericLiteral" || node.type === "BooleanLiteral") {
    return { ok: true, value: node.value };
  }
  if (node.type === "NullLiteral") return { ok: true, value: null };
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return { ok: true, value: node.quasis[0]!.value.cooked ?? node.quasis[0]!.value.raw };
  }
  if (node.type === "UnaryExpression" && node.operator === "-") {
    const inner = evalStaticValue(node.argument);
    if (inner.ok && typeof inner.value === "number") return { ok: true, value: -inner.value };
    return { ok: false };
  }
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return evalStaticValue(node.expression);
  }
  if (node.type === "ArrayExpression") {
    const out: unknown[] = [];
    for (const el of node.elements) {
      if (!el || el.type === "SpreadElement") return { ok: false };
      const val = evalStaticValue(el);
      if (!val.ok) return { ok: false };
      out.push(val.value);
    }
    return { ok: true, value: out };
  }
  if (node.type === "ObjectExpression") {
    const out: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) return { ok: false };
      const key =
        prop.key.type === "Identifier"
          ? prop.key.name
          : prop.key.type === "StringLiteral" || prop.key.type === "NumericLiteral"
            ? String(prop.key.value)
            : null;
      if (key === null) return { ok: false };
      const val = evalStaticValue(prop.value);
      if (!val.ok) return { ok: false };
      out[key] = val.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

function extractVitestConfig(text: string): { ok: true; config: Record<string, unknown> } | { ok: false } {
  try {
    const ast = parse(text, { sourceType: "module", plugins: ["typescript"] });
    let configObj: Node | null = null;
    for (const stmt of ast.program.body) {
      if (stmt.type !== "ExportDefaultDeclaration") continue;
      const decl = stmt.declaration;
      if (
        decl.type === "CallExpression" &&
        decl.arguments.length === 1 &&
        decl.arguments[0]?.type === "ObjectExpression"
      ) {
        configObj = decl.arguments[0];
      } else if (decl.type === "ObjectExpression") {
        configObj = decl;
      }
    }
    if (!configObj) return { ok: false };
    const evaluated = evalStaticValue(configObj);
    if (!evaluated.ok || !isRecord(evaluated.value)) return { ok: false };
    return { ok: true, config: evaluated.value };
  } catch {
    return { ok: false };
  }
}

function flattenCoverageThresholds(raw: unknown, prefix = ""): Map<string, number> | null {
  if (!isRecord(raw)) return null;
  const map = new Map<string, number>();
  for (const [key, val] of Object.entries(raw)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof val === "number") {
      map.set(fullKey, val);
    } else if (typeof val === "boolean") {
      map.set(fullKey, val ? 1 : 0);
    } else if (isRecord(val)) {
      const nested = flattenCoverageThresholds(val, fullKey);
      if (!nested) return null;
      for (const [nk, nv] of nested) map.set(nk, nv);
    } else {
      return null;
    }
  }
  return map;
}

function checkVitestDiff(baseText: string | null, targetText: string | null, filePath: string): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  if (targetText === null) {
    findings.push({
      ruleId: "vitest.removed",
      path: filePath,
      severity: "weakening",
      message: "vitest.config.ts was removed",
    });
    return findings;
  }
  if (baseText === null) return findings;

  const baseParsed = extractVitestConfig(baseText);
  const targetParsed = extractVitestConfig(targetText);
  if (!baseParsed.ok || !targetParsed.ok) {
    findings.push({
      ruleId: "vitest.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "vitest.config.ts uses dynamic or unparseable settings that require manual review",
    });
    return findings;
  }

  const baseTest = isRecord(baseParsed.config.test) ? baseParsed.config.test : {};
  const targetTest = isRecord(targetParsed.config.test) ? targetParsed.config.test : {};
  const baseCov = isRecord(baseTest.coverage) ? baseTest.coverage : {};
  const targetCov = isRecord(targetTest.coverage) ? targetTest.coverage : {};

  if (baseCov.enabled !== false && targetCov.enabled === false) {
    findings.push({
      ruleId: "coverage.disabled",
      path: filePath,
      severity: "weakening",
      message: "Coverage collection was disabled",
    });
  }

  const baseThresholds = baseCov.thresholds ? flattenCoverageThresholds(baseCov.thresholds) : new Map<string, number>();
  const targetThresholds = targetCov.thresholds
    ? flattenCoverageThresholds(targetCov.thresholds)
    : new Map<string, number>();
  if (!baseThresholds || !targetThresholds) {
    findings.push({
      ruleId: "coverage.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "Coverage thresholds could not be resolved statically",
    });
  } else {
    for (const [metric, baseValue] of baseThresholds) {
      const targetValue = targetThresholds.get(metric);
      if (targetValue === undefined) {
        findings.push({
          ruleId: `coverage.threshold.${metric}`,
          path: filePath,
          severity: "weakening",
          message: `Coverage threshold "${metric}" (${baseValue}) was removed`,
        });
      } else if (targetValue < baseValue) {
        findings.push({
          ruleId: `coverage.threshold.${metric}`,
          path: filePath,
          severity: "weakening",
          message: `Coverage threshold "${metric}" was lowered from ${baseValue} to ${targetValue}`,
        });
      }
    }
  }

  const asStringList = (val: unknown): string[] => (Array.isArray(val) ? val.map(String) : []);
  const baseCovExclude = new Set(asStringList(baseCov.exclude));
  for (const excl of asStringList(targetCov.exclude)) {
    if (!baseCovExclude.has(excl)) {
      findings.push({
        ruleId: "coverage.exclude",
        path: filePath,
        severity: "weakening",
        message: `New coverage exclusion added: ${excl}`,
      });
    }
  }
  const targetCovInclude = new Set(asStringList(targetCov.include));
  for (const inc of asStringList(baseCov.include)) {
    if (!targetCovInclude.has(inc)) {
      findings.push({
        ruleId: "coverage.include",
        path: filePath,
        severity: "weakening",
        message: `Coverage include pattern removed: ${inc}`,
      });
    }
  }

  const targetTestInclude = new Set(asStringList(targetTest.include));
  for (const inc of asStringList(baseTest.include)) {
    if (!targetTestInclude.has(inc)) {
      findings.push({
        ruleId: "vitest.test-scope",
        path: filePath,
        severity: "weakening",
        message: `Vitest test.include pattern removed: ${inc}`,
      });
    }
  }
  const baseTestExclude = new Set(asStringList(baseTest.exclude));
  for (const excl of asStringList(targetTest.exclude)) {
    if (!baseTestExclude.has(excl)) {
      findings.push({
        ruleId: "vitest.test-scope",
        path: filePath,
        severity: "weakening",
        message: `New Vitest test.exclude pattern added: ${excl}`,
      });
    }
  }
  const targetSetupFiles = new Set(asStringList(targetTest.setupFiles));
  for (const setup of asStringList(baseTest.setupFiles)) {
    if (!targetSetupFiles.has(setup)) {
      findings.push({
        ruleId: "vitest.setup-files",
        path: filePath,
        severity: "weakening",
        message: `Vitest setupFile removed: ${setup}`,
      });
    }
  }

  return findings;
}

function checkTsconfigDiff(baseText: string | null, targetText: string | null, filePath: string): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  if (targetText === null) {
    findings.push({
      ruleId: "tsconfig.removed",
      path: filePath,
      severity: "weakening",
      message: `${filePath} was removed`,
    });
    return findings;
  }
  if (baseText === null) return findings;
  let baseJson: unknown;
  let targetJson: unknown;
  try {
    baseJson = JSON.parse(baseText);
    targetJson = JSON.parse(targetText);
  } catch {
    findings.push({
      ruleId: "tsconfig.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: `${filePath} is not valid JSON`,
    });
    return findings;
  }
  if (!isRecord(baseJson) || !isRecord(targetJson)) return findings;
  const baseOpts = isRecord(baseJson.compilerOptions) ? baseJson.compilerOptions : {};
  const targetOpts = isRecord(targetJson.compilerOptions) ? targetJson.compilerOptions : {};
  if (baseJson.extends !== undefined && targetJson.extends !== baseJson.extends) {
    findings.push({
      ruleId: "tsconfig.extends",
      path: filePath,
      severity: "weakening",
      message: `TypeScript "extends" setting in ${filePath} was removed or altered`,
    });
  }
  const STRICT_FLAGS = [
    "strict",
    "noUncheckedIndexedAccess",
    "noImplicitAny",
    "strictNullChecks",
    "strictFunctionTypes",
    "strictBindCallApply",
    "strictPropertyInitialization",
    "noImplicitThis",
    "useUnknownInCatchVariables",
    "alwaysStrict",
  ] as const;
  for (const flag of STRICT_FLAGS) {
    if (
      (baseOpts[flag] === true && targetOpts[flag] !== true) ||
      (baseOpts[flag] !== false && targetOpts[flag] === false)
    ) {
      findings.push({
        ruleId: `tsconfig.${flag}`,
        path: filePath,
        severity: "weakening",
        message: `TypeScript compiler option "${flag}" was weakened in ${filePath}`,
      });
    }
  }
  const baseExcludes = new Set(Array.isArray(baseJson.exclude) ? baseJson.exclude.map(String) : []);
  for (const excl of Array.isArray(targetJson.exclude) ? targetJson.exclude.map(String) : []) {
    if (!baseExcludes.has(excl)) {
      findings.push({
        ruleId: "tsconfig.exclude",
        path: filePath,
        severity: "weakening",
        message: `New TypeScript exclude added in ${filePath}: ${excl}`,
      });
    }
  }
  const targetIncludes = new Set(Array.isArray(targetJson.include) ? targetJson.include.map(String) : []);
  for (const inc of Array.isArray(baseJson.include) ? baseJson.include.map(String) : []) {
    if (!targetIncludes.has(inc)) {
      findings.push({
        ruleId: "tsconfig.include",
        path: filePath,
        severity: "weakening",
        message: `TypeScript include removed from ${filePath}: ${inc}`,
      });
    }
  }
  return findings;
}

function splitChainedSteps(command: string): string[] {
  return command
    .split("&&")
    .map((part) => part.trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

function splitCommandClauses(command: string): string[] {
  return command
    .split(/&&|;/)
    .map((part) => part.trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

const BYPASS_COMMAND_RE = /(?:\|\||;)\s*(?:true\b|exit\s+0\b|:(?:\s|$)|echo\b)|--no-verify\b/;
const SHORT_CIRCUIT_STEP_RE = /^(?:exit\s+0|true|:|echo\b.*)$/;

function checkPackageJsonDiff(
  baseText: string | null,
  targetText: string | null,
  filePath: string,
): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  if (targetText === null || baseText === null) return findings;
  let baseJson: unknown;
  let targetJson: unknown;
  try {
    baseJson = JSON.parse(baseText);
    targetJson = JSON.parse(targetText);
  } catch {
    findings.push({
      ruleId: "package.ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "package.json is not valid JSON",
    });
    return findings;
  }
  if (!isRecord(baseJson) || !isRecord(targetJson)) return findings;
  const baseScripts = isRecord(baseJson.scripts) ? baseJson.scripts : {};
  const targetScripts = isRecord(targetJson.scripts) ? targetJson.scripts : {};

  for (const name of PROTECTED_SCRIPTS) {
    const baseCmd = typeof baseScripts[name] === "string" ? baseScripts[name] : null;
    const targetCmd = typeof targetScripts[name] === "string" ? targetScripts[name] : null;
    if (baseCmd === null) continue;
    if (targetCmd === null) {
      findings.push({
        ruleId: `verify.script.${name}`,
        path: filePath,
        severity: "weakening",
        message: `Protected npm script "${name}" was removed`,
      });
      continue;
    }
    if (BYPASS_COMMAND_RE.test(targetCmd) && !BYPASS_COMMAND_RE.test(baseCmd)) {
      findings.push({
        ruleId: `verify.script.${name}`,
        path: filePath,
        severity: "weakening",
        message: `Protected npm script "${name}" introduced a failure bypass`,
      });
      continue;
    }
    const baseSteps = splitChainedSteps(baseCmd);
    const targetSteps = splitChainedSteps(targetCmd);
    const baseClauses = splitCommandClauses(baseCmd);
    const targetClauses = splitCommandClauses(targetCmd);
    const baseHasShortCircuit = baseClauses.some((step) => SHORT_CIRCUIT_STEP_RE.test(step));
    if (
      targetClauses.length === 0 ||
      (!baseHasShortCircuit && targetClauses.some((step) => SHORT_CIRCUIT_STEP_RE.test(step)))
    ) {
      findings.push({
        ruleId: `verify.script.${name}`,
        path: filePath,
        severity: "weakening",
        message: `Protected npm script "${name}" contains a no-op or short-circuiting step`,
      });
      continue;
    }
    if (name === "verify" || name === "prepublishOnly" || name === "lint") {
      const targetStepSet = new Set(targetSteps);
      for (const step of baseSteps) {
        if (!targetStepSet.has(step)) {
          findings.push({
            ruleId: `verify.step.${name}`,
            path: filePath,
            severity: "weakening",
            message: `Verification step "${step}" was removed from npm script "${name}"`,
          });
        }
      }
    } else {
      const normalizedBase = baseCmd.trim().replace(/\s+/g, " ");
      const normalizedTarget = targetCmd.trim().replace(/\s+/g, " ");
      if (normalizedBase !== normalizedTarget) {
        const baseTokens = normalizedBase.split(" ");
        const targetTokenSet = new Set(normalizedTarget.split(" "));
        const missingBaseToken = baseTokens.some((tok) => !targetTokenSet.has(tok));
        findings.push({
          ruleId: `verify.script.${name}`,
          path: filePath,
          severity: missingBaseToken ? "weakening" : "ambiguous",
          message: missingBaseToken
            ? `Protected npm script "${name}" was weakened ("${normalizedBase}" -> "${normalizedTarget}")`
            : `Protected npm script "${name}" was modified and requires review`,
        });
      }
    }
  }
  return findings;
}

const CI_GATE_PATTERNS: ReadonlyArray<{ id: string; label: string; regex: RegExp }> = [
  { id: "ci.trigger-pr", label: "pull_request trigger", regex: /^\s*pull_request:/m },
  { id: "ci.trigger-push", label: "push trigger", regex: /^\s*push:/m },
  { id: "ci.fetch-depth", label: "fetch-depth: 0", regex: /\bfetch-depth:\s*0\b/ },
  { id: "ci.require-pty", label: "SGY_REQUIRE_PTY", regex: /\bSGY_REQUIRE_PTY\b/ },
  { id: "ci.node-floor", label: "node 22.15.0 floor", regex: /\b22\.15\.0\b/ },
  { id: "ci.verify", label: "npm run verify", regex: /\bnpm run verify\b/ },
  { id: "ci.guardrails", label: "npm run check:guardrails", regex: /\bnpm run check:guardrails\b/ },
  { id: "ci.lint", label: "npm run lint", regex: /\bnpm run lint\b/ },
  { id: "ci.typecheck", label: "npm run typecheck", regex: /\bnpm run typecheck\b/ },
  { id: "ci.build", label: "npm run build", regex: /\bnpm run build\b/ },
  { id: "ci.test", label: "npm test", regex: /\bnpm test\b/ },
  { id: "ci.coverage", label: "npm run coverage", regex: /\bnpm run coverage\b/ },
  { id: "ci.probe-mcp", label: "npm run probe:mcp", regex: /\bnpm run probe:mcp\b/ },
  { id: "ci.smoke-pilot", label: "npm run smoke:pilot", regex: /\bnpm run smoke:pilot\b/ },
  { id: "ci.tarball-smoke", label: "npm pack tarball smoke", regex: /\bnpm pack\b/ },
  { id: "ci.no-color", label: "NO_COLOR", regex: /\bNO_COLOR:\s*"1"/ },
  { id: "ci.os-ubuntu", label: "ubuntu-latest", regex: /\bubuntu-latest\b/ },
  { id: "ci.os-macos", label: "macos-latest", regex: /\bmacos-latest\b/ },
  { id: "ci.os-windows", label: "windows-latest", regex: /\bwindows-latest\b/ },
];

function stripYamlComments(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
        else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

function stripYamlQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitYamlFlowItems(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        items.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  items.push(inner.slice(start).trim());
  return items.filter(Boolean);
}

function parseYamlFlowScalarList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return splitYamlFlowItems(inner).map(stripYamlQuotes).filter(Boolean);
}

function parseYamlFlowObject(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const out: Record<string, string> = {};
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return out;
  for (const part of splitYamlFlowItems(inner)) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const key = stripYamlQuotes(part.slice(0, colon));
    const val = stripYamlQuotes(part.slice(colon + 1));
    if (key && val) out[key] = val;
  }
  return out;
}

interface ExtractedCiMatrix {
  readonly nodes: ReadonlySet<string>;
  readonly oses: ReadonlySet<string>;
  readonly cells: ReadonlySet<string>;
}

function extractCiMatrixSummary(activeYaml: string): ExtractedCiMatrix {
  const nodes = new Set<string>();
  const oses = new Set<string>();
  const cells = new Set<string>();
  const lines = activeYaml.split("\n");

  const indentOf = (line: string) => line.length - line.trimStart().length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!/^\s*matrix:\s*$/.test(line)) continue;
    const matrixIndent = indentOf(line);
    const blockLines: Array<{ indent: number; trimmed: string }> = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      const trimmed = next.trim();
      if (!trimmed) {
        j += 1;
        continue;
      }
      const ind = indentOf(next);
      if (ind <= matrixIndent) break;
      blockLines.push({ indent: ind, trimmed });
      j += 1;
    }
    i = j - 1;
    if (blockLines.length === 0) continue;

    const axisIndent = blockLines[0]!.indent;
    const axes = new Map<string, string[]>();
    const includes: Array<Record<string, string>> = [];
    const excludes: Array<Record<string, string>> = [];

    let currentKey: string | null = null;
    let currentObjList: Array<Record<string, string>> | null = null;
    let currentObj: Record<string, string> | null = null;

    for (const entry of blockLines) {
      if (entry.indent === axisIndent && !entry.trimmed.startsWith("-")) {
        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(entry.trimmed);
        if (!kv) {
          currentKey = null;
          currentObjList = null;
          currentObj = null;
          continue;
        }
        const key = kv[1]!;
        const rest = kv[2]!.trim();
        currentKey = key;
        currentObj = null;
        if (key === "include" || key === "exclude") {
          currentObjList = key === "include" ? includes : excludes;
          if (rest.startsWith("[") && rest.endsWith("]")) {
            for (const item of splitYamlFlowItems(rest.slice(1, -1))) {
              const obj = parseYamlFlowObject(item);
              if (obj) currentObjList.push(obj);
            }
          }
        } else {
          currentObjList = null;
          if (rest) {
            const flowList = parseYamlFlowScalarList(rest);
            axes.set(key, flowList ?? [stripYamlQuotes(rest)]);
          } else {
            axes.set(key, []);
          }
        }
        continue;
      }

      if (currentObjList) {
        if (entry.trimmed.startsWith("-")) {
          const afterDash = entry.trimmed.slice(1).trim();
          const flowObj = parseYamlFlowObject(afterDash);
          if (flowObj) {
            currentObjList.push(flowObj);
            currentObj = flowObj;
          } else {
            currentObj = {};
            currentObjList.push(currentObj);
            const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(afterDash);
            if (kv) currentObj[kv[1]!] = stripYamlQuotes(kv[2]!);
          }
        } else if (currentObj) {
          const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(entry.trimmed);
          if (kv) currentObj[kv[1]!] = stripYamlQuotes(kv[2]!);
        }
        continue;
      }

      if (currentKey && entry.trimmed.startsWith("-")) {
        const val = stripYamlQuotes(entry.trimmed.slice(1));
        if (val) {
          const list = axes.get(currentKey) ?? [];
          list.push(val);
          axes.set(currentKey, list);
        }
      }
    }

    const osList = axes.get("os") ?? [];
    const nodeList = axes.get("node") ?? axes.get("node-version") ?? [];
    const isExcluded = (candidate: Record<string, string>) =>
      excludes.some((rule) => {
        const entries = Object.entries(rule);
        return entries.length > 0 && entries.every(([k, v]) => candidate[k] === v);
      });

    if (osList.length > 0 && nodeList.length > 0) {
      for (const osVal of osList) {
        for (const nodeVal of nodeList) {
          if (isExcluded({ os: osVal, node: nodeVal }) || isExcluded({ os: osVal, "node-version": nodeVal })) continue;
          oses.add(osVal);
          nodes.add(nodeVal);
          cells.add(`${osVal}::${nodeVal}`);
        }
      }
    } else {
      for (const osVal of osList) {
        if (!isExcluded({ os: osVal })) oses.add(osVal);
      }
      for (const nodeVal of nodeList) {
        if (!isExcluded({ node: nodeVal }) && !isExcluded({ "node-version": nodeVal })) nodes.add(nodeVal);
      }
    }

    for (const inc of includes) {
      const incOs = inc.os;
      const incNode = inc.node ?? inc["node-version"];
      if (incOs) oses.add(incOs);
      if (incNode) nodes.add(incNode);
      if (incOs && incNode) cells.add(`${incOs}::${incNode}`);
    }
  }

  return { nodes, oses, cells };
}

function checkCiWorkflowDiff(baseText: string | null, targetText: string | null, filePath: string): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  if (targetText === null) {
    findings.push({
      ruleId: "ci.workflow-removed",
      path: filePath,
      severity: "weakening",
      message: `${filePath} was removed`,
    });
    return findings;
  }
  if (baseText === null) return findings;

  const baseActive = stripYamlComments(baseText);
  const targetActive = stripYamlComments(targetText);

  for (const gate of CI_GATE_PATTERNS) {
    if (gate.regex.test(baseActive) && !gate.regex.test(targetActive)) {
      findings.push({
        ruleId: gate.id,
        path: filePath,
        severity: "weakening",
        message: `CI gate "${gate.label}" was removed from ${filePath}`,
      });
    }
  }

  const baseMatrix = extractCiMatrixSummary(baseActive);
  const targetMatrix = extractCiMatrixSummary(targetActive);
  const missingNodes = new Set<string>();
  const missingOses = new Set<string>();
  for (const nodeVal of baseMatrix.nodes) {
    if (!targetMatrix.nodes.has(nodeVal)) {
      missingNodes.add(nodeVal);
      findings.push({
        ruleId: `ci.matrix-node.${nodeVal}`,
        path: filePath,
        severity: "weakening",
        message: `CI matrix Node version "${nodeVal}" was removed from ${filePath}`,
      });
    }
  }
  for (const osVal of baseMatrix.oses) {
    if (!targetMatrix.oses.has(osVal)) {
      missingOses.add(osVal);
      findings.push({
        ruleId: `ci.matrix-os.${osVal}`,
        path: filePath,
        severity: "weakening",
        message: `CI matrix OS "${osVal}" was removed from ${filePath}`,
      });
    }
  }
  for (const cell of baseMatrix.cells) {
    if (!targetMatrix.cells.has(cell)) {
      const [osVal, nodeVal] = cell.split("::");
      if (!osVal || !nodeVal || missingOses.has(osVal) || missingNodes.has(nodeVal)) continue;
      findings.push({
        ruleId: `ci.matrix-cell.${osVal}.${nodeVal}`,
        path: filePath,
        severity: "weakening",
        message: `CI matrix cell "${osVal} / node ${nodeVal}" was removed or excluded from ${filePath}`,
      });
    }
  }
  const countMatches = (text: string, re: RegExp) => (text.match(re) ?? []).length;
  if (
    countMatches(targetActive, /\bcontinue-on-error:\s*true\b/g) >
    countMatches(baseActive, /\bcontinue-on-error:\s*true\b/g)
  ) {
    findings.push({
      ruleId: "ci.continue-on-error",
      path: filePath,
      severity: "weakening",
      message: `Added continue-on-error: true in ${filePath}`,
    });
  }
  const disabledIfRe = /^\s*(?:-\s+)?if:\s*(?:\$\{\{\s*(?:false|0)\s*\}\}|false|0)\s*$/gim;
  if (countMatches(targetActive, disabledIfRe) > countMatches(baseActive, disabledIfRe)) {
    findings.push({
      ruleId: "ci.step-disabled",
      path: filePath,
      severity: "weakening",
      message: `Added disabled step (if: false) in ${filePath}`,
    });
  }
  const ciRunBypassRe = /^\s*(?:-\s+)?run:.*\|\|\s*(?:true\b|exit\s+0\b|:(?:\s|$))/gm;
  if (countMatches(targetActive, ciRunBypassRe) > countMatches(baseActive, ciRunBypassRe)) {
    findings.push({
      ruleId: "ci.command-bypass",
      path: filePath,
      severity: "weakening",
      message: `Added failure-ignoring shell bypass (|| true / || :) in ${filePath}`,
    });
  }
  if (/\bverify:live\b/.test(targetActive)) {
    findings.push({
      ruleId: "ci.live-disallowed",
      path: filePath,
      severity: "weakening",
      message: `CI must remain offline with respect to agy (found verify:live in ${filePath})`,
    });
  }
  return findings;
}

interface SourceAstMetrics {
  readonly suppressionCount: number;
  readonly skipOrOnlyCount: number;
  readonly usesFakeAgy: boolean;
  readonly invariantErrorAssertions: number;
  readonly invariantErrorPushes: number;
  readonly invariantViolationStatements: number;
  readonly hasOnInvariantViolationAssign: boolean;
  readonly hasExpectSoftCall: boolean;
  readonly assertInvariantsCalls: number;
  readonly checkInvariantsCalls: number;
  readonly hasAssertInvariantsMethod: boolean;
  readonly hasCheckInvariantsMethod: boolean;
  readonly checkInvariantsCallsFindViolation: boolean;
  readonly sessionViolationCalls: number;
  readonly orchestratorViolationCalls: number;
  readonly maxLineCapLimit: number | null;
  readonly testTitles: ReadonlySet<string>;
}

function memberPropertyName(node: Node, computed: boolean): string | null {
  if (!computed && node.type === "Identifier") return node.name;
  if (computed && node.type === "StringLiteral") return node.value;
  return null;
}

function unwrapExpression(node: Node): Node {
  let current = node;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function isNonEmptyStringNode(node: Node): boolean {
  const inner = unwrapExpression(node);
  if (inner.type === "StringLiteral") return inner.value.trim().length > 0;
  if (inner.type === "TemplateLiteral") {
    return inner.expressions.length > 0 || inner.quasis.some((q) => (q.value.cooked ?? q.value.raw).trim().length > 0);
  }
  if (inner.type === "BinaryExpression" && inner.operator === "+") {
    return isNonEmptyStringNode(inner.left) || isNonEmptyStringNode(inner.right);
  }
  return false;
}

function countViolationReturnStrings(node: Node | null | undefined): number {
  if (!node) return 0;
  const inner = unwrapExpression(node);
  if (isNonEmptyStringNode(inner)) return 1;
  if (inner.type === "ConditionalExpression") {
    return countViolationReturnStrings(inner.consequent) + countViolationReturnStrings(inner.alternate);
  }
  if (inner.type === "LogicalExpression") {
    return countViolationReturnStrings(inner.left) + countViolationReturnStrings(inner.right);
  }
  return 0;
}

function countNodeViolationStatements(
  root: Node,
  localFnNames: ReadonlySet<string>,
  selfName?: string,
): {
  count: number;
  refs: Set<string>;
} {
  let count = 0;
  const refs = new Set<string>();
  traverseFast(root, (node) => {
    if (node.type === "ThrowStatement") {
      count += 1;
    } else if (node.type === "ReturnStatement") {
      count += countViolationReturnStrings(node.argument);
    } else if (node.type === "CallExpression") {
      if (node.callee.type === "Identifier" && node.callee.name === "reportViolation") {
        count += 1;
      } else if (node.callee.type === "MemberExpression") {
        const chain = collectMemberChain(node.callee);
        if (chain && chain.at(-2) === "violations" && chain.at(-1) === "push") {
          count += 1;
        }
      }
    } else if (node.type === "Identifier" && node.name !== selfName && localFnNames.has(node.name)) {
      refs.add(node.name);
    }
  });
  return { count, refs };
}

function countReachableInvariantViolations(body: readonly Node[]): number {
  const localFns = new Map<string, Node>();
  const roots: Node[] = [];

  for (const stmt of body) {
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
      localFns.set(stmt.id.name, stmt);
      continue;
    }
    if (stmt.type === "VariableDeclaration") {
      const fnDecls: Array<[string, Node]> = [];
      let allLocalFns = stmt.declarations.length > 0;
      for (const decl of stmt.declarations) {
        if (
          decl.id.type === "Identifier" &&
          decl.init &&
          (decl.init.type === "ArrowFunctionExpression" || decl.init.type === "FunctionExpression")
        ) {
          fnDecls.push([decl.id.name, decl.init]);
        } else {
          allLocalFns = false;
        }
      }
      if (allLocalFns) {
        for (const [name, init] of fnDecls) localFns.set(name, init);
        continue;
      }
    }
    roots.push(stmt);
  }

  const localFnNames = new Set(localFns.keys());
  let total = 0;
  const queue: string[] = [];
  const visited = new Set<string>();

  for (const root of roots) {
    const stats = countNodeViolationStatements(root, localFnNames);
    total += stats.count;
    for (const ref of stats.refs) {
      if (!visited.has(ref)) {
        visited.add(ref);
        queue.push(ref);
      }
    }
  }

  while (queue.length > 0) {
    const name = queue.shift()!;
    const fnNode = localFns.get(name);
    if (!fnNode) continue;
    const stats = countNodeViolationStatements(fnNode, localFnNames, name);
    total += stats.count;
    for (const ref of stats.refs) {
      if (!visited.has(ref)) {
        visited.add(ref);
        queue.push(ref);
      }
    }
  }

  return total;
}

function collectMemberChain(node: Node): string[] | null {
  if (node.type === "Identifier") return [node.name];
  if (node.type === "MemberExpression") {
    const left = collectMemberChain(node.object);
    const prop = memberPropertyName(node.property, node.computed);
    if (left && prop) return [...left, prop];
  }
  return null;
}

function methodCallsViolationCheck(body: Node): boolean {
  let found = false;
  traverseFast(body, (node) => {
    if (found || node.type !== "CallExpression") return;
    if (node.callee.type === "Identifier") {
      if (node.callee.name === "sessionViolation" || node.callee.name === "orchestratorViolation") {
        found = true;
      }
    } else if (node.callee.type === "MemberExpression") {
      const prop = memberPropertyName(node.callee.property, node.callee.computed);
      if (prop === "findViolation" || prop === "sessionViolation" || prop === "orchestratorViolation") {
        found = true;
      }
    }
  });
  return found;
}

function analyzeSourceAst(text: string, filePath: string): SourceAstMetrics | null {
  try {
    const ast = parse(text, {
      sourceFilename: filePath,
      sourceType: "unambiguous",
      createImportExpressions: true,
      plugins: JSX_RE.test(filePath) ? ["typescript", "jsx"] : ["typescript"],
    });
    let suppressionCount = 0;
    for (const comment of ast.comments ?? []) {
      if (INLINE_SUPPRESSION_RE.test(comment.value)) suppressionCount += 1;
    }

    let skipOrOnlyCount = 0;
    let usesFakeAgy = false;
    let invariantErrorAssertions = 0;
    let invariantErrorPushes = 0;
    const invariantViolationStatements = countReachableInvariantViolations(ast.program.body);
    let hasOnInvariantViolationAssign = false;
    let hasExpectSoftCall = false;
    let assertInvariantsCalls = 0;
    let checkInvariantsCalls = 0;
    let hasAssertInvariantsMethod = false;
    let hasCheckInvariantsMethod = false;
    let checkInvariantsCallsFindViolation = false;
    let sessionViolationCalls = 0;
    let orchestratorViolationCalls = 0;
    let maxLineCapLimit: number | null = null;
    const testTitles = new Set<string>();

    traverseFast(ast, (node) => {
      if (node.type === "Identifier" && (node.name === "createConnectedClient" || node.name === "FakeAgyServer")) {
        usesFakeAgy = true;
      }
      if (node.type === "ClassMethod" || node.type === "ObjectMethod") {
        const keyName = memberPropertyName(node.key, node.computed);
        if (keyName === "assertInvariants") hasAssertInvariantsMethod = true;
        if (keyName === "checkInvariants") {
          hasCheckInvariantsMethod = true;
          if (methodCallsViolationCheck(node.body)) checkInvariantsCallsFindViolation = true;
        }
      }
      if (
        node.type === "AssignmentExpression" &&
        node.left.type === "MemberExpression" &&
        memberPropertyName(node.left.property, node.left.computed) === "onInvariantViolation"
      ) {
        hasOnInvariantViolationAssign = true;
      }
      if (
        node.type === "BinaryExpression" &&
        (node.operator === ">=" || node.operator === ">") &&
        node.left.type === "Identifier" &&
        node.left.name === "lines" &&
        node.right.type === "NumericLiteral"
      ) {
        maxLineCapLimit = maxLineCapLimit === null ? node.right.value : Math.max(maxLineCapLimit, node.right.value);
      }
      if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
        if (node.property.name === "invariantErrors") invariantErrorAssertions += 1;
        if (node.property.name === "assertInvariants") assertInvariantsCalls += 1;
      }
      if (node.type === "CallExpression") {
        const { callee } = node;
        if (callee.type === "Identifier") {
          if (["xit", "xdescribe", "xtest", "fit", "fdescribe", "ftest"].includes(callee.name)) {
            skipOrOnlyCount += 1;
          }
          if (callee.name === "assertInvariants") assertInvariantsCalls += 1;
          if (callee.name === "sessionViolation") sessionViolationCalls += 1;
          if (callee.name === "orchestratorViolation") orchestratorViolationCalls += 1;
          if (["it", "test", "describe"].includes(callee.name) && node.arguments[0]?.type === "StringLiteral") {
            testTitles.add(node.arguments[0].value);
          }
        } else if (callee.type === "MemberExpression") {
          const prop = memberPropertyName(callee.property, callee.computed);
          if (callee.object.type === "ThisExpression" && prop === "checkInvariants") {
            checkInvariantsCalls += 1;
          }
          if (prop === "sessionViolation") sessionViolationCalls += 1;
          if (prop === "orchestratorViolation") orchestratorViolationCalls += 1;
          const chain = collectMemberChain(callee);
          if (chain) {
            if (chain[0] === "expect" && chain[1] === "soft") hasExpectSoftCall = true;
            if (chain.at(-2) === "invariantErrors" && chain.at(-1) === "push") invariantErrorPushes += 1;
            if (["it", "test", "describe"].includes(chain[0]!)) {
              const mods = chain.slice(1);
              if (
                mods.some((m) => m === "skip" || m === "only" || m === "todo") ||
                (mods.includes("skipIf") &&
                  node.arguments[0]?.type === "BooleanLiteral" &&
                  node.arguments[0].value === true) ||
                (mods.includes("runIf") &&
                  node.arguments[0]?.type === "BooleanLiteral" &&
                  node.arguments[0].value === false)
              ) {
                skipOrOnlyCount += 1;
              }
            }
          }
        } else if (
          callee.type === "CallExpression" &&
          callee.callee.type === "MemberExpression" &&
          memberPropertyName(callee.callee.property, callee.callee.computed) === "each"
        ) {
          const chain = collectMemberChain(callee.callee);
          if (chain && ["it", "test", "describe"].includes(chain[0]!)) {
            if (chain.some((m) => m === "skip" || m === "only")) skipOrOnlyCount += 1;
            if (node.arguments[0]?.type === "StringLiteral") testTitles.add(node.arguments[0].value);
          }
        }
      }
    });

    return {
      suppressionCount,
      skipOrOnlyCount,
      usesFakeAgy,
      invariantErrorAssertions,
      invariantErrorPushes,
      invariantViolationStatements,
      hasOnInvariantViolationAssign,
      hasExpectSoftCall,
      assertInvariantsCalls,
      checkInvariantsCalls,
      hasAssertInvariantsMethod,
      hasCheckInvariantsMethod,
      checkInvariantsCallsFindViolation,
      sessionViolationCalls,
      orchestratorViolationCalls,
      maxLineCapLimit,
      testTitles,
    };
  } catch {
    return null;
  }
}

const REQUIRED_POLICY_TEST_SUBSTRINGS = [
  "keeps every src file under 1000 lines",
  "layer checker:",
  "keeps overlay key hints",
  "rejects unchecked brand casts",
  "rejects a deliberately bad ID",
];

function checkProtectedPolicyAndCode(
  change: ChangedFile,
  baseText: string | null,
  targetText: string | null,
): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  const effectivePath = change.path;
  const basePath = change.oldPath ?? change.path;

  if (CHECKER_PATHS.has(basePath) && baseText !== null) {
    if (change.status === "D") {
      findings.push({
        ruleId: "checker.self-edit",
        path: basePath,
        severity: "weakening",
        message: `Guardrail checker file ${basePath} was deleted`,
      });
      return findings;
    }
    if (change.status === "R") {
      findings.push({
        ruleId: "checker.self-edit",
        path: effectivePath,
        severity: "weakening",
        message: `Guardrail checker file was renamed (${basePath} -> ${effectivePath})`,
      });
      return findings;
    }
    findings.push({
      ruleId: "checker.self-edit",
      path: effectivePath,
      severity: "ambiguous",
      message: `Guardrail checker file ${effectivePath} was modified and requires review`,
    });
  }

  if (PROTECTED_INVARIANT_PATHS.has(basePath)) {
    if (change.status === "D") {
      findings.push({
        ruleId: "policy.file-removed",
        path: basePath,
        severity: "weakening",
        message: `Protected invariant/policy file ${basePath} was deleted`,
      });
      return findings;
    }
    if (change.status === "R") {
      findings.push({
        ruleId: "policy.file-renamed",
        path: effectivePath,
        severity: "weakening",
        message: `Protected invariant/policy file was renamed (${basePath} -> ${effectivePath})`,
      });
    }
  }

  if (change.status === "D" && TEST_FILE_RE.test(basePath)) {
    findings.push({
      ruleId: "test.file-deleted",
      path: basePath,
      severity: "weakening",
      message: `Test file ${basePath} was deleted`,
    });
    return findings;
  }

  if (change.status === "R" && TEST_FILE_RE.test(basePath) && !TEST_FILE_RE.test(effectivePath)) {
    findings.push({
      ruleId: "test.renamed-out-of-suite",
      path: effectivePath,
      severity: "weakening",
      message: `Test file ${basePath} was renamed to ${effectivePath}, outside Vitest discovery`,
    });
  }

  if (targetText === null || !JS_TS_RE.test(effectivePath)) return findings;

  const targetMetrics = analyzeSourceAst(targetText, effectivePath);
  const baseMetrics = baseText !== null ? analyzeSourceAst(baseText, basePath) : null;

  if (!targetMetrics) {
    if (
      PROTECTED_INVARIANT_PATHS.has(basePath) ||
      basePath === "src/store/session-store.ts" ||
      basePath === "src/acp/orchestrator.ts"
    ) {
      findings.push({
        ruleId: "policy.ambiguous",
        path: effectivePath,
        severity: "ambiguous",
        message: `Protected file ${effectivePath} could not be parsed for static verification`,
      });
    }
    return findings;
  }

  const baseSuppressions = baseMetrics?.suppressionCount ?? 0;
  if (targetMetrics.suppressionCount > baseSuppressions) {
    findings.push({
      ruleId: "lint.inline-suppression",
      path: effectivePath,
      severity: "weakening",
      message: `Added ${targetMetrics.suppressionCount - baseSuppressions} inline lint/type suppression comment(s) in ${effectivePath}`,
    });
  }

  if (TEST_FILE_RE.test(effectivePath)) {
    const baseSkips = baseMetrics?.skipOrOnlyCount ?? 0;
    if (targetMetrics.skipOrOnlyCount > baseSkips) {
      findings.push({
        ruleId: "test.skip-or-only",
        path: effectivePath,
        severity: "weakening",
        message: `Added skipped or focused test (.skip/.only) in ${effectivePath}`,
      });
    }
    if (
      baseMetrics &&
      baseMetrics.usesFakeAgy &&
      targetMetrics.usesFakeAgy &&
      targetMetrics.invariantErrorAssertions < baseMetrics.invariantErrorAssertions
    ) {
      findings.push({
        ruleId: "fake-agy.assertion-removed",
        path: effectivePath,
        severity: "weakening",
        message: `Removed fake-agy invariantErrors assertion(s) in ${effectivePath} (${baseMetrics.invariantErrorAssertions} -> ${targetMetrics.invariantErrorAssertions})`,
      });
    }
  }

  if (basePath === "tests/helpers/setup.ts" && baseMetrics) {
    if (baseMetrics.hasOnInvariantViolationAssign && !targetMetrics.hasOnInvariantViolationAssign) {
      findings.push({
        ruleId: "invariant.setup-weakened",
        path: effectivePath,
        severity: "weakening",
        message: "Removed onInvariantViolation wiring from tests/helpers/setup.ts",
      });
    }
    if (baseMetrics.hasExpectSoftCall && !targetMetrics.hasExpectSoftCall) {
      findings.push({
        ruleId: "invariant.setup-weakened",
        path: effectivePath,
        severity: "weakening",
        message: "Removed expect.soft invariant assertion from tests/helpers/setup.ts",
      });
    }
  }

  if (basePath === "tests/helpers/fake-agy.ts" && baseMetrics) {
    if (targetMetrics.invariantErrorPushes < baseMetrics.invariantErrorPushes) {
      findings.push({
        ruleId: "fake-agy.invariant-weakened",
        path: effectivePath,
        severity: "weakening",
        message: `Removed FakeAgyServer invariantErrors.push checks (${baseMetrics.invariantErrorPushes} -> ${targetMetrics.invariantErrorPushes})`,
      });
    }
  }

  if (
    (basePath === "src/store/session-invariants.ts" || basePath === "src/acp/orchestrator-invariants.ts") &&
    baseMetrics
  ) {
    if (targetMetrics.invariantViolationStatements < baseMetrics.invariantViolationStatements) {
      findings.push({
        ruleId: "invariant.check-weakened",
        path: effectivePath,
        severity: "weakening",
        message: `Reduced invariant violation checks in ${effectivePath} (${baseMetrics.invariantViolationStatements} -> ${targetMetrics.invariantViolationStatements})`,
      });
    }
  }

  const invariantHookSpec =
    basePath === "src/store/session-store.ts"
      ? {
          ruleId: "invariant.store-hook-removed",
          violationName: "sessionViolation",
          baseViolationCalls: baseMetrics?.sessionViolationCalls ?? 0,
          targetViolationCalls: targetMetrics.sessionViolationCalls,
        }
      : basePath === "src/acp/orchestrator.ts"
        ? {
            ruleId: "invariant.orchestrator-hook-removed",
            violationName: "orchestratorViolation",
            baseViolationCalls: baseMetrics?.orchestratorViolationCalls ?? 0,
            targetViolationCalls: targetMetrics.orchestratorViolationCalls,
          }
        : null;

  if (invariantHookSpec && baseMetrics) {
    if (targetMetrics.assertInvariantsCalls < baseMetrics.assertInvariantsCalls) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `Removed assertInvariants call(s) from ${effectivePath}`,
      });
    }
    if (targetMetrics.checkInvariantsCalls < baseMetrics.checkInvariantsCalls) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `Removed this.checkInvariants call(s) from ${effectivePath} (${baseMetrics.checkInvariantsCalls} -> ${targetMetrics.checkInvariantsCalls})`,
      });
    }
    if (baseMetrics.hasAssertInvariantsMethod && !targetMetrics.hasAssertInvariantsMethod) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `Removed assertInvariants method from ${effectivePath}`,
      });
    }
    if (baseMetrics.hasCheckInvariantsMethod && !targetMetrics.hasCheckInvariantsMethod) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `Removed checkInvariants method from ${effectivePath}`,
      });
    } else if (baseMetrics.checkInvariantsCallsFindViolation && !targetMetrics.checkInvariantsCallsFindViolation) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `checkInvariants in ${effectivePath} no longer runs violation checks`,
      });
    }
    if (invariantHookSpec.targetViolationCalls < invariantHookSpec.baseViolationCalls) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `Removed ${invariantHookSpec.violationName} call(s) from ${effectivePath}`,
      });
    }
  }

  if (basePath === "tests/acp/subprocess-policy.test.ts" && baseMetrics && baseText !== null) {
    for (const required of REQUIRED_POLICY_TEST_SUBSTRINGS) {
      const hadInBase = [...baseMetrics.testTitles].some((title) => title.includes(required));
      const hasInTarget = [...targetMetrics.testTitles].some((title) => title.includes(required));
      if (hadInBase && !hasInTarget) {
        findings.push({
          ruleId: "policy.static-check-removed",
          path: effectivePath,
          severity: "weakening",
          message: `Removed static policy test matching "${required}" from ${effectivePath}`,
        });
      }
    }
    if (
      baseMetrics.maxLineCapLimit !== null &&
      (targetMetrics.maxLineCapLimit === null || targetMetrics.maxLineCapLimit > baseMetrics.maxLineCapLimit)
    ) {
      findings.push({
        ruleId: "policy.line-cap-weakened",
        path: effectivePath,
        severity: "weakening",
        message: "The 1000-line source file cap in tests/acp/subprocess-policy.test.ts was raised or removed",
      });
    }
  }

  return findings;
}

export function parseGuardrailOverrides(
  markdown: string,
  filePath: string,
): { entries: GuardrailOverrideEntry[]; errors: GuardrailOverrideError[] } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: GuardrailOverrideEntry[] = [];
  const errors: GuardrailOverrideError[] = [];

  let activeFence: { char: string; count: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!activeFence) {
      const openMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        activeFence = { char: openMatch[1]![0]!, count: openMatch[1]!.length };
        continue;
      }
    } else {
      const closeRe = new RegExp(`^\\s{0,3}${activeFence.char}{${activeFence.count},}\\s*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
      continue;
    }

    const headerMatch = /^\s*(?:[-*]\s+)?Guardrail-Override:\s*(.*)$/.exec(line);
    if (!headerMatch) continue;

    const startLine = i + 1;
    const fields = new Map<string, string>();
    const inlineRest = headerMatch[1]!.trim();
    if (inlineRest) {
      for (const segment of inlineRest.split(";")) {
        const kv = /^([a-z-]+)\s*:\s*(.+)$/.exec(segment.trim());
        if (kv) fields.set(kv[1]!.toLowerCase(), kv[2]!.trim());
      }
    }

    let j = i + 1;
    while (j < lines.length) {
      const nextLine = lines[j]!;
      if (/^\s*$/.test(nextLine) || /^\s*#/.test(nextLine) || /^\s*(?:`{3,}|~{3,})/.test(nextLine)) break;
      if (/^\s*(?:[-*]\s+)?Guardrail-Override:/i.test(nextLine)) break;
      const kv = /^\s*(?:[-*]\s+)?([a-z-]+)\s*:\s*(.*)$/i.exec(nextLine);
      if (!kv) break;
      fields.set(kv[1]!.toLowerCase(), kv[2]!.trim());
      j += 1;
    }
    i = j - 1;

    const rule = fields.get("rule") ?? "";
    const change = fields.get("change") ?? "";
    const reason = fields.get("reason") ?? "";
    const compensatingTest = fields.get("compensating-test") ?? "";

    const missing = (
      [
        ["rule", rule],
        ["change", change],
        ["reason", reason],
        ["compensating-test", compensatingTest],
      ] as const
    ).filter(([, v]) => !v || PLACEHOLDER_RE.test(v));

    if (missing.length > 0) {
      errors.push({
        filePath,
        line: startLine,
        message: `Guardrail-Override is missing or uses a blank/placeholder value for: ${missing.map(([k]) => k).join(", ")}`,
      });
      continue;
    }
    if (rule === "*" || rule.toLowerCase() === "all" || change === "*" || change.toLowerCase() === "all") {
      errors.push({
        filePath,
        line: startLine,
        message: "Guardrail-Override must be scoped to a specific rule and file path (wildcards are rejected)",
      });
      continue;
    }
    if (reason.length < 12) {
      errors.push({
        filePath,
        line: startLine,
        message: "Guardrail-Override reason is too brief to justify a weakening",
      });
      continue;
    }

    entries.push({
      filePath,
      line: startLine,
      rule,
      change: change.replaceAll("\\", "/"),
      reason,
      compensatingTest,
    });
  }

  return { entries, errors };
}

function overrideIdentity(
  entry: Pick<GuardrailOverrideEntry, "rule" | "change" | "reason" | "compensatingTest">,
): string {
  return `${entry.rule}\0${entry.change}\0${entry.reason}\0${entry.compensatingTest}`;
}

async function validateCompensatingTest(
  repoRoot: string,
  target: ComparisonTarget,
  compensatingTest: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const pathMatch = /^(tests\/[^\s:"'`]+\.test\.tsx?)/.exec(compensatingTest.trim());
  if (!pathMatch) {
    return `compensating-test must reference a Vitest file under tests/**/*.test.{ts,tsx} with a quoted test title (got "${compensatingTest}")`;
  }
  const testPath = pathMatch[1]!.replaceAll("\\", "/");
  const content = await readTargetFileText(repoRoot, target, testPath, env);
  if (content === null) {
    return `compensating-test file does not exist in target tree: ${testPath}`;
  }
  const titleMatch = /"([^"]+)"|'([^']+)'/.exec(compensatingTest.slice(pathMatch[0].length));
  const title = titleMatch?.[1] ?? titleMatch?.[2];
  if (!title || title.trim().length < 4) {
    return `compensating-test must include a quoted test title (>= 4 chars) from ${testPath}`;
  }
  const metrics = analyzeSourceAst(content, testPath);
  if (!metrics) {
    return `compensating-test file could not be parsed: ${testPath}`;
  }
  const matched = [...metrics.testTitles].some((candidate) => candidate.includes(title));
  if (!matched) {
    return `compensating-test title "${title}" was not found among test/describe titles in ${testPath}`;
  }
  return null;
}

async function listUnchangedReviewFiles(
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

async function readTargetPackageVersion(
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

export async function runGuardrailsDiffCheck(options: GuardrailCheckOptions = {}): Promise<GuardrailDiffReport> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const comparison = await resolveComparison(options);
  if (!comparison.ok) {
    return {
      ok: false,
      exitCode: 2,
      comparison,
      changedFiles: [],
      findings: [],
      overriddenFindings: [],
      unapprovedFindings: [],
      overrideErrors: [],
      error: `${comparison.reason}\n${comparison.instructions}`,
    };
  }

  let changedFiles: ChangedFile[];
  try {
    changedFiles = await collectChangedFiles(repoRoot, comparison, env);
  } catch (error) {
    return {
      ok: false,
      exitCode: 1,
      comparison,
      changedFiles: [],
      findings: [],
      overriddenFindings: [],
      unapprovedFindings: [],
      overrideErrors: [],
      error: errorMessage(error),
    };
  }

  const findings: GuardrailFinding[] = [];
  const reviewFileDiffs: ReviewFileDiffEntry[] = [];

  for (const change of changedFiles) {
    const basePath = change.oldPath ?? change.path;
    const baseText = change.status === "A" ? null : await readBaseFileText(repoRoot, comparison.baseSha, basePath, env);
    const targetText =
      change.status === "D" ? null : await readTargetFileText(repoRoot, comparison.target, change.path, env);

    if (isReviewMarkdownPath(change.path)) {
      reviewFileDiffs.push({
        relPath: change.path,
        baseContent: baseText,
        targetContent: targetText,
      });
    } else if (change.oldPath && isReviewMarkdownPath(change.oldPath)) {
      reviewFileDiffs.push({
        relPath: change.oldPath,
        baseContent: baseText,
        targetContent: null,
      });
    }

    if (basePath === "biome.json" || change.path === "biome.json") {
      findings.push(
        ...checkBiomeDiff(
          baseText,
          change.status === "R" && basePath === "biome.json" ? null : targetText,
          change.path,
        ),
      );
    } else if (basePath === "vitest.config.ts" || change.path === "vitest.config.ts") {
      findings.push(
        ...checkVitestDiff(
          baseText,
          change.status === "R" && basePath === "vitest.config.ts" ? null : targetText,
          change.path,
        ),
      );
    } else if (
      basePath === "tsconfig.json" ||
      basePath === "tsconfig.test.json" ||
      change.path === "tsconfig.json" ||
      change.path === "tsconfig.test.json"
    ) {
      findings.push(
        ...checkTsconfigDiff(
          baseText,
          change.status === "R" && (basePath === "tsconfig.json" || basePath === "tsconfig.test.json")
            ? null
            : targetText,
          change.path,
        ),
      );
    } else if (basePath === "package.json" || change.path === "package.json") {
      findings.push(
        ...checkPackageJsonDiff(
          baseText,
          change.status === "R" && basePath === "package.json" ? null : targetText,
          change.path,
        ),
      );
    } else if (basePath.startsWith(".github/workflows/") || change.path.startsWith(".github/workflows/")) {
      findings.push(
        ...checkCiWorkflowDiff(
          baseText,
          change.status === "R" &&
            basePath.startsWith(".github/workflows/") &&
            !change.path.startsWith(".github/workflows/")
            ? null
            : targetText,
          change.path,
        ),
      );
    }

    findings.push(...checkProtectedPolicyAndCode(change, baseText, targetText));
  }

  let workingTreeHash: string | undefined;
  let receiptValidation: ReceiptDiffValidationResult | undefined;
  try {
    const computed =
      comparison.target.kind === "commit"
        ? await computeCommittedTreeHash(repoRoot, comparison.target.headSha, { env })
        : await computeWorkingTreeHash(repoRoot, { env });
    workingTreeHash = computed.hash;
  } catch (error) {
    return {
      ok: false,
      exitCode: 1,
      comparison,
      changedFiles,
      findings,
      overriddenFindings: [],
      unapprovedFindings: findings,
      overrideErrors: [],
      error: `Failed to compute workingTreeHash: ${errorMessage(error)}`,
    };
  }

  const changedReviewPaths = new Set(reviewFileDiffs.map((entry) => entry.relPath));
  const [unchangedReviewFiles, activeMilestoneVersion] = await Promise.all([
    listUnchangedReviewFiles(repoRoot, comparison.target, changedReviewPaths, env),
    readTargetPackageVersion(repoRoot, comparison.target, env),
  ]);

  receiptValidation = validateReviewReceiptsDiff({
    reviewFiles: reviewFileDiffs,
    unchangedReviewFiles,
    currentWorkingTreeHash: workingTreeHash,
    ...(options.allowStaleReceiptFiles ? { allowStaleForFiles: options.allowStaleReceiptFiles } : {}),
  });

  const overrideErrors: GuardrailOverrideError[] = [];
  const activeOverrides: GuardrailOverrideEntry[] = [];
  const seenOverrideScope = new Set<string>();

  for (const reviewFile of reviewFileDiffs) {
    if (reviewFile.targetContent === null) continue;
    const reviewMilestone = extractReviewMilestoneFromPath(reviewFile.relPath);
    const parsedTarget = parseGuardrailOverrides(reviewFile.targetContent, reviewFile.relPath);
    const parsedBase =
      reviewFile.baseContent !== null
        ? parseGuardrailOverrides(reviewFile.baseContent, reviewFile.relPath)
        : { entries: [], errors: [] };
    const baseIds = new Set(parsedBase.entries.map((entry) => overrideIdentity(entry)));
    const baseErrorMessages = new Set(parsedBase.errors.map((err) => err.message));

    for (const err of parsedTarget.errors) {
      if (!baseErrorMessages.has(err.message)) overrideErrors.push(err);
    }
    for (const entry of parsedTarget.entries) {
      if (baseIds.has(overrideIdentity(entry))) {
        continue;
      }
      if (!reviewMilestone) {
        overrideErrors.push({
          filePath: entry.filePath,
          line: entry.line,
          message: `Guardrail-Override must live in a versioned Check file (docs/workflow/reviews/<version>.md)`,
        });
        continue;
      }
      if (activeMilestoneVersion && reviewMilestone !== activeMilestoneVersion) {
        overrideErrors.push({
          filePath: entry.filePath,
          line: entry.line,
          message: `Guardrail-Override in ${entry.filePath} targets milestone ${reviewMilestone}, which does not match package version ${activeMilestoneVersion}`,
        });
        continue;
      }
      const scopeKey = `${entry.rule}::${entry.change}`;
      if (seenOverrideScope.has(scopeKey)) {
        overrideErrors.push({
          filePath: entry.filePath,
          line: entry.line,
          message: `Duplicate Guardrail-Override for (${entry.rule}, ${entry.change})`,
        });
        continue;
      }
      seenOverrideScope.add(scopeKey);
      const compError = await validateCompensatingTest(repoRoot, comparison.target, entry.compensatingTest, env);
      if (compError) {
        overrideErrors.push({ filePath: entry.filePath, line: entry.line, message: compError });
        continue;
      }
      activeOverrides.push(entry);
    }
  }

  const usedOverrides = new Set<GuardrailOverrideEntry>();
  const overriddenFindings: Array<{ finding: GuardrailFinding; override: GuardrailOverrideEntry }> = [];
  const unapprovedFindings: GuardrailFinding[] = [];

  for (const finding of findings) {
    const match = activeOverrides.find((ov) => ov.rule === finding.ruleId && ov.change === finding.path);
    if (match) {
      usedOverrides.add(match);
      overriddenFindings.push({ finding, override: match });
    } else {
      unapprovedFindings.push(finding);
    }
  }

  for (const ov of activeOverrides) {
    if (!usedOverrides.has(ov)) {
      overrideErrors.push({
        filePath: ov.filePath,
        line: ov.line,
        message: `Stale or unrelated Guardrail-Override for (${ov.rule}, ${ov.change}) — no matching weakening in diff`,
      });
    }
  }

  const ok = unapprovedFindings.length === 0 && overrideErrors.length === 0 && receiptValidation.ok;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    comparison,
    changedFiles,
    workingTreeHash,
    findings,
    overriddenFindings,
    unapprovedFindings,
    overrideErrors,
    receiptValidation,
  };
}
