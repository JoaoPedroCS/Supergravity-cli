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
    commandLabel: "npm --silent run headless -- -p <probe> --json",
  },
  "headless-persistence": {
    id: "headless-persistence",
    label: "Headless state persistence and resume check",
    requiresLiveAgy: true,
    requiresPosixPty: false,
    commandLabel: "npm --silent run headless -- -p <probe> --json (persistence)",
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
  ".gitignore",
  ".gitattributes",
]);

const LAYOUT_UI_FILES = new Set([
  "src/ui/use-layout-budget.ts",
  "src/ui/app/use-layout-budget.ts",
  "src/ui/AppView.tsx",
  "src/ui/App.tsx",
  "src/ui/Header.tsx",
  "src/ui/Footer.tsx",
  "src/ui/ChatStream.tsx",
  "src/ui/prompt-window.tsx",
  "src/ui/PromptInput.tsx",
  "src/ui/PromptDropdown.tsx",
  "src/ui/ActivityDock.tsx",
  "src/ui/DiffOverlay.tsx",
  "src/ui/PermissionModal.tsx",
  "src/ui/HelpOverlay.tsx",
  "src/ui/KeyHints.tsx",
  "src/ui/SessionSwitcher.tsx",
  "src/ui/SettingsModal.tsx",
  "src/ui/WelcomeSetup.tsx",
  "src/ui/ErrorBanner.tsx",
  "src/ui/ContextPanel.tsx",
  "src/ui/ToolCallViewer.tsx",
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

  if (rel.startsWith("src/engine/")) {
    return {
      docsOnly: false,
      areas: ["engine"],
      scenarios: ["headless-lifecycle", "agy-probe", "mcp-probe", "orchestrator-eval"],
      unmatched: false,
    };
  }

  if (
    rel.startsWith("src/acp/mcp-") ||
    rel.startsWith("src/acp/orchestrator-") ||
    rel === "src/acp/client.ts" ||
    rel === "src/acp/session-lifecycle.ts" ||
    rel === "tests/fixtures/orchestrator-v1.json"
  ) {
    return {
      docsOnly: false,
      areas: ["orchestrator"],
      scenarios: ["mcp-probe", "orchestrator-eval"],
      unmatched: false,
    };
  }

  if (
    rel.startsWith("src/git/") ||
    rel === "src/acp/git-checkout.ts" ||
    rel === "src/acp/workspace.ts" ||
    rel === "src/util/workspace-path.ts"
  ) {
    return {
      docsOnly: false,
      areas: ["git-workspace"],
      scenarios: ["pilot-diff", "worktree-isolation"],
      unmatched: false,
    };
  }

  if (
    rel.startsWith("src/acp/") ||
    rel.startsWith("src/domain/") ||
    rel.startsWith("src/types/") ||
    rel.startsWith("tests/fixtures/acp/")
  ) {
    return {
      docsOnly: false,
      areas: ["acp-contract"],
      scenarios: ["agy-probe", "acp-offline-parsers"],
      unmatched: false,
    };
  }

  if (rel.startsWith("src/store/")) {
    return {
      docsOnly: false,
      areas: ["store"],
      scenarios: ["store-models", "headless-persistence"],
      unmatched: false,
    };
  }

  if (
    rel.startsWith("src/ui/") ||
    rel.startsWith("src/mascot/") ||
    rel.startsWith("src/input/") ||
    rel.startsWith("src/util/") ||
    rel === "src/cli.ts" ||
    rel === "src/cli-args.ts" ||
    rel === "src/react-runtime.ts"
  ) {
    const isLayout = LAYOUT_UI_FILES.has(rel) || rel.startsWith("src/mascot/");
    return {
      docsOnly: false,
      areas: ["ui-cli"],
      scenarios: isLayout ? ["pilot-screens", "pilot-screens-compact"] : ["pilot-screens"],
      unmatched: false,
    };
  }

  if (rel.startsWith("scripts/")) {
    const scenarios: VerifyScenarioId[] = ["policy-harness-tests"];
    if (
      rel === "scripts/probe-agy.ts" ||
      rel === "scripts/lib/agy-baseline.ts" ||
      rel === "scripts/lib/probe-workspace.ts"
    ) {
      scenarios.push("agy-probe", "worktree-isolation");
    } else if (
      rel === "scripts/eval-orchestrator.ts" ||
      rel === "scripts/lib/delegation-score.ts" ||
      rel === "scripts/lib/live-session.ts"
    ) {
      scenarios.push("orchestrator-eval");
    } else if (rel === "scripts/mcp-probe.mjs") {
      scenarios.push("mcp-probe");
    } else if (
      rel === "scripts/headless-runner.ts" ||
      rel.startsWith("scripts/lib/headless-") ||
      rel.startsWith("scripts/lib/session-")
    ) {
      scenarios.push("headless-lifecycle", "headless-persistence", "orchestrator-eval");
    } else if (
      rel === "scripts/sgy-pilot.ts" ||
      rel.startsWith("scripts/lib/pilot-") ||
      rel.startsWith("scripts/lib/pty-") ||
      rel === "scripts/lib/xterm-terminal.ts"
    ) {
      scenarios.push("pilot-diff", "pilot-screens", "pilot-screens-compact");
    } else if (rel === "scripts/generate-mascot.ts") {
      scenarios.push("pilot-screens", "pilot-screens-compact");
    }
    return { docsOnly: false, areas: ["harnesses-policies-ci"], scenarios, unmatched: false };
  }

  if (
    rel.startsWith(".github/workflows/") ||
    rel === "biome.json" ||
    rel === "vitest.config.ts" ||
    rel === "tsconfig.json" ||
    rel === "tsconfig.test.json" ||
    rel === "package.json" ||
    rel === "package-lock.json"
  ) {
    const affectsBuiltHarness =
      rel === "package.json" || rel === "package-lock.json" || rel.startsWith(".github/workflows/");
    return {
      docsOnly: false,
      areas: ["harnesses-policies-ci"],
      scenarios: affectsBuiltHarness ? ["policy-harness-tests", "mcp-probe"] : ["policy-harness-tests"],
      unmatched: false,
    };
  }

  if (rel.startsWith("tests/")) {
    if (rel === "tests/acp/subprocess-policy.test.ts" || rel.startsWith("tests/helpers/")) {
      return {
        docsOnly: false,
        areas: ["harnesses-policies-ci"],
        scenarios: ["policy-harness-tests"],
        unmatched: false,
      };
    }
    if (rel.startsWith("tests/acp/")) {
      return {
        docsOnly: false,
        areas: ["acp-contract"],
        scenarios: ["acp-offline-parsers"],
        unmatched: false,
      };
    }
    if (rel.startsWith("tests/store/")) {
      return {
        docsOnly: false,
        areas: ["store"],
        scenarios: ["store-models"],
        unmatched: false,
      };
    }
    if (rel.startsWith("tests/input/")) {
      return {
        docsOnly: false,
        areas: ["git-workspace"],
        scenarios: ["worktree-isolation"],
        unmatched: false,
      };
    }
    if (rel.startsWith("tests/ui/") || rel.startsWith("tests/e2e/")) {
      return {
        docsOnly: false,
        areas: ["ui-cli"],
        scenarios: ["pilot-screens"],
        unmatched: false,
      };
    }
    if (rel.startsWith("tests/fixtures/")) {
      return {
        docsOnly: false,
        areas: ["harnesses-policies-ci"],
        scenarios: ["policy-harness-tests"],
        unmatched: false,
      };
    }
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
  readonly state: "pass" | "missing" | "stale" | "historical" | "failed" | "blocked" | "skipped" | "unsupported";
  readonly detail: string;
}

export interface RouteSatisfactionReport {
  readonly ok: boolean;
  readonly entries: readonly RouteSatisfactionEntry[];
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
