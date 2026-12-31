import type { DelegateTaskMode, McpBridgeEvent } from "../../src/acp/mcp-server.js";
import type {
  AskQuestionItem,
  BackgroundTaskStatus,
  ContextUsage,
  OrchestratorLink,
  PermissionOption,
  SessionStatus,
  SessionUsageTotals,
  ToolCallKind,
  ToolCallStatus,
  TurnUsage,
} from "../../src/types/acp.js";
import { isRecord } from "../../src/util/guards.js";
import type { HeadlessRedactor, WritableTextStream } from "./headless-redaction.js";
import type {
  DriverBlockedInput,
  DriverEvent,
  DriverPermissionPolicy,
  DriverStopReason,
} from "./session-driver-types.js";

export const HEADLESS_EVENT_VERSION = 1 as const;

export type HeadlessExitCode = 0 | 1 | 2 | 3;

export type HeadlessOutcome =
  | "success"
  | "runtime_error"
  | "timeout"
  | "cancelled"
  | "invariant_failure"
  | "invalid_invocation"
  | "preflight_failed"
  | "blocked_input";

export interface HeadlessEventBase {
  v: typeof HEADLESS_EVENT_VERSION;
  seq: number;
  ts: number;
}

export interface HeadlessResultEvent extends HeadlessEventBase {
  type: "result";
  ok: boolean;
  exitCode: HeadlessExitCode;
  outcome: HeadlessOutcome;
  sessionId?: string;
  turnId?: number;
  status?: SessionStatus;
  stopReason?: string;
  output?: string;
  outputTruncated?: boolean;
  settings?: {
    modelId?: string;
    effort?: string;
    modeId?: string;
    permissionPolicy?: DriverPermissionPolicy;
    role?: "planner" | "builder";
    orchestratorLink?: OrchestratorLink;
  };
  usage?: {
    turnUsage?: TurnUsage | null;
    sessionUsage?: SessionUsageTotals;
    contextUsage?: ContextUsage | null;
  };
  outstandingChildTaskIds?: string[];
  blockedBy?: "permission" | "question";
  blockedSessionId?: string;
  invariantFailures?: string[];
  warnings?: string[];
  error?: string;
}

