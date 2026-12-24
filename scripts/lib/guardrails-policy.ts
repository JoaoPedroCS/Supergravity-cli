import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import type { ChangedFile } from "./guardrails-comparison.js";

export interface GuardrailFinding {
  readonly ruleId: string;
  readonly path: string;
  readonly severity: "weakening" | "ambiguous";
  readonly message: string;
}

const CHECKER_PATHS = new Set([
  "scripts/check-guardrails-diff.ts",
  "scripts/verify-live.ts",
  "scripts/lib/guardrails-diff.ts",
  "scripts/lib/guardrails-comparison.ts",
  "scripts/lib/guardrails-config.ts",
  "scripts/lib/guardrails-ci.ts",
  "scripts/lib/guardrails-policy.ts",
  "scripts/lib/guardrails-overrides.ts",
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

const JS_TS_RE = /\.[cm]?[jt]sx?$/;
const JSX_RE = /\.[cm]?[jt]sx$/;
const TEST_FILE_RE = /^tests\/.+\.test\.tsx?$/;
const INLINE_SUPPRESSION_RE =
  /(?:^|[^\w$])(?:biome-ignore(?:-(?:all|start|end))?|eslint-disable(?:-next-line|-line)?|@ts-(?:ignore|nocheck|expect-error))\b/;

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
  readonly assertInvariantsCallsFindViolation: boolean;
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

export function analyzeSourceAst(text: string, filePath: string): SourceAstMetrics | null {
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
    const invariantViolationStatements = filePath.endsWith("-invariants.ts")
      ? countReachableInvariantViolations(ast.program.body)
      : 0;
    let hasOnInvariantViolationAssign = false;
    let hasExpectSoftCall = false;
    let assertInvariantsCalls = 0;
    let checkInvariantsCalls = 0;
    let hasAssertInvariantsMethod = false;
    let assertInvariantsCallsFindViolation = false;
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
        if (keyName === "assertInvariants") {
          hasAssertInvariantsMethod = true;
          if (methodCallsViolationCheck(node.body)) assertInvariantsCallsFindViolation = true;
        }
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
      assertInvariantsCallsFindViolation,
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

export function checkProtectedPolicyAndCode(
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
    } else if (baseMetrics.assertInvariantsCallsFindViolation && !targetMetrics.assertInvariantsCallsFindViolation) {
      findings.push({
        ruleId: invariantHookSpec.ruleId,
        path: effectivePath,
        severity: "weakening",
        message: `assertInvariants in ${effectivePath} no longer runs violation checks`,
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
