import type { McpBridgeEvent } from "../../src/acp/mcp-server.js";
import { baseModelId, isOrchestratorModel } from "../../src/domain/models.js";
import type { BootstrappedEngine, EngineBootstrapDeps } from "../../src/engine/bootstrap.js";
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
import type { DriverErrorCode } from "./session-isolation.js";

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
  maxOutputBytes?: number;
  maxEvents?: number;
  /** Tear down the engine automatically on startup or wait timeout (default `true`). */
  teardownOnTimeout?: boolean;
}

export interface ResolvedBounds {
  startupTimeoutMs: number;
  waitTimeoutMs: number;
  shutdownTimeoutMs: number;
  maxOutputBytes: number;
  maxEvents: number;
  teardownOnTimeout: boolean;
}

export type DriverStopReason = "stop" | "timeout" | "signal" | "broken_stdout" | "startup_failed" | "settings_rejected";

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
      type: "bridge";
      sessionId?: string;
      bridgeEvent: McpBridgeEvent;
    })
  | (DriverEventBase & {
      type: "turn_released";
      sessionId: string;
      turnId: number;
      status: SessionStatus;
      output: string;
      outputTruncated: boolean;
      error?: string;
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
  onEvent?: (event: DriverEvent) => void;
  onRedact?: (secret: string) => void;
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
}

export interface DriverTurnResult {
  sessionId: string;
  turnId: number;
  status: SessionStatus;
  output: string;
  outputTruncated: boolean;
  totalOutputBytes: number;
  parentReleased: boolean;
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
    maxOutputBytes: clampPositiveInt(bounds?.maxOutputBytes, DEFAULT_BOUNDS.maxOutputBytes),
    maxEvents: clampPositiveInt(bounds?.maxEvents, DEFAULT_BOUNDS.maxEvents),
    teardownOnTimeout: bounds?.teardownOnTimeout ?? DEFAULT_BOUNDS.teardownOnTimeout,
  };
}

/** Truncate `text` to at most `remainingBytes` UTF-8 bytes without splitting code points or surrogates. */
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

function supportedThoughtLevelsFor(session: SessionState, modelId: string): string[] | null {
  const map = session.modelThoughtLevels;
  if (!map) return null;
  return map[modelId] ?? map[baseModelId(modelId)] ?? null;
}

/**
 * Apply requested model, effort and mode overrides via ACP RPCs and verify that every
 * requested value is advertised and took effect in the session store. Returns rejection
 * reasons (empty when all requested settings succeeded).
 */
