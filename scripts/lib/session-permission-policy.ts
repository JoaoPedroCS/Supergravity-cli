import fs from "node:fs";
import path from "node:path";
import { baseModelId, isOrchestratorModel } from "../../src/domain/models.js";
import type { BootstrappedEngine } from "../../src/engine/bootstrap.js";
import { findPendingAskQuestions, isAskQuestionToolCall } from "../../src/store/ask-question.js";
import { createLocalConfigStore, type OrchestratorConfigPatch } from "../../src/store/local-config.js";
import { migrateLegacyStateDir } from "../../src/store/state-dir.js";
import type {
  PendingPermission,
  PermissionContent,
  PermissionOption,
  SessionState,
  SessionStatus,
  ToolCallRecord,
} from "../../src/types/acp.js";
import { isAdvertisedCommand, parseSlashCommand } from "../../src/ui/slash-commands.js";
import { errorMessage } from "../../src/util/guards.js";
import type {
  DriverEventPayload,
  DriverSessionSettings,
  DriverTurnResult,
  TurnAccumulator,
} from "./session-driver-types.js";
import { SessionDriverError, type SessionIsolation } from "./session-isolation.js";

/** Runner permission policy, kept strictly separate from the advertised ACP agent mode. */
export type DriverPermissionPolicy = "fail_closed" | "supervisor";

export type DriverPermissionDecision = { action: "approve"; optionId?: string } | { action: "refuse"; reason?: string };

/**
 * Full unredacted permission proposal delivered directly to the supervisor callback.
 * Kept on a separate channel from redacted NDJSON output.
 */
export interface DriverPermissionProposal {
  sessionId: string;
  requestId: string;
  toolCallId: string;
  title?: string;
  name?: string;
  rawInput?: unknown;
  content?: PermissionContent[];
  options: readonly PermissionOption[];
  queuePosition?: number;
  queueLength?: number;
  proposal: PendingPermission;
}

export type DriverPermissionDecisionCallback = (
  request: DriverPermissionProposal,
) => DriverPermissionDecision | Promise<DriverPermissionDecision>;

export interface DriverBlockedInput {
  reason: "permission" | "question";
  sessionId: string;
  turnId?: number;
  requestId?: string;
  toolCallId?: string;
  cause: string;
}

const AUTO_APPROVING_MODES: ReadonlySet<string> = new Set([
  "auto",
  "accept-edits",
  "yolo",
  "bypass",
  "bypasspermissions",
  "dontask",
  "auto-approve",
]);

export function isAutoApprovingMode(modeId: string): boolean {
  return AUTO_APPROVING_MODES.has(modeId.trim().toLowerCase());
}

/**
 * Pick a non-auto-approving default mode from a session's advertised modes.
 * Prefers `"default"` when advertised, otherwise the first advertised non-auto-approving mode.
 * Returns `null` when only auto-approving modes are available, or `""` when no mode catalog exists
 * and the session is not in an auto-approving mode.
 */
export function pickDefaultNonAutoMode(session: SessionState): string | null {
  if (session.availableModes.length > 0) {
    if (session.availableModes.some((m) => m.id === "default")) {
      return "default";
    }
    const nonAuto = session.availableModes.find((m) => !isAutoApprovingMode(m.id));
    return nonAuto ? nonAuto.id : null;
  }
  if (session.modeId && isAutoApprovingMode(session.modeId)) {
    return null;
  }
  return session.modeId;
}

/**
 * Select a suitable one-time (`allow_once`) permission option by its actual `optionId`.
 * Never selects a persistent grant (`allow_always`) or any non-`allow_once` option.
 */
export function selectAllowOnceOption(
  options: readonly PermissionOption[],
  requestedOptionId?: string,
): PermissionOption | null {
  if (requestedOptionId !== undefined) {
    const match = options.find((opt) => opt.optionId === requestedOptionId);
    return match && match.kind === "allow_once" ? match : null;
  }
  return options.find((opt) => opt.kind === "allow_once") ?? null;
}

