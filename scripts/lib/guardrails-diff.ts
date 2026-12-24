import { errorMessage } from "../../src/util/guards.js";
import { checkCiWorkflowDiff } from "./guardrails-ci.js";
import {
  collectChangedFiles,
  listUnchangedReviewFiles,
  readBaseFileText,
  readTargetFileText,
  readTargetPackageVersion,
  resolveComparison,
  type ChangedFile,
  type GuardrailCheckOptions,
  type ResolvedComparison,
} from "./guardrails-comparison.js";
import { checkBiomeDiff, checkPackageJsonDiff, checkTsconfigDiff, checkVitestDiff } from "./guardrails-config.js";
import {
  applyGuardrailOverrides,
  type GuardrailOverrideEntry,
  type GuardrailOverrideError,
} from "./guardrails-overrides.js";
import { checkProtectedPolicyAndCode, type GuardrailFinding } from "./guardrails-policy.js";
import {
  isReviewMarkdownPath,
  validateReviewReceiptsDiff,
  type ReceiptDiffValidationResult,
  type ReviewFileDiffEntry,
} from "./receipts.js";
import { computeCommittedTreeHash, computeWorkingTreeHash } from "./working-tree-hash.js";

export {
  collectChangedFiles,
  resolveComparison,
  type ChangedFile,
  type ComparisonMode,
  type ComparisonTarget,
  type GuardrailCheckOptions,
  type ResolvedComparison,
} from "./guardrails-comparison.js";
export {
  parseGuardrailOverrides,
  type GuardrailOverrideEntry,
  type GuardrailOverrideError,
} from "./guardrails-overrides.js";
export type { GuardrailFinding } from "./guardrails-policy.js";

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

  const { overrideErrors, overriddenFindings, unapprovedFindings } = await applyGuardrailOverrides(
    repoRoot,
    comparison.target,
    env,
    reviewFileDiffs,
    activeMilestoneVersion,
    findings,
  );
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
