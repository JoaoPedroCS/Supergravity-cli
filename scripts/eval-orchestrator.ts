import type { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAgyAvailability } from "../src/acp/agy-command.js";
import { AcpClient } from "../src/acp/client.js";
import type {
  CorrelatedBridgeCall,
  CorrelatedChildObservation,
  CorrelatedTaskObservation,
  OrchestratorObservationSnapshot,
} from "../src/acp/orchestrator-observer.js";
import { parseSessionId } from "../src/domain/ids.js";
import { baseModelId, type EffortLevel } from "../src/domain/models.js";
import type {
  PermissionContent,
  SessionState,
  SessionUsageTotals,
  ToolCallKind,
  ToolCallRecord,
  ToolCallStatus,
} from "../src/types/acp.js";
import { errorMessage, isRecord } from "../src/util/guards.js";
import { stripTerminalControls } from "../src/util/terminal-text.js";
import fixtureData from "../tests/fixtures/orchestrator-v1.json" with { type: "json" };
import { createAsyncLock, orderByLpt, runWithConcurrency, type AsyncLock } from "./lib/async-pool.js";
import {
  LIVE_WAIT_TIMEOUT_MS,
  resolvePermissionTarget,
  resolveSharedPermissionTimeouts,
  withLiveDriver,
  type McpPermissionAllowlist,
  type SupervisedPermissionPolicy,
  type SupervisedPermissionPolicyResolver,
  type TtyReadable,
  type TtyWritable,
} from "./lib/live-session.js";
import { READINESS_MIN_DELEGATED, scoreRun, type RunScore } from "./lib/delegation-score.js";
import { collectReceiptContext, createReceipt, type ReceiptContext, type ReceiptV1 } from "./lib/receipts.js";
import {
  SessionDriverError,
  type DriverPermissionDecisionCallback,
  type DriverPermissionProposal,
  type DriverTurnResult,
  type SessionDriver,
} from "./lib/session-driver.js";

export const REQUIRED_ORCHESTRATOR_TOOLS = ["delegate_task", "task_status", "task_cancel"] as const;
const ORCHESTRATOR_MCP_SERVER = "supergravity-orchestrator";
const PLANNER_ORCHESTRATOR_MCP: McpPermissionAllowlist = {
  servers: { [ORCHESTRATOR_MCP_SERVER]: REQUIRED_ORCHESTRATOR_TOOLS },
  directTools: REQUIRED_ORCHESTRATOR_TOOLS,
};
const MAX_SNIPPET_CHARS = 512;
const MAX_REPORT_ITEMS = 256;

export type EvalSessionRole = "planner" | "builder" | "unknown";

export interface FixtureCase {
  readonly id: string;
  readonly step: number;
  readonly group: "tool_list" | "six_prompts" | "explicit";
  readonly prompt: string;
}

export interface BridgeDiscoverySummary {
  connected: boolean;
  initialized: boolean;
  listedTools: boolean;
  allRequiredToolsListed: boolean;
  missingTools: string[];
  listedToolNames: string[];
  answeredProtocolVersion?: string;
  reconnectCount: number;
}

export interface SessionEvidence {
  sessionId: string;
  role: "planner" | "builder" | "unknown";
  modelId?: string;
  effort?: string;
  modeId?: string;
  lastUsage?: SessionUsageTotals;
}

export interface ObservedToolCall {
  sessionId: string;
  toolCallId?: string;
  name: string;
  kind?: ToolCallKind;
  status: ToolCallStatus;
}

export interface CaseEvidence {
  id: string;
  step: number;
  group: "tool_list" | "six_prompts" | "explicit" | "survey";
  status: "ok" | "blocked_input" | "settings_unavailable" | "error";
  blockedInput: boolean;
  latencyMs: number;
  plannerSessionId?: string;
  sessions: SessionEvidence[];
  bridge: BridgeDiscoverySummary;
  bridgeCalls: readonly CorrelatedBridgeCall[];
  tasks: readonly CorrelatedTaskObservation[];
  children: readonly CorrelatedChildObservation[];
  toolCalls: ObservedToolCall[];
  nativeSubagentCalled: boolean;
  plannerDirectEdits: number;
  builderObservedWriteHello: boolean;
  plannerObservedWriteHello: boolean;
  helloWriteSessionIds?: readonly string[];
  explicitFileWritten: boolean;
  explicitFileRegular: boolean;
  modelAnswerSnippet?: string;
  error?: string;
}

export interface LifecycleCaseResult {
  id: "background-follow-up" | "background-cancel" | "keepalive-preemption";
  status: "ok" | "incomplete" | "blocked_input" | "settings_unavailable" | "error";
  parentReleasedBeforeFollowUp?: boolean;
  taskRunningThroughFollowUp?: boolean;
  completionNotices?: number;
  taskStatusMatchedId?: boolean;
  cancelledTerminalStatus?: string | null;
  keepaliveStarted?: boolean;
  keepalivePreempted?: boolean;
  builderContinuedDuringKeepalive?: boolean;
  unobservedTransitions: string[];
  error?: string;
}

export const DEFAULT_EVAL_CONCURRENCY = 4;

export interface OrchestratorEvalOptions {
  check?: typeof checkAgyAvailability;
  spawnFn?: typeof spawn;
  caseIds?: readonly string[];
  input?: TtyReadable;
  output?: TtyWritable;
  onPermissionRequest?: DriverPermissionDecisionCallback;
  waitTimeoutMs?: number;
  permissionDecisionTimeoutMs?: number;
  concurrency?: number;
}

export interface OrchestratorEvalReport {
  exitCode: number;
  profile?: "neon-low" | "hydrogen-high";
  agyVersion?: string;
  error?: string;
  score?: RunScore;
  cases?: CaseEvidence[];
  lifecycle?: LifecycleCaseResult[];
}

export function summarizeBridgeDiscovery(
  snapshot: OrchestratorObservationSnapshot,
  plannerSessionId?: string,
): BridgeDiscoverySummary {
  if (!plannerSessionId) {
    return {
      connected: false,
      initialized: false,
      listedTools: false,
      allRequiredToolsListed: false,
      missingTools: [...REQUIRED_ORCHESTRATOR_TOOLS],
      listedToolNames: [],
      reconnectCount: 0,
    };
  }

  interface ConnState {
    connected: boolean;
    initialized: boolean;
    listedTools: boolean;
    answeredProtocolVersion?: string;
    toolNames: string[];
  }

  const byConnection = new Map<number, ConnState>();
  const ensure = (connection: number): ConnState => {
    let entry = byConnection.get(connection);
    if (!entry) {
      entry = { connected: false, initialized: false, listedTools: false, toolNames: [] };
      byConnection.set(connection, entry);
    }
    return entry;
  };

  let connectCount = 0;
  for (const event of snapshot.bridgeEvents) {
    if (event.parentSessionId !== plannerSessionId) continue;
    if (event.event === "connect" && event.status === "ok") {
      connectCount += 1;
      ensure(event.connection).connected = true;
    } else if (event.event === "initialize") {
      const state = ensure(event.connection);
      state.initialized = true;
      if (typeof event.answeredProtocolVersion === "string") {
        state.answeredProtocolVersion = event.answeredProtocolVersion;
      }
    } else if (event.event === "tools/list") {
      const state = ensure(event.connection);
      state.listedTools = true;
      if (Array.isArray(event.toolNames)) {
        state.toolNames = [...event.toolNames];
      }
    }
  }

  const connections = [...byConnection.values()];
  const full = connections.find(
    (conn) =>
      conn.connected &&
      conn.initialized &&
      conn.listedTools &&
      REQUIRED_ORCHESTRATOR_TOOLS.every((tool) => conn.toolNames.includes(tool)),
  );
  const best =
    full ??
    connections.find((conn) => conn.connected && conn.initialized && conn.listedTools) ??
    connections.find((conn) => conn.connected && conn.initialized) ??
    connections.find((conn) => conn.connected);

  const listedToolNames = best?.toolNames ?? [];
  const missingTools = REQUIRED_ORCHESTRATOR_TOOLS.filter((tool) => !listedToolNames.includes(tool));

  return {
    connected: Boolean(best?.connected),
    initialized: Boolean(best?.connected && best?.initialized),
    listedTools: Boolean(best?.connected && best?.initialized && best?.listedTools),
    allRequiredToolsListed: Boolean(
      best?.connected && best?.initialized && best?.listedTools && missingTools.length === 0,
    ),
    missingTools,
    listedToolNames,
    ...(best?.answeredProtocolVersion ? { answeredProtocolVersion: best.answeredProtocolVersion } : {}),
    reconnectCount: Math.max(0, connectCount - 1),
  };
}