export function buildPermissionProposal(perm: PendingPermission): DriverPermissionProposal {
  return {
    sessionId: perm.sessionId,
    requestId: perm.requestId ?? "",
    toolCallId: perm.toolCallId,
    ...(perm.title !== undefined ? { title: perm.title } : {}),
    ...(perm.name !== undefined ? { name: perm.name } : {}),
    ...(perm.rawInput !== undefined ? { rawInput: perm.rawInput } : {}),
    ...(perm.content !== undefined ? { content: perm.content } : {}),
    options: perm.options,
    ...(perm.queuePosition !== undefined ? { queuePosition: perm.queuePosition } : {}),
    ...(perm.queueLength !== undefined ? { queueLength: perm.queueLength } : {}),
    proposal: perm,
  };
}

/**
 * Verify (and, if needed, apply) the effective agent mode on a session before sending.
 * - When `requestedModeId` is defined: requires it to be advertised (if a mode catalog exists)
 *   and active in the store.
 * - When `requestedModeId` is undefined: enforces a non-auto-approving default mode (`"default"`
 *   or another advertised non-auto-approving mode), stopping if none is available.
 */
export async function verifyEffectiveMode(
  engine: BootstrappedEngine,
  sessionId: string,
  requestedModeId?: string,
): Promise<string[]> {
  const current = () => engine.store.getSession(sessionId);
  const session = current();
  if (!session) {
    return [`Session ${sessionId} not found in store`];
  }

  if (requestedModeId !== undefined) {
    const hasCatalog = session.availableModes.length > 0;
    const listed = !hasCatalog || session.availableModes.some((m) => m.id === requestedModeId);
    if (!listed) {
      return [`Mode '${requestedModeId}' is not advertised by agy`];
    }
    if (session.modeId !== requestedModeId) {
      try {
        await engine.client.setConfigOption(sessionId, "mode", requestedModeId);
      } catch (error) {
        return [`Failed to apply mode '${requestedModeId}': ${errorMessage(error)}`];
      }
      const afterMode = current();
      if (afterMode?.modeId !== requestedModeId) {
        return [`Requested mode '${requestedModeId}' did not take effect (effective: '${afterMode?.modeId ?? ""}')`];
      }
    }
    return [];
  }

  // Default to a non-auto-approving mode when no explicit mode was requested.
  const currentIsSafe = session.modeId.length > 0 && !isAutoApprovingMode(session.modeId);
  const currentIsListed =
    session.availableModes.length === 0 || session.availableModes.some((m) => m.id === session.modeId);
  if (currentIsSafe && currentIsListed) {
    return [];
  }

  const targetMode = pickDefaultNonAutoMode(session);
  if (targetMode === null) {
    return [`No non-auto-approving agent mode is available (effective: '${session.modeId || "unknown"}')`];
  }
  if (targetMode.length === 0) {
    return [];
  }
  if (session.modeId !== targetMode) {
    try {
      await engine.client.setConfigOption(sessionId, "mode", targetMode);
    } catch (error) {
      return [`Failed to apply non-auto-approving mode '${targetMode}': ${errorMessage(error)}`];
    }
    const afterMode = current();
    if (!afterMode || afterMode.modeId !== targetMode || isAutoApprovingMode(afterMode.modeId)) {
      return [`Non-auto-approving mode '${targetMode}' did not take effect (effective: '${afterMode?.modeId ?? ""}')`];
    }
  }
  return [];
}

function supportedThoughtLevelsFor(session: SessionState, modelId: string): string[] | null {
  const map = session.modelThoughtLevels;
  if (!map) return null;
  return map[modelId] ?? map[baseModelId(modelId)] ?? null;
}

/**
 * Apply requested model, effort and mode overrides via ACP RPCs and verify that every
 * requested value is advertised and took effect in the session store. Always enforces a
 * non-auto-approving default mode when `settings.modeId` is omitted.
 */
