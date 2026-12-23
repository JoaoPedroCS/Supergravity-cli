#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../src/util/guards.js";
import type { WritableTextStream } from "./lib/headless-redaction.js";
import { runGuardrailsDiffCheck, type GuardrailDiffReport } from "./lib/guardrails-diff.js";

export interface CheckGuardrailsCliDeps {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: WritableTextStream;
  readonly stderr?: WritableTextStream;
}

interface ParsedArgs {
  readonly base?: string;
  readonly head?: string;
  readonly json: boolean;
  readonly help: boolean;
  readonly allowStaleFiles: Set<string>;
  readonly error?: string;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let base: string | undefined;
  let head: string | undefined;
  let json = false;
  let help = false;
  const allowStaleFiles = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--base" || arg.startsWith("--base=")) {
      const value = arg === "--base" ? argv[++i] : arg.slice("--base=".length);
      if (!value) return { json, help, allowStaleFiles, error: "--base requires a Git ref" };
      base = value;
    } else if (arg === "--head" || arg.startsWith("--head=")) {
      const value = arg === "--head" ? argv[++i] : arg.slice("--head=".length);
      if (!value) return { json, help, allowStaleFiles, error: "--head requires a Git ref" };
      head = value;
    } else if (arg === "--allow-stale-receipt-file" || arg.startsWith("--allow-stale-receipt-file=")) {
      const value = arg === "--allow-stale-receipt-file" ? argv[++i] : arg.slice("--allow-stale-receipt-file=".length);
      if (!value) return { json, help, allowStaleFiles, error: "--allow-stale-receipt-file requires a path" };
      allowStaleFiles.add(value.replaceAll("\\", "/"));
    } else {
      return { json, help, allowStaleFiles, error: `Unknown option: ${arg}` };
    }
  }
  return {
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    json,
    help,
    allowStaleFiles,
  };
}

function formatUsage(): string {
  return [
    "Usage: check-guardrails-diff [--base <ref>] [--head <ref>] [--json]",
    "",
    "Verify that changed code does not weaken lint, coverage, policy, invariant, or CI guardrails",
    "and validate added/modified sgy-receipt v1 blocks under docs/workflow/reviews/.",
    "",
  ].join("\n");
}

function formatReportText(report: GuardrailDiffReport): string {
  const lines: string[] = [];
  if (!report.comparison.ok) {
    lines.push(`FAIL check-guardrails-diff: ${report.comparison.reason}`);
    lines.push(`  ${report.comparison.instructions}`);
    return `${lines.join("\n")}\n`;
  }
  if (report.error) {
    lines.push(`FAIL check-guardrails-diff: ${report.error}`);
    return `${lines.join("\n")}\n`;
  }

  const targetDesc =
    report.comparison.target.kind === "commit"
      ? `${report.comparison.target.headSha.slice(0, 12)}${report.comparison.target.isSyntheticMerge ? " (PR head; synthetic merge checkout detected)" : ""}`
      : `working-tree@${report.comparison.target.headSha.slice(0, 12)}`;

  if (report.unapprovedFindings.length > 0) {
    lines.push(
      `FAIL check-guardrails-diff (${report.comparison.mode}: ${report.comparison.baseSha.slice(0, 12)}..${targetDesc})`,
    );
    for (const f of report.unapprovedFindings) {
      lines.push(`  [${f.severity}] ${f.ruleId} (${f.path}): ${f.message}`);
    }
    lines.push(
      "  To authorize a deliberate weakening, add a scoped Guardrail-Override block in docs/workflow/reviews/<version>.md:",
    );
    lines.push("    Guardrail-Override:");
    lines.push("    - rule: <ruleId>");
    lines.push("    - change: <path>");
    lines.push("    - reason: <specific justification>");
    lines.push('    - compensating-test: <tests/... "test title">');
  }

  if (report.overrideErrors.length > 0) {
    if (lines.length === 0) lines.push("FAIL check-guardrails-diff: invalid Guardrail-Override block(s)");
    for (const err of report.overrideErrors) {
      lines.push(`  [override] ${err.filePath}:${err.line}: ${err.message}`);
    }
  }

  if (report.receiptValidation && !report.receiptValidation.ok) {
    if (lines.length === 0) lines.push("FAIL check-guardrails-diff: invalid receipt block(s)");
    for (const rf of report.receiptValidation.findings) {
      lines.push(`  [receipt:${rf.code}] ${rf.filePath}:${rf.line}: ${rf.message}`);
    }
  }

  if (report.ok) {
    lines.push(
      `PASS check-guardrails-diff (${report.comparison.mode}: ${report.comparison.baseSha.slice(0, 12)}..${targetDesc}, ${report.changedFiles.length} changed file(s), inputHash=${report.workingTreeHash?.slice(0, 12) ?? "n/a"})`,
    );
    if (report.overriddenFindings.length > 0) {
      lines.push(
        `  REVIEW REQUIRED: ${report.overriddenFindings.length} guardrail weakening(s) carry a scoped Guardrail-Override:`,
      );
      for (const { finding, override } of report.overriddenFindings) {
        lines.push(
          `    - ${finding.ruleId} (${finding.path}) via ${override.filePath}:${override.line}: ${override.reason}`,
        );
      }
    }
    const fresh = report.receiptValidation?.freshReceipts.length ?? 0;
    const historical = report.receiptValidation?.historicalReceipts.length ?? 0;
    if (fresh > 0 || historical > 0) {
      lines.push(`  receipts: ${fresh} fresh validated, ${historical} unchanged historical`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function runCheckGuardrailsCli(
  argv: readonly string[],
  deps: CheckGuardrailsCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const parsed = parseArgs(argv);

  if (parsed.error) {
    stderr.write(`check-guardrails-diff: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(formatUsage());
    return 0;
  }

  const env = deps.env ?? process.env;
  const allowStale = new Set(parsed.allowStaleFiles);
  if (env.SGY_ALLOW_STALE_RECEIPT_FILE) {
    for (const item of env.SGY_ALLOW_STALE_RECEIPT_FILE.split(",")) {
      const trimmed = item.trim().replaceAll("\\", "/");
      if (trimmed) allowStale.add(trimmed);
    }
  }

  try {
    const report = await runGuardrailsDiffCheck({
      ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
      env,
      ...(parsed.base ? { base: parsed.base } : {}),
      ...(parsed.head ? { head: parsed.head } : {}),
      ...(allowStale.size > 0 ? { allowStaleReceiptFiles: allowStale } : {}),
    });
    if (parsed.json) {
      stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      const target = report.ok ? stdout : stderr;
      target.write(formatReportText(report));
    }
    return report.exitCode;
  } catch (error) {
    stderr.write(`check-guardrails-diff: ${errorMessage(error)}\n`);
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  void runCheckGuardrailsCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