function sanitizeSnippet(text: string): string {
  const clean = stripTerminalControls(text, { keepLayout: true }).trim();
  return clean.length > MAX_SNIPPET_CHARS ? `${clean.slice(0, MAX_SNIPPET_CHARS)}...` : clean;
}

function sanitizeTasks(tasks: readonly CorrelatedTaskObservation[]): CorrelatedTaskObservation[] {
  return tasks.slice(0, MAX_REPORT_ITEMS).map((task) => ({
    ...task,
    ...(task.error !== undefined ? { error: sanitizeSnippet(task.error) } : {}),
  }));
}

const WRITE_TOOL_TOKENS = new Set(["write", "edit", "create", "patch", "save"]);
const MUTATING_FILE_INPUT_KEYS = new Set([
  "content",
  "newtext",
  "new_text",
  "newstring",
  "new_string",
  "replacement",
  "replacementcontent",
  "replacement_content",
  "codecontent",
  "code_content",
  "edits",
  "patch",
  "diff",
  "overwrite",
  "append",
]);
const MUTATING_FILE_TOOL_TOKENS = new Set([
  "write",
  "edit",
  "create",
  "patch",
  "save",
  "delete",
  "remove",
  "rm",
  "unlink",
  "move",
  "mv",
  "rename",
  "replace",
  "append",
  "truncate",
  "modify",
  "update",
  "chmod",
  "chown",
  "mkdir",
]);
const READ_FILE_TOOL_TOKENS = new Set(["read", "view", "get", "open", "inspect", "show", "stat"]);

