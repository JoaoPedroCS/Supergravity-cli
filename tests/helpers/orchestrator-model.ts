import assert from "node:assert/strict";
import net from "node:net";
import fc from "fast-check";
import { vi } from "vitest";
import type { AcpClient } from "../../src/acp/client.js";
import type { OrchestratorTaskLimits } from "../../src/acp/orchestrator-tasks.js";
import {
  asPlannerSessionId,
  type AbsolutePath,
  type BuilderSessionId,
  type PlannerSessionId,
  type TaskId,
} from "../../src/domain/ids.js";
import { DEFAULT_ORCHESTRATOR_CONFIG, type OrchestratorConfig } from "../../src/store/local-config.js";
import type { SessionStore } from "../../src/store/session-store.js";
import { createConnectedClient, defaultSessionNewPayload, type FakeAgyServer } from "./fake-agy.js";
import { absPath, builderSid, plannerSid } from "./ids.js";
import { modelClock } from "./model-runs.js";

export type ParentIdx = 0 | 1;
export type PromptOutcome = "ok" | "fail_tool" | "error" | "cancelled";
export type TerminalStatus = "completed" | "error" | "cancelled" | "escalated";
export type ReuseTarget = "none" | "own_warm" | "own_cold" | "own_active" | "foreign" | "closed";

export interface McpBridgeClient {
  listTools(): Promise<unknown>;
  waitForDispatch(): Promise<void>;
  callDelegateTask(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  callTaskStatus(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  callTaskCancel(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

export async function connectMcpBridge(newSessionParams: Record<string, unknown>): Promise<McpBridgeClient> {
  const mcpServers = newSessionParams.mcpServers as Array<{
    name: string;
    env: Array<{ name: string; value: string }>;
  }>;
  assert.equal(mcpServers.length, 1);
  const envMap = new Map(mcpServers[0]!.env.map((e) => [e.name, e.value]));
  const port = Number(envMap.get("SUPERGRAVITY_MCP_PORT"));
  const token = envMap.get("SUPERGRAVITY_MCP_TOKEN")!;
  const sessionId = envMap.get("SUPERGRAVITY_PARENT_SESSION_ID")!;

  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.setEncoding("utf8");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.write(`${JSON.stringify({ type: "auth", token, sessionId })}\n`);

  let seq = 1;
  let buf = "";
  let closed = false;
  const pending = new Map<number, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  const failAll = () => {
    closed = true;
    for (const [, waiter] of pending) waiter.reject(new Error("MCP bridge socket closed"));
    pending.clear();
  };
  socket.once("close", failAll);
  socket.once("error", failAll);
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const waiter = pending.get(msg.id);
          if (waiter) {
            pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  const request = (method: string, params?: unknown) => {
    if (closed || socket.destroyed) return Promise.reject(new Error("MCP bridge socket closed"));
    const id = seq++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const response = await request("tools/call", { name, arguments: args });
    if (response.error) throw new Error((response.error as { message: string }).message);
    const result = response.result as { content: Array<{ type: string; text: string }> };
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  };

  return {
    async listTools() {
      return (await request("tools/list")).result;
    },
    async waitForDispatch() {
      await request("tools/list");
    },
    callDelegateTask(args) {
      return callTool("delegate_task", args);
    },
    callTaskStatus(args) {
      return callTool("task_status", args);
    },
    callTaskCancel(args) {
      return callTool("task_cancel", args);
    },
    close() {
      failAll();
      socket.destroy();
    },
  };
}

export const MODEL_TASK_LIMITS: OrchestratorTaskLimits = {
  maxQueuedPerParent: 2,
  maxQueuedGlobal: 3,
  maxTerminalPerParent: 3,
  maxTerminalGlobal: 5,
  maxSummaryChars: 200,
  maxErrorChars: 200,
  maxFilesChanged: 20,
  maxTaskPreviewChars: 80,
};

export const INITIAL_MODEL_CONFIG: OrchestratorConfig = {
  ...DEFAULT_ORCHESTRATOR_CONFIG,
  enabled: true,
  maxParallel: 2,
  builderIdleTtlSeconds: 90,
  maxBuilderTurnsBeforeRecycle: 3,
  maxConsecutiveBuilderFailures: 2,
  plannerCacheKeepalive: {
    enabled: true,
    intervalSeconds: 45,
    maxPings: 2,
    minContextTokens: 100,
    onlyWhileBuildersActive: false,
  },
};

const PARENT_CWDS: readonly [AbsolutePath, AbsolutePath] = [absPath("/repo/p0"), absPath("/repo/p1")];
const SOFT_MARGIN_SECONDS = 30;
const MIN_SOFT_SECONDS = 30;
const SWEEP_TICK_MS = 15_000;

function softCutoffMs(config: OrchestratorConfig): number {
  return Math.max(MIN_SOFT_SECONDS, config.builderIdleTtlSeconds - SOFT_MARGIN_SECONDS) * 1000;
}

export interface HeldCreate {
  readonly id: BuilderSessionId;
  readonly cwd: AbsolutePath;
  readonly childIndex: number;
  settled: boolean;
  releaseOk(): void;
  releaseError(message?: string): void;
}

export interface HeldBuilderPrompt {
  readonly childId: BuilderSessionId;
  readonly taskText: string;
  readonly reqTag: string;
  readonly childIndex: number;
  responded: boolean;
  respond(outcome: PromptOutcome): void;
}

export interface HeldPlannerPrompt {
  readonly parentSessionId: PlannerSessionId;
  readonly text: string;
  readonly isKeepalive: boolean;
  readonly childIndex: number;
  responded: boolean;
  respond(outcome: "ok" | "error" | "cancelled"): void;
}

export interface LateWireReply {
  readonly label: string;
  readonly childIndex: number;
  send(): void;
}

export interface SettledCallOutcome {
  readonly ok: boolean;
  readonly value?: Record<string, unknown>;
  readonly error?: Error;
}

export interface ModelParent {
  readonly idx: ParentIdx;
  readonly cwd: AbsolutePath;
  open: boolean;
  sessionId: PlannerSessionId | null;
  isPlanner: boolean;
  mcpAttached: boolean;
  lastActivityAt: number | undefined;
  contextUsed: number;
  keepaliveAttempts: number;
  keepaliveLastAttemptAt: number | undefined;
  keepaliveInFlight: boolean;
  realPromptInFlight: boolean;
}

export interface ModelQueuedItem {
  readonly kind: "blocking" | "background";
  readonly parentIdx: ParentIdx;
  readonly parentSessionId: PlannerSessionId;
  readonly reqTag: string;
  readonly taskText: string;
  readonly requestedBuilderId?: BuilderSessionId;
  readonly taskId?: TaskId;
  readonly blockingPromise?: Promise<SettledCallOutcome>;
}

export interface ModelGrant {
  readonly kind: "blocking" | "background";
  readonly parentIdx: ParentIdx;
  readonly parentSessionId: PlannerSessionId;
  readonly reqTag: string;
  readonly taskText: string;
  readonly taskId?: TaskId;
  readonly blockingPromise?: Promise<SettledCallOutcome>;
  phase: "creating" | "running";
  cancelled: boolean;
  stale: boolean;
  childSessionId?: BuilderSessionId;
  reused: boolean;
  recycled: boolean;
  expectedReuse?: BuilderSessionId;
  createSlot?: HeldCreate;
}

export interface ModelTask {
  readonly taskId: TaskId;
  readonly parentIdx: ParentIdx;
  readonly parentSessionId: PlannerSessionId;
  status: "queued" | "running" | TerminalStatus;
  childSessionId?: BuilderSessionId;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  settled: boolean;
  disposed: boolean;
  terminalNotifications: number;
}

export interface ModelBuilder {
  readonly sessionId: BuilderSessionId;
  readonly parentIdx: ParentIdx;
  readonly parentSessionId: PlannerSessionId;
  turns: number;
  consecutiveFailures: number;
  lastActivityAt: number;
  active: boolean;
  cold: boolean;
}

export interface KnownTaskRef {
  readonly taskId: TaskId;
  readonly parentIdx: ParentIdx;
  readonly parentSessionId: PlannerSessionId;
}

export interface OrchestratorStateModel {
  config: OrchestratorConfig;
  readonly limits: OrchestratorTaskLimits;
  stopped: boolean;
  stallCreates: boolean;
  reqSeq: number;
  readonly parents: [ModelParent, ModelParent];
  readonly queueParentOrder: ParentIdx[];
  readonly queuesByParent: [ModelQueuedItem[], ModelQueuedItem[]];
  readonly activeGrants: ModelGrant[];
  readonly tasks: Map<TaskId, ModelTask>;
  readonly terminalOrder: TaskId[];
  readonly terminalByParent: Map<PlannerSessionId, TaskId[]>;
  readonly builders: Map<BuilderSessionId, ModelBuilder>;
  readonly knownTasks: KnownTaskRef[];
  readonly knownBuilders: Array<{ builderId: BuilderSessionId; parentIdx: ParentIdx }>;
  readonly expectedTerminalCounts: Map<TaskId, number>;
  readonly pendingBlockingChecks: Array<{
    reqTag: string;
    promise: Promise<SettledCallOutcome>;
    expected: "completed" | "error" | "cancelled" | "escalated" | "cancelled_or_closed";
    expectedRecycled?: boolean;
    disallowedSessionId?: BuilderSessionId;
  }>;
  executed: number;
  readonly trace: string[];
}

export interface OrchestratorModelHarness {
  readonly server: FakeAgyServer;
  readonly store: SessionStore;
  readonly client: AcpClient;
  readonly clock: ReturnType<typeof modelClock>;
  readonly mcps: [McpBridgeClient | null, McpBridgeClient | null];
  readonly heldCreates: HeldCreate[];
  readonly heldBuilderPrompts: HeldBuilderPrompt[];
  readonly heldKeepalives: HeldPlannerPrompt[];
  readonly heldPlannerPrompts: HeldPlannerPrompt[];
  readonly lateWireReplies: LateWireReply[];
  readonly plannerPromptPromises: Array<Promise<unknown>>;
  readonly terminalNotificationCounts: Map<TaskId, number>;
  readonly invariantViolations: string[];
  readonly builderMcpViolations: string[];
  readonly closedBuilderIds: Set<BuilderSessionId>;
  readonly knownBuilderSessionIds: Set<BuilderSessionId>;
  holdCreates: boolean;
  createPlannerSession(cwd: AbsolutePath): Promise<PlannerSessionId>;
  dispose(): Promise<void>;
}

const REQ_TAG_RE = /^\[(req-\d+)\]/;

function extractReqTag(text: string): string {
  return REQ_TAG_RE.exec(text)?.[1] ?? "";
}

function wrapSettled(promise: Promise<Record<string, unknown>>): Promise<SettledCallOutcome> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error: error instanceof Error ? error : new Error(String(error)) }),
  );
}

export function totalModelQueued(model: OrchestratorStateModel): number {
  return model.queuesByParent[0].length + model.queuesByParent[1].length;
}

export function modelHasActiveChildBuilder(model: OrchestratorStateModel, parentSessionId: PlannerSessionId): boolean {
  for (const builder of model.builders.values()) {
    if (builder.parentSessionId === parentSessionId && builder.active) return true;
  }
  return false;
}

export function canModelReuseBuilder(
  model: OrchestratorStateModel,
  builderId: BuilderSessionId | undefined,
  parentIdx: ParentIdx,
  now: number,
  mutateCold = true,
): ModelBuilder | undefined {
  if (!builderId) return undefined;
  const parent = model.parents[parentIdx];
  if (!parent.open || !parent.sessionId) return undefined;
  const builder = model.builders.get(builderId);
  if (!builder) return undefined;
  if (builder.parentSessionId !== parent.sessionId) return undefined;
  if (builder.cold || builder.active) return undefined;
  if (builder.turns >= model.config.maxBuilderTurnsBeforeRecycle) {
    if (mutateCold) builder.cold = true;
    return undefined;
  }
  if (now - builder.lastActivityAt >= softCutoffMs(model.config)) {
    if (mutateCold) builder.cold = true;
    return undefined;
  }
  return builder;
}

function evictModelTerminals(model: OrchestratorStateModel, parentSessionId: PlannerSessionId): void {
  const removeEvicted = (evictedId: TaskId) => {
    const task = model.tasks.get(evictedId);
    if (!task) return;
    task.disposed = true;
    model.tasks.delete(evictedId);
    const pt = model.terminalByParent.get(task.parentSessionId);
    if (pt) {
      const idx = pt.indexOf(evictedId);
      if (idx !== -1) pt.splice(idx, 1);
      if (pt.length === 0) model.terminalByParent.delete(task.parentSessionId);
    }
    const gi = model.terminalOrder.indexOf(evictedId);
    if (gi !== -1) model.terminalOrder.splice(gi, 1);
  };

  const parentList = model.terminalByParent.get(parentSessionId);
  while (parentList && parentList.length > model.limits.maxTerminalPerParent) {
    removeEvicted(parentList.shift()!);
  }
  while (model.terminalOrder.length > model.limits.maxTerminalGlobal) {
    removeEvicted(model.terminalOrder.shift()!);
  }
}

export function settleModelTask(
  model: OrchestratorStateModel,
  taskId: TaskId,
  status: TerminalStatus,
  now: number,
): boolean {
  const task = model.tasks.get(taskId);
  if (!task || task.settled || task.disposed) return false;
  task.settled = true;
  task.status = status;
  task.completedAt = now;
  task.terminalNotifications += 1;
  model.expectedTerminalCounts.set(taskId, (model.expectedTerminalCounts.get(taskId) ?? 0) + 1);
  model.terminalOrder.push(taskId);
  const parentList = model.terminalByParent.get(task.parentSessionId);
  if (parentList) parentList.push(taskId);
  else model.terminalByParent.set(task.parentSessionId, [taskId]);
  evictModelTerminals(model, task.parentSessionId);
  return true;
}

function enqueueModelItem(
  model: OrchestratorStateModel,
  item: ModelQueuedItem,
): { ok: true } | { ok: false; scope: "parent" | "global" } {
  const parentQueue = model.queuesByParent[item.parentIdx];
  if (parentQueue.length >= model.limits.maxQueuedPerParent) return { ok: false, scope: "parent" };
  if (totalModelQueued(model) >= model.limits.maxQueuedGlobal) return { ok: false, scope: "global" };
  if (parentQueue.length === 0) model.queueParentOrder.push(item.parentIdx);
  parentQueue.push(item);
  return { ok: true };
}

function dequeueModelItem(model: OrchestratorStateModel): ModelQueuedItem | undefined {
  while (model.queueParentOrder.length > 0) {
    const parentIdx = model.queueParentOrder.shift()!;
    const list = model.queuesByParent[parentIdx];
    if (list.length === 0) continue;
    const item = list.shift()!;
    if (list.length > 0) model.queueParentOrder.push(parentIdx);
    return item;
  }
  return undefined;
}

function removeQueuedForParent(model: OrchestratorStateModel, parentIdx: ParentIdx): ModelQueuedItem[] {
  const removed = model.queuesByParent[parentIdx].splice(0);
  const orderIdx = model.queueParentOrder.indexOf(parentIdx);
  if (orderIdx !== -1) model.queueParentOrder.splice(orderIdx, 1);
  return removed;
}

function removeQueuedByTaskId(model: OrchestratorStateModel, taskId: TaskId): ModelQueuedItem | undefined {
  for (const parentIdx of [0, 1] as const) {
    const list = model.queuesByParent[parentIdx];
    const idx = list.findIndex((item) => item.taskId === taskId);
    if (idx === -1) continue;
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) {
      const orderIdx = model.queueParentOrder.indexOf(parentIdx);
      if (orderIdx !== -1) model.queueParentOrder.splice(orderIdx, 1);
    }
    return removed;
  }
  return undefined;
}

