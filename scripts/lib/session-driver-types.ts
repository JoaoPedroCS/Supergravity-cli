import type { McpBridgeEvent } from "../../src/acp/mcp-server.js";
import type { EngineBootstrapDeps } from "../../src/engine/bootstrap.js";
import { isAskQuestionToolCall } from "../../src/store/ask-question.js";
import type { OrchestratorConfigPatch } from "../../src/store/local-config.js";
import type {
  AskQuestionItem,
  BackgroundTaskStatus,
  ContextUsage,
  OrchestratorLink,
  PermissionOption,
  PromptAttachments,
  SessionState,
  SessionStatus,
  SessionUsageTotals,
  ToolCallKind,
  ToolCallStatus,
  TurnUsage,
} from "../../src/types/acp.js";
import { errorMessage } from "../../src/util/guards.js";
import { SessionDriverError, type DriverErrorCode } from "./session-isolation.js";
import type {
  DriverBlockedInput,
  DriverPermissionDecisionCallback,
  DriverPermissionPolicy,
} from "./session-permission-policy.js";

export {
  applyAndVerifySessionSettings,
  buildPermissionProposal,
  pickDefaultNonAutoMode,
  selectAllowOnceOption,
  verifyEffectiveMode,
  type DriverBlockedInput,
  type DriverPermissionDecision,
  type DriverPermissionDecisionCallback,
  type DriverPermissionPolicy,
  type DriverPermissionProposal,
} from "./session-permission-policy.js";

export interface DriverSessionSettings {
  modelId?: string;
  effort?: string;
  modeId?: string;
  role?: "planner" | null;
  orchestrator?: OrchestratorConfigPatch;
}

export interface DriverBounds {
  startupTimeoutMs?: number;
  waitTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  permissionDecisionTimeoutMs?: number;
  maxOutputBytes?: number;
  maxEvents?: number;
  teardownOnTimeout?: boolean;
}

export interface ResolvedBounds {
  startupTimeoutMs: number;
  waitTimeoutMs: number;
  shutdownTimeoutMs: number;
  permissionDecisionTimeoutMs: number;
  maxOutputBytes: number;
  maxEvents: number;
  teardownOnTimeout: boolean;
}

export type DriverStopReason =
  "stop" | "timeout" | "signal" | "broken_stdout" | "startup_failed" | "settings_rejected" | "blocked_input";

interface DriverEventBase {
  seq: number;
  ts: number;
}

