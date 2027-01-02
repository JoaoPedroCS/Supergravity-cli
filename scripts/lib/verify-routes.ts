import { isRecord } from "../../src/util/guards.js";
import type { ChangedFile } from "./guardrails-diff.js";
import type { ReceiptV1 } from "./receipts.js";

export type VerifyAreaId =
  "engine" | "orchestrator" | "acp-contract" | "store" | "git-workspace" | "ui-cli" | "harnesses-policies-ci";

export type VerifyScenarioId =
  | "policy-harness-tests"
  | "mcp-probe"
  | "acp-offline-parsers"
  | "store-models"
  | "worktree-isolation"
  | "headless-lifecycle"
  | "headless-persistence"
  | "agy-probe"
  | "orchestrator-eval"
  | "pilot-diff"
  | "pilot-screens"
  | "pilot-screens-compact";

export interface VerifyScenarioSpec {
  readonly id: VerifyScenarioId;
  readonly label: string;
  readonly requiresLiveAgy: boolean;
  readonly requiresPosixPty: boolean;
  readonly reusableFromOfflineVerify?: boolean;
  readonly commandLabel: string;
}

export const VERIFY_SCENARIOS: Readonly<Record<VerifyScenarioId, VerifyScenarioSpec>> = {
  "policy-harness-tests": {
    id: "policy-harness-tests",
    label: "Harnesses, policies, and guardrail failure cases",
    requiresLiveAgy: false,
    requiresPosixPty: false,
    commandLabel: "npx vitest run tests/acp/subprocess-policy.test.ts",
  },
  "mcp-probe": {
    id: "mcp-probe",
    label: "Built Orchestrator MCP shim probe",
    requiresLiveAgy: false,
    requiresPosixPty: false,
    reusableFromOfflineVerify: true,
    commandLabel: "npm run probe:mcp",
  },
  "acp-offline-parsers": {
    id: "acp-offline-parsers",
    label: "Offline ACP wire, model, and quota parser cases",
    requiresLiveAgy: false,
    requiresPosixPty: false,
    commandLabel: "npx vitest run tests/acp/wire-parsers.test.ts tests/acp/quota.test.ts",
  },
  "store-models": {
    id: "store-models",
    label: "Session store and state-lock command models",
    requiresLiveAgy: false,
    requiresPosixPty: false,
    commandLabel: "npx vitest run tests/store/session-store.test.ts tests/store/persistence.test.ts",
  },
  "worktree-isolation": {
    id: "worktree-isolation",
    label: "Workspace root, checkout, and linked worktree isolation",
    requiresLiveAgy: false,
    requiresPosixPty: false,
    commandLabel: "npx vitest run tests/input/workspace-and-util.test.ts",
  },
  "headless-lifecycle": {
    id: "headless-lifecycle",
    label: "Headless startup, clean turn, and recovery lifecycle",
    requiresLiveAgy: true,
    requiresPosixPty: false,
    commandLabel: "npm --silent run headless -- -p <probe> --json (startup + recovery)",
  },
  "headless-persistence": {
    id: "headless-persistence",
    label: "Headless state persistence, restart, and resume check",
    requiresLiveAgy: true,
    requiresPosixPty: false,
    commandLabel: 'npx vitest run tests/e2e/cli-process.test.ts -t "headless" && headless resume check',
  },
  "agy-probe": {
    id: "agy-probe",
    label: "Live agy ACP baseline, quota, and remote-control probe",
    requiresLiveAgy: true,
    requiresPosixPty: false,
    commandLabel: "npm run probe:agy -- --check-files",
  },
  "orchestrator-eval": {
    id: "orchestrator-eval",
    label: "Live Custom Orchestrator routing and background lifecycle evaluation",
    requiresLiveAgy: true,
    requiresPosixPty: false,
    commandLabel: "npm run eval:orchestrator -- --lifecycle",
  },
  "pilot-diff": {
    id: "pilot-diff",
    label: "Persistent PTY pilot /diff overlay check",
    requiresLiveAgy: false,
    requiresPosixPty: true,
    commandLabel: 'npx vitest run tests/e2e/cli-process.test.ts -t "disposable /diff overlay"',
  },
  "pilot-screens": {
    id: "pilot-screens",
    label: "Persistent PTY pilot screens (80x24 and 54x14)",
    requiresLiveAgy: false,
    requiresPosixPty: true,
    commandLabel:
      'npm run smoke:pilot && npx vitest run tests/e2e/cli-process.test.ts -t "semantic xterm cell regions"',
  },
  "pilot-screens-compact": {
    id: "pilot-screens-compact",
    label: "Persistent PTY pilot compact layout screen checks (40x12)",
    requiresLiveAgy: false,
    requiresPosixPty: true,
    commandLabel: 'npx vitest run tests/e2e/cli-process.test.ts -t "40x12"',
  },
};

