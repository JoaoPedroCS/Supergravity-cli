import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { isRecord } from "../../src/util/guards.js";
import type { GuardrailFinding } from "./guardrails-policy.js";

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

export function checkBiomeDiff(
  baseText: string | null,
  targetText: string | null,
  filePath: string,
): GuardrailFinding[] {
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

export function checkVitestDiff(
  baseText: string | null,
  targetText: string | null,
  filePath: string,
): GuardrailFinding[] {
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

export function checkTsconfigDiff(
  baseText: string | null,
  targetText: string | null,
  filePath: string,
): GuardrailFinding[] {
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

export function checkPackageJsonDiff(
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