export type DriverEvent =
  | (DriverEventBase & {
      type: "started";
      sessionId: string;
      launchFolder: string;
      workspaceRoot: string;
      stateHome: string;
      agyVersion?: string;
      role?: "planner" | "builder";
      orchestratorLink?: OrchestratorLink;
      warnings: string[];
    })
  | (DriverEventBase & {
      type: "settings_applied";
      sessionId: string;
      modelId: string;
      effort: string;
      modeId: string;
      permissionPolicy: DriverPermissionPolicy;
      role?: "planner" | "builder";
      orchestratorLink?: OrchestratorLink;
    })
  | (DriverEventBase & {
      type: "settings_rejected";
      sessionId?: string;
      reasons: string[];
    })
  | (DriverEventBase & {
      type: "session_resumed";
      sessionId: string;
      cwd: string;
      warnings: string[];
    })
  | (DriverEventBase & {
      type: "turn_started";
      sessionId: string;
      turnId: number;
    })
  | (DriverEventBase & {
      type: "output";
      sessionId: string;
      turnId?: number;
      text: string;
      truncated: boolean;
      totalBytes: number;
    })
  | (DriverEventBase & {
      type: "thought";
      sessionId: string;
      turnId?: number;
      text: string;
      truncated: boolean;
    })
  | (DriverEventBase & {
      type: "usage";
      sessionId: string;
      turnId?: number;
      turnUsage?: TurnUsage | null;
      sessionUsage?: SessionUsageTotals;
      contextUsage?: ContextUsage | null;
    })
  | (DriverEventBase & {
      type: "tool_call";
      sessionId: string;
      turnId?: number;
      toolCallId: string;
      name: string;
      title?: string;
      kind?: ToolCallKind;
      summary?: string;
      exitCode?: number;
      rawInput?: unknown;
      rawInputOmitted?: true;
      status: ToolCallStatus;
    })
  | (DriverEventBase & {
      type: "permission_requested";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId: string;
      title?: string;
      name?: string;
      options?: PermissionOption[];
    })
  | (DriverEventBase & {
      type: "permission_cleared";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId: string;
    })
  | (DriverEventBase & {
      type: "question_requested";
      sessionId: string;
      turnId?: number;
      toolCallId: string;
      questions: AskQuestionItem[];
    })
  | (DriverEventBase & {
      type: "blocked_input";
      reason: "permission" | "question";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId?: string;
      cause: string;
    })
  | (DriverEventBase & {
      type: "bridge";
      sessionId?: string;
      taskId?: string;
      childSessionId?: string;
      bridgeEvent: McpBridgeEvent;
    })
  | (DriverEventBase & {
      type: "turn_released";
      sessionId: string;
      turnId: number;
      status: SessionStatus;
      stopReason?: string;
      output: string;
      outputTruncated: boolean;
      error?: string;
      blockedInput?: DriverBlockedInput;
      outstandingChildTaskIds: string[];
    })
  | (DriverEventBase & {
      type: "child_queued";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
    })
  | (DriverEventBase & {
      type: "child_started";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
    })
  | (DriverEventBase & {
      type: "child_attached";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId: string;
    })
  | (DriverEventBase & {
      type: "child_completed";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
      error?: string;
    })
  | (DriverEventBase & {
      type: "children_settled";
      sessionId: string;
    })
  | (DriverEventBase & { type: "invariant_violation"; message: string })
  | (DriverEventBase & {
      type: "invariant_failure";
      sessionId?: string;
      turnId?: number;
      code: DriverErrorCode | string;
      message: string;
    })
  | (DriverEventBase & {
      type: "cancelled";
      sessionId: string;
    })
  | (DriverEventBase & {
      type: "error";
      sessionId?: string;
      code?: DriverErrorCode;
      message: string;
    })
  | (DriverEventBase & {
      type: "stopped";
      reason: DriverStopReason;
      error?: string;
    });

export type DriverEventName = DriverEvent["type"];

type OmitEventMeta<T> = T extends DriverEvent ? Omit<T, "seq" | "ts"> : never;
export type DriverEventPayload = OmitEventMeta<DriverEvent>;

export interface DriverProcessTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface DriverOutputTarget {
  on(event: "error" | "close", listener: (...args: unknown[]) => void): unknown;
  removeListener(event: "error" | "close", listener: (...args: unknown[]) => void): unknown;
  destroyed?: boolean;
  writableEnded?: boolean;
}

export interface EventWaiter {
  names: ReadonlySet<DriverEventName>;
  sessionId?: string;
  taskId?: string;
  afterSeq: number;
  predicate?: (event: DriverEvent) => boolean;
  resolve: (event: DriverEvent) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface SessionDriverOptions {
  cwd?: string;
  cwdBase?: string | (() => string);
  stateHome?: string;
  preserveStateOnStop?: boolean;
  isolated?: boolean;
  debug?: boolean;
  env?: NodeJS.ProcessEnv;
  settings?: DriverSessionSettings;
  bounds?: DriverBounds;
  signals?: readonly NodeJS.Signals[] | false;
  processTarget?: DriverProcessTarget;
  outputStream?: DriverOutputTarget;
  bootstrapDeps?: Omit<EngineBootstrapDeps, "env" | "launchDir" | "signal">;
  onPermissionRequest?: DriverPermissionDecisionCallback;
  onEvent?: (event: DriverEvent) => void;
  onRedact?: (secret: string) => void;
}

export interface DriverCreateSessionOptions {
  cwd?: string;
  settings?: DriverSessionSettings;
  activate?: boolean;
}

export interface DriverStartResult {
  sessionId: string;
  launchFolder: string;
  workspaceRoot: string;
  stateHome: string;
  stateDir: string;
  agyVersion?: string;
  role?: "planner" | "builder";
  orchestratorLink?: OrchestratorLink;
  warnings: string[];
}

export interface DriverSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  attachments?: PromptAttachments;
  modeId?: string;
}