export const ALL_SCENARIO_IDS: readonly VerifyScenarioId[] = [
  "policy-harness-tests",
  "mcp-probe",
  "acp-offline-parsers",
  "store-models",
  "worktree-isolation",
  "headless-lifecycle",
  "headless-persistence",
  "agy-probe",
  "orchestrator-eval",
  "pilot-diff",
  "pilot-screens",
  "pilot-screens-compact",
];

const DOCS_ONLY_EXACT = new Set([
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "AGENTS.md",
  "CLAUDE.md",
  ".git-blame-ignore-revs",
]);

const LAYOUT_UI_FILES = new Set([
  "src/ui/app/interaction-state.ts",
  "src/ui/app/use-layout-budget.ts",
  "src/ui/app/OverlayHost.tsx",
  "src/ui/app/SessionsOverlay.tsx",
  "src/ui/app/ChatTranscriptArea.tsx",
  "src/ui/AppView.tsx",
  "src/ui/App.tsx",
  "src/ui/Header.tsx",
  "src/ui/Footer.tsx",
  "src/ui/ChatStream.tsx",
  "src/ui/Scrollbar.tsx",
  "src/ui/prompt-window.tsx",
  "src/ui/PromptInput.tsx",
  "src/ui/PromptDropdown.tsx",
  "src/ui/ActivityDock.tsx",
  "src/ui/QueuedPrompts.tsx",
  "src/ui/DiffOverlay.tsx",
  "src/ui/RestoreOverlay.tsx",
  "src/ui/PermissionModal.tsx",
  "src/ui/AskQuestionPicker.tsx",
  "src/ui/CopyPicker.tsx",
  "src/ui/HelpOverlay.tsx",
  "src/ui/KeyHints.tsx",
  "src/ui/SessionSwitcher.tsx",
  "src/ui/SettingsModal.tsx",
  "src/ui/Welcome.tsx",
  "src/ui/WelcomeSetup.tsx",
  "src/ui/ErrorBanner.tsx",
  "src/ui/ResumePicker.tsx",
  "src/ui/ChatEntryView.tsx",
  "src/ui/chat-virtual.ts",
  "src/ui/chat-markdown.tsx",
  "src/ui/chat-markdown-parse.ts",
  "src/ui/markdown-table.ts",
  "src/ui/ThinkingIndicator.tsx",
  "src/ui/ToolCallRow.tsx",
  "src/ui/diff-view.ts",
  "src/ui/tool-call-view.ts",
  "src/ui/permission-details.ts",

  "src/ui/ContextPanel.tsx",
  "src/ui/ToolCallViewer.tsx",
  "src/ui/AgentsHeader.tsx",
  "src/ui/AgentsSessionList.tsx",
  "src/ui/SubagentStrip.tsx",
]);

export interface RoutePlan {
  readonly areas: readonly VerifyAreaId[];
  readonly scenarios: readonly VerifyScenarioId[];
  readonly docsOnlyPaths: readonly string[];
  readonly unmatchedExecutablePaths: readonly string[];
  readonly matchedByPath: Readonly<Record<string, readonly VerifyScenarioId[]>>;
}