export async function applyAndVerifySessionSettings(
  engine: BootstrappedEngine,
  sessionId: string,
  settings: DriverSessionSettings,
): Promise<string[]> {
  const reasons: string[] = [];
  const current = () => engine.store.getSession(sessionId);

  const initial = current();
  if (!initial) {
    return [`Session ${sessionId} not found in store`];
  }

  if (settings.role === "planner" && (initial.orchestratorLink === undefined || initial.role !== "planner")) {
    reasons.push("Requested planner role was not attached to session");
  }

  let modelChanged = false;
  if (settings.modelId !== undefined) {
    const targetBase = baseModelId(settings.modelId);
    const hasCatalog = initial.availableModels.length > 0;
    const listed =
      !hasCatalog ||
      initial.availableModels.some((m) => m.modelId === settings.modelId || baseModelId(m.modelId) === targetBase);
    if (!listed) {
      reasons.push(`Model '${settings.modelId}' is not advertised by agy`);
      return reasons;
    }
    if (baseModelId(initial.modelId) !== targetBase) {
      try {
        await engine.client.setModel(sessionId, settings.modelId);
        modelChanged = true;
      } catch (error) {
        reasons.push(`Failed to apply model '${settings.modelId}': ${errorMessage(error)}`);
        return reasons;
      }
      const afterModel = current();
      if (!afterModel || baseModelId(afterModel.modelId) !== targetBase) {
        reasons.push(
          `Requested model '${settings.modelId}' did not take effect (effective: '${afterModel?.modelId ?? ""}')`,
        );
        return reasons;
      }
    }
  }

  if (settings.effort !== undefined) {
    const latest = current() ?? initial;
    const targetModel = settings.modelId ?? latest.modelId;
    if (isOrchestratorModel(targetModel)) {
      reasons.push(`Effort '${settings.effort}' is not supported for orchestrator model '${targetModel}'`);
      return reasons;
    }
    const levels = supportedThoughtLevelsFor(latest, targetModel);
    const hasCatalog = levels !== null || latest.availableThoughtLevels.length > 0;
    const listed = !hasCatalog
      ? true
      : levels !== null
        ? levels.includes(settings.effort)
        : latest.availableThoughtLevels.some((l) => l.value === settings.effort);
    if (!listed) {
      reasons.push(`Effort '${settings.effort}' is not advertised for model '${targetModel}'`);
      return reasons;
    }
    if (modelChanged || latest.thoughtLevel !== settings.effort) {
      try {
        await engine.client.setConfigOption(sessionId, "thought_level", settings.effort);
      } catch (error) {
        reasons.push(`Failed to apply effort '${settings.effort}': ${errorMessage(error)}`);
        return reasons;
      }
      const afterEffort = current();
      if (afterEffort?.thoughtLevel !== settings.effort) {
        reasons.push(
          `Requested effort '${settings.effort}' did not take effect (effective: '${afterEffort?.thoughtLevel ?? ""}')`,
        );
        return reasons;
      }
    }
  }

  if (settings.modeId !== undefined) {
    const latest = current() ?? initial;
    const hasCatalog = latest.availableModes.length > 0;
    const listed = !hasCatalog || latest.availableModes.some((m) => m.id === settings.modeId);
    if (!listed) {
      reasons.push(`Mode '${settings.modeId}' is not advertised by agy`);
      return reasons;
    }
    if (latest.modeId !== settings.modeId) {
      try {
        await engine.client.setConfigOption(sessionId, "mode", settings.modeId);
      } catch (error) {
        reasons.push(`Failed to apply mode '${settings.modeId}': ${errorMessage(error)}`);
        return reasons;
      }
      const afterMode = current();
      if (afterMode?.modeId !== settings.modeId) {
        reasons.push(
          `Requested mode '${settings.modeId}' did not take effect (effective: '${afterMode?.modeId ?? ""}')`,
        );
        return reasons;
      }
    }
  }

  return reasons;
}

export interface TurnAccumulator {
  turnId: number;
  output: string;
  capturedBytes: number;
  totalBytes: number;
  truncated: boolean;
}

export interface SessionCursor {
  entryId: string | null;
  textLen: number;
  thoughtLen: number;
  toolStatuses: Map<string, ToolCallStatus>;
  permissionKey: string | null;
  permissionRequestId?: string;
  permissionToolCallId?: string;
  questionKey: string | null;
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
    if (entry.role === "assistant" && !entry.hidden) return entry;
  }
  return null;
}

/**
 * Diff a `SessionState` snapshot against its cursor and emit bounded output,
 * thought, tool call, permission and error events.
 */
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
      cursor.toolStatuses.clear();
    }
    if (entry.text.length > cursor.textLen) {
      const delta = entry.text.slice(cursor.textLen);
      cursor.textLen = entry.text.length;
      const deltaBytes = Buffer.byteLength(delta, "utf8");
      if (activeTurn) {
        activeTurn.totalBytes += deltaBytes;
        const remaining = maxOutputBytes - activeTurn.capturedBytes;
        const taken = takeUtf8Bytes(delta, remaining);
        if (taken.truncated) activeTurn.truncated = true;
        activeTurn.capturedBytes += taken.bytes;
        activeTurn.output += taken.slice;
        if (taken.slice.length > 0 || taken.truncated) {
          emit({
            type: "output",
            sessionId: session.sessionId,
            turnId: activeTurn.turnId,
            text: taken.slice,
            truncated: taken.truncated,
            totalBytes: activeTurn.totalBytes,
          });
        }
      } else {
        const taken = takeUtf8Bytes(delta, maxOutputBytes);
        emit({
          type: "output",
          sessionId: session.sessionId,
          text: taken.slice,
          truncated: taken.truncated,
          totalBytes: deltaBytes,
        });
      }
    }

    const thought = extractThoughtText(session, entry.id);
    if (thought.length > cursor.thoughtLen) {
      const delta = thought.slice(cursor.thoughtLen);
      cursor.thoughtLen = thought.length;
      const taken = takeUtf8Bytes(delta, maxOutputBytes);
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