function removeAllQueued(model: OrchestratorStateModel): ModelQueuedItem[] {
  const out: ModelQueuedItem[] = [];
  for (const parentIdx of model.queueParentOrder) {
    out.push(...model.queuesByParent[parentIdx]);
  }
  model.queuesByParent[0].length = 0;
  model.queuesByParent[1].length = 0;
  model.queueParentOrder.length = 0;
  return out;
}

function disposeModelParentTasks(model: OrchestratorStateModel, parentSessionId: PlannerSessionId): void {
  const removed = new Set<TaskId>();
  for (const [taskId, task] of model.tasks) {
    if (task.parentSessionId !== parentSessionId) continue;
    task.disposed = true;
    removed.add(taskId);
    model.tasks.delete(taskId);
  }
  model.terminalByParent.delete(parentSessionId);
  for (let i = model.terminalOrder.length - 1; i >= 0; i -= 1) {
    if (removed.has(model.terminalOrder[i]!)) model.terminalOrder.splice(i, 1);
  }
}

function disposeAllModelTasks(model: OrchestratorStateModel): void {
  for (const task of model.tasks.values()) task.disposed = true;
  model.tasks.clear();
  model.terminalOrder.length = 0;
  model.terminalByParent.clear();
}

export async function createOrchestratorModelHarness(
  initialConfig: OrchestratorConfig = INITIAL_MODEL_CONFIG,
  limits: OrchestratorTaskLimits = MODEL_TASK_LIMITS,
): Promise<{ model: OrchestratorStateModel; harness: OrchestratorModelHarness }> {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const clock = modelClock();
  const heldCreates: HeldCreate[] = [];
  const heldBuilderPrompts: HeldBuilderPrompt[] = [];
  const heldKeepalives: HeldPlannerPrompt[] = [];
  const heldPlannerPrompts: HeldPlannerPrompt[] = [];
  const lateWireReplies: LateWireReply[] = [];
  const plannerPromptPromises: Array<Promise<unknown>> = [];
  const terminalNotificationCounts = new Map<TaskId, number>();
  const invariantViolations: string[] = [];
  const builderMcpViolations: string[] = [];
  const closedBuilderIds = new Set<BuilderSessionId>();
  const knownBuilderSessionIds = new Set<BuilderSessionId>();
  const mcps: [McpBridgeClient | null, McpBridgeClient | null] = [null, null];

  let sessionSeq = 0;
  let holdCreates = true;
  let creatingPlanner = false;

  const { server, store, client } = createConnectedClient(
    {
      onSessionNew: (msg, child, childIndex) => {
        const mcpServers = (msg.params?.mcpServers as unknown[]) ?? [];
        const isBuilder = !creatingPlanner;
        sessionSeq += 1;
        const rawId = isBuilder ? `b-${sessionSeq}` : `p-${sessionSeq}`;
        const cwd = absPath(String(msg.params?.cwd ?? "/repo/p0"));
        if (isBuilder) {
          const builderId = builderSid(rawId);
          knownBuilderSessionIds.add(builderId);
          if (mcpServers.length !== 0) {
            builderMcpViolations.push(`Builder session/new ${rawId} had non-empty mcpServers`);
          }
          if (holdCreates) {
            const held: HeldCreate = {
              id: builderId,
              cwd,
              childIndex,
              settled: false,
              releaseOk: () => {
                if (held.settled) return;
                held.settled = true;
                child.respond(msg.id!, defaultSessionNewPayload(rawId));
              },
              releaseError: (message = "builder creation failed") => {
                if (held.settled) return;
                held.settled = true;
                child.respondError(msg.id!, -32603, message);
              },
            };
            heldCreates.push(held);
            return;
          }
        }
        child.respond(msg.id!, defaultSessionNewPayload(rawId));
      },
      onSessionLoad: (msg, child) => {
        const rawId = String(msg.params?.sessionId ?? "");
        const mcpServers = (msg.params?.mcpServers as unknown[]) ?? [];
        if (knownBuilderSessionIds.has(rawId as BuilderSessionId) && mcpServers.length !== 0) {
          builderMcpViolations.push(`Builder session/load ${rawId} inherited mcpServers`);
        }
        child.respond(msg.id!, defaultSessionNewPayload(rawId));
      },
      onSessionClose: (msg, child) => {
        const rawId = String(msg.params?.sessionId ?? "");
        if (knownBuilderSessionIds.has(rawId as BuilderSessionId)) {
          closedBuilderIds.add(rawId as BuilderSessionId);
        }
        child.respond(msg.id!, {});
      },
      onSessionPrompt: (msg, child, childIndex) => {
        const rawSid = String(msg.params?.sessionId ?? "");
        const blocks = (msg.params?.prompt as Array<{ text?: string }>) ?? [];
        const text = blocks.map((b) => b.text ?? "").join("");

        if (knownBuilderSessionIds.has(rawSid as BuilderSessionId)) {
          const childId = builderSid(rawSid);
          const entry: HeldBuilderPrompt = {
            childId,
            taskText: text,
            reqTag: extractReqTag(text),
            childIndex,
            responded: false,
            respond(outcome) {
              if (entry.responded) return;
              entry.responded = true;
              if (outcome === "error") {
                child.respondError(msg.id!, -32603, "builder prompt error");
                return;
              }
              if (outcome === "fail_tool") {
                child.notify("session/update", {
                  sessionId: rawSid,
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: `tc-${msg.id}`,
                    title: "npm test",
                    kind: "execute",
                    status: "failed",
                    rawOutput: { exitCode: 1 },
                  },
                });
                child.respond(msg.id!, { stopReason: "end_turn" });
                return;
              }
              if (outcome === "cancelled") {
                child.respond(msg.id!, { stopReason: "cancelled" });
                return;
              }
              child.notify("session/update", {
                sessionId: rawSid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `done:${text}` },
                },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
            },
          };
          heldBuilderPrompts.push(entry);
          return;
        }

        const parentSessionId = plannerSid(rawSid);
        const isKeepalive = text === ".";
        const entry: HeldPlannerPrompt = {
          parentSessionId,
          text,
          isKeepalive,
          childIndex,
          responded: false,
          respond(outcome) {
            if (entry.responded) return;
            entry.responded = true;
            if (outcome === "error") {
              child.respondError(msg.id!, -32603, "planner prompt failed");
              return;
            }
            if (outcome === "cancelled") {
              child.respond(msg.id!, { stopReason: "cancelled" });
              return;
            }
            child.notify("session/update", {
              sessionId: rawSid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: isKeepalive ? "ack" : `reply:${text}` },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          },
        };
        if (isKeepalive) heldKeepalives.push(entry);
        else heldPlannerPrompts.push(entry);
      },
    },
    {
      now: clock.now,
      orchestratorConfig: initialConfig,
      orchestratorTaskLimits: limits,
      onInvariantViolation: (message) => {
        invariantViolations.push(message);
      },
    },
  );

  const unsubEvents = client.orchestrator.onBackgroundTaskEvent((ev) => {
    if (ev.type === "terminal") {
      terminalNotificationCounts.set(ev.task.taskId, (terminalNotificationCounts.get(ev.task.taskId) ?? 0) + 1);
    }
  });

  await client.start();

  const openParent = async (idx: ParentIdx): Promise<PlannerSessionId> => {
    const beforeLen = server.requests.length;
    creatingPlanner = true;
    let rawId;
    try {
      rawId = await client.createSession(PARENT_CWDS[idx], { role: "planner" });
    } finally {
      creatingPlanner = false;
    }
    const parentId = asPlannerSessionId(rawId, "planner");
    store.applySessionUpdate(parentId, { sessionUpdate: "usage_update", used: 500, size: 100_000 });
    const req = server.requests.slice(beforeLen).find((r) => r.method === "session/new");
    if (req && ((req.params.mcpServers as unknown[])?.length ?? 0) > 0) {
      mcps[idx]?.close();
      mcps[idx] = await connectMcpBridge(req.params);
    }
    return parentId;
  };

  const p0Id = await openParent(0);
  const p1Id = await openParent(1);
  store.setActiveSession(p0Id);

  const model: OrchestratorStateModel = {
    config: { ...initialConfig, plannerCacheKeepalive: { ...initialConfig.plannerCacheKeepalive } },
    limits,
    stopped: false,
    stallCreates: true,
    reqSeq: 0,
    parents: [
      {
        idx: 0,
        cwd: PARENT_CWDS[0],
        open: true,
        sessionId: p0Id,
        isPlanner: mcps[0] !== null,
        mcpAttached: mcps[0] !== null,
        lastActivityAt: clock.now(),
        contextUsed: 500,
        keepaliveAttempts: 0,
        keepaliveLastAttemptAt: undefined,
        keepaliveInFlight: false,
        realPromptInFlight: false,
      },
      {
        idx: 1,
        cwd: PARENT_CWDS[1],
        open: true,
        sessionId: p1Id,
        isPlanner: mcps[1] !== null,
        mcpAttached: mcps[1] !== null,
        lastActivityAt: clock.now(),
        contextUsed: 500,
        keepaliveAttempts: 0,
        keepaliveLastAttemptAt: undefined,
        keepaliveInFlight: false,
        realPromptInFlight: false,
      },
    ],
    queueParentOrder: [],
    queuesByParent: [[], []],
    activeGrants: [],
    tasks: new Map(),
    terminalOrder: [],
    terminalByParent: new Map(),
    builders: new Map(),
    knownTasks: [],
    knownBuilders: [],
    expectedTerminalCounts: new Map(),
    pendingBlockingChecks: [],
    executed: 0,
    trace: [],
  };

  const harness: OrchestratorModelHarness = {
    server,
    store,
    client,
    clock,
    mcps,
    heldCreates,
    heldBuilderPrompts,
    heldKeepalives,
    heldPlannerPrompts,
    lateWireReplies,
    plannerPromptPromises,
    terminalNotificationCounts,
    invariantViolations,
    builderMcpViolations,
    closedBuilderIds,
    knownBuilderSessionIds,
    get holdCreates() {
      return holdCreates;
    },
    set holdCreates(value: boolean) {
      holdCreates = value;
    },
    async createPlannerSession(cwd: AbsolutePath) {
      creatingPlanner = true;
      try {
        const rawId = await client.createSession(cwd, { role: "planner" });
        return asPlannerSessionId(rawId, "planner");
      } finally {
        creatingPlanner = false;
      }
    },
    async dispose() {
      unsubEvents();
      for (const mcp of mcps) mcp?.close();
      mcps[0] = null;
      mcps[1] = null;
      await client.stop();
      vi.useRealTimers();
    },
  };

  return { model, harness };
}