function classifySinglePath(rawPath: string): {
  docsOnly: boolean;
  areas: VerifyAreaId[];
  scenarios: VerifyScenarioId[];
  unmatched: boolean;
} {
  const rel = rawPath.replaceAll("\\", "/");
  if (DOCS_ONLY_EXACT.has(rel) || rel.startsWith("docs/")) {
    return { docsOnly: true, areas: [], scenarios: [], unmatched: false };
  }

  const areas = new Set<VerifyAreaId>();
  const scenarios = new Set<VerifyScenarioId>();
  const add = (area: VerifyAreaId, list: readonly VerifyScenarioId[]) => {
    areas.add(area);
    for (const item of list) scenarios.add(item);
  };

  if (rel.startsWith("src/engine/")) {
    add("engine", ["headless-lifecycle", "agy-probe", "mcp-probe", "orchestrator-eval"]);
  }

  if (rel === "src/acp/client.ts" || rel === "src/acp/session-lifecycle.ts") {
    add("engine", ["headless-lifecycle", "agy-probe", "mcp-probe", "orchestrator-eval"]);
    add("orchestrator", ["mcp-probe", "orchestrator-eval"]);
    add("acp-contract", ["agy-probe", "acp-offline-parsers"]);
  } else if (
    rel === "src/acp/orchestrator.ts" ||
    rel.startsWith("src/acp/mcp-") ||
    rel.startsWith("src/acp/orchestrator-") ||
    rel === "tests/fixtures/orchestrator-v1.json"
  ) {
    add("orchestrator", ["mcp-probe", "orchestrator-eval"]);
  }

  if (
    rel.startsWith("src/git/") ||
    rel === "src/acp/git-checkout.ts" ||
    rel === "src/acp/workspace.ts" ||
    rel === "src/util/workspace-path.ts"
  ) {
    add("git-workspace", ["pilot-diff", "worktree-isolation"]);
  }

  if (
    (rel.startsWith("src/acp/") &&
      rel !== "src/acp/git-checkout.ts" &&
      rel !== "src/acp/workspace.ts" &&
      rel !== "src/acp/orchestrator.ts" &&
      !rel.startsWith("src/acp/mcp-") &&
      !rel.startsWith("src/acp/orchestrator-")) ||
    rel.startsWith("src/domain/") ||
    rel.startsWith("src/types/") ||
    rel.startsWith("tests/fixtures/acp/")
  ) {
    add("acp-contract", ["agy-probe", "acp-offline-parsers"]);
  }

  if (rel.startsWith("src/store/")) {
    add("store", ["store-models", "headless-persistence"]);
  }

  if (
    rel.startsWith("src/ui/") ||
    rel.startsWith("src/mascot/") ||
    rel.startsWith("src/input/") ||
    (rel.startsWith("src/util/") && rel !== "src/util/workspace-path.ts") ||
    rel === "src/cli.ts" ||
    rel === "src/cli-args.ts" ||
    rel === "src/react-runtime.ts"
  ) {
    const isLayout = LAYOUT_UI_FILES.has(rel) || rel.startsWith("src/mascot/") || /(?:^|\/|-)layout\b/i.test(rel);
    add("ui-cli", isLayout ? ["pilot-screens", "pilot-screens-compact"] : ["pilot-screens"]);
  }

  if (rel.startsWith("scripts/")) {
    const list: VerifyScenarioId[] = ["policy-harness-tests"];
    if (
      rel === "scripts/probe-agy.ts" ||
      rel === "scripts/lib/agy-baseline.ts" ||
      rel === "scripts/lib/probe-workspace.ts"
    ) {
      list.push("agy-probe", "worktree-isolation");
    } else if (
      rel === "scripts/eval-orchestrator.ts" ||
      rel === "scripts/lib/delegation-score.ts" ||
      rel === "scripts/lib/live-session.ts"
    ) {
      list.push("orchestrator-eval");
    } else if (rel === "scripts/mcp-probe.mjs") {
      list.push("mcp-probe");
    } else if (rel === "scripts/test-shard.mjs" || rel === "scripts/lib/async-pool.ts") {
      list.push("policy-harness-tests");
    } else if (
      rel === "scripts/headless-runner.ts" ||
      rel.startsWith("scripts/lib/headless-") ||
      rel.startsWith("scripts/lib/session-")
    ) {
      list.push("headless-lifecycle", "headless-persistence", "orchestrator-eval");
    } else if (
      rel === "scripts/sgy-pilot.ts" ||
      rel.startsWith("scripts/lib/pilot-") ||
      rel.startsWith("scripts/lib/pty-") ||
      rel === "scripts/lib/xterm-terminal.ts"
    ) {
      list.push("pilot-diff", "pilot-screens", "pilot-screens-compact");
    } else if (rel === "scripts/generate-mascot.ts") {
      list.push("pilot-screens", "pilot-screens-compact");
    } else if (
      rel === "scripts/verify-live.ts" ||
      rel === "scripts/lib/receipts.ts" ||
      rel === "scripts/lib/working-tree-hash.ts" ||
      rel === "scripts/lib/verify-routes.ts"
    ) {
      list.push("mcp-probe");
    }
    add("harnesses-policies-ci", list);
  }

  if (
    rel.startsWith(".github/workflows/") ||
    rel === ".gitignore" ||
    rel === ".gitattributes" ||
    rel === "biome.json" ||
    rel === "vitest.config.ts" ||
    rel === "tsconfig.json" ||
    rel === "tsconfig.test.json" ||
    rel === "package.json" ||
    rel === "package-lock.json"
  ) {
    const affectsBuiltHarness =
      rel === "package.json" || rel === "package-lock.json" || rel.startsWith(".github/workflows/");
    add(
      "harnesses-policies-ci",
      affectsBuiltHarness ? ["policy-harness-tests", "mcp-probe"] : ["policy-harness-tests"],
    );
  }

  if (rel.startsWith("tests/")) {
    if (rel === "tests/acp/subprocess-policy.test.ts" || rel.startsWith("tests/helpers/")) {
      add("harnesses-policies-ci", ["policy-harness-tests"]);
    } else if (rel.startsWith("tests/acp/")) {
      add("acp-contract", ["acp-offline-parsers"]);
    } else if (rel.startsWith("tests/store/")) {
      add("store", ["store-models"]);
    } else if (rel.startsWith("tests/input/")) {
      add("git-workspace", ["worktree-isolation"]);
    } else if (rel.startsWith("tests/ui/") || rel.startsWith("tests/e2e/")) {
      add("ui-cli", ["pilot-screens"]);
    } else if (
      rel.startsWith("tests/fixtures/") &&
      rel !== "tests/fixtures/orchestrator-v1.json" &&
      !rel.startsWith("tests/fixtures/acp/")
    ) {
      add("harnesses-policies-ci", ["policy-harness-tests"]);
    }
  }

  if (areas.size > 0) {
    return { docsOnly: false, areas: [...areas], scenarios: [...scenarios], unmatched: false };
  }

  return { docsOnly: false, areas: [], scenarios: [], unmatched: true };
}