export type HeadlessEvent =
  | (HeadlessEventBase & {
      type: "startup";
      sessionId: string;
      launchFolder: string;
      workspaceRoot: string;
      stateHome: string;
      agyVersion?: string;
      role?: "planner" | "builder";
      orchestratorLink?: OrchestratorLink;
      warnings: string[];
    })
  | (HeadlessEventBase & {
      type: "settings";
      status: "applied";
      sessionId: string;
      modelId: string;
      effort: string;
      modeId: string;
      permissionPolicy: DriverPermissionPolicy;
      role?: "planner" | "builder";
      orchestratorLink?: OrchestratorLink;
    })
  | (HeadlessEventBase & {
      type: "settings";
      status: "rejected";
      sessionId?: string;
      reasons: string[];
    })
  | (HeadlessEventBase & {
      type: "session_resumed";
      sessionId: string;
      cwd: string;
      warnings: string[];
    })
  | (HeadlessEventBase & {
      type: "turn_started";
      sessionId: string;
      turnId: number;
    })
  | (HeadlessEventBase & {
      type: "output";
      sessionId: string;
      turnId?: number;
      text: string;
      truncated: boolean;
      totalBytes: number;
    })
  | (HeadlessEventBase & {
      type: "thought";
      sessionId: string;
      turnId?: number;
      text: string;
      truncated: boolean;
    })
  | (HeadlessEventBase & {
      type: "usage";
      sessionId: string;
      turnId?: number;
      turnUsage?: TurnUsage | null;
      sessionUsage?: SessionUsageTotals;
      contextUsage?: ContextUsage | null;
    })
  | (HeadlessEventBase & {
      type: "tool_call";
      sessionId: string;
      turnId?: number;
      toolCallId: string;
      name: string;
      title?: string;
      kind?: ToolCallKind;
      summary?: string;
      exitCode?: number;
      input?: unknown;
      inputOmitted?: true;
      status: ToolCallStatus;
    })
  | (HeadlessEventBase & {
      type: "permission";
      state: "requested";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId: string;
      title?: string;
      name?: string;
      options?: PermissionOption[];
    })
  | (HeadlessEventBase & {
      type: "permission";
      state: "cleared";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId: string;
    })
  | (HeadlessEventBase & {
      type: "question";
      sessionId: string;
      turnId?: number;
      toolCallId: string;
      questions: AskQuestionItem[];
    })
  | (HeadlessEventBase & {
      type: "blocked_input";
      reason: "permission" | "question";
      sessionId: string;
      turnId?: number;
      requestId?: string;
      toolCallId?: string;
      cause: string;
    })
  | (HeadlessEventBase & {
      type: "bridge";
      sessionId?: string;
      event: McpBridgeEvent["event"];
      connection?: number;
      id?: string;
      status?: string;
      tool?: string;
      argumentKeys?: string[];
      outcome?: string;
      mode?: DelegateTaskMode;
      taskId?: string;
      childSessionId?: string;
      clients?: number;
    })
  | (HeadlessEventBase & {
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
  | (HeadlessEventBase & {
      type: "child_queued";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
    })
  | (HeadlessEventBase & {
      type: "child_started";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
    })
  | (HeadlessEventBase & {
      type: "child_attached";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId: string;
    })
  | (HeadlessEventBase & {
      type: "child_completed";
      sessionId: string;
      taskId: string;
      status: BackgroundTaskStatus;
      childSessionId?: string;
      error?: string;
    })
  | (HeadlessEventBase & {
      type: "children_settled";
      sessionId: string;
    })
  | (HeadlessEventBase & { type: "invariant_violation"; message: string })
  | (HeadlessEventBase & {
      type: "invariant_failure";
      sessionId?: string;
      turnId?: number;
      code: string;
      message: string;
    })
  | (HeadlessEventBase & {
      type: "cancelled";
      sessionId: string;
    })
  | (HeadlessEventBase & {
      type: "error";
      sessionId?: string;
      code?: string;
      message: string;
    })
  | (HeadlessEventBase & {
      type: "stopped";
      reason: DriverStopReason;
      error?: string;
    })
  | HeadlessResultEvent;

type OmitEnvelope<T> = T extends HeadlessEvent ? Omit<T, "v" | "seq" | "ts"> : never;
export type HeadlessEventPayload = OmitEnvelope<HeadlessEvent>;

export function mapDriverEventToHeadless(event: DriverEvent): HeadlessEventPayload {
  switch (event.type) {
    case "started":
      return {
        type: "startup",
        sessionId: event.sessionId,
        launchFolder: event.launchFolder,
        workspaceRoot: event.workspaceRoot,
        stateHome: event.stateHome,
        ...(event.agyVersion ? { agyVersion: event.agyVersion } : {}),
        ...(event.role ? { role: event.role } : {}),
        ...(event.orchestratorLink ? { orchestratorLink: event.orchestratorLink } : {}),
        warnings: event.warnings,
      };
    case "settings_applied":
      return {
        type: "settings",
        status: "applied",
        sessionId: event.sessionId,
        modelId: event.modelId,
        effort: event.effort,
        modeId: event.modeId,
        permissionPolicy: event.permissionPolicy,
        ...(event.role ? { role: event.role } : {}),
        ...(event.orchestratorLink ? { orchestratorLink: event.orchestratorLink } : {}),
      };
    case "settings_rejected":
      return {
        type: "settings",
        status: "rejected",
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        reasons: event.reasons,
      };
    case "session_resumed":
      return {
        type: "session_resumed",
        sessionId: event.sessionId,
        cwd: event.cwd,
        warnings: event.warnings,
      };
    case "turn_started":
      return { type: "turn_started", sessionId: event.sessionId, turnId: event.turnId };
    case "output":
      return {
        type: "output",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        text: event.text,
        truncated: event.truncated,
        totalBytes: event.totalBytes,
      };
    case "thought":
      return {
        type: "thought",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        text: event.text,
        truncated: event.truncated,
      };
    case "usage":
      return {
        type: "usage",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        ...(event.turnUsage !== undefined ? { turnUsage: event.turnUsage } : {}),
        ...(event.sessionUsage !== undefined ? { sessionUsage: event.sessionUsage } : {}),
        ...(event.contextUsage !== undefined ? { contextUsage: event.contextUsage } : {}),
      };
    case "tool_call":
      return {
        type: "tool_call",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        toolCallId: event.toolCallId,
        name: event.name,
        ...(event.title ? { title: event.title } : {}),
        ...(event.kind ? { kind: event.kind } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
        ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
        ...(event.rawInput !== undefined ? { input: event.rawInput } : {}),
        ...(event.rawInputOmitted ? { inputOmitted: true } : {}),
        status: event.status,
      };
    case "permission_requested":
      return {
        type: "permission",
        state: "requested",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        ...(event.requestId ? { requestId: event.requestId } : {}),
        toolCallId: event.toolCallId,
        ...(event.title ? { title: event.title } : {}),
        ...(event.name ? { name: event.name } : {}),
        ...(event.options ? { options: event.options } : {}),
      };
    case "permission_cleared":
      return {
        type: "permission",
        state: "cleared",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        ...(event.requestId ? { requestId: event.requestId } : {}),
        toolCallId: event.toolCallId,
      };
    case "question_requested":
      return {
        type: "question",
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        toolCallId: event.toolCallId,
        questions: event.questions,
      };
    case "blocked_input":
      return {
        type: "blocked_input",
        reason: event.reason,
        sessionId: event.sessionId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        ...(event.requestId ? { requestId: event.requestId } : {}),
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        cause: event.cause,
      };
    case "bridge": {
      const b = event.bridgeEvent;
      const taskId = event.taskId ?? ("taskId" in b ? b.taskId : undefined);
      const childSessionId = event.childSessionId ?? ("childSessionId" in b ? b.childSessionId : undefined);
      return {
        type: "bridge",
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        event: b.event,
        ...("connection" in b ? { connection: b.connection } : {}),
        ...("id" in b && b.id !== undefined ? { id: b.id } : {}),
        ...("status" in b && b.status !== undefined ? { status: b.status } : {}),
        ...("tool" in b ? { tool: b.tool } : {}),
        ...("argumentKeys" in b ? { argumentKeys: b.argumentKeys } : {}),
        ...("outcome" in b ? { outcome: b.outcome } : {}),
        ...("mode" in b && b.mode !== undefined ? { mode: b.mode } : {}),
        ...(taskId ? { taskId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        ...("clients" in b ? { clients: b.clients } : {}),
      };
    }
    case "turn_released":
      return {
        type: "turn_released",
        sessionId: event.sessionId,
        turnId: event.turnId,
        status: event.status,
        ...(event.stopReason !== undefined ? { stopReason: event.stopReason } : {}),
        output: event.output,
        outputTruncated: event.outputTruncated,
        ...(event.error ? { error: event.error } : {}),
        ...(event.blockedInput ? { blockedInput: event.blockedInput } : {}),
        outstandingChildTaskIds: event.outstandingChildTaskIds,
      };
    case "child_queued":
    case "child_started":
      return {
        type: event.type,
        sessionId: event.sessionId,
        taskId: event.taskId,
        status: event.status,
        ...(event.childSessionId ? { childSessionId: event.childSessionId } : {}),
      };
    case "child_attached":
      return {
        type: "child_attached",
        sessionId: event.sessionId,
        taskId: event.taskId,
        status: event.status,
        childSessionId: event.childSessionId,
      };
    case "child_completed":
      return {
        type: "child_completed",
        sessionId: event.sessionId,
        taskId: event.taskId,
        status: event.status,
        ...(event.childSessionId ? { childSessionId: event.childSessionId } : {}),
        ...(event.error ? { error: event.error } : {}),
      };
    case "children_settled":
      return { type: "children_settled", sessionId: event.sessionId };
    case "invariant_violation":
      return { type: event.type, message: event.message };
    case "invariant_failure":
      return {
        type: "invariant_failure",
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        code: event.code,
        message: event.message,
      };
    case "cancelled":
      return { type: "cancelled", sessionId: event.sessionId };
    case "error":
      return {
        type: "error",
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.code ? { code: event.code } : {}),
        message: event.message,
      };
    case "stopped":
      return {
        type: "stopped",
        reason: event.reason,
        ...(event.error ? { error: event.error } : {}),
      };
  }
}

export interface NdjsonEmitter {
  emit(payload: HeadlessEventPayload): void;
  emitFinalResult(payload: Omit<HeadlessResultEvent, "v" | "seq" | "ts" | "type">): void;
  readonly hasEmittedResult: boolean;
}

export function createNdjsonEmitter(
  stream: WritableTextStream,
  redactor: HeadlessRedactor,
  now: () => number = Date.now,
): NdjsonEmitter {
  let seq = 0;
  let lastTs = 0;
  let resultEmitted = false;

  const writeEvent = (payload: HeadlessEventPayload): void => {
    if (stream.destroyed || stream.writableEnded) return;
    const ts = Math.max(lastTs, now());
    lastTs = ts;
    const envelope = {
      v: HEADLESS_EVENT_VERSION,
      seq: ++seq,
      ts,
      ...payload,
    };
    const safe = redactor.redactValue(envelope);
    try {
      stream.write(`${JSON.stringify(safe)}\n`);
    } catch {}
  };

  type TextEvent = Extract<HeadlessEventPayload, { type: "output" | "thought" }>;
  const pending = new Map<string, TextEvent>();

  const flush = (sessionId?: string) => {
    for (const [key, event] of pending) {
      if (sessionId !== undefined && sessionId !== event.sessionId) continue;
      pending.delete(key);
      writeEvent(event);
    }
  };

  const emit = (payload: HeadlessEventPayload) => {
    if (resultEmitted) return;
    if (payload.type === "output" || payload.type === "thought") {
      const key = `${payload.type}:${payload.sessionId}`;
      const prior = pending.get(key);
      pending.set(key, { ...payload, text: (prior?.text ?? "") + payload.text });
      return;
    }
    if (payload.type === "turn_released") flush(payload.sessionId);
    if (payload.type === "child_completed" && payload.childSessionId) flush(payload.childSessionId);
    if (payload.type === "stopped" || payload.type === "result") flush();
    if (payload.type === "result") resultEmitted = true;
    writeEvent(payload);
  };

  return {
    emit,
    emitFinalResult(payload) {
      emit({ type: "result", ...payload });
    },
    get hasEmittedResult() {
      return resultEmitted;
    },
  };
}

export function parseNdjsonEvents(raw: string | Buffer): HeadlessEvent[] {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events: HeadlessEvent[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch (error) {
      throw new Error(`Invalid JSON on NDJSON line ${i + 1}: ${(error as Error).message}`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`NDJSON line ${i + 1} is not a JSON object`);
    }
    if (parsed.v !== HEADLESS_EVENT_VERSION) {
      throw new Error(`NDJSON line ${i + 1} expected v=${HEADLESS_EVENT_VERSION}, got ${String(parsed.v)}`);
    }
    if (typeof parsed.seq !== "number" || !Number.isInteger(parsed.seq) || parsed.seq < 1) {
      throw new Error(`NDJSON line ${i + 1} has invalid seq: ${String(parsed.seq)}`);
    }
    if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) {
      throw new Error(`NDJSON line ${i + 1} has invalid ts: ${String(parsed.ts)}`);
    }
    if (typeof parsed.type !== "string" || parsed.type.length === 0) {
      throw new Error(`NDJSON line ${i + 1} has invalid type: ${String(parsed.type)}`);
    }
    events.push(parsed as unknown as HeadlessEvent);
  }
  return events;
}