export interface DriverTurnResult {
  sessionId: string;
  turnId: number;
  status: SessionStatus;
  stopReason?: string;
  output: string;
  outputTruncated: boolean;
  totalOutputBytes: number;
  parentReleased: boolean;
  waitingInput: boolean;
  pendingQuestions?: AskQuestionItem[];
  blockedInput?: DriverBlockedInput;
  transportLost: boolean;
  outstandingChildTaskIds: string[];
  error?: string;
}

export interface DriverWaitOptions<N extends DriverEventName> {
  sessionId?: string;
  taskId?: string;
  afterSeq?: number;
  predicate?: (event: Extract<DriverEvent, { type: N }>) => boolean;
  timeoutMs?: number;
}

export interface DriverResumeOptions {
  cwd?: string;
  restoreSettings?: boolean;
  settings?: DriverSessionSettings;
  timeoutMs?: number;
}

export interface DriverResumeResult {
  sessionId: string;
  cwd: string;
  warnings: string[];
}

export interface DriverStopOptions {
  keepState?: boolean;
  keepWorkspace?: boolean;
  reason?: DriverStopReason;
  error?: string;
}

const DEFAULT_BOUNDS: ResolvedBounds = {
  startupTimeoutMs: 15_000,
  waitTimeoutMs: 15_000,
  shutdownTimeoutMs: 5_000,
  permissionDecisionTimeoutMs: 5_000,
  maxOutputBytes: 256 * 1024,
  maxEvents: 4096,
  teardownOnTimeout: true,
};

export function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

export function resolveBounds(bounds?: DriverBounds): ResolvedBounds {
  return {
    startupTimeoutMs: clampPositiveInt(bounds?.startupTimeoutMs, DEFAULT_BOUNDS.startupTimeoutMs),
    waitTimeoutMs: clampPositiveInt(bounds?.waitTimeoutMs, DEFAULT_BOUNDS.waitTimeoutMs),
    shutdownTimeoutMs: clampPositiveInt(bounds?.shutdownTimeoutMs, DEFAULT_BOUNDS.shutdownTimeoutMs),
    permissionDecisionTimeoutMs: clampPositiveInt(
      bounds?.permissionDecisionTimeoutMs,
      DEFAULT_BOUNDS.permissionDecisionTimeoutMs,
    ),
    maxOutputBytes: clampPositiveInt(bounds?.maxOutputBytes, DEFAULT_BOUNDS.maxOutputBytes),
    maxEvents: clampPositiveInt(bounds?.maxEvents, DEFAULT_BOUNDS.maxEvents),
    teardownOnTimeout: bounds?.teardownOnTimeout ?? DEFAULT_BOUNDS.teardownOnTimeout,
  };
}

export function takeUtf8Bytes(
  text: string,
  remainingBytes: number,
): { slice: string; bytes: number; truncated: boolean } {
  if (text.length === 0) return { slice: "", bytes: 0, truncated: false };
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= remainingBytes) return { slice: text, bytes: totalBytes, truncated: false };
  if (remainingBytes <= 0) return { slice: "", bytes: 0, truncated: true };

  let used = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > remainingBytes) break;
    used += chBytes;
    endIndex += ch.length;
  }
  return { slice: text.slice(0, endIndex), bytes: used, truncated: true };
}

export interface TurnAccumulator {
  turnId: number;
  output: string;
  totalBytes: number;
  truncated: boolean;
  blockedInput?: DriverBlockedInput;
  cancelledByCaller?: boolean;
}