function findHeldPromptByTag(harness: OrchestratorModelHarness, reqTag: string): HeldBuilderPrompt | undefined {
  return harness.heldBuilderPrompts.find((p) => !p.responded && p.reqTag === reqTag);
}

async function waitForPromotedGrants(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  promoted: ModelGrant[],
): Promise<void> {
  for (const grant of promoted) {
    if (grant.phase === "running") {
      await vi.waitFor(() => {
        assert.ok(findHeldPromptByTag(harness, grant.reqTag), `Expected held prompt for ${grant.reqTag}`);
      });
      const prompt = findHeldPromptByTag(harness, grant.reqTag)!;
      grant.childSessionId = prompt.childId;
      if (grant.taskId) {
        const task = model.tasks.get(grant.taskId);
        if (task && !task.settled) task.childSessionId = prompt.childId;
      }
      if (!grant.reused && !model.builders.has(prompt.childId)) {
        model.builders.set(prompt.childId, {
          sessionId: prompt.childId,
          parentIdx: grant.parentIdx,
          parentSessionId: grant.parentSessionId,
          turns: 0,
          consecutiveFailures: 0,
          lastActivityAt: harness.clock.now(),
          active: true,
          cold: false,
        });
        model.knownBuilders.push({ builderId: prompt.childId, parentIdx: grant.parentIdx });
      }
    }
  }

  const creating = promoted.filter((g) => g.phase === "creating");
  if (creating.length > 0) {
    const neededUnbound = creating.length;
    const alreadyBound = new Set(model.activeGrants.map((g) => g.createSlot).filter(Boolean));
    await vi.waitFor(() => {
      const unbound = harness.heldCreates.filter((c) => !c.settled && !alreadyBound.has(c));
      assert.ok(unbound.length >= neededUnbound, `Expected ${neededUnbound} held creates, got ${unbound.length}`);
    });
    const unbound = harness.heldCreates.filter((c) => !c.settled && !alreadyBound.has(c));
    const orderedCreating = [
      ...creating.filter((g) => g.kind === "background"),
      ...creating.filter((g) => g.kind === "blocking"),
    ];
    for (const grant of orderedCreating) {
      const parentCwd = model.parents[grant.parentIdx].cwd;
      const idx = unbound.findIndex((c) => c.cwd === parentCwd);
      assert.notEqual(idx, -1, `Expected held create for ${parentCwd}`);
      const slot = unbound.splice(idx, 1)[0]!;
      grant.createSlot = slot;
    }
  }
}

interface GrantSpec {
  kind: "blocking" | "background";
  parentIdx: ParentIdx;
  parentSessionId: PlannerSessionId;
  reqTag: string;
  taskText: string;
  requestedBuilderId?: BuilderSessionId;
  taskId?: TaskId;
  blockingPromise?: Promise<SettledCallOutcome>;
}

function reserveGrantInModel(model: OrchestratorStateModel, spec: GrantSpec): ModelGrant {
  const grant: ModelGrant = {
    kind: spec.kind,
    parentIdx: spec.parentIdx,
    parentSessionId: spec.parentSessionId,
    reqTag: spec.reqTag,
    taskText: spec.taskText,
    ...(spec.taskId ? { taskId: spec.taskId } : {}),
    ...(spec.blockingPromise ? { blockingPromise: spec.blockingPromise } : {}),
    phase: "creating",
    cancelled: false,
    stale: false,
    reused: false,
    recycled: false,
    ...(spec.requestedBuilderId ? { expectedReuse: spec.requestedBuilderId } : {}),
  };
  model.activeGrants.push(grant);
  return grant;
}

function startReservedGrantInModel(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  grant: ModelGrant,
  requestedBuilderId: BuilderSessionId | undefined,
): void {
  const now = harness.clock.now();
  const reusable = canModelReuseBuilder(model, requestedBuilderId, grant.parentIdx, now, true);
  grant.reused = reusable !== undefined;
  grant.recycled = requestedBuilderId !== undefined && !reusable;
  grant.phase = reusable || !harness.holdCreates ? "running" : "creating";
  if (reusable) {
    reusable.active = true;
    grant.childSessionId = reusable.sessionId;
  }
  if (grant.taskId) {
    const task = model.tasks.get(grant.taskId);
    if (task && !task.settled) {
      task.status = "running";
      task.startedAt ??= now;
      if (reusable) task.childSessionId = reusable.sessionId;
    }
  }
}

