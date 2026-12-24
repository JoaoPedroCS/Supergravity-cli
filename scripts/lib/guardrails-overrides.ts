import { readTargetFileText, type ComparisonTarget } from "./guardrails-comparison.js";
import { analyzeSourceAst, type GuardrailFinding } from "./guardrails-policy.js";
import { extractReviewMilestoneFromPath, type ReviewFileDiffEntry } from "./receipts.js";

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

const PLACEHOLDER_RE = /^(?:tbd|todo|n\/a|na|none|-|\.\.\.|placeholder|wip|fixme|later|\?+)$/i;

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

export async function applyGuardrailOverrides(
  repoRoot: string,
  target: ComparisonTarget,
  env: NodeJS.ProcessEnv,
  reviewFileDiffs: readonly ReviewFileDiffEntry[],
  activeMilestoneVersion: string | null,
  findings: readonly GuardrailFinding[],
) {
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
      const compError = await validateCompensatingTest(repoRoot, target, entry.compensatingTest, env);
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

  return { overrideErrors, overriddenFindings, unapprovedFindings };
}