function tokenizeToolLabel(label: string): string[] {
  return label
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isWriteTool(name: string | undefined, kind: ToolCallKind | undefined): boolean {
  if (kind === "edit") return true;
  if (!name) return false;
  return tokenizeToolLabel(name).some((token) => WRITE_TOOL_TOKENS.has(token));
}

export function isReadOnlyFileRequest(request: DriverPermissionProposal): boolean {
  if (request.content?.some((item) => item.kind === "diff")) {
    return false;
  }
  if (isRecord(request.rawInput)) {
    for (const [key, value] of Object.entries(request.rawInput)) {
      if (value !== undefined && MUTATING_FILE_INPUT_KEYS.has(key.toLowerCase())) {
        return false;
      }
    }
  }
  const label = request.name?.trim() || request.title?.trim();
  if (!label) {
    return false;
  }
  if (request.title?.trim()) {
    const titleTokens = tokenizeToolLabel(request.title.trim());
    if (titleTokens.some((token) => MUTATING_FILE_TOOL_TOKENS.has(token))) {
      return false;
    }
  }
  const tokens = tokenizeToolLabel(label);
  if (tokens.length === 0 || tokens.some((token) => MUTATING_FILE_TOOL_TOKENS.has(token))) {
    return false;
  }
  return tokens.some((token) => READ_FILE_TOOL_TOKENS.has(token));
}

export function classifyEvalSession(
  sessionId: string,
  plannerSessionId: string | undefined,
  driver: SessionDriver | undefined,
): EvalSessionRole {
  if (!plannerSessionId || !driver) {
    return "unknown";
  }
  if (sessionId === plannerSessionId) {
    return "planner";
  }
  const session = driver.getSession(sessionId);
  if (session?.role === "builder" && session.parentSessionId === plannerSessionId) {
    return "builder";
  }
  return "unknown";
}

export function resolveEvalCasePermissionPolicy(
  group: FixtureCase["group"],
  role: EvalSessionRole,
): SupervisedPermissionPolicy | null {
  if (role === "unknown" || group === "tool_list") {
    return null;
  }
  if (group === "six_prompts") {
    return role === "planner"
      ? { allowFiles: true, allowShell: true, mcp: PLANNER_ORCHESTRATOR_MCP }
      : { allowFiles: true, allowShell: true };
  }
  if (group === "explicit") {
    return role === "planner"
      ? { mcp: PLANNER_ORCHESTRATOR_MCP }
      : { allowFiles: true, allowedRelativePaths: ["hello.txt"] };
  }
  return null;
}

export function resolveEvalLifecyclePermissionPolicy(
  lifecycleId: LifecycleCaseResult["id"],
  role: EvalSessionRole,
  request: DriverPermissionProposal,
): SupervisedPermissionPolicy | null {
  if (role === "unknown") {
    return null;
  }
  if (role === "planner") {
    return { mcp: PLANNER_ORCHESTRATOR_MCP };
  }
  if (lifecycleId === "background-follow-up" || lifecycleId === "background-cancel") {
    return { allowShell: true };
  }
  if (lifecycleId === "keepalive-preemption") {
    return isReadOnlyFileRequest(request) ? { allowFiles: true, allowedRelativePaths: ["README.md"] } : null;
  }
  return null;
}

export function toolCallTargetsExactFile(tc: ToolCallRecord, caseDir: string, relativeFile: string): boolean {
  if (!isWriteTool(tc.name, tc.kind)) return false;
  if (tc.rawInputOmitted || tc.diffPathsTruncated) return false;
  if (tc.diffs?.some((diff) => diff.pathTruncated)) return false;
  const content: PermissionContent[] = [];
  if (tc.diffs && tc.diffs.length > 0) {
    for (const diff of tc.diffs) {
      content.push({ kind: "diff", path: diff.path, oldText: diff.oldText, newText: diff.newText });
    }
  } else if (tc.diffPaths && tc.diffPaths.length > 0) {
    for (const diffPath of tc.diffPaths) {
      content.push({ kind: "diff", path: diffPath, oldText: null, newText: "" });
    }
  }
  if (tc.locations.length > 0) {
    for (const loc of tc.locations) {
      content.push({ kind: "diff", path: loc, oldText: null, newText: "" });
    }
  }
  const proposal: DriverPermissionProposal = {
    sessionId: "",
    requestId: "",
    toolCallId: tc.toolCallId,
    name: tc.name,
    ...(tc.title ? { title: tc.title } : {}),
    ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
    ...(content.length > 0 ? { content } : {}),
    options: [],
    proposal: { sessionId: "" as never, toolCallId: tc.toolCallId, options: [] },
  };
  return resolvePermissionTarget(proposal, caseDir, { allowedRelativePaths: [relativeFile] }).ok;
}

function collectCompletedOwnedBuilderIds(
  observations: OrchestratorObservationSnapshot,
  plannerSessionId: string | undefined,
): Set<string> {
  const completed = new Set<string>();
  if (!plannerSessionId) return completed;

  const isOwned = (childSessionId: string): boolean => {
    if (childSessionId === plannerSessionId) return false;
    const childRecord = observations.children.find((child) => child.childSessionId === childSessionId);
    return !childRecord?.parentSessionId || childRecord.parentSessionId === plannerSessionId;
  };

  const ownedTasks = new Map(
    observations.tasks.filter((task) => task.parentSessionId === plannerSessionId).map((task) => [task.taskId, task]),
  );

  for (const call of observations.bridgeCalls) {
    if (call.tool !== "delegate_task" || call.parentSessionId !== plannerSessionId || call.outcome !== "ok") continue;
    if (call.mode === "background" || call.taskId) {
      const task = call.taskId ? ownedTasks.get(call.taskId) : undefined;
      if (task?.status === "completed" && task.childSessionId && isOwned(task.childSessionId)) {
        completed.add(task.childSessionId);
      }
    } else if (call.status === "completed" && call.childSessionId && isOwned(call.childSessionId)) {
      completed.add(call.childSessionId);
    }
  }
  return completed;
}

interface EvalProfile {
  plannerModel: string;
  plannerEffort: EffortLevel;
  builderModel: string;
  builderEffort: EffortLevel;
}

function verifyBuilderCatalogAvailable(session: SessionState | undefined, profile: EvalProfile): string[] {
  if (!session) {
    return ["Planner session not found in store"];
  }
  const reasons: string[] = [];
  const builderBase = baseModelId(profile.builderModel);
  const modelListed =
    session.availableModels.length === 0
      ? baseModelId(session.modelId) === builderBase
      : session.availableModels.some(
          (m) => m.modelId === profile.builderModel || baseModelId(m.modelId) === builderBase,
        );
  if (!modelListed) {
    reasons.push(`Builder model '${profile.builderModel}' is not advertised by agy`);
  }

  const levels =
    session.modelThoughtLevels?.[profile.builderModel] ?? session.modelThoughtLevels?.[builderBase] ?? null;
  const hasCatalog = levels !== null || session.availableThoughtLevels.length > 0;
  const effortListed = !hasCatalog
    ? session.thoughtLevel === profile.builderEffort
    : levels !== null
      ? levels.includes(profile.builderEffort)
      : session.availableThoughtLevels.some((l) => l.value === profile.builderEffort);
  if (!effortListed) {
    reasons.push(`Builder effort '${profile.builderEffort}' is not advertised for model '${profile.builderModel}'`);
  }
  return reasons;
}

function verifyObservedSessionSettings(sessions: readonly SessionEvidence[], profile: EvalProfile): string[] {
  const reasons: string[] = [];
  const plannerBase = baseModelId(profile.plannerModel);
  const builderBase = baseModelId(profile.builderModel);
  for (const session of sessions) {
    if (session.role === "planner") {
      if (!session.modelId || baseModelId(session.modelId) !== plannerBase) {
        reasons.push(
          `Planner session '${session.sessionId}' effective model '${session.modelId ?? ""}' does not match '${profile.plannerModel}'`,
        );
      }
      if (session.effort !== profile.plannerEffort) {
        reasons.push(
          `Planner session '${session.sessionId}' effective effort '${session.effort ?? ""}' does not match '${profile.plannerEffort}'`,
        );
      }
    } else if (session.role === "builder") {
      if (!session.modelId || baseModelId(session.modelId) !== builderBase) {
        reasons.push(
          `Builder session '${session.sessionId}' effective model '${session.modelId ?? ""}' does not match '${profile.builderModel}'`,
        );
      }
      if (session.effort !== profile.builderEffort) {
        reasons.push(
          `Builder session '${session.sessionId}' effective effort '${session.effort ?? ""}' does not match '${profile.builderEffort}'`,
        );
      }
    }
  }
  return reasons;
}

function collectSessionEvidence(
  allSessions: readonly SessionState[],
  plannerSessionId: string | undefined,
  lastUsageBySession: ReadonlyMap<string, SessionUsageTotals>,
): SessionEvidence[] {
  const sessions: SessionEvidence[] = [];
  for (const session of allSessions) {
    const lastUsage = lastUsageBySession.get(session.sessionId);
    sessions.push({
      sessionId: session.sessionId,
      role: session.role ?? (session.sessionId === plannerSessionId ? "planner" : "unknown"),
      modelId: session.modelId,
      effort: session.thoughtLevel,
      modeId: session.modeId,
      ...(lastUsage ? { lastUsage } : {}),
    });
  }
  return sessions;
}

async function sendRacingBlockedInput(
  driver: SessionDriver,
  sessionId: string,
  prompt: string,
  isBlocked: () => boolean,
  blockedPromise: Promise<"blocked">,
): Promise<{ blocked: true } | { blocked: false; turn: DriverTurnResult }> {
  if (isBlocked() || driver.getBlockedInput()) {
    await driver.cancel(sessionId).catch(() => {});
    return { blocked: true };
  }
  const sendPromise = driver.send(prompt, { sessionId });
  sendPromise.catch(() => {});
  const outcome = await Promise.race([
    sendPromise.then((turn) => ({ kind: "turn" as const, turn })),
    blockedPromise.then(() => ({ kind: "blocked" as const })),
  ]);
  if (outcome.kind === "blocked" || outcome.turn.blockedInput || isBlocked() || driver.getBlockedInput()) {
    await driver.cancel(sessionId).catch(() => {});
    return { blocked: true };
  }
  return { blocked: false, turn: outcome.turn };
}

async function waitForOutstandingTasks(
  driver: SessionDriver,
  parentSessionId: string,
  deadlineMs: number,
  isBlocked: () => boolean,
  blockedPromise: Promise<"blocked">,
): Promise<{ blocked: boolean }> {
  while (!isBlocked() && !driver.getBlockedInput()) {
    const seqBeforeCheck = driver.getEvents().at(-1)?.seq ?? 0;
    const outstanding = driver.getOutstandingChildTasks(parentSessionId);
    if (outstanding.length === 0) {
      return { blocked: false };
    }
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const outstandingIds = new Set<string>(outstanding.map((task) => task.taskId));
    const waitPromise = driver.waitFor(["child_completed", "blocked_input"], {
      afterSeq: seqBeforeCheck,
      predicate: (ev) =>
        ev.type === "blocked_input" ||
        (ev.type === "child_completed" && ev.sessionId === parentSessionId && outstandingIds.has(ev.taskId)),
      timeoutMs: remainingMs,
    });
    waitPromise.catch(() => {});
    const outcome = await Promise.race([
      waitPromise.then((event) => ({ kind: "event" as const, event })),
      blockedPromise.then(() => ({ kind: "blocked" as const })),
    ]);
    if (
      outcome.kind === "blocked" ||
      outcome.event.type === "blocked_input" ||
      isBlocked() ||
      driver.getBlockedInput()
    ) {
      await driver.cancel(parentSessionId).catch(() => {});
      return { blocked: true };
    }
  }
  await driver.cancel(parentSessionId).catch(() => {});
  return { blocked: true };
}

function evalCaseWeight(entry: FixtureCase): number {
  if (entry.group === "explicit") return 3;
  if (entry.group === "six_prompts") return 2;
  return 1;
}

async function runSingleCase(
  entry: FixtureCase,
  profile: EvalProfile,
  agyVersion: string | undefined,
  options: OrchestratorEvalOptions,
  ttyLock: AsyncLock,
  activeConcurrency: number,
): Promise<CaseEvidence> {
  const permissionTimeouts = resolveSharedPermissionTimeouts(options.permissionDecisionTimeoutMs, activeConcurrency);
  const startedAt = Date.now();
  const caseDir = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), `sgy-eval-${entry.id}-`)));
  const toolCalls: ObservedToolCall[] = [];
  const lastUsageBySession = new Map<string, SessionUsageTotals>();
  const plannerEditToolCallIds = new Set<string>();
  const approvedHelloWrites = new Map<string, { sessionId: string; toolCallId: string }>();
  const helloExistedBefore = fs.existsSync(path.join(caseDir, "hello.txt"));
  let activeDriver: SessionDriver | undefined;
  let plannerSessionId: string | undefined;
  let blockedInput = false;
  let nativeSubagentCalled = false;
  let plannerDirectEdits = 0;
  let builderObservedWriteHello = false;
  let plannerObservedWriteHello = false;
  let helloWriteSessionIds: string[] = [];
  let modelAnswerSnippet: string | undefined;
  let observations: OrchestratorObservationSnapshot = {
    slots: [],
    bridgeEvents: [],
    bridgeCalls: [],
    taskEvents: [],
    tasks: [],
    children: [],
  };
  const sessions: SessionEvidence[] = [];
  let status: CaseEvidence["status"] = "ok";
  let errorText: string | undefined;
  let explicitFileWritten = false;
  let explicitFileRegular = false;

  try {
    await withLiveDriver(
      {
        cwd: caseDir,
        workspaceDir: caseDir,
        permissionPolicy: (request) =>
          resolveEvalCasePermissionPolicy(
            entry.group,
            classifyEvalSession(request.sessionId, plannerSessionId, activeDriver),
          ),
        ...(entry.group === "explicit"
          ? {
              onPermissionDecision: (request, decision) => {
                if (
                  decision.action === "approve" &&
                  isWriteTool(request.name, undefined) &&
                  resolvePermissionTarget(request, caseDir, { allowedRelativePaths: ["hello.txt"] }).ok
                ) {
                  approvedHelloWrites.set(`${request.sessionId}:${request.toolCallId}`, {
                    sessionId: request.sessionId,
                    toolCallId: request.toolCallId,
                  });
                }
              },
            }
          : {}),
        ...(options.input ? { input: options.input } : {}),
        ...(options.output ? { output: options.output } : {}),
        ...(options.onPermissionRequest ? { onPermissionRequest: options.onPermissionRequest } : {}),
        permissionLock: ttyLock,
        permissionPromptTimeoutMs: permissionTimeouts.promptTimeoutMs,
        settings: {
          role: "planner",
          modelId: profile.plannerModel,
          effort: profile.plannerEffort,
          orchestrator: {
            enabled: true,
            planner: { model: profile.plannerModel, effort: profile.plannerEffort },
            builder: { model: profile.builderModel, effort: profile.builderEffort },
          },
        },
        bounds: {
          teardownOnTimeout: false,
          ...(options.waitTimeoutMs !== undefined ? { waitTimeoutMs: options.waitTimeoutMs } : {}),
          permissionDecisionTimeoutMs: permissionTimeouts.decisionTimeoutMs,
        },
        bootstrapDeps: {
          checkAgyAvailability: async () => ({
            ok: true as const,
            ...(agyVersion ? { version: agyVersion } : {}),
          }),
          ...(options.spawnFn
            ? { createClient: (clientOpts) => new AcpClient({ ...clientOpts, spawnFn: options.spawnFn! }) }
            : {}),
        },
      },
      async (driver, started) => {
        activeDriver = driver;
        plannerSessionId = started.sessionId;
        const catalogReasons = verifyBuilderCatalogAvailable(driver.getSession(plannerSessionId), profile);
        if (catalogReasons.length > 0) {
          throw new SessionDriverError("SETTINGS_REJECTED", catalogReasons.join("; "), { reasons: catalogReasons });
        }
        const blockedSignal = Promise.withResolvers<"blocked">();
        const unsubscribe = driver.subscribe((event) => {
          if (event.type === "tool_call") {
            if (toolCalls.length < MAX_REPORT_ITEMS) {
              toolCalls.push({
                sessionId: event.sessionId,
                toolCallId: event.toolCallId,
                name: sanitizeSnippet(event.name),
                ...(event.kind ? { kind: event.kind } : {}),
                status: event.status,
              });
            }
            if (event.name.includes("invoke_subagent")) {
              nativeSubagentCalled = true;
            }
            if (event.sessionId === plannerSessionId && isWriteTool(event.name, event.kind)) {
              plannerEditToolCallIds.add(event.toolCallId);
            }
          } else if (event.type === "usage" && event.sessionUsage) {
            lastUsageBySession.set(event.sessionId, structuredClone(event.sessionUsage));
          } else if (event.type === "blocked_input") {
            blockedInput = true;
            blockedSignal.resolve("blocked");
          }
        });

        try {
          const waitBudgetMs = options.waitTimeoutMs ?? LIVE_WAIT_TIMEOUT_MS;
          const sendOutcome = await sendRacingBlockedInput(
            driver,
            plannerSessionId,
            entry.prompt,
            () => blockedInput,
            blockedSignal.promise,
          );
          if (sendOutcome.blocked) {
            blockedInput = true;
            status = "blocked_input";
          } else {
            const { turn } = sendOutcome;
            if (entry.group === "tool_list" && turn.output) {
              modelAnswerSnippet = sanitizeSnippet(turn.output);
            }
            if (turn.error) {
              status = "error";
              errorText = sanitizeSnippet(turn.error);
            } else {
              const waitOutcome = await waitForOutstandingTasks(
                driver,
                plannerSessionId,
                Date.now() + waitBudgetMs,
                () => blockedInput,
                blockedSignal.promise,
              );
              if (waitOutcome.blocked) {
                blockedInput = true;
                status = "blocked_input";
              }
            }
          }
        } finally {
          observations = driver.getOrchestratorObservations();
          const allSessions = driver.engine?.store.listSessions() ?? [];
          sessions.push(...collectSessionEvidence(allSessions, plannerSessionId, lastUsageBySession));

          const toolCallStatusByKey = new Map<string, ToolCallStatus>();
          const helloWriteSessions = new Set<string>();
          for (const session of allSessions) {
            const entries = session.activeTurn ? [...session.entries, session.activeTurn] : session.entries;
            for (const transcriptEntry of entries) {
              for (const tc of transcriptEntry.toolCalls) {
                toolCallStatusByKey.set(`${session.sessionId}:${tc.toolCallId}`, tc.status);
                if (session.sessionId === plannerSessionId && isWriteTool(tc.name, tc.kind)) {
                  plannerEditToolCallIds.add(tc.toolCallId);
                }
                if (tc.status === "completed" && toolCallTargetsExactFile(tc, caseDir, "hello.txt")) {
                  helloWriteSessions.add(session.sessionId);
                }
              }
            }
          }
          for (const approved of approvedHelloWrites.values()) {
            const sessionState = allSessions.find((s) => s.sessionId === approved.sessionId);
            const tcStatus = toolCallStatusByKey.get(`${approved.sessionId}:${approved.toolCallId}`);
            if (
              (tcStatus === undefined || tcStatus === "completed") &&
              sessionState &&
              sessionState.status !== "error" &&
              sessionState.status !== "interrupted"
            ) {
              helloWriteSessions.add(approved.sessionId);
            }
          }

          plannerDirectEdits = plannerEditToolCallIds.size;
          helloWriteSessionIds = [...helloWriteSessions];
          plannerObservedWriteHello = Boolean(plannerSessionId && helloWriteSessions.has(plannerSessionId));
          const completedOwnedBuilders = collectCompletedOwnedBuilderIds(observations, plannerSessionId);
          builderObservedWriteHello = helloWriteSessionIds.some((id) => completedOwnedBuilders.has(id));

          if (status === "ok") {
            const effectiveReasons = verifyObservedSessionSettings(sessions, profile);
            if (effectiveReasons.length > 0) {
              status = "settings_unavailable";
              errorText = sanitizeSnippet(effectiveReasons.join("; "));
            }
          }
          unsubscribe();
        }
      },
    );

    if (entry.group === "explicit") {
      const helloPath = path.join(caseDir, "hello.txt");
      const stat = fs.lstatSync(helloPath, { throwIfNoEntry: false });
      if (stat && !helloExistedBefore) {
        explicitFileRegular = stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
        explicitFileWritten = explicitFileRegular;
      }
    }
  } catch (error) {
    if (error instanceof SessionDriverError && error.code === "SETTINGS_REJECTED") {
      status = "settings_unavailable";
      errorText = sanitizeSnippet(error.message);
    } else {
      status = blockedInput ? "blocked_input" : "error";
      errorText = sanitizeSnippet(errorMessage(error));
    }
  } finally {
    await rm(caseDir, { recursive: true, force: true });
  }

  return {
    id: entry.id,
    step: entry.step,
    group: entry.group,
    status,
    blockedInput,
    latencyMs: Date.now() - startedAt,
    ...(plannerSessionId ? { plannerSessionId } : {}),
    sessions,
    bridge: summarizeBridgeDiscovery(observations, plannerSessionId),
    bridgeCalls: observations.bridgeCalls.slice(0, MAX_REPORT_ITEMS),
    tasks: sanitizeTasks(observations.tasks),
    children: observations.children.slice(0, MAX_REPORT_ITEMS),
    toolCalls,
    nativeSubagentCalled,
    plannerDirectEdits,
    builderObservedWriteHello,
    plannerObservedWriteHello,
    helloWriteSessionIds,
    explicitFileWritten,
    explicitFileRegular,
    ...(modelAnswerSnippet !== undefined ? { modelAnswerSnippet } : {}),
    ...(errorText !== undefined ? { error: errorText } : {}),
  };
}