export function planVerificationRoutes(
  changedFiles: readonly ChangedFile[],
  options: { readonly all?: boolean } = {},
): RoutePlan {
  const areaSet = new Set<VerifyAreaId>();
  const scenarioSet = new Set<VerifyScenarioId>();
  const docsOnlyPaths: string[] = [];
  const unmatchedExecutablePaths: string[] = [];
  const matchedByPath: Record<string, VerifyScenarioId[]> = {};

  for (const change of changedFiles) {
    const pathsToClassify = change.oldPath ? [change.oldPath, change.path] : [change.path];
    const perChangeScenarios = new Set<VerifyScenarioId>();
    let anyUnmatched = false;
    let allDocsOnly = true;

    for (const p of pathsToClassify) {
      const classified = classifySinglePath(p);
      if (!classified.docsOnly) allDocsOnly = false;
      if (classified.unmatched) {
        anyUnmatched = true;
      } else {
        for (const area of classified.areas) areaSet.add(area);
        for (const scenario of classified.scenarios) {
          scenarioSet.add(scenario);
          perChangeScenarios.add(scenario);
        }
      }
    }

    if (anyUnmatched) {
      unmatchedExecutablePaths.push(change.path);
    } else if (allDocsOnly) {
      docsOnlyPaths.push(change.path);
    } else {
      matchedByPath[change.path] = ALL_SCENARIO_IDS.filter((id) => perChangeScenarios.has(id));
    }
  }

  if (options.all) {
    for (const id of ALL_SCENARIO_IDS) scenarioSet.add(id);
  }

  return {
    areas: [...areaSet],
    scenarios: ALL_SCENARIO_IDS.filter((id) => scenarioSet.has(id)),
    docsOnlyPaths,
    unmatchedExecutablePaths,
    matchedByPath,
  };
}

export interface RouteSatisfactionEntry {
  readonly scenarioId: VerifyScenarioId;
  readonly satisfied: boolean;
  readonly state:
    | "pass"
    | "missing"
    | "stale"
    | "historical"
    | "failed"
    | "blocked"
    | "skipped"
    | "unsupported"
    | "incomplete";
  readonly detail: string;
}

