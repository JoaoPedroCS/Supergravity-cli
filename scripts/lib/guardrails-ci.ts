import { parse } from "yaml";
import { isRecord } from "../../src/util/guards.js";
import type { GuardrailFinding } from "./guardrails-policy.js";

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

function matrixValues(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function matrixEntries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function matrixSummary(matrix: Record<string, unknown>) {
  const nodes = new Set<string>();
  const oses = new Set<string>();
  const cells = new Set<string>();
  const floors = new Set<string>();
  const nodeAxis = matrix.node === undefined ? "node-version" : "node";
  const nodeValues = matrixValues(matrix[nodeAxis]);
  const osValues = matrixValues(matrix.os);
  const exclusions = matrixEntries(matrix.exclude);

  function add(os: string, node: string) {
    if (os) oses.add(os);
    if (node) nodes.add(node);
    if (os && node) cells.add(`${os}::${node}`);
  }

  for (const os of osValues.length ? osValues : [""]) {
    for (const node of nodeValues.length ? nodeValues : [""]) {
      const cell: Record<string, string> = { os, [nodeAxis]: node };
      if (exclusions.some((rule) => Object.entries(rule).every(([key, value]) => cell[key] === String(value))))
        continue;
      add(os, node);
    }
  }
  for (const entry of matrixEntries(matrix.include)) {
    const os = String(entry.os ?? "");
    const node = String(entry.node ?? entry["node-version"] ?? "");
    add(os, node);
    if (entry.floor === true) floors.add(`${os}::${node}`);
  }
  return { nodes, oses, cells, floors };
}

function workflowMatrices(text: string) {
  const workflow: unknown = parse(text);
  const matrices = new Map<string, ReturnType<typeof matrixSummary>>();
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) return matrices;
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (isRecord(job) && isRecord(job.strategy) && isRecord(job.strategy.matrix)) {
      matrices.set(name, matrixSummary(job.strategy.matrix));
    }
  }
  return matrices;
}

function compareMatrices(baseText: string, targetText: string, filePath: string): GuardrailFinding[] {
  const findings: GuardrailFinding[] = [];
  const baseJobs = workflowMatrices(baseText);
  const targetJobs = workflowMatrices(targetText);
  for (const [job, baseMatrix] of baseJobs) {
    const targetMatrix = targetJobs.get(job) ?? matrixSummary({});
    const missingNodes = new Set<string>();
    const missingOses = new Set<string>();
    for (const nodeVal of baseMatrix.nodes) {
      if (!targetMatrix.nodes.has(nodeVal)) {
        missingNodes.add(nodeVal);
        findings.push({
          ruleId: `ci.matrix-node.${nodeVal}`,
          path: filePath,
          severity: "weakening",
          message: `CI matrix in job "${job}" for Node version "${nodeVal}" was removed from ${filePath}`,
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
          message: `CI matrix in job "${job}" for OS "${osVal}" was removed from ${filePath}`,
        });
      }
    }
    for (const floor of baseMatrix.floors) {
      if (targetMatrix.cells.has(floor) && !targetMatrix.floors.has(floor)) {
        findings.push({
          ruleId: "ci.matrix-floor",
          path: filePath,
          severity: "weakening",
          message: `CI job "${job}" no longer runs floor checks for ${floor} in ${filePath}`,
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
          message: `CI matrix in job "${job}" for cell "${osVal} / node ${nodeVal}" was removed or excluded from ${filePath}`,
        });
      }
    }
  }
  return findings;
}

export function checkCiWorkflowDiff(
  baseText: string | null,
  targetText: string | null,
  filePath: string,
): GuardrailFinding[] {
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

  try {
    findings.push(...compareMatrices(baseText, targetText, filePath));
  } catch {
    findings.push({
      ruleId: "ci.matrix-ambiguous",
      path: filePath,
      severity: "ambiguous",
      message: "Could not parse workflow YAML for CI matrix comparison",
    });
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