export interface SessionCursor {
  entryId: string | null;
  textLen: number;
  thoughtLen: number;
  outputBytes: number;
  thoughtBytes: number;
  toolStatuses: Map<string, ToolCallStatus>;
  permissionKey: string | null;
  permissionRequestId?: string;
  permissionToolCallId?: string;
  questionKey: string | null;
  blockedQuestionEntry?: string;
  usageKey: string | null;
  errorMessage?: string;
}

export function isOutstandingChildStatus(status: BackgroundTaskStatus): boolean {
  return status === "queued" || status === "running";
}

export function matchesDriverEvent(
  event: DriverEvent,
  names: ReadonlySet<DriverEventName>,
  afterSeq: number,
  sessionId?: string,
  taskId?: string,
  predicate?: (event: DriverEvent) => boolean,
): boolean {
  if (event.seq <= afterSeq || !names.has(event.type)) return false;
  if (sessionId !== undefined && (!("sessionId" in event) || event.sessionId !== sessionId)) return false;
  if (taskId !== undefined && (!("taskId" in event) || event.taskId !== taskId)) return false;
  if (predicate && !predicate(event)) return false;
  return true;
}

function extractThoughtText(session: SessionState, entryId: string | null): string {
  const entry =
    session.activeTurn && (!entryId || session.activeTurn.id === entryId)
      ? session.activeTurn
      : session.entries.findLast((e) => e.role === "assistant" && (!entryId || e.id === entryId));
  if (!entry) return "";
  let out = "";
  for (const block of entry.blocks) {
    if (block.kind === "thought") out += block.text;
  }
  return out;
}

function latestAssistantEntry(session: SessionState) {
  if (session.activeTurn) return session.activeTurn;
  for (let i = session.entries.length - 1; i >= 0; i -= 1) {
    const entry = session.entries[i]!;
    if (entry.hidden) continue;
    if (entry.role === "user") break;
    if (entry.role === "assistant") return entry;
  }
  return null;
}