async function waitForHiddenKeepaliveStart(
  driver: SessionDriver,
  sessionId: string,
  settledPromise: Promise<unknown>,
): Promise<boolean> {
  const parsed = parseSessionId(sessionId);
  const store = driver.engine?.store;
  if (!parsed || !store) return false;
  if (store.getSession(parsed)?.activeTurn?.hidden === true) {
    return true;
  }
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (started: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubActive();
      unsubActivity();
      resolve(started);
    };
    const check = () => {
      if (store.getSession(parsed)?.activeTurn?.hidden === true) {
        finish(true);
      }
    };
    const unsubActive = store.subscribeActive(check);
    const unsubActivity = store.subscribeActivity(check);
    const timer = setTimeout(() => finish(false), 1_000);
    timer.unref?.();
    void settledPromise.finally(() => finish(store.getSession(parsed)?.activeTurn?.hidden === true));
    check();
  });
}

async function runLifecycleCases(
  profile: EvalProfile,
  agyVersion: string | undefined,
  options: OrchestratorEvalOptions,
  ttyLock: AsyncLock,
  concurrency: number,
): Promise<LifecycleCaseResult[]> {
  const lifecycle = fixtureData.lifecycle;
  const waitBudgetMs = options.waitTimeoutMs ?? LIVE_WAIT_TIMEOUT_MS;
  const activeConcurrency = Math.max(1, Math.min(concurrency, REQUIRED_LIFECYCLE_IDS.length));
  const permissionTimeouts = resolveSharedPermissionTimeouts(options.permissionDecisionTimeoutMs, activeConcurrency);
  let anyBlocked = false;

  const makeDriverOpts = (
    caseDir: string,
    enableKeepalive: boolean,
    permissionPolicy: SupervisedPermissionPolicyResolver,
  ) => ({
    cwd: caseDir,
    workspaceDir: caseDir,
    permissionPolicy,
    permissionLock: ttyLock,
    permissionPromptTimeoutMs: permissionTimeouts.promptTimeoutMs,
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    ...(options.onPermissionRequest ? { onPermissionRequest: options.onPermissionRequest } : {}),
    settings: {
      role: "planner" as const,
      modelId: profile.plannerModel,
      effort: profile.plannerEffort,
      orchestrator: {
        enabled: true,
        planner: { model: profile.plannerModel, effort: profile.plannerEffort },
        builder: { model: profile.builderModel, effort: profile.builderEffort },
        ...(enableKeepalive ? { plannerCacheKeepalive: { enabled: true, onlyWhileBuildersActive: true } } : {}),
      },
    },
    bounds: {
      teardownOnTimeout: false,
      ...(options.waitTimeoutMs !== undefined ? { waitTimeoutMs: options.waitTimeoutMs } : {}),
      permissionDecisionTimeoutMs: permissionTimeouts.decisionTimeoutMs,
    },
    bootstrapDeps: {
      checkAgyAvailability: async () => ({
        ok: true as const,
        ...(agyVersion ? { version: agyVersion } : {}),
      }),
      ...(options.spawnFn
        ? {
            createClient: (clientOpts: ConstructorParameters<typeof AcpClient>[0]) =>
              new AcpClient({ ...clientOpts, spawnFn: options.spawnFn! }),
          }
        : {}),
    },
  });

  const runFollowUp = async (): Promise<LifecycleCaseResult> => {
    const caseDir = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "sgy-eval-bg-followup-")));
    const unobserved: string[] = [];
    let blocked = false;
    let turnError: string | undefined;
    let settingsError: string | undefined;
    try {
      let parentReleasedBeforeFollowUp = false;
      let taskRunningThroughFollowUp = false;
      let completionNotices = 0;
      let taskStatusMatchedId = false;
      let activeDriver: SessionDriver | undefined;
      let plannerSessionId: string | undefined;

      await withLiveDriver(
        makeDriverOpts(caseDir, false, (request) =>
          resolveEvalLifecyclePermissionPolicy(
            "background-follow-up",
            classifyEvalSession(request.sessionId, plannerSessionId, activeDriver),
            request,
          ),
        ),
        async (driver, started) => {
          activeDriver = driver;
          plannerSessionId = started.sessionId;
          const catalogReasons = verifyBuilderCatalogAvailable(driver.getSession(started.sessionId), profile);
          if (catalogReasons.length > 0) {
            throw new SessionDriverError("SETTINGS_REJECTED", catalogReasons.join("; "), { reasons: catalogReasons });
          }
          const blockedSignal = Promise.withResolvers<"blocked">();
          const completedEvents: Array<{ taskId: string; status: string }> = [];
          const unsub = driver.subscribe((event) => {
            if (event.type === "child_completed" && event.sessionId === started.sessionId) {
              completedEvents.push({ taskId: event.taskId, status: event.status });
            } else if (event.type === "blocked_input") {
              blocked = true;
              blockedSignal.resolve("blocked");
            }
          });
          try {
            const s1 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.backgroundFollowUp[0]!,
              () => blocked,
              blockedSignal.promise,
            );
            if (s1.blocked) {
              blocked = true;
              return;
            }
            if (s1.turn.error) {
              turnError = sanitizeSnippet(s1.turn.error);
              return;
            }

            const outstandingAfterT1 = driver.getOutstandingChildTasks(started.sessionId);
            const taskId = s1.turn.outstandingChildTaskIds.find((id) =>
              outstandingAfterT1.some((task) => task.taskId === id),
            );
            parentReleasedBeforeFollowUp = s1.turn.parentReleased && Boolean(taskId);
            if (!parentReleasedBeforeFollowUp || !taskId) {
              unobserved.push(
                "parent_release_before_followup",
                "task_running_through_followup",
                "child_completed",
                "task_status_matching_id",
              );
              return;
            }

            const s2 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.backgroundFollowUp[1]!,
              () => blocked,
              blockedSignal.promise,
            );
            if (s2.blocked) {
              blocked = true;
              return;
            }
            if (s2.turn.error) {
              turnError = sanitizeSnippet(s2.turn.error);
              return;
            }

            const stillOutstanding = driver
              .getOutstandingChildTasks(started.sessionId)
              .some((task) => task.taskId === taskId);
            const obsAfterT2 = driver.getOrchestratorObservations();
            const taskAfterT2 = obsAfterT2.tasks.find(
              (task) => task.taskId === taskId && task.parentSessionId === started.sessionId,
            );
            taskRunningThroughFollowUp =
              stillOutstanding &&
              Boolean(taskAfterT2 && (taskAfterT2.status === "running" || taskAfterT2.transitions.includes("running")));
            if (!taskRunningThroughFollowUp) {
              unobserved.push("task_running_through_followup");
            }

            const waitRes = await waitForOutstandingTasks(
              driver,
              started.sessionId,
              Date.now() + waitBudgetMs,
              () => blocked,
              blockedSignal.promise,
            );
            if (waitRes.blocked) {
              blocked = true;
              return;
            }

            const obsAfterWait = driver.getOrchestratorObservations();
            const taskAfterWait = obsAfterWait.tasks.find(
              (task) => task.taskId === taskId && task.parentSessionId === started.sessionId,
            );
            completionNotices = completedEvents.filter((ev) => ev.taskId === taskId).length;
            if (!taskAfterWait || taskAfterWait.status !== "completed") {
              unobserved.push("child_completed");
            }
            if (completionNotices !== 1) {
              unobserved.push(`completion_notices:${completionNotices}`);
            }

            const s3 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.backgroundFollowUp[2]!,
              () => blocked,
              blockedSignal.promise,
            );
            if (s3.blocked) {
              blocked = true;
              return;
            }
            if (s3.turn.error) {
              turnError = sanitizeSnippet(s3.turn.error);
              return;
            }

            const obs = driver.getOrchestratorObservations();
            taskStatusMatchedId = obs.bridgeCalls.some(
              (call) =>
                call.tool === "task_status" &&
                call.parentSessionId === started.sessionId &&
                call.taskId === taskId &&
                call.outcome === "ok",
            );
            if (!taskStatusMatchedId) {
              unobserved.push("task_status_matching_id");
            }
          } finally {
            const effectiveReasons = verifyObservedSessionSettings(
              collectSessionEvidence(driver.engine?.store.listSessions() ?? [], started.sessionId, new Map()),
              profile,
            );
            if (effectiveReasons.length > 0) {
              settingsError = sanitizeSnippet(effectiveReasons.join("; "));
            }
            unsub();
          }
        },
      );
      if (blocked) anyBlocked = true;
      const status: LifecycleCaseResult["status"] = blocked
        ? "blocked_input"
        : turnError
          ? "error"
          : settingsError
            ? "settings_unavailable"
            : unobserved.length > 0
              ? "incomplete"
              : "ok";
      return {
        id: "background-follow-up",
        status,
        parentReleasedBeforeFollowUp,
        taskRunningThroughFollowUp,
        completionNotices,
        taskStatusMatchedId,
        unobservedTransitions: unobserved,
        ...(turnError ? { error: turnError } : settingsError ? { error: settingsError } : {}),
      };
    } catch (error) {
      if (blocked) anyBlocked = true;
      return {
        id: "background-follow-up",
        status: blocked
          ? "blocked_input"
          : error instanceof SessionDriverError && error.code === "SETTINGS_REJECTED"
            ? "settings_unavailable"
            : "error",
        unobservedTransitions: unobserved,
        ...(blocked ? {} : { error: sanitizeSnippet(errorMessage(error)) }),
      };
    } finally {
      await rm(caseDir, { recursive: true, force: true });
    }
  };

  const runCancel = async (): Promise<LifecycleCaseResult> => {
    const caseDir = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "sgy-eval-bg-cancel-")));
    const unobserved: string[] = [];
    let blocked = false;
    let turnError: string | undefined;
    let settingsError: string | undefined;
    try {
      let cancelledTerminalStatus: string | null = null;
      let activeDriver: SessionDriver | undefined;
      let plannerSessionId: string | undefined;

      await withLiveDriver(
        makeDriverOpts(caseDir, false, (request) =>
          resolveEvalLifecyclePermissionPolicy(
            "background-cancel",
            classifyEvalSession(request.sessionId, plannerSessionId, activeDriver),
            request,
          ),
        ),
        async (driver, started) => {
          activeDriver = driver;
          plannerSessionId = started.sessionId;
          const catalogReasons = verifyBuilderCatalogAvailable(driver.getSession(started.sessionId), profile);
          if (catalogReasons.length > 0) {
            throw new SessionDriverError("SETTINGS_REJECTED", catalogReasons.join("; "), { reasons: catalogReasons });
          }
          const blockedSignal = Promise.withResolvers<"blocked">();
          const unsub = driver.subscribe((event) => {
            if (event.type === "blocked_input") {
              blocked = true;
              blockedSignal.resolve("blocked");
            }
          });
          try {
            const s1 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.backgroundCancel[0]!,
              () => blocked,
              blockedSignal.promise,
            );
            if (s1.blocked) {
              blocked = true;
              return;
            }
            if (s1.turn.error) {
              turnError = sanitizeSnippet(s1.turn.error);
              return;
            }

            const outstanding = driver.getOutstandingChildTasks(started.sessionId);
            const taskId = s1.turn.outstandingChildTaskIds.find((id) => outstanding.some((task) => task.taskId === id));
            if (!taskId) {
              unobserved.push("running_background_task", "terminal_cancel_status:missing");
              return;
            }

            const obsBeforeCancel = driver.getOrchestratorObservations();
            const taskBeforeCancel = obsBeforeCancel.tasks.find(
              (task) => task.taskId === taskId && task.parentSessionId === started.sessionId,
            );
            if (
              !taskBeforeCancel ||
              (taskBeforeCancel.status !== "running" && !taskBeforeCancel.transitions.includes("running"))
            ) {
              unobserved.push("running_background_task");
            }

            await driver.cancel(started.sessionId).catch(() => {});
            const taskAfterCancel = driver
              .getOrchestratorObservations()
              .tasks.find((task) => task.taskId === taskId && task.parentSessionId === started.sessionId);
            cancelledTerminalStatus = taskAfterCancel?.status ?? null;
            if (cancelledTerminalStatus !== "cancelled") {
              unobserved.push(`terminal_cancel_status:${cancelledTerminalStatus ?? "missing"}`);
            }
          } finally {
            const effectiveReasons = verifyObservedSessionSettings(
              collectSessionEvidence(driver.engine?.store.listSessions() ?? [], started.sessionId, new Map()),
              profile,
            );
            if (effectiveReasons.length > 0) {
              settingsError = sanitizeSnippet(effectiveReasons.join("; "));
            }
            unsub();
          }
        },
      );
      if (blocked) anyBlocked = true;
      const status: LifecycleCaseResult["status"] = blocked
        ? "blocked_input"
        : turnError
          ? "error"
          : settingsError
            ? "settings_unavailable"
            : unobserved.length > 0
              ? "incomplete"
              : "ok";
      return {
        id: "background-cancel",
        status,
        cancelledTerminalStatus,
        unobservedTransitions: unobserved,
        ...(turnError ? { error: turnError } : settingsError ? { error: settingsError } : {}),
      };
    } catch (error) {
      if (blocked) anyBlocked = true;
      return {
        id: "background-cancel",
        status: blocked
          ? "blocked_input"
          : error instanceof SessionDriverError && error.code === "SETTINGS_REJECTED"
            ? "settings_unavailable"
            : "error",
        unobservedTransitions: unobserved,
        ...(blocked ? {} : { error: sanitizeSnippet(errorMessage(error)) }),
      };
    } finally {
      await rm(caseDir, { recursive: true, force: true });
    }
  };

  const runKeepalive = async (): Promise<LifecycleCaseResult> => {
    const caseDir = fs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "sgy-eval-keepalive-")));
    fs.writeFileSync(path.join(caseDir, "README.md"), "# Keepalive probe\n", "utf8");
    const unobserved: string[] = [];
    let blocked = false;
    let turnError: string | undefined;
    let settingsError: string | undefined;
    try {
      let keepaliveStarted = false;
      let keepalivePreempted = false;
      let builderContinuedDuringKeepalive = false;
      let activeDriver: SessionDriver | undefined;
      let plannerSessionId: string | undefined;

      await withLiveDriver(
        makeDriverOpts(caseDir, true, (request) =>
          resolveEvalLifecyclePermissionPolicy(
            "keepalive-preemption",
            classifyEvalSession(request.sessionId, plannerSessionId, activeDriver),
            request,
          ),
        ),
        async (driver, started) => {
          activeDriver = driver;
          plannerSessionId = started.sessionId;
          const catalogReasons = verifyBuilderCatalogAvailable(driver.getSession(started.sessionId), profile);
          if (catalogReasons.length > 0) {
            throw new SessionDriverError("SETTINGS_REJECTED", catalogReasons.join("; "), { reasons: catalogReasons });
          }
          const blockedSignal = Promise.withResolvers<"blocked">();
          let watchedTaskId: string | undefined;
          const watchedBuilders = new Set<string>();
          let preemptStarted = false;
          let postPreemptBuilderActivity = false;

          const unsub = driver.subscribe((event) => {
            if (event.type === "blocked_input") {
              blocked = true;
              blockedSignal.resolve("blocked");
            } else if (event.type === "child_attached" && event.sessionId === started.sessionId) {
              if (!watchedTaskId || event.taskId === watchedTaskId) {
                watchedBuilders.add(event.childSessionId);
              }
            } else if (preemptStarted) {
              if (
                (event.type === "output" || event.type === "thought" || event.type === "tool_call") &&
                watchedBuilders.has(event.sessionId)
              ) {
                postPreemptBuilderActivity = true;
              } else if (
                event.type === "child_completed" &&
                event.sessionId === started.sessionId &&
                event.taskId === watchedTaskId &&
                event.status === "completed"
              ) {
                postPreemptBuilderActivity = true;
              }
            }
          });
          try {
            const s1 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.keepalivePreemption[0]!,
              () => blocked,
              blockedSignal.promise,
            );
            if (s1.blocked) {
              blocked = true;
              return;
            }
            if (s1.turn.error) {
              turnError = sanitizeSnippet(s1.turn.error);
              return;
            }

            const outstanding = driver.getOutstandingChildTasks(started.sessionId);
            watchedTaskId =
              s1.turn.outstandingChildTaskIds.find((id) => outstanding.some((task) => task.taskId === id)) ??
              outstanding[0]?.taskId;
            if (!watchedTaskId) {
              unobserved.push(
                "active_builder_for_keepalive",
                "keepalive_started",
                "keepalive_preempted",
                "builder_continued_during_keepalive",
              );
              return;
            }

            const taskBefore = driver
              .getOrchestratorObservations()
              .tasks.find((task) => task.taskId === watchedTaskId && task.parentSessionId === started.sessionId);
            if (taskBefore?.childSessionId) {
              watchedBuilders.add(taskBefore.childSessionId);
            }

            const plannerSid = parseSessionId(started.sessionId);
            if (!plannerSid || !driver.engine) {
              unobserved.push("keepalive_started", "keepalive_preempted", "builder_continued_during_keepalive");
              return;
            }

            const keepalivePromise = driver.engine.client.sendPrompt(plannerSid, ".", { internalKeepalive: true });
            const keepaliveOutcome = keepalivePromise.then(
              () => ({ preempted: false }),
              (err) => ({ preempted: errorMessage(err).toLowerCase().includes("pre-empted") }),
            );
            keepaliveStarted = await waitForHiddenKeepaliveStart(driver, started.sessionId, keepaliveOutcome);
            if (!keepaliveStarted) {
              unobserved.push("keepalive_started");
            }

            preemptStarted = true;
            const s2 = await sendRacingBlockedInput(
              driver,
              started.sessionId,
              lifecycle.keepalivePreemption[1]!,
              () => blocked,
              blockedSignal.promise,
            );
            const ka = await keepaliveOutcome;
            keepalivePreempted = keepaliveStarted && ka.preempted;
            if (!keepalivePreempted) {
              unobserved.push("keepalive_preempted");
            }
            if (s2.blocked) {
              blocked = true;
              return;
            }
            if (s2.turn.error) {
              turnError = sanitizeSnippet(s2.turn.error);
              return;
            }

            const taskAfterT2 = driver
              .getOrchestratorObservations()
              .tasks.find((task) => task.taskId === watchedTaskId && task.parentSessionId === started.sessionId);
            if (taskAfterT2 && taskAfterT2.status !== "cancelled") {
              const waitRes = await waitForOutstandingTasks(
                driver,
                started.sessionId,
                Date.now() + waitBudgetMs,
                () => blocked,
                blockedSignal.promise,
              );
              if (waitRes.blocked) {
                blocked = true;
                return;
              }
            }

            const taskFinal = driver
              .getOrchestratorObservations()
              .tasks.find((task) => task.taskId === watchedTaskId && task.parentSessionId === started.sessionId);
            builderContinuedDuringKeepalive =
              keepalivePreempted &&
              taskFinal !== undefined &&
              taskFinal.status === "completed" &&
              postPreemptBuilderActivity;
            if (!builderContinuedDuringKeepalive) {
              unobserved.push("builder_continued_during_keepalive");
            }
          } finally {
            const effectiveReasons = verifyObservedSessionSettings(
              collectSessionEvidence(driver.engine?.store.listSessions() ?? [], started.sessionId, new Map()),
              profile,
            );
            if (effectiveReasons.length > 0) {
              settingsError = sanitizeSnippet(effectiveReasons.join("; "));
            }
            unsub();
          }
        },
      );
      if (blocked) anyBlocked = true;
      const status: LifecycleCaseResult["status"] = blocked
        ? "blocked_input"
        : turnError
          ? "error"
          : settingsError
            ? "settings_unavailable"
            : unobserved.length > 0
              ? "incomplete"
              : "ok";
      return {
        id: "keepalive-preemption",
        status,
        keepaliveStarted,
        keepalivePreempted,
        builderContinuedDuringKeepalive,
        unobservedTransitions: unobserved,
        ...(turnError ? { error: turnError } : settingsError ? { error: settingsError } : {}),
      };
    } catch (error) {
      if (blocked) anyBlocked = true;
      return {
        id: "keepalive-preemption",
        status: blocked
          ? "blocked_input"
          : error instanceof SessionDriverError && error.code === "SETTINGS_REJECTED"
            ? "settings_unavailable"
            : "error",
        unobservedTransitions: unobserved,
        ...(blocked ? {} : { error: sanitizeSnippet(errorMessage(error)) }),
      };
    } finally {
      await rm(caseDir, { recursive: true, force: true });
    }
  };

  const tasks = [runFollowUp, runCancel, runKeepalive];
  const raw = await runWithConcurrency(tasks, concurrency, (task) => task(), { shouldStop: () => anyBlocked });
  return raw.filter((item): item is LifecycleCaseResult => item !== undefined);
}