export interface RouteSatisfactionReport {
  readonly ok: boolean;
  readonly entries: readonly RouteSatisfactionEntry[];
}

const REQUIRED_ORCHESTRATOR_LIFECYCLE_IDS = [
  "background-follow-up",
  "background-cancel",
  "keepalive-preemption",
] as const;

function hasMatchedTest(raw: unknown, predicate: (name: string) => boolean): boolean {
  return Array.isArray(raw) && raw.some((item) => typeof item === "string" && predicate(item));
}

function hasNonEmptySummary(result: Record<string, unknown>): boolean {
  return typeof result.summary === "string" && result.summary.trim().length > 0;
}

function validateScenarioEvidence(scenarioId: VerifyScenarioId, receipt: ReceiptV1): string | null {
  const result = receipt.result;
  if (!isRecord(result)) {
    return `Receipt for ${scenarioId} is missing structured result evidence`;
  }

  switch (scenarioId) {
    case "mcp-probe": {
      if (receipt.command !== "npm run probe:mcp") {
        return `mcp-probe requires built shim command "npm run probe:mcp" (got "${receipt.command}")`;
      }
      const lines = Array.isArray(result.lines)
        ? result.lines.filter((item): item is string => typeof item === "string")
        : [];
      if (!lines.some((line) => line.startsWith("ok")) || !lines.some((line) => line.startsWith("PASS"))) {
        return "mcp-probe receipt is missing ok/PASS built shim evidence";
      }
      return null;
    }
    case "agy-probe": {
      if (!receipt.command.includes("--check-files")) {
        return "agy-probe requires --check-files command evidence";
      }
      if (typeof result.version !== "string" || result.version.trim().length === 0) {
        return "agy-probe receipt is missing agy version evidence";
      }
      if (!isRecord(result.quota) || typeof result.quota.state !== "string") {
        return "agy-probe receipt is missing quota evidence";
      }
      if (typeof result.remote !== "string" || result.remote.trim().length === 0) {
        return "agy-probe receipt is missing remote-control evidence";
      }
      if (!isRecord(result.commands)) {
        return "agy-probe receipt is missing ACP commands baseline evidence";
      }
      if (!isRecord(result.fileChecks) || result.fileChecks.status !== "ok") {
        return "agy-probe receipt is missing passing --check-files evidence";
      }
      return null;
    }
    case "orchestrator-eval": {
      if (!receipt.command.includes("--lifecycle") || receipt.command.includes("--hydrogen-high")) {
        return "orchestrator-eval requires full neon-low --lifecycle command evidence";
      }
      if (result.profile !== "neon-low") {
        return `orchestrator-eval requires profile "neon-low" (got "${String(result.profile)}")`;
      }
      if (
        !isRecord(result.baseline) ||
        result.baseline.complete !== true ||
        typeof result.baseline.denominator !== "number" ||
        result.baseline.denominator <= 0
      ) {
        return "orchestrator-eval receipt is missing complete baseline evidence";
      }
      const lifecycle = Array.isArray(result.lifecycle) ? result.lifecycle : [];
      const missingLifecycle = REQUIRED_ORCHESTRATOR_LIFECYCLE_IDS.filter(
        (id) => !lifecycle.some((item) => isRecord(item) && item.id === id && item.status === "ok"),
      );
      if (missingLifecycle.length > 0) {
        return `orchestrator-eval receipt is missing passing lifecycle evidence: ${missingLifecycle.join(", ")}`;
      }
      return null;
    }
    case "headless-lifecycle": {
      if (!hasMatchedTest(result.recoveryTests, (name) => name.includes("recovers from single and chained crashes"))) {
        return "headless-lifecycle receipt is missing passing crash-recovery test evidence";
      }
      if (
        !isRecord(result.liveTurn) ||
        result.liveTurn.ok !== true ||
        result.liveTurn.outcome !== "success" ||
        result.liveTurn.invariantFailures !== 0
      ) {
        return "headless-lifecycle receipt is missing passing liveTurn evidence";
      }
      return null;
    }
    case "headless-persistence": {
      if (
        !hasMatchedTest(result.headlessStateIsolationTests, (name) =>
          name.includes("starts in an isolated temp state home"),
        )
      ) {
        return "headless-persistence receipt is missing passing isolated state-home test evidence";
      }
      if (
        !hasMatchedTest(result.resumePersistenceTests, (name) =>
          name.includes("restores saved model, effort, and mode"),
        )
      ) {
        return "headless-persistence receipt is missing passing saved-settings resume test evidence";
      }
      return null;
    }
    case "pilot-screens": {
      if (
        typeof result.smoke !== "string" ||
        !result.smoke.includes("PASS sgy-pilot smoke") ||
        !result.smoke.includes("80x24")
      ) {
        return "pilot-screens receipt is missing passing 80x24 smoke:pilot evidence";
      }
      if (
        !hasMatchedTest(
          result.matchedTests,
          (name) => name.includes("semantic xterm cell regions") && name.includes("54x14"),
        )
      ) {
        return "pilot-screens receipt is missing passing 54x14 semantic xterm screen test evidence";
      }
      return null;
    }
    case "pilot-screens-compact": {
      if (!hasMatchedTest(result.matchedTests, (name) => name.includes("40x12"))) {
        return "pilot-screens-compact receipt is missing passing 40x12 compact layout test evidence";
      }
      return null;
    }
    case "pilot-diff": {
      if (!hasMatchedTest(result.matchedTests, (name) => name.includes("disposable /diff overlay"))) {
        return "pilot-diff receipt is missing passing disposable /diff overlay test evidence";
      }
      return null;
    }
    case "policy-harness-tests":
    case "acp-offline-parsers":
    case "store-models":
    case "worktree-isolation": {
      if (!hasNonEmptySummary(result)) {
        return `${scenarioId} receipt is missing non-empty test summary evidence`;
      }
      return null;
    }
  }
}