export function syncSessionSnapshot(
  session: SessionState,
  cursors: Map<string, SessionCursor>,
  activeTurn: TurnAccumulator | undefined,
  maxOutputBytes: number,
  emit: (payload: DriverEventPayload) => void,
): void {
  let cursor = cursors.get(session.sessionId);
  if (!cursor) {
    cursor = {
      entryId: null,
      textLen: 0,
      thoughtLen: 0,
      outputBytes: 0,
      thoughtBytes: 0,
      toolStatuses: new Map(),
      permissionKey: null,
      questionKey: null,
      usageKey: null,
    };
    cursors.set(session.sessionId, cursor);
  }

  const entry = latestAssistantEntry(session);
  if (entry) {
    if (entry.id !== cursor.entryId) {
      cursor.entryId = entry.id;
      cursor.textLen = 0;
      cursor.thoughtLen = 0;
      cursor.outputBytes = 0;
      cursor.thoughtBytes = 0;
      cursor.questionKey = null;
      cursor.toolStatuses.clear();
    }
    if (entry.text.length > cursor.textLen) {
      const delta = entry.text.slice(cursor.textLen);
      cursor.textLen = entry.text.length;
      const deltaBytes = Buffer.byteLength(delta, "utf8");
      const remaining = maxOutputBytes - cursor.outputBytes;
      cursor.outputBytes += deltaBytes;
      if (activeTurn) activeTurn.totalBytes += deltaBytes;
      if (remaining >= 0) {
        const taken = takeUtf8Bytes(delta, remaining);
        if (activeTurn) {
          activeTurn.output += taken.slice;
          activeTurn.truncated ||= taken.truncated;
        }
        emit({
          type: "output",
          sessionId: session.sessionId,
          ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
          text: taken.slice,
          truncated: taken.truncated,
          totalBytes: cursor.outputBytes,
        });
      }
    }

    const thought = extractThoughtText(session, entry.id);
    if (thought.length > cursor.thoughtLen && cursor.thoughtBytes <= maxOutputBytes) {
      const delta = thought.slice(cursor.thoughtLen);
      cursor.thoughtLen = thought.length;
      const taken = takeUtf8Bytes(delta, maxOutputBytes - cursor.thoughtBytes);
      cursor.thoughtBytes += Buffer.byteLength(delta);
      emit({
        type: "thought",
        sessionId: session.sessionId,
        ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
        text: taken.slice,
        truncated: taken.truncated,
      });
    }

    for (const tc of entry.toolCalls) {
      const prev = cursor.toolStatuses.get(tc.toolCallId);
      if (prev !== tc.status) {
        cursor.toolStatuses.set(tc.toolCallId, tc.status);
        emit({
          type: "tool_call",
          sessionId: session.sessionId,
          ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
          toolCallId: tc.toolCallId,
          name: tc.name,
          ...(tc.title ? { title: tc.title } : {}),
          ...(tc.kind ? { kind: tc.kind } : {}),
          ...(tc.summary ? { summary: tc.summary } : {}),
          ...(tc.exitCode !== undefined ? { exitCode: tc.exitCode } : {}),
          ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
          ...(tc.rawInputOmitted ? { rawInputOmitted: true } : {}),
          status: tc.status,
        });
      }
      if (isAskQuestionToolCall(tc) && tc.status === "pending" && tc.questions && tc.questions.length > 0) {
        const nextQuestionKey = `${tc.toolCallId}:${tc.questions.length}`;
        if (nextQuestionKey !== cursor.questionKey) {
          cursor.questionKey = nextQuestionKey;
          emit({
            type: "question_requested",
            sessionId: session.sessionId,
            ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
            toolCallId: tc.toolCallId,
            questions: tc.questions,
          });
        }
      }
    }
  }

  if (
    entry &&
    session.parentSessionId &&
    !activeTurn &&
    session.status === "waiting_input" &&
    cursor.blockedQuestionEntry !== entry.id
  ) {
    cursor.blockedQuestionEntry = entry.id;
    const ask = entry.toolCalls.find((tc) => isAskQuestionToolCall(tc) && tc.status === "pending");
    emit({
      type: "blocked_input",
      reason: "question",
      sessionId: session.sessionId,
      ...(ask ? { toolCallId: ask.toolCallId } : {}),
      cause: "Builder is waiting for user question input",
    });
  }

  const perm = session.pendingPermission;
  const nextPermKey = perm ? `${perm.requestId ?? ""}:${perm.toolCallId}` : null;
  if (nextPermKey !== cursor.permissionKey) {
    if (cursor.permissionKey !== null && cursor.permissionToolCallId !== undefined) {
      emit({
        type: "permission_cleared",
        sessionId: session.sessionId,
        ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
        ...(cursor.permissionRequestId ? { requestId: cursor.permissionRequestId } : {}),
        toolCallId: cursor.permissionToolCallId,
      });
    }
    cursor.permissionKey = nextPermKey;
    cursor.permissionRequestId = perm?.requestId;
    cursor.permissionToolCallId = perm?.toolCallId;
    if (perm) {
      emit({
        type: "permission_requested",
        sessionId: session.sessionId,
        ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
        ...(perm.requestId ? { requestId: perm.requestId } : {}),
        toolCallId: perm.toolCallId,
        ...(perm.title ? { title: perm.title } : {}),
        ...(perm.name ? { name: perm.name } : {}),
        ...(perm.options.length > 0 ? { options: perm.options } : {}),
      });
    }
  }

  const hasUsage =
    session.turnUsage !== null ||
    session.contextUsage !== null ||
    (session.sessionUsage !== undefined && session.sessionUsage.turns > 0);
  if (hasUsage) {
    const nextUsageKey = JSON.stringify([session.turnUsage, session.sessionUsage, session.contextUsage]);
    if (nextUsageKey !== cursor.usageKey) {
      cursor.usageKey = nextUsageKey;
      emit({
        type: "usage",
        sessionId: session.sessionId,
        ...(activeTurn ? { turnId: activeTurn.turnId } : {}),
        ...(session.turnUsage !== null ? { turnUsage: session.turnUsage } : {}),
        ...(session.sessionUsage !== undefined ? { sessionUsage: session.sessionUsage } : {}),
        ...(session.contextUsage !== null ? { contextUsage: session.contextUsage } : {}),
      });
    }
  }

  if (session.errorMessage && session.errorMessage !== cursor.errorMessage) {
    cursor.errorMessage = session.errorMessage;
    emit({ type: "error", sessionId: session.sessionId, message: session.errorMessage });
  } else if (!session.errorMessage) {
    cursor.errorMessage = undefined;
  }
}