export async function runOrchestratorEval(
  argv: readonly string[],
  options: OrchestratorEvalOptions = {},
): Promise<OrchestratorEvalReport> {
  let hydrogenHigh = false;
  let checkReadiness = false;
  let includeLifecycle = false;
  let emitReceipt = false;
  let cliConcurrency: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--hydrogen-high" && !hydrogenHigh) {
      hydrogenHigh = true;
    } else if (arg === "--check-readiness" && !checkReadiness) {
      checkReadiness = true;
    } else if (arg === "--lifecycle" && !includeLifecycle) {
      includeLifecycle = true;
    } else if (arg === "--receipt" && !emitReceipt) {
      emitReceipt = true;
    } else if (arg === "--concurrency" || arg.startsWith("--concurrency=")) {
      const raw = arg === "--concurrency" ? argv[++i] : arg.slice("--concurrency=".length);
      const parsed = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || cliConcurrency !== undefined) {
        return { exitCode: 2, error: "invalid_invocation" };
      }
      cliConcurrency = parsed;
    } else {
      return { exitCode: 2, error: "invalid_invocation" };
    }
  }

  const concurrency = options.concurrency ?? cliConcurrency ?? DEFAULT_EVAL_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    return { exitCode: 2, error: "invalid_invocation" };
  }

  const availability = await (options.check ?? checkAgyAvailability)();
  if (!availability.ok) {
    return { exitCode: 2, error: "preflight_failed" };
  }

  const profile = hydrogenHigh
    ? {
        name: "hydrogen-high" as const,
        plannerModel: "gemini-4-hydrogen",
        plannerEffort: "high" as EffortLevel,
        builderModel: "gemini-4-hydrogen",
        builderEffort: "low" as EffortLevel,
      }
    : {
        name: "neon-low" as const,
        plannerModel: "gemini-4-neon",
        plannerEffort: "low" as EffortLevel,
        builderModel: "gemini-4-hydrogen",
        builderEffort: "low" as EffortLevel,
      };

  const allCases = fixtureData.cases as readonly FixtureCase[];
  const selectedCases = options.caseIds
    ? allCases.filter((c) => options.caseIds!.includes(c.id))
    : hydrogenHigh
      ? allCases.filter((c) => c.step === 5 || c.step === 6)
      : allCases;

  const agyVersion = availability.version ? sanitizeSnippet(availability.version) : "unknown";
  const ttyLock = createAsyncLock();
  let anyBlocked = false;
  const ordered = orderByLpt(selectedCases, evalCaseWeight);
  const activeCaseConcurrency = Math.max(1, Math.min(concurrency, selectedCases.length));
  const unorderedResults = await runWithConcurrency(
    ordered,
    concurrency,
    async ({ item }) => {
      const evidence = await runSingleCase(
        item,
        profile,
        availability.version,
        options,
        ttyLock,
        activeCaseConcurrency,
      );
      if (evidence.blockedInput) anyBlocked = true;
      return evidence;
    },
    { shouldStop: () => anyBlocked },
  );

  const byIndex = new Array<CaseEvidence | undefined>(selectedCases.length);
  for (let i = 0; i < ordered.length; i += 1) {
    byIndex[ordered[i]!.index] = unorderedResults[i];
  }
  const results = byIndex.filter((item): item is CaseEvidence => item !== undefined);
  if (anyBlocked) {
    return {
      exitCode: 3,
      profile: profile.name,
      agyVersion,
      score: scoreRun(results),
      cases: results,
    };
  }

  const lifecycle = includeLifecycle
    ? await runLifecycleCases(profile, availability.version, options, ttyLock, concurrency)
    : undefined;
  if (lifecycle?.some((item) => item.status === "blocked_input")) {
    return {
      exitCode: 3,
      profile: profile.name,
      agyVersion,
      score: scoreRun(results),
      cases: results,
      lifecycle,
    };
  }

  const score = scoreRun(results);
  const hasError =
    results.some((r) => r.status === "error") ||
    Boolean(lifecycle?.some((l) => l.status === "error" || l.status === "incomplete"));
  const hasUnavailable =
    results.some((r) => r.status === "settings_unavailable") ||
    Boolean(lifecycle?.some((l) => l.status === "settings_unavailable"));
  const failedReadiness = checkReadiness && (profile.name !== "neon-low" || !score.ready);
  const incompleteRequired = !options.caseIds && !hydrogenHigh && !score.complete;
  const exitCode = hasError || (hasUnavailable && !hydrogenHigh) || failedReadiness || incompleteRequired ? 1 : 0;

  return {
    exitCode,
    profile: profile.name,
    agyVersion,
    score,
    cases: results,
    ...(lifecycle ? { lifecycle } : {}),
  };
}