function startGrantInModel(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  spec: GrantSpec,
): ModelGrant {
  const grant = reserveGrantInModel(model, spec);
  startReservedGrantInModel(model, harness, grant, spec.requestedBuilderId);
  return grant;
}

async function drainModelQueue(model: OrchestratorStateModel, harness: OrchestratorModelHarness): Promise<void> {
  const promoted: ModelGrant[] = [];
  const deferredBlocking: Array<{ grant: ModelGrant; requestedBuilderId?: BuilderSessionId }> = [];
  const now = harness.clock.now();
  while (!model.stopped && model.config.enabled && model.activeGrants.length < model.config.maxParallel) {
    const next = dequeueModelItem(model);
    if (!next) break;
    if (next.kind === "background") {
      const task = next.taskId ? model.tasks.get(next.taskId) : undefined;
      if (!task || task.settled || task.disposed) continue;
      const parent = model.parents[next.parentIdx];
      if (!parent.open || parent.sessionId !== next.parentSessionId) {
        settleModelTask(model, task.taskId, "cancelled", now);
        continue;
      }
      promoted.push(
        startGrantInModel(model, harness, {
          kind: next.kind,
          parentIdx: next.parentIdx,
          parentSessionId: next.parentSessionId,
          reqTag: next.reqTag,
          taskText: next.taskText,
          ...(next.requestedBuilderId ? { requestedBuilderId: next.requestedBuilderId } : {}),
          ...(next.taskId ? { taskId: next.taskId } : {}),
        }),
      );
      continue;
    }
    const grant = reserveGrantInModel(model, {
      kind: next.kind,
      parentIdx: next.parentIdx,
      parentSessionId: next.parentSessionId,
      reqTag: next.reqTag,
      taskText: next.taskText,
      ...(next.requestedBuilderId ? { requestedBuilderId: next.requestedBuilderId } : {}),
      ...(next.blockingPromise ? { blockingPromise: next.blockingPromise } : {}),
    });
    deferredBlocking.push({
      grant,
      ...(next.requestedBuilderId ? { requestedBuilderId: next.requestedBuilderId } : {}),
    });
    promoted.push(grant);
  }
  for (const { grant, requestedBuilderId } of deferredBlocking) {
    startReservedGrantInModel(model, harness, grant, requestedBuilderId);
  }
  if (promoted.length > 0) {
    await waitForPromotedGrants(model, harness, promoted);
  }
}