function defaultDriverSignals(): readonly NodeJS.Signals[] {
  return process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
}

export async function raceWithDriverBound<T>(
  promise: Promise<T>,
  options: {
    timeoutMs: number;
    label: string;
    stopSignal: AbortSignal;
    teardownOnTimeout: boolean;
    onTimeoutStop: (message: string) => Promise<void>;
  },
): Promise<T> {
  const { timeoutMs, label, stopSignal, teardownOnTimeout, onTimeoutStop } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStopAbort: (() => void) | undefined;
  let timedOutError: SessionDriverError | null = null;
  let teardownPromise: Promise<void> | null = null;
  const stopError = (): Error =>
    stopSignal.reason instanceof Error ? stopSignal.reason : new SessionDriverError("STOPPED", "SessionDriver stopped");

  const boundPromise = new Promise<never>((_resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
      reject(error);
    };

    if (stopSignal.aborted) {
      fail(stopError());
      return;
    }
    onStopAbort = () => fail(stopError());
    stopSignal.addEventListener("abort", onStopAbort, { once: true });

    timer = setTimeout(() => {
      if (settled) return;
      if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
      const err = new SessionDriverError("WAIT_TIMEOUT", `${label} timed out after ${timeoutMs}ms`);
      timedOutError = err;
      if (teardownOnTimeout) {
        teardownPromise = onTimeoutStop(err.message);
        void teardownPromise.finally(() => fail(err));
      } else {
        fail(err);
      }
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const value = await Promise.race([promise, boundPromise]);
    if (timedOutError) {
      if (teardownPromise) await teardownPromise;
      throw timedOutError;
    }
    if (stopSignal.aborted) {
      throw stopError();
    }
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
  }
}

export function installDriverProcessGuards(options: {
  processTarget?: DriverProcessTarget;
  signals?: readonly NodeJS.Signals[] | false;
  outputStream?: DriverOutputTarget;
  onStop: (reason: DriverStopReason, error: string) => void;
  onExit: () => void;
}): Array<() => void> {
  const unsubs: Array<() => void> = [];
  const procTarget: DriverProcessTarget = options.processTarget ?? process;
  const signals = options.signals === false ? [] : (options.signals ?? defaultDriverSignals());

  for (const sig of signals) {
    const handler = () => {
      options.onStop("signal", `Received signal ${sig}`);
    };
    procTarget.on(sig, handler);
    unsubs.push(() => procTarget.removeListener(sig, handler));
  }

  procTarget.on("exit", options.onExit);
  unsubs.push(() => procTarget.removeListener("exit", options.onExit));

  const out = options.outputStream;
  if (out) {
    const onBrokenStdout = (err?: unknown) => {
      const message = err ? `Output stream failed: ${errorMessage(err)}` : "Output stream closed";
      options.onStop("broken_stdout", message);
    };
    out.on("error", onBrokenStdout);
    out.on("close", onBrokenStdout);
    unsubs.push(() => {
      out.removeListener("error", onBrokenStdout);
      out.removeListener("close", onBrokenStdout);
    });
    if (out.destroyed || out.writableEnded) {
      onBrokenStdout();
    }
  }

  return unsubs;
}