export async function applyAndVerifySessionSettings(
  engine: BootstrappedEngine,
  sessionId: string,
  settings?: DriverSessionSettings,
): Promise<string[]> {
  const reasons: string[] = [];
  const current = () => engine.store.getSession(sessionId);

  const initial = current();
  if (!initial) {
    return [`Session ${sessionId} not found in store`];
  }

  if (settings?.role === "planner" && (initial.orchestratorLink === undefined || initial.role !== "planner")) {
    reasons.push("Requested planner role was not attached to session");
  }

  let modelChanged = false;
  if (settings?.modelId !== undefined) {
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

  if (settings?.effort !== undefined) {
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

  const modeReasons = await verifyEffectiveMode(engine, sessionId, settings?.modeId);
  reasons.push(...modeReasons);

  return reasons;
}

/**
 * Seed isolated `config.json` before `bootstrapEngine` runs so fresh scenarios always
 * default to a non-auto-approving agent mode (`"default"` instead of `local-config.ts`'s
 * interactive `"auto"` default) while preserving non-auto persisted modes on reopen.
 */
export function seedScenarioConfig(isolation: SessionIsolation, settings?: DriverSessionSettings): void {
  migrateLegacyStateDir(isolation.env);
  fs.mkdirSync(isolation.stateDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(isolation.stateDir, "config.json");
  const existed = fs.existsSync(configPath);
  const configStore = createLocalConfigStore(configPath);
  const orchestratorPatch: OrchestratorConfigPatch = {
    ...(settings?.orchestrator ?? {}),
    ...(settings?.role === "planner" && settings.orchestrator?.enabled === undefined ? { enabled: true } : {}),
  };
  const patch: Parameters<typeof configStore.update>[0] = {
    ...(Object.keys(orchestratorPatch).length > 0 ? { orchestrator: orchestratorPatch } : {}),
    ...(settings?.role === "planner" ? { defaultRole: "planner" } : {}),
  };
  if (settings?.modeId !== undefined) {
    patch.defaultMode = settings.modeId;
  } else if (!existed || isAutoApprovingMode(configStore.get().defaultMode)) {
    patch.defaultMode = "default";
  }
  if (Object.keys(patch).length > 0) {
    configStore.update(patch);
  }
}

export interface PermissionDispatchContext {
  engine: BootstrappedEngine;
  session: SessionState;
  permission: PendingPermission;
  turnId?: number;
  callback?: DriverPermissionDecisionCallback;
  timeoutMs: number;
  stopSignal: AbortSignal;
  timers: Set<ReturnType<typeof setTimeout>>;
  isEngineCurrent: () => boolean;
  onBlocked: (blocked: DriverBlockedInput, parentSessionId?: string) => void;
}

/**
 * Resolve one session's FIFO head permission request via either the direct unredacted
 * supervisor callback or fail-closed cancellation. Always passes `requestId` to
 * `client.resolvePermission` so a stale reply after FIFO replacement cannot approve the next request.
 */
export function dispatchPermissionHead(ctx: PermissionDispatchContext): void {
  const { engine, session, permission: perm, turnId, callback, timeoutMs, stopSignal, timers, isEngineCurrent } = ctx;
  const isStillHead = () =>
    isEngineCurrent() && engine.store.getSession(session.sessionId)?.pendingPermission?.requestId === perm.requestId;

  const cancelAndReportBlocked = (cause: string): void => {
    if (!isEngineCurrent()) return;
    const blocked: DriverBlockedInput = {
      reason: "permission",
      sessionId: session.sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(perm.requestId ? { requestId: perm.requestId } : {}),
      toolCallId: perm.toolCallId,
      cause,
    };
    // Cancel on the wire BEFORE notifying observers so teardown cannot drop the cancellation response.
    engine.client.resolvePermission(session.sessionId, { outcome: "cancelled" }, perm.requestId);
    ctx.onBlocked(blocked, session.parentSessionId);
  };

  if (!callback) {
    cancelAndReportBlocked("Unattended run has no permission decision callback");
    return;
  }

  const proposal = buildPermissionProposal(perm);
  let settled = false;

  const cleanupTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(timer);
      timer = undefined;
    }
    stopSignal.removeEventListener("abort", onAbort);
  };

  const onAbort = () => {
    settled = true;
    cleanupTimer();
  };
  stopSignal.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanupTimer();
    if (!isStillHead()) return;
    cancelAndReportBlocked(`Permission decision timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  timer.unref?.();
  timers.add(timer);

  Promise.resolve()
    .then(() => callback(proposal))
    .then((decision) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      if (!isEngineCurrent()) return;

      const cancelOrDrop = (cause: string) => {
        if (!isStillHead()) {
          engine.client.resolvePermission(session.sessionId, { outcome: "cancelled" }, perm.requestId);
          return;
        }
        cancelAndReportBlocked(cause);
      };

      if (decision && decision.action === "approve") {
        const chosen = selectAllowOnceOption(perm.options, decision.optionId);
        if (!chosen) {
          cancelOrDrop(
            decision.optionId
              ? `Permission option '${decision.optionId}' is not a valid one-time (allow_once) option`
              : "No suitable one-time (allow_once) permission option available",
          );
          return;
        }
        engine.client.resolvePermission(
          session.sessionId,
          { outcome: "selected", optionId: chosen.optionId },
          perm.requestId,
        );
        return;
      }

      const reason =
        decision && decision.action === "refuse" && decision.reason
          ? decision.reason
          : "Permission request refused by supervisor";
      cancelOrDrop(reason);
    })
    .catch((error) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      if (!isStillHead()) return;
      cancelAndReportBlocked(`Permission decision callback failed: ${errorMessage(error)}`);
    });
}

export function findLatestPendingAskToolCall(session: SessionState | undefined): ToolCallRecord | undefined {
  if (!session) return undefined;
  for (let i = session.entries.length - 1; i >= 0; i -= 1) {
    const entry = session.entries[i]!;
    for (let j = entry.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = entry.toolCalls[j]!;
      if (isAskQuestionToolCall(tc) && tc.status === "pending") return tc;
    }
  }
  return undefined;
}

export function findTurnErrorNotice(session: SessionState | undefined, fromIndex: number): string | undefined {
  if (!session) return undefined;
  for (let i = session.entries.length - 1; i >= fromIndex; i -= 1) {
    const entry = session.entries[i];
    if (entry && entry.role === "system" && entry.tone === "error" && entry.text.trim().length > 0) {
      return entry.text;
    }
  }
  return undefined;
}

function waitForInitialCommands(
  engine: BootstrappedEngine,
  sessionId: string,
  stopSignal: AbortSignal,
  maxWaitMs: number,
  graceMs = 150,
) {
  const current = engine.store.getSession(sessionId)?.availableCommands ?? [];
  if (current.length > 0) return Promise.resolve(current);
  return new Promise<typeof current>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      stopSignal.removeEventListener("abort", finish);
      resolve(engine.store.getSession(sessionId)?.availableCommands ?? []);
    };
    const unsub = engine.store.subscribeActive(() => {
      if ((engine.store.getSession(sessionId)?.availableCommands.length ?? 0) > 0) {
        finish();
      }
    });
    stopSignal.addEventListener("abort", finish, { once: true });
    const timer = setTimeout(finish, Math.min(graceMs, maxWaitMs));
    timer.unref?.();
    if ((engine.store.getSession(sessionId)?.availableCommands.length ?? 0) > 0) {
      finish();
    }
  });
}

export function assertPromptProtocolInvariants(args: {
  engine: BootstrappedEngine;
  sessionId: string;
  text: string;
  stopSignal: AbortSignal;
  waitTimeoutMs: number;
  emit: (payload: DriverEventPayload) => void;
}): Promise<void> | undefined {
  const { engine, sessionId, text, stopSignal, waitTimeoutMs, emit } = args;
  if (text.trimStart().startsWith("!")) {
    const message = "Local '!' commands must stay out of ACP and cannot be sent via session/prompt";
    emit({ type: "invariant_failure", sessionId, code: "LOCAL_COMMAND_BLOCKED", message });
    throw new SessionDriverError("LOCAL_COMMAND_BLOCKED", message);
  }

  const slash = parseSlashCommand(text);
  if (!slash) {
    return undefined;
  }

  const initial = engine.store.getSession(sessionId)?.availableCommands ?? [];
  if (isAdvertisedCommand(slash.name, initial)) {
    return undefined;
  }

  const rejectUnadvertised = (): never => {
    const shown = slash.name ? `/${slash.name}` : "/";
    const message = `Slash command '${shown}' is not advertised by agy and cannot be sent to ACP`;
    emit({ type: "invariant_failure", sessionId, code: "UNADVERTISED_SLASH_COMMAND", message });
    throw new SessionDriverError("UNADVERTISED_SLASH_COMMAND", message);
  };

  if (initial.length > 0) {
    rejectUnadvertised();
  }

  return waitForInitialCommands(engine, sessionId, stopSignal, waitTimeoutMs).then((available) => {
    if (!isAdvertisedCommand(slash.name, available)) {
      rejectUnadvertised();
    }
  });
}

export function finalizeTurnResult(args: {
  sessionId: string;
  session: SessionState | undefined;
  accumulator: TurnAccumulator;
  preSendEntryCount: number;
  outstandingChildTaskIds: string[];
  onBlocked: (blocked: DriverBlockedInput, parentSessionId?: string) => void;
}): DriverTurnResult {
  const { sessionId, session, accumulator, preSendEntryCount, outstandingChildTaskIds, onBlocked } = args;
  const { turnId } = accumulator;
  const stopReason = session?.lastStopReason;
  const status: SessionStatus = session?.status ?? "error";
  const waitingInput = status === "waiting_input";
  const pendingQuestions = waitingInput && session ? (findPendingAskQuestions(session) ?? undefined) : undefined;
  let blockedInput = accumulator.blockedInput;
  if (!blockedInput && waitingInput) {
    const pendingAsk = findLatestPendingAskToolCall(session);
    blockedInput = {
      reason: "question",
      sessionId,
      turnId,
      ...(pendingAsk ? { toolCallId: pendingAsk.toolCallId } : {}),
      cause: "Session is waiting for user question input",
    };
    onBlocked(blockedInput, session?.parentSessionId);
  } else if (!blockedInput && session?.pendingPermission) {
    blockedInput = {
      reason: "permission",
      sessionId,
      turnId,
      ...(session.pendingPermission.requestId ? { requestId: session.pendingPermission.requestId } : {}),
      toolCallId: session.pendingPermission.toolCallId,
      cause: "Session has a pending permission request after turn ended",
    };
    onBlocked(blockedInput, session.parentSessionId);
  }

  const latestErrorNotice = findTurnErrorNotice(session, preSendEntryCount);
  const transportLost =
    !session ||
    (stopReason === undefined &&
      !accumulator.cancelledByCaller &&
      status !== "done" &&
      status !== "waiting_input" &&
      !blockedInput);
  const error =
    session?.errorMessage ??
    latestErrorNotice ??
    (transportLost
      ? "Transport or session closed before turn completed"
      : stopReason !== undefined && stopReason !== "end_turn" && stopReason !== "cancelled"
        ? `Turn ended with stopReason '${stopReason}'`
        : undefined);

  return {
    sessionId,
    turnId,
    status,
    ...(stopReason !== undefined ? { stopReason } : {}),
    output: accumulator.output,
    outputTruncated: accumulator.truncated,
    totalOutputBytes: accumulator.totalBytes,
    parentReleased: true,
    waitingInput,
    ...(pendingQuestions ? { pendingQuestions } : {}),
    ...(blockedInput ? { blockedInput } : {}),
    transportLost,
    outstandingChildTaskIds,
    ...(error ? { error } : {}),
  };
}