async function flushPendingBlockingChecks(model: OrchestratorStateModel): Promise<void> {
  while (model.pendingBlockingChecks.length > 0) {
    const check = model.pendingBlockingChecks.shift()!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled: SettledCallOutcome;
    try {
      settled = await Promise.race([
        check.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Stranded blocking waiter ${check.reqTag} (expected ${check.expected})`)),
            1000,
          );
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (check.expected === "cancelled_or_closed") {
      if (settled.ok) {
        assert.equal(settled.value?.status, "cancelled", `Blocking ${check.reqTag} expected cancelled`);
      } else {
        assert.match(settled.error?.message ?? "", /socket closed/i);
      }
      continue;
    }
    if (check.expected === "error" && !settled.ok) {
      continue;
    }
    assert.equal(
      settled.ok,
      true,
      `Blocking ${check.reqTag} rejected unexpectedly: ${settled.error?.message ?? "unknown"}`,
    );
    assert.equal(settled.value?.status, check.expected, `Blocking ${check.reqTag} status mismatch`);
    if (check.expectedRecycled) {
      assert.equal(settled.value?.recycled, true, `Blocking ${check.reqTag} expected recycled: true`);
    }
    if (check.disallowedSessionId && settled.value?.session_id) {
      assert.notEqual(
        settled.value.session_id,
        check.disallowedSessionId,
        `Blocking ${check.reqTag} reused disallowed builder ${check.disallowedSessionId}`,
      );
    }
  }
}

export function assertModelMatchesReal(model: OrchestratorStateModel, harness: OrchestratorModelHarness): void {
  const { client, store, server } = harness;
  client.orchestrator.assertInvariants();
  assert.deepEqual(harness.invariantViolations, [], "Unexpected async orchestrator/store invariant violation");
  assert.deepEqual(server.invariantErrors, [], "Unexpected ACP wire invariant violation");
  assert.deepEqual(harness.builderMcpViolations, [], "Builder session received non-empty mcpServers");

  assert.equal(
    client.orchestrator.getActiveBuilderCount(),
    model.activeGrants.length,
    `Active slot count mismatch (trace: ${model.trace.join(" -> ")})`,
  );

  if (model.config.enabled && !model.stopped && model.activeGrants.length < model.config.maxParallel) {
    assert.equal(totalModelQueued(model), 0, "Model invariant: queue must be empty below maxParallel");
    const queuedReal = client.orchestrator.getBackgroundTasks().filter((t) => t.status === "queued");
    assert.deepEqual(queuedReal, [], "Stranded queued background waiter below maxParallel");
  }

  const realTasks = client.orchestrator
    .getBackgroundTasks()
    .map((t) => ({
      taskId: t.taskId,
      parentSessionId: t.parentSessionId,
      status: t.status,
      childSessionId: t.childSessionId,
      completedAt: t.completedAt,
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  const expectedTasks = [...model.tasks.values()]
    .map((t) => ({
      taskId: t.taskId,
      parentSessionId: t.parentSessionId,
      status: t.status,
      childSessionId: t.childSessionId,
      completedAt: t.completedAt,
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  assert.deepEqual(realTasks, expectedTasks, `Background tasks mismatch (trace: ${model.trace.join(" -> ")})`);

  for (const parent of model.parents) {
    if (!parent.open || !parent.sessionId) continue;
    const session = store.getSession(parent.sessionId);
    assert.equal(
      session?.role,
      parent.isPlanner ? "planner" : undefined,
      `Parent role mismatch for ${parent.sessionId}`,
    );
    if (!parent.keepaliveInFlight && !parent.realPromptInFlight) {
      assert.equal(
        session?.lastActivityAt,
        parent.lastActivityAt,
        `Parent lastActivityAt mismatch for ${parent.sessionId}`,
      );
    }
    const storeTasks = (session?.backgroundTasks ?? []).map((t) => ({
      taskId: t.taskId,
      status: t.status,
      completedAt: t.completedAt,
    }));
    const modelParentTasks = [...model.tasks.values()]
      .filter((t) => t.parentSessionId === parent.sessionId)
      .map((t) => ({
        taskId: t.taskId,
        status: t.status,
        completedAt: t.completedAt,
      }));
    assert.deepEqual(storeTasks, modelParentTasks, `Store backgroundTasks mismatch for ${parent.sessionId}`);
  }

  for (const [taskId, count] of harness.terminalNotificationCounts) {
    assert.ok(count <= 1, `Task ${taskId} emitted ${count} terminal notifications`);
    assert.equal(
      count,
      model.expectedTerminalCounts.get(taskId) ?? 0,
      `Terminal notification count mismatch for ${taskId}`,
    );
  }
  for (const [taskId, expected] of model.expectedTerminalCounts) {
    assert.equal(
      harness.terminalNotificationCounts.get(taskId) ?? 0,
      expected,
      `Missing terminal notification for ${taskId}`,
    );
  }

  const realBuilders = client.orchestrator
    .getBuilders()
    .map((b) => ({
      sessionId: b.sessionId,
      parentSessionId: b.parentSessionId,
      active: b.active,
      cold: b.cold,
      turns: b.turns,
      consecutiveFailures: b.consecutiveFailures,
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const expectedBuilders = [...model.builders.values()]
    .map((b) => ({
      sessionId: b.sessionId,
      parentSessionId: b.parentSessionId,
      active: b.active,
      cold: b.cold,
      turns: b.turns,
      consecutiveFailures: b.consecutiveFailures,
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  assert.deepEqual(realBuilders, expectedBuilders, `Builders mismatch (trace: ${model.trace.join(" -> ")})`);

  for (const builder of model.builders.values()) {
    assert.ok(!(builder.active && builder.cold), `Builder ${builder.sessionId} both active and cold`);
    assert.ok(store.getSession(builder.sessionId), `Registered builder ${builder.sessionId} missing from store`);
  }
  for (const session of store.listSessions()) {
    if (session.role === "builder") {
      assert.ok(
        model.builders.has(session.sessionId as BuilderSessionId),
        `Leaked builder session ${session.sessionId} still in store`,
      );
    }
  }
}

function pickReuseBuilder(
  model: OrchestratorStateModel,
  parentIdx: ParentIdx,
  target: ReuseTarget,
  now: number,
): BuilderSessionId | undefined {
  if (target === "none") return undefined;
  const parent = model.parents[parentIdx];
  if (!parent.sessionId) return undefined;
  const builders = [...model.builders.values()];
  if (target === "own_warm") {
    return builders.find(
      (b) =>
        b.parentSessionId === parent.sessionId &&
        !b.cold &&
        !b.active &&
        b.turns < model.config.maxBuilderTurnsBeforeRecycle &&
        now - b.lastActivityAt < softCutoffMs(model.config),
    )?.sessionId;
  }
  if (target === "own_cold") {
    return builders.find(
      (b) =>
        b.parentSessionId === parent.sessionId &&
        !b.active &&
        (b.cold ||
          b.turns >= model.config.maxBuilderTurnsBeforeRecycle ||
          now - b.lastActivityAt >= softCutoffMs(model.config)),
    )?.sessionId;
  }
  if (target === "own_active") {
    return builders.find((b) => b.parentSessionId === parent.sessionId && b.active)?.sessionId;
  }
  if (target === "foreign") {
    return builders.find((b) => b.parentSessionId !== parent.sessionId)?.sessionId;
  }
  return model.knownBuilders.find((ref) => !model.builders.has(ref.builderId))?.builderId;
}

function resolveGrantIndexForCreate(model: OrchestratorStateModel, held: HeldCreate): number {
  const exact = model.activeGrants.findIndex((g) => g.phase === "creating" && g.createSlot === held);
  if (exact !== -1) return exact;
  return model.activeGrants.findIndex((g) => g.phase === "creating" && model.parents[g.parentIdx].cwd === held.cwd);
}

export async function releaseHeldCreate(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  held: HeldCreate,
  outcome: "ok" | "error",
): Promise<void> {
  const grantIdx = resolveGrantIndexForCreate(model, held);
  assert.notEqual(grantIdx, -1, `No creating grant found for ${held.id}`);
  const grant = model.activeGrants[grantIdx]!;
  const parent = model.parents[grant.parentIdx];
  const aborted =
    model.stopped || grant.cancelled || grant.stale || !parent.open || parent.sessionId !== grant.parentSessionId;

  if (outcome === "error") {
    held.releaseError("builder creation failed");
    model.activeGrants.splice(grantIdx, 1);
    if (grant.taskId) {
      settleModelTask(model, grant.taskId, "error", harness.clock.now());
    }
    if (grant.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: grant.reqTag,
        promise: grant.blockingPromise,
        expected: "error",
      });
    }
    await vi.waitFor(() => {
      assert.ok(
        harness.client.orchestrator.getActiveBuilderCount() <= model.activeGrants.length + totalModelQueued(model),
      );
    });
    await drainModelQueue(model, harness);
    await flushPendingBlockingChecks(model);
    await vi.waitFor(() => {
      assert.equal(harness.client.orchestrator.getActiveBuilderCount(), model.activeGrants.length);
    });
    return;
  }

  held.releaseOk();
  if (aborted) {
    model.activeGrants.splice(grantIdx, 1);
    if (grant.taskId) {
      settleModelTask(model, grant.taskId, "cancelled", harness.clock.now());
    }
    if (grant.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: grant.reqTag,
        promise: grant.blockingPromise,
        expected: "cancelled_or_closed",
      });
    }
    await vi.waitFor(() => {
      assert.equal(harness.closedBuilderIds.has(held.id), true, `Expected aborted builder ${held.id} to be closed`);
    });
    await drainModelQueue(model, harness);
    await flushPendingBlockingChecks(model);
    await vi.waitFor(() => {
      assert.equal(harness.client.orchestrator.getActiveBuilderCount(), model.activeGrants.length);
      assert.equal(harness.store.getSession(held.id), undefined);
    });
    return;
  }

  await vi.waitFor(() => {
    assert.ok(findHeldPromptByTag(harness, grant.reqTag), `Expected prompt for ${grant.reqTag} after create`);
  });
  grant.phase = "running";
  grant.childSessionId = held.id;
  if (grant.taskId) {
    const task = model.tasks.get(grant.taskId);
    if (task && !task.settled) task.childSessionId = held.id;
  }
  model.builders.set(held.id, {
    sessionId: held.id,
    parentIdx: grant.parentIdx,
    parentSessionId: grant.parentSessionId,
    turns: 0,
    consecutiveFailures: 0,
    lastActivityAt: harness.clock.now(),
    active: true,
    cold: false,
  });
  model.knownBuilders.push({ builderId: held.id, parentIdx: grant.parentIdx });
}

export async function releaseHeldBuilderPrompt(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  prompt: HeldBuilderPrompt,
  outcome: PromptOutcome,
): Promise<void> {
  const grantIdx = model.activeGrants.findIndex((g) => g.reqTag === prompt.reqTag);
  if (grantIdx === -1) {
    prompt.respond(outcome);
    await vi.waitFor(() => {
      assert.equal(harness.client.orchestrator.getActiveBuilderCount(), model.activeGrants.length);
    });
    return;
  }

  const grant = model.activeGrants[grantIdx]!;
  const builder = grant.childSessionId ? model.builders.get(grant.childSessionId) : undefined;
  const completedAt = harness.clock.now();
  prompt.respond(outcome);

  model.activeGrants.splice(grantIdx, 1);
  if (builder) {
    builder.turns += 1;
    builder.lastActivityAt = completedAt;
    builder.active = false;
  }

  let terminalStatus: TerminalStatus;
  if (grant.cancelled || grant.stale || outcome === "cancelled" || !builder) {
    if (builder) builder.cold = true;
    terminalStatus = "cancelled";
  } else if (outcome === "error" || outcome === "fail_tool") {
    builder.consecutiveFailures += 1;
    if (builder.consecutiveFailures >= model.config.maxConsecutiveBuilderFailures) {
      builder.cold = true;
      terminalStatus = "escalated";
    } else {
      terminalStatus = outcome === "error" ? "error" : "completed";
    }
  } else {
    builder.consecutiveFailures = 0;
    terminalStatus = "completed";
  }

  if (grant.taskId) {
    settleModelTask(model, grant.taskId, terminalStatus, completedAt);
  }
  if (grant.blockingPromise) {
    model.pendingBlockingChecks.push({
      reqTag: grant.reqTag,
      promise: grant.blockingPromise,
      expected: grant.stale ? "cancelled_or_closed" : terminalStatus,
      ...(grant.recycled && terminalStatus !== "cancelled" ? { expectedRecycled: true } : {}),
      ...(grant.recycled && grant.expectedReuse ? { disallowedSessionId: grant.expectedReuse } : {}),
    });
  }

  await drainModelQueue(model, harness);
  await flushPendingBlockingChecks(model);
  await vi.waitFor(() => {
    assert.equal(harness.client.orchestrator.getActiveBuilderCount(), model.activeGrants.length);
    if (builder && model.builders.has(builder.sessionId)) {
      const realBuilder = harness.client.orchestrator.getBuilders().find((b) => b.sessionId === builder.sessionId);
      assert.equal(realBuilder?.active, builder.active);
    }
    if (grant.taskId && model.tasks.has(grant.taskId)) {
      const realTask = harness.client.orchestrator.getBackgroundTasks().find((t) => t.taskId === grant.taskId);
      assert.equal(realTask?.status, model.tasks.get(grant.taskId)!.status);
    }
  });
}

function retireLivePromptsToLateReplies(
  harness: OrchestratorModelHarness,
  predicate: (childId: BuilderSessionId) => boolean,
): void {
  for (let i = harness.heldBuilderPrompts.length - 1; i >= 0; i -= 1) {
    const p = harness.heldBuilderPrompts[i]!;
    if (p.responded || !predicate(p.childId)) continue;
    harness.heldBuilderPrompts.splice(i, 1);
    harness.lateWireReplies.push({
      label: `late-builder:${p.childId}:${p.reqTag}`,
      childIndex: p.childIndex,
      send: () => p.respond("ok"),
    });
  }
}

export async function runDelegateCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  kind: "blocking" | "background",
  parentIdx: ParentIdx,
  reuseTarget: ReuseTarget,
  stallCreate: boolean,
): Promise<void> {
  const parent = model.parents[parentIdx];
  const mcp = harness.mcps[parentIdx];
  if (!parent.open || !parent.sessionId || !parent.mcpAttached || !mcp) return;

  const now = harness.clock.now();
  const reqNum = ++model.reqSeq;
  const reqTag = `req-${reqNum}`;
  const taskText = `[${reqTag}] ${kind} p${parentIdx}`;
  const requestedBuilderId = pickReuseBuilder(model, parentIdx, reuseTarget, now);

  harness.holdCreates = stallCreate;
  model.stallCreates = stallCreate;

  const args: Record<string, unknown> = {
    task: taskText,
    ...(kind === "background" ? { mode: "background" } : {}),
    ...(requestedBuilderId ? { session_id: requestedBuilderId } : {}),
  };

  if (model.stopped || !model.config.enabled) {
    const res = await mcp.callDelegateTask(args);
    assert.equal(res.status, "error");
    return;
  }

  canModelReuseBuilder(model, requestedBuilderId, parentIdx, now, true);

  if (kind === "background") {
    const res = await mcp.callDelegateTask(args);
    if (model.activeGrants.length < model.config.maxParallel) {
      assert.equal(res.status, "running");
      const taskId = String(res.task_id) as TaskId;
      const record: ModelTask = {
        taskId,
        parentIdx,
        parentSessionId: parent.sessionId,
        status: "running",
        createdAt: now,
        startedAt: now,
        settled: false,
        disposed: false,
        terminalNotifications: 0,
      };
      model.tasks.set(taskId, record);
      model.knownTasks.push({ taskId, parentIdx, parentSessionId: parent.sessionId });
      const grant = startGrantInModel(model, harness, {
        kind: "background",
        parentIdx,
        parentSessionId: parent.sessionId,
        reqTag,
        taskText,
        ...(requestedBuilderId ? { requestedBuilderId } : {}),
        taskId,
      });
      await waitForPromotedGrants(model, harness, [grant]);
    } else {
      const dummyItem: ModelQueuedItem = {
        kind: "background",
        parentIdx,
        parentSessionId: parent.sessionId,
        reqTag,
        taskText,
        ...(requestedBuilderId ? { requestedBuilderId } : {}),
      };
      const enq = enqueueModelItem(model, dummyItem);
      if (!enq.ok) {
        assert.equal(res.status, "error");
        assert.equal(res.code, "queue_full");
        assert.equal(res.scope, enq.scope);
      } else {
        assert.equal(res.status, "queued");
        const taskId = String(res.task_id) as TaskId;
        (dummyItem as { taskId?: TaskId }).taskId = taskId;
        model.tasks.set(taskId, {
          taskId,
          parentIdx,
          parentSessionId: parent.sessionId,
          status: "queued",
          createdAt: now,
          settled: false,
          disposed: false,
          terminalNotifications: 0,
        });
        model.knownTasks.push({ taskId, parentIdx, parentSessionId: parent.sessionId });
      }
    }
    return;
  }

  const callPromise = wrapSettled(mcp.callDelegateTask(args));
  if (model.activeGrants.length < model.config.maxParallel) {
    const grant = startGrantInModel(model, harness, {
      kind: "blocking",
      parentIdx,
      parentSessionId: parent.sessionId,
      reqTag,
      taskText,
      ...(requestedBuilderId ? { requestedBuilderId } : {}),
      blockingPromise: callPromise,
    });
    await waitForPromotedGrants(model, harness, [grant]);
  } else {
    const enq = enqueueModelItem(model, {
      kind: "blocking",
      parentIdx,
      parentSessionId: parent.sessionId,
      reqTag,
      taskText,
      ...(requestedBuilderId ? { requestedBuilderId } : {}),
      blockingPromise: callPromise,
    });
    if (!enq.ok) {
      const settled = await callPromise;
      assert.equal(settled.ok, true);
      assert.equal(settled.value?.status, "error");
      assert.equal(settled.value?.code, "queue_full");
      assert.equal(settled.value?.scope, enq.scope);
    } else {
      await mcp.waitForDispatch();
    }
  }
}

export async function runTaskCancelCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  callerIdx: ParentIdx,
  taskRef: KnownTaskRef,
): Promise<void> {
  const caller = model.parents[callerIdx];
  const mcp = harness.mcps[callerIdx];
  if (!caller.open || !caller.sessionId || !caller.mcpAttached || !mcp) return;

  const res = await mcp.callTaskCancel({ task_id: taskRef.taskId });
  const task = model.tasks.get(taskRef.taskId);
  if (!task || task.disposed || task.parentSessionId !== caller.sessionId) {
    assert.equal(res.status, "error");
    assert.equal(res.code, "task_not_found");
    return;
  }
  if (task.settled) {
    assert.equal(res.status, task.status);
    assert.equal(res.cancelled, false);
    assert.equal(res.already_finished, true);
    return;
  }
  if (task.status === "queued") {
    removeQueuedByTaskId(model, task.taskId);
    settleModelTask(model, task.taskId, "cancelled", harness.clock.now());
    assert.equal(res.status, "cancelled");
    assert.equal(res.cancelled, true);
    return;
  }
  const grant = model.activeGrants.find((g) => g.taskId === task.taskId);
  if (grant) grant.cancelled = true;
  settleModelTask(model, task.taskId, "cancelled", harness.clock.now());
  assert.equal(res.status, "cancelled");
  assert.equal(res.cancelled, true);
}

export async function runTaskStatusCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  callerIdx: ParentIdx,
  taskRef: KnownTaskRef,
): Promise<void> {
  const caller = model.parents[callerIdx];
  const mcp = harness.mcps[callerIdx];
  if (!caller.open || !caller.sessionId || !caller.mcpAttached || !mcp) return;

  const now = harness.clock.now();
  const res = await mcp.callTaskStatus({ task_id: taskRef.taskId });
  const task = model.tasks.get(taskRef.taskId);
  if (!task || task.disposed || task.parentSessionId !== caller.sessionId) {
    assert.equal(res.status, "error");
    assert.equal(res.code, "task_not_found");
    return;
  }
  assert.equal(res.status, task.status);
  if (task.settled) {
    assert.equal(res.completed_at, task.completedAt);
    const baseSession = typeof res.session_id === "string" ? (res.session_id as BuilderSessionId) : undefined;
    const expectedReusable =
      baseSession !== undefined &&
      task.status !== "cancelled" &&
      task.status !== "escalated" &&
      canModelReuseBuilder(model, baseSession, callerIdx, now, true) !== undefined;
    if (expectedReusable) {
      assert.ok(Number(res.reusable_for_seconds) > 0, `Expected reusable_for_seconds > 0 for ${task.taskId}`);
    } else {
      assert.equal(res.reusable_for_seconds, 0, `Expected reusable_for_seconds === 0 for ${task.taskId}`);
    }
  }
}

export async function runCancelParentCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  parentIdx: ParentIdx,
): Promise<void> {
  const parent = model.parents[parentIdx];
  if (!parent.open || !parent.sessionId) return;

  const now = harness.clock.now();
  const hiddenKeepaliveActive = parent.keepaliveInFlight && !parent.realPromptInFlight;
  await harness.client.cancelTurn(parent.sessionId);

  if (hiddenKeepaliveActive) {
    return;
  }

  const cancelledQueued = removeQueuedForParent(model, parentIdx);
  for (const item of cancelledQueued) {
    if (item.kind === "background" && item.taskId) {
      settleModelTask(model, item.taskId, "cancelled", now);
    } else if (item.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: item.reqTag,
        promise: item.blockingPromise,
        expected: "cancelled",
      });
    }
  }
  for (const grant of model.activeGrants) {
    if (grant.parentSessionId !== parent.sessionId) continue;
    grant.cancelled = true;
    if (grant.taskId) {
      settleModelTask(model, grant.taskId, "cancelled", now);
    }
  }
  await flushPendingBlockingChecks(model);
}

export async function runUpdateConfigCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  nextEnabled: boolean,
  nextMaxParallel: number,
  keepaliveEnabled: boolean,
  onlyWhileBuildersActive: boolean,
): Promise<void> {
  const nextConfig: OrchestratorConfig = {
    ...model.config,
    enabled: nextEnabled,
    maxParallel: nextMaxParallel,
    plannerCacheKeepalive: {
      ...model.config.plannerCacheKeepalive,
      enabled: keepaliveEnabled,
      onlyWhileBuildersActive,
    },
  };
  model.config = nextConfig;
  harness.client.updateOrchestratorConfig(nextConfig);

  if (!nextEnabled) {
    const cancelled = removeAllQueued(model);
    const now = harness.clock.now();
    for (const item of cancelled) {
      if (item.kind === "background" && item.taskId) {
        settleModelTask(model, item.taskId, "cancelled", now);
      } else if (item.blockingPromise) {
        model.pendingBlockingChecks.push({
          reqTag: item.reqTag,
          promise: item.blockingPromise,
          expected: "cancelled_or_closed",
        });
      }
    }
    await flushPendingBlockingChecks(model);
    return;
  }

  await drainModelQueue(model, harness);
  await flushPendingBlockingChecks(model);
}

export async function runAdvanceTimeCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  ticks: number,
): Promise<void> {
  const softMs = softCutoffMs(model.config);
  const hardMs = model.config.builderIdleTtlSeconds * 1000;
  const keepalive = model.config.plannerCacheKeepalive;
  const intervalMs = keepalive.intervalSeconds * 1000;

  for (let t = 0; t < ticks; t += 1) {
    harness.clock.advance(SWEEP_TICK_MS);
    await vi.advanceTimersByTimeAsync(SWEEP_TICK_MS);
    if (!model.config.enabled || model.stopped) continue;

    const now = harness.clock.now();
    const expectedReaps: BuilderSessionId[] = [];
    const activeSessionId = harness.store.getActiveSessionId();

    for (const builder of [...model.builders.values()]) {
      if (builder.active) continue;
      const idleMs = now - builder.lastActivityAt;
      if (idleMs >= hardMs && activeSessionId !== builder.sessionId) {
        expectedReaps.push(builder.sessionId);
        model.builders.delete(builder.sessionId);
      } else if (idleMs >= softMs) {
        builder.cold = true;
      }
    }

    const expectedKeepaliveParents: PlannerSessionId[] = [];
    if (keepalive.enabled && keepalive.maxPings > 0) {
      for (const parent of model.parents) {
        if (!parent.open || !parent.sessionId || !parent.isPlanner) continue;
        if (parent.keepaliveInFlight || parent.realPromptInFlight) continue;
        if (parent.contextUsed < keepalive.minContextTokens) continue;
        if (keepalive.onlyWhileBuildersActive && !modelHasActiveChildBuilder(model, parent.sessionId)) continue;
        if (parent.lastActivityAt === undefined || now - parent.lastActivityAt < intervalMs) continue;
        if (parent.keepaliveAttempts >= keepalive.maxPings) continue;
        if (parent.keepaliveLastAttemptAt !== undefined && now - parent.keepaliveLastAttemptAt < intervalMs) continue;

        parent.keepaliveInFlight = true;
        parent.keepaliveAttempts += 1;
        parent.keepaliveLastAttemptAt = now;
        expectedKeepaliveParents.push(parent.sessionId);
      }
    }

    if (expectedReaps.length > 0) {
      await vi.waitFor(() => {
        for (const id of expectedReaps) {
          assert.equal(harness.store.getSession(id), undefined, `Expected reaped builder ${id} removed from store`);
        }
      });
    }
    if (expectedKeepaliveParents.length > 0) {
      await vi.waitFor(() => {
        for (const pid of expectedKeepaliveParents) {
          assert.ok(
            harness.heldKeepalives.some((k) => !k.responded && k.parentSessionId === pid),
            `Expected keepalive prompt for ${pid}`,
          );
        }
      });
    }
  }
}

export async function runReleaseKeepaliveCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  held: HeldPlannerPrompt,
  outcome: "ok" | "error" | "cancelled",
): Promise<void> {
  const parent = model.parents.find((p) => p.open && p.sessionId === held.parentSessionId);
  held.respond(outcome);
  if (parent && parent.keepaliveInFlight) {
    parent.keepaliveInFlight = false;
    if (outcome === "ok") {
      parent.lastActivityAt = harness.clock.now();
    }
    await vi.waitFor(() => {
      const s = harness.store.getSession(parent.sessionId!);
      assert.ok(s && s.status !== "thinking" && s.status !== "working");
    });
  }
}

export async function runRealPlannerPromptCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  parentIdx: ParentIdx,
): Promise<void> {
  const parent = model.parents[parentIdx];
  if (!parent.open || !parent.sessionId || parent.realPromptInFlight) return;

  const heldPing = harness.heldKeepalives.find((k) => !k.responded && k.parentSessionId === parent.sessionId);
  parent.realPromptInFlight = true;
  parent.keepaliveAttempts = 0;
  parent.keepaliveLastAttemptAt = undefined;
  parent.lastActivityAt = harness.clock.now();

  const promptPromise = harness.client.sendPrompt(parent.sessionId, `user-msg-${++model.reqSeq}`).catch(() => {});
  harness.plannerPromptPromises.push(promptPromise);

  if (heldPing) {
    await vi.waitFor(() => {
      assert.ok(
        harness.server.notifications.some(
          (n) => n.method === "session/cancel" && n.params.sessionId === parent.sessionId,
        ),
      );
    });
    heldPing.respond("cancelled");
    parent.keepaliveInFlight = false;
  }

  await vi.waitFor(() => {
    assert.ok(
      harness.heldPlannerPrompts.some((p) => !p.responded && p.parentSessionId === parent.sessionId),
      `Expected held real planner prompt for ${parent.sessionId}`,
    );
  });
}

export async function runFinishPlannerPromptCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  held: HeldPlannerPrompt,
): Promise<void> {
  const parent = model.parents.find((p) => p.open && p.sessionId === held.parentSessionId);
  held.respond("ok");
  if (parent && parent.realPromptInFlight) {
    parent.realPromptInFlight = false;
    parent.lastActivityAt = harness.clock.now();
    await vi.waitFor(() => {
      const s = harness.store.getSession(parent.sessionId!);
      assert.ok(s && s.status === "done");
    });
  }
}

export async function runCloseParentCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  parentIdx: ParentIdx,
): Promise<void> {
  const parent = model.parents[parentIdx];
  if (!parent.open || !parent.sessionId) return;

  const closingId = parent.sessionId;

  const ownedBuilderIds = new Set<BuilderSessionId>();
  for (const builder of [...model.builders.values()]) {
    if (builder.parentSessionId === closingId) {
      ownedBuilderIds.add(builder.sessionId);
      model.builders.delete(builder.sessionId);
    }
  }
  retireLivePromptsToLateReplies(harness, (childId) => ownedBuilderIds.has(childId));
  for (let i = harness.heldKeepalives.length - 1; i >= 0; i -= 1) {
    const k = harness.heldKeepalives[i]!;
    if (!k.responded && k.parentSessionId === closingId) {
      harness.heldKeepalives.splice(i, 1);
      harness.lateWireReplies.push({
        label: `late-keepalive:${closingId}`,
        childIndex: k.childIndex,
        send: () => k.respond("ok"),
      });
    }
  }
  for (let i = harness.heldPlannerPrompts.length - 1; i >= 0; i -= 1) {
    const p = harness.heldPlannerPrompts[i]!;
    if (!p.responded && p.parentSessionId === closingId) {
      harness.heldPlannerPrompts.splice(i, 1);
      harness.lateWireReplies.push({
        label: `late-planner:${closingId}`,
        childIndex: p.childIndex,
        send: () => p.respond("ok"),
      });
    }
  }

  disposeModelParentTasks(model, closingId);
  const cancelledQueued = removeQueuedForParent(model, parentIdx);
  for (const item of cancelledQueued) {
    if (item.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: item.reqTag,
        promise: item.blockingPromise,
        expected: "cancelled_or_closed",
      });
    }
  }

  for (let i = model.activeGrants.length - 1; i >= 0; i -= 1) {
    const grant = model.activeGrants[i]!;
    if (grant.parentSessionId !== closingId) continue;
    grant.cancelled = true;
    grant.stale = true;
    if (grant.phase === "running") {
      model.activeGrants.splice(i, 1);
      if (grant.blockingPromise) {
        model.pendingBlockingChecks.push({
          reqTag: grant.reqTag,
          promise: grant.blockingPromise,
          expected: "cancelled_or_closed",
        });
      }
    }
  }

  parent.open = false;
  parent.sessionId = null;
  parent.isPlanner = false;
  parent.mcpAttached = false;
  parent.keepaliveAttempts = 0;
  parent.keepaliveLastAttemptAt = undefined;
  parent.keepaliveInFlight = false;
  parent.realPromptInFlight = false;

  await harness.client.closeSession(closingId);
  harness.store.removeSession(closingId);
  harness.mcps[parentIdx]?.close();
  harness.mcps[parentIdx] = null;

  const other = model.parents[parentIdx === 0 ? 1 : 0];
  if (other.open && other.sessionId) harness.store.setActiveSession(other.sessionId);

  await drainModelQueue(model, harness);
  await flushPendingBlockingChecks(model);
  await vi.waitFor(() => {
    assert.equal(harness.client.orchestrator.getActiveBuilderCount(), model.activeGrants.length);
  });
}

export async function runReopenParentCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
  parentIdx: ParentIdx,
): Promise<void> {
  const parent = model.parents[parentIdx];
  if (parent.open) return;

  const beforeLen = harness.server.requests.length;
  const parentId = await harness.createPlannerSession(parent.cwd);
  harness.store.applySessionUpdate(parentId, { sessionUpdate: "usage_update", used: 500, size: 100_000 });
  const req = harness.server.requests.slice(beforeLen).find((r) => r.method === "session/new");
  const attached = req !== undefined && ((req.params.mcpServers as unknown[])?.length ?? 0) > 0;
  if (attached) {
    harness.mcps[parentIdx]?.close();
    harness.mcps[parentIdx] = await connectMcpBridge(req.params);
  }
  parent.open = true;
  parent.sessionId = parentId;
  parent.isPlanner = attached;
  parent.mcpAttached = attached;
  parent.lastActivityAt = attached ? harness.clock.now() : undefined;
  parent.contextUsed = 500;
  parent.keepaliveAttempts = 0;
  parent.keepaliveLastAttemptAt = undefined;
  parent.keepaliveInFlight = false;
  parent.realPromptInFlight = false;
}

export async function runRestartCommand(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
): Promise<void> {
  const beforeLen = harness.server.requests.length;
  const now = harness.clock.now();

  disposeAllModelTasks(model);
  const cancelledQueued = removeAllQueued(model);
  for (const item of cancelledQueued) {
    if (item.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: item.reqTag,
        promise: item.blockingPromise,
        expected: "cancelled_or_closed",
      });
    }
  }

  for (const grant of model.activeGrants) {
    grant.cancelled = true;
    grant.stale = true;
    if (grant.phase === "running" && grant.childSessionId) {
      const builder = model.builders.get(grant.childSessionId);
      if (builder) {
        builder.turns += 1;
        builder.lastActivityAt = now;
        builder.cold = true;
        builder.active = false;
      }
    }
    if (grant.blockingPromise) {
      model.pendingBlockingChecks.push({
        reqTag: grant.reqTag,
        promise: grant.blockingPromise,
        expected: "cancelled_or_closed",
      });
    }
  }
  model.activeGrants.length = 0;

  for (const parent of model.parents) {
    parent.keepaliveInFlight = false;
    parent.realPromptInFlight = false;
  }

  harness.heldCreates.length = 0;
  harness.heldBuilderPrompts.length = 0;
  harness.heldKeepalives.length = 0;
  harness.heldPlannerPrompts.length = 0;
  harness.lateWireReplies.length = 0;

  for (const idx of [0, 1] as const) {
    harness.mcps[idx]?.close();
    harness.mcps[idx] = null;
  }

  await harness.client.restart();

  await vi.waitFor(() => {
    assert.equal(harness.client.orchestrator.getActiveBuilderCount(), 0);
  });
  await flushPendingBlockingChecks(model);

  const loadReqs = harness.server.requests.slice(beforeLen).filter((r) => r.method === "session/load");
  for (const parent of model.parents) {
    if (!parent.open || !parent.sessionId) {
      parent.mcpAttached = false;
      continue;
    }
    const req = loadReqs.find((r) => r.params.sessionId === parent.sessionId);
    const hasMcp = req !== undefined && ((req.params.mcpServers as unknown[])?.length ?? 0) > 0;
    parent.mcpAttached = hasMcp;
    if (hasMcp) {
      harness.mcps[parent.idx] = await connectMcpBridge(req.params);
    }
  }
}

export async function drainAndVerifyShutdown(
  model: OrchestratorStateModel,
  harness: OrchestratorModelHarness,
): Promise<void> {
  let guard = 0;
  while (guard < 200) {
    guard += 1;
    const heldCreate = harness.heldCreates.find((c) => !c.settled);
    if (heldCreate) {
      await releaseHeldCreate(model, harness, heldCreate, "ok");
      assertModelMatchesReal(model, harness);
      continue;
    }
    const heldPrompt = harness.heldBuilderPrompts.find((p) => !p.responded);
    if (heldPrompt) {
      await releaseHeldBuilderPrompt(model, harness, heldPrompt, "ok");
      assertModelMatchesReal(model, harness);
      continue;
    }
    const heldPing = harness.heldKeepalives.find((k) => !k.responded);
    if (heldPing) {
      await runReleaseKeepaliveCommand(model, harness, heldPing, "ok");
      assertModelMatchesReal(model, harness);
      continue;
    }
    const heldPlanner = harness.heldPlannerPrompts.find((p) => !p.responded);
    if (heldPlanner) {
      await runFinishPlannerPromptCommand(model, harness, heldPlanner);
      assertModelMatchesReal(model, harness);
      continue;
    }
    break;
  }
  assert.ok(guard < 200, "Drain loop exceeded safety bound");
  await flushPendingBlockingChecks(model);

  assert.equal(model.activeGrants.length, 0, "Leaked active grant after drain");
  assert.equal(totalModelQueued(model), 0, "Stranded queued item after drain");
  assertModelMatchesReal(model, harness);

  while (harness.lateWireReplies.length > 0) {
    const late = harness.lateWireReplies.shift()!;
    if (late.childIndex === harness.server.children.length - 1) {
      late.send();
    }
  }
  assertModelMatchesReal(model, harness);

  model.stopped = true;
  await harness.dispose();
  await Promise.allSettled(harness.plannerPromptPromises);

  assert.equal(harness.client.orchestrator.getActiveBuilderCount(), 0, "Leaked active slot after stop");
  assert.deepEqual(harness.client.orchestrator.getBackgroundTasks(), [], "Retained background tasks after stop");
  assert.deepEqual(harness.client.orchestrator.getBuilders(), [], "Retained builders after stop");
  harness.client.orchestrator.assertInvariants();
  assert.deepEqual(harness.invariantViolations, [], "Invariant violations recorded before/during stop");
  assert.deepEqual(harness.server.invariantErrors, [], "Wire invariant errors recorded before/during stop");
  assert.deepEqual(harness.builderMcpViolations, [], "Builder MCP isolation violated");
}

export type OrchestratorModelCommand = fc.AsyncCommand<OrchestratorStateModel, OrchestratorModelHarness> & {
  [fc.cloneMethod](): OrchestratorModelCommand;
};

type CommandSpec =
  | { op: "delegate_bg"; parentIdx: ParentIdx; reuse: ReuseTarget; stallCreate: boolean }
  | { op: "delegate_blocking"; parentIdx: ParentIdx; reuse: ReuseTarget; stallCreate: boolean }
  | { op: "release_create"; pick: number; outcome: "ok" | "error" }
  | { op: "release_prompt"; pick: number; outcome: PromptOutcome }
  | { op: "late_reply"; pick: number }
  | { op: "task_cancel"; callerIdx: ParentIdx; pick: number; crossParent: boolean }
  | { op: "task_status"; callerIdx: ParentIdx; pick: number; crossParent: boolean }
  | { op: "cancel_parent"; parentIdx: ParentIdx }
  | {
      op: "update_config";
      enabled: boolean;
      maxParallel: 1 | 2 | 3;
      keepaliveEnabled: boolean;
      onlyWhileBuildersActive: boolean;
    }
  | { op: "advance_time"; ticks: 1 | 2 | 4 }
  | {
      op: "keepalive_or_prompt";
      parentIdx: ParentIdx;
      mode: "finish_keepalive_ok" | "finish_keepalive_err" | "send_real" | "finish_real";
    }
  | { op: "close_or_reopen"; parentIdx: ParentIdx }
  | { op: "restart" };

function formatSpec(spec: CommandSpec): string {
  switch (spec.op) {
    case "delegate_bg":
      return `delegate_bg(p${spec.parentIdx},reuse=${spec.reuse},stall=${spec.stallCreate})`;
    case "delegate_blocking":
      return `delegate_blocking(p${spec.parentIdx},reuse=${spec.reuse},stall=${spec.stallCreate})`;
    case "release_create":
      return `release_create(#${spec.pick},${spec.outcome})`;
    case "release_prompt":
      return `release_prompt(#${spec.pick},${spec.outcome})`;
    case "late_reply":
      return `late_reply(#${spec.pick})`;
    case "task_cancel":
      return `task_cancel(p${spec.callerIdx},#${spec.pick},cross=${spec.crossParent})`;
    case "task_status":
      return `task_status(p${spec.callerIdx},#${spec.pick},cross=${spec.crossParent})`;
    case "cancel_parent":
      return `cancel_parent(p${spec.parentIdx})`;
    case "update_config":
      return `update_config(on=${spec.enabled},cap=${spec.maxParallel},ka=${spec.keepaliveEnabled},onlyActive=${spec.onlyWhileBuildersActive})`;
    case "advance_time":
      return `advance_time(${spec.ticks * 15}s)`;
    case "keepalive_or_prompt":
      return `${spec.mode}(p${spec.parentIdx})`;
    case "close_or_reopen":
      return `close_or_reopen(p${spec.parentIdx})`;
    case "restart":
      return "restart()";
  }
}

export function makeOrchestratorCommand(spec: CommandSpec): OrchestratorModelCommand {
  const label = formatSpec(spec);
  return {
    [fc.cloneMethod]: () => makeOrchestratorCommand(spec),
    toString: () => label,
    check(model) {
      switch (spec.op) {
        case "delegate_bg":
        case "delegate_blocking": {
          const p = model.parents[spec.parentIdx];
          return p.open && p.mcpAttached;
        }
        case "release_create":
          return model.activeGrants.some((g) => g.phase === "creating");
        case "release_prompt":
          return model.activeGrants.some((g) => g.phase === "running");
        case "late_reply":
          return true;
        case "task_cancel":
        case "task_status": {
          const p = model.parents[spec.callerIdx];
          return p.open && p.mcpAttached && model.knownTasks.length > 0;
        }
        case "cancel_parent":
          return model.parents[spec.parentIdx].open;
        case "update_config":
        case "advance_time":
        case "close_or_reopen":
        case "restart":
          return true;
        case "keepalive_or_prompt": {
          const p = model.parents[spec.parentIdx];
          if (!p.open) return false;
          if (spec.mode === "finish_keepalive_ok" || spec.mode === "finish_keepalive_err") return p.keepaliveInFlight;
          if (spec.mode === "send_real") return !p.realPromptInFlight;
          return p.realPromptInFlight;
        }
      }
    },
    async run(model, harness) {
      model.executed += 1;
      model.trace.push(label);
      const execute = async () => {
        switch (spec.op) {
          case "delegate_bg":
            await runDelegateCommand(model, harness, "background", spec.parentIdx, spec.reuse, spec.stallCreate);
            break;
          case "delegate_blocking":
            await runDelegateCommand(model, harness, "blocking", spec.parentIdx, spec.reuse, spec.stallCreate);
            break;
          case "release_create": {
            const live = harness.heldCreates.filter((c) => !c.settled);
            if (live.length > 0) {
              const held = live[spec.pick % live.length]!;
              await releaseHeldCreate(model, harness, held, spec.outcome);
            }
            break;
          }
          case "release_prompt": {
            const live = harness.heldBuilderPrompts.filter((p) => !p.responded);
            if (live.length > 0) {
              const prompt = live[spec.pick % live.length]!;
              await releaseHeldBuilderPrompt(model, harness, prompt, spec.outcome);
            }
            break;
          }
          case "late_reply": {
            if (harness.lateWireReplies.length > 0) {
              const idx = spec.pick % harness.lateWireReplies.length;
              const late = harness.lateWireReplies.splice(idx, 1)[0]!;
              if (late.childIndex === harness.server.children.length - 1) {
                late.send();
              }
            }
            break;
          }
          case "task_cancel":
          case "task_status": {
            const caller = model.parents[spec.callerIdx];
            const preferred = model.knownTasks.filter((t) =>
              spec.crossParent ? t.parentSessionId !== caller.sessionId : t.parentSessionId === caller.sessionId,
            );
            const pool = preferred.length > 0 ? preferred : model.knownTasks;
            const ref = pool[spec.pick % pool.length]!;
            if (spec.op === "task_cancel") {
              await runTaskCancelCommand(model, harness, spec.callerIdx, ref);
            } else {
              await runTaskStatusCommand(model, harness, spec.callerIdx, ref);
            }
            break;
          }
          case "cancel_parent":
            await runCancelParentCommand(model, harness, spec.parentIdx);
            break;
          case "update_config":
            await runUpdateConfigCommand(
              model,
              harness,
              spec.enabled,
              spec.maxParallel,
              spec.keepaliveEnabled,
              spec.onlyWhileBuildersActive,
            );
            break;
          case "advance_time":
            await runAdvanceTimeCommand(model, harness, spec.ticks);
            break;
          case "keepalive_or_prompt": {
            const p = model.parents[spec.parentIdx];
            if (spec.mode === "finish_keepalive_ok" || spec.mode === "finish_keepalive_err") {
              const held = harness.heldKeepalives.find((k) => !k.responded && k.parentSessionId === p.sessionId);
              if (held) {
                await runReleaseKeepaliveCommand(
                  model,
                  harness,
                  held,
                  spec.mode === "finish_keepalive_ok" ? "ok" : "error",
                );
              }
            } else if (spec.mode === "send_real") {
              await runRealPlannerPromptCommand(model, harness, spec.parentIdx);
            } else {
              const held = harness.heldPlannerPrompts.find((pr) => !pr.responded && pr.parentSessionId === p.sessionId);
              if (held) {
                await runFinishPlannerPromptCommand(model, harness, held);
              }
            }
            break;
          }
          case "close_or_reopen":
            if (model.parents[spec.parentIdx].open) {
              await runCloseParentCommand(model, harness, spec.parentIdx);
            } else {
              await runReopenParentCommand(model, harness, spec.parentIdx);
            }
            break;
          case "restart":
            await runRestartCommand(model, harness);
            break;
        }
        assertModelMatchesReal(model, harness);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          execute(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Command timed out: ${label}`)), 2500);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export function orchestratorCommandArb(): fc.Arbitrary<OrchestratorModelCommand> {
  const parentArb = fc.constantFrom<ParentIdx>(0, 1);
  const reuseArb = fc.constantFrom<ReuseTarget>(
    "none",
    "none",
    "own_warm",
    "own_cold",
    "own_active",
    "foreign",
    "closed",
  );
  const promptOutcomeArb = fc.constantFrom<PromptOutcome>("ok", "ok", "fail_tool", "error", "cancelled");

  return fc
    .oneof(
      {
        weight: 5,
        arbitrary: fc.record({
          op: fc.constant("delegate_bg" as const),
          parentIdx: parentArb,
          reuse: reuseArb,
          stallCreate: fc.boolean(),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          op: fc.constant("delegate_blocking" as const),
          parentIdx: parentArb,
          reuse: reuseArb,
          stallCreate: fc.boolean(),
        }),
      },
      {
        weight: 5,
        arbitrary: fc.record({
          op: fc.constant("release_create" as const),
          pick: fc.nat(7),
          outcome: fc.constantFrom<"ok" | "error">("ok", "ok", "ok", "error"),
        }),
      },
      {
        weight: 6,
        arbitrary: fc.record({
          op: fc.constant("release_prompt" as const),
          pick: fc.nat(7),
          outcome: promptOutcomeArb,
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          op: fc.constant("late_reply" as const),
          pick: fc.nat(7),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          op: fc.constant("task_cancel" as const),
          callerIdx: parentArb,
          pick: fc.nat(15),
          crossParent: fc.boolean(),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          op: fc.constant("task_status" as const),
          callerIdx: parentArb,
          pick: fc.nat(15),
          crossParent: fc.boolean(),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          op: fc.constant("cancel_parent" as const),
          parentIdx: parentArb,
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          op: fc.constant("update_config" as const),
          enabled: fc.constantFrom(true, true, true, false),
          maxParallel: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
          keepaliveEnabled: fc.boolean(),
          onlyWhileBuildersActive: fc.boolean(),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          op: fc.constant("advance_time" as const),
          ticks: fc.constantFrom<1 | 2 | 4>(1, 2, 4),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          op: fc.constant("keepalive_or_prompt" as const),
          parentIdx: parentArb,
          mode: fc.constantFrom(
            "finish_keepalive_ok" as const,
            "finish_keepalive_err" as const,
            "send_real" as const,
            "finish_real" as const,
          ),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          op: fc.constant("close_or_reopen" as const),
          parentIdx: parentArb,
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          op: fc.constant("restart" as const),
        }),
      },
    )
    .map(makeOrchestratorCommand);
}

export function asyncOrchestratorCommands(minCommands = 20, maxCommands = 40) {
  const sequences = fc.commands([orchestratorCommandArb()], {
    maxCommands,
    size: "max",
    replayPath: process.env.FC_REPLAY_PATH,
  });
  type Sequence = Iterable<fc.AsyncCommand<OrchestratorStateModel, OrchestratorModelHarness>>;
  class LongAsyncSequences extends fc.Arbitrary<Sequence> {
    generate(random: fc.Random) {
      let sample = sequences.generate(random, undefined);
      while (Array.from(sample.value_).length < minCommands) {
        sample = sequences.generate(random, undefined);
      }
      return sample;
    }
    canShrinkWithoutContext(value: unknown): value is Sequence {
      return sequences.canShrinkWithoutContext(value);
    }
    shrink(value: Sequence, context: unknown) {
      return sequences.shrink(value, context);
    }
  }
  return new LongAsyncSequences();
}