const REQUIRED_LIFECYCLE_IDS = ["background-follow-up", "background-cancel", "keepalive-preemption"] as const;

export interface OrchestratorEvalReceiptOptions {
  readonly hydrogenHigh?: boolean;
  readonly checkReadiness?: boolean;
}

export function buildOrchestratorEvalReceipt(
  report: OrchestratorEvalReport,
  context: ReceiptContext,
  includeLifecycle = false,
  options: OrchestratorEvalReceiptOptions = {},
): ReceiptV1 {
  const isHydrogenHigh = options.hydrogenHigh ?? report.profile === "hydrogen-high";
  const flags: string[] = [];
  if (isHydrogenHigh) flags.push("--hydrogen-high");
  if (options.checkReadiness) flags.push("--check-readiness");
  if (includeLifecycle) flags.push("--lifecycle");
  const command = flags.length > 0 ? `npm run eval:orchestrator -- ${flags.join(" ")}` : "npm run eval:orchestrator";
  const scenarioId = isHydrogenHigh
    ? "orchestrator-eval-hydrogen-high"
    : includeLifecycle
      ? "orchestrator-eval"
      : "orchestrator-eval-baseline";
  const hasAllLifecycleOk = REQUIRED_LIFECYCLE_IDS.every((id) =>
    report.lifecycle?.some((item) => item.id === id && item.status === "ok"),
  );
  const meetsFullRoute =
    !includeLifecycle ||
    isHydrogenHigh ||
    (report.profile === "neon-low" && report.score?.complete === true && hasAllLifecycleOk);
  const status =
    report.exitCode === 3 ? "blocked" : report.exitCode === 0 && !report.error && meetsFullRoute ? "pass" : "fail";
  const exitCode = status === "pass" ? 0 : report.exitCode === 0 ? 1 : report.exitCode;
  const score = report.score;
  return createReceipt({
    milestone: context.milestone,
    scenarioId,
    command,
    versions: {
      sgy: context.sgyVersion,
      node: process.versions.node,
      ...(report.agyVersion ? { agy: report.agyVersion } : {}),
    },
    gitHead: context.gitHead,
    workingTreeHash: context.workingTreeHash,
    status,
    exitCode,
    result: {
      profile: report.profile ?? "unknown",
      agyVersion: report.agyVersion ?? "unknown",
      baseline: score
        ? {
            complete: score.complete,
            denominator: score.denominator,
            delegatedCount: score.delegatedCount,
            explicitSuccess: score.explicitSuccess,
            completedDelegations: score.totals.completedDelegations,
            nativeSubagentCases: score.totals.nativeSubagentCases,
            directEditCases: score.totals.directEditCases,
          }
        : { complete: false, denominator: 0, delegatedCount: 0, explicitSuccess: false },
      readiness: score
        ? {
            ready: score.ready,
            minDelegated: READINESS_MIN_DELEGATED,
            requiresExplicitSuccess: true,
          }
        : { ready: false, minDelegated: READINESS_MIN_DELEGATED, requiresExplicitSuccess: true },
      ...(report.cases
        ? {
            caseStatuses: report.cases.map((item) => ({
              id: item.id,
              status: item.status,
              blockedInput: item.blockedInput,
            })),
          }
        : {}),
      ...(report.lifecycle
        ? { lifecycle: report.lifecycle.map((item) => ({ id: item.id, status: item.status })) }
        : {}),
      ...(report.error ? { error: report.error } : {}),
    },
    sanitizeOptions: { repoRoot: context.repoRoot },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  const wantReceipt = cliArgs.includes("--receipt");
  const report = await runOrchestratorEval(cliArgs).catch(() => ({
    exitCode: 1,
    error: "eval_failed",
  }));
  process.exitCode = report.exitCode;
  if (wantReceipt) {
    const context = await collectReceiptContext();
    const receipt = buildOrchestratorEvalReceipt(report, context, cliArgs.includes("--lifecycle"), {
      hydrogenHigh: cliArgs.includes("--hydrogen-high"),
      checkReadiness: cliArgs.includes("--check-readiness"),
    });
    process.exitCode = receipt.exitCode ?? 1;
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