export function evaluateRouteSatisfaction(params: {
  readonly requiredScenarios: readonly VerifyScenarioId[];
  readonly freshReceipts: readonly ReceiptV1[];
  readonly historicalReceipts: readonly ReceiptV1[];
  readonly currentWorkingTreeHash: string;
}): RouteSatisfactionReport {
  const freshById = new Map<string, ReceiptV1>();
  for (const receipt of params.freshReceipts) {
    freshById.set(receipt.scenarioId, receipt);
  }
  const historicalById = new Map<string, ReceiptV1>();
  for (const receipt of params.historicalReceipts) {
    historicalById.set(receipt.scenarioId, receipt);
  }

  const entries: RouteSatisfactionEntry[] = [];
  for (const scenarioId of params.requiredScenarios) {
    const fresh = freshById.get(scenarioId);
    if (!fresh) {
      const hist = historicalById.get(scenarioId);
      if (hist) {
        entries.push({
          scenarioId,
          satisfied: false,
          state: "historical",
          detail: "Only an unchanged historical receipt exists; a fresh run is required",
        });
      } else {
        entries.push({
          scenarioId,
          satisfied: false,
          state: "missing",
          detail: "Required receipt is missing",
        });
      }
      continue;
    }

    if (fresh.workingTreeHash !== params.currentWorkingTreeHash) {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "stale",
        detail: `Receipt workingTreeHash (${fresh.workingTreeHash.slice(0, 12)}) does not match current inputs (${params.currentWorkingTreeHash.slice(0, 12)})`,
      });
      continue;
    }

    if (fresh.status === "blocked") {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "blocked",
        detail: `Scenario was blocked (exit=${String(fresh.exitCode)})`,
      });
      continue;
    }
    if (fresh.status === "skipped") {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "skipped",
        detail: "Scenario was skipped and cannot satisfy the required route",
      });
      continue;
    }
    if (fresh.status === "unsupported") {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "unsupported",
        detail: `Scenario is unsupported on ${fresh.platform} and requires a run on a supported platform`,
      });
      continue;
    }
    if (fresh.status !== "pass" || fresh.exitCode !== 0) {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "failed",
        detail: `Scenario failed (status=${fresh.status}, exit=${String(fresh.exitCode)})`,
      });
      continue;
    }

    const evidenceError = validateScenarioEvidence(scenarioId, fresh);
    if (evidenceError) {
      entries.push({
        scenarioId,
        satisfied: false,
        state: "incomplete",
        detail: evidenceError,
      });
      continue;
    }

    entries.push({
      scenarioId,
      satisfied: true,
      state: "pass",
      detail: `Verified on ${fresh.platform} (exit=0)`,
    });
  }

  return {
    ok: entries.every((entry) => entry.satisfied),
    entries,
  };
}
