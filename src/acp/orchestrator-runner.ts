import type { OrchestratorConfig } from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import type { ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import { HYDROGEN_MODEL_RE, type DelegateTaskArgs, type DelegateTaskResult } from "./mcp-server.js";
import type { BuilderRecord, OrchestratorClientBridge } from "./orchestrator.js";
import { boundText } from "./orchestrator-tasks.js";
import { applySessionSettings } from "./session-settings.js";

export interface ActiveDelegation {
  parentSessionId: string;
  taskId?: string;
  parentEpoch: number;
  parentGeneration: number;
  childSessionId?: string;
  cancelled: boolean;
}

export function extractChangedFiles(toolCalls: readonly ToolCallRecord[]): string[] {
  const files = new Set<string>();
  for (const tc of toolCalls) {
    for (const p of tc.diffPaths ?? []) {
      if (p) files.add(p);
    }
    for (const diff of tc.diffs ?? []) {
      if (diff.path) files.add(diff.path);
    }
    if (tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move") {
      for (const loc of tc.locations) {
        if (loc) files.add(loc);
      }
    }
  }
  return [...files];
}

export function inspectTurnFailure(toolCalls: readonly ToolCallRecord[]): string | null {
  let lastFailedTool: ToolCallRecord | null = null;
  let failingExecute: ToolCallRecord | null = null;

  for (const tc of toolCalls) {
    if (tc.status === "failed") {
      lastFailedTool = tc;
    }
    const isExecute = tc.kind === "execute" || tc.exitCode !== undefined;
    if (!isExecute) continue;

    if (tc.exitCode !== undefined && tc.exitCode !== 0) {
      failingExecute = tc;
    } else if (tc.status === "failed") {
      failingExecute = tc;
    } else if (tc.status === "completed" && (tc.exitCode === undefined || tc.exitCode === 0)) {
      failingExecute = null;
    }
  }

  if (failingExecute) {
    const label = failingExecute.title || failingExecute.name || "Command";
    const suffix = failingExecute.exitCode !== undefined ? ` (exit code ${failingExecute.exitCode})` : "";
    return `${label} failed${suffix}`;
  }
  if (lastFailedTool && lastFailedTool.kind !== "execute" && lastFailedTool.exitCode === undefined) {
    const label = lastFailedTool.title || lastFailedTool.name || "Tool call";
    return `${label} failed`;
  }
  return null;
}

export function findLatestAssistantEntry(
  entries: readonly TranscriptEntry[],
  fromIndex: number,
): TranscriptEntry | undefined {
  for (let i = entries.length - 1; i >= fromIndex; i -= 1) {
    const entry = entries[i];
    if (entry && entry.role === "assistant") {
      return entry;
    }
  }
  return undefined;
}

export function requireValidBuilderEffort(effort: DelegateTaskArgs["effort"], model: string | undefined): void {
  if (effort === "xhigh" && model && HYDROGEN_MODEL_RE.test(model)) {
    throw new Error("never use xhigh on hydrogen; escalate to neon (medium) instead");
  }
}

export function resolveBuilderEffort(
  config: OrchestratorConfig,
  effort: string | undefined,
  targetModel: string | undefined,
): string {
  const raw = effort ?? config.builder.effort ?? "medium";
  if ((raw === "xhigh" || raw === "max") && targetModel && HYDROGEN_MODEL_RE.test(targetModel)) {
    return "high";
  }
  return raw;
}

export interface RunDelegationEnv {
  store: SessionStore;
  client: OrchestratorClientBridge;
  builders: Map<string, BuilderRecord>;
  getConfig: () => OrchestratorConfig;
  isStopped: () => boolean;
  now: () => number;
  maxSummaryChars: number;
  reusableForSeconds: () => number;
  canReuseBuilder: (record: BuilderRecord | undefined, parentSessionId: string) => record is BuilderRecord;
  isStaleParent: () => boolean;
  onAttachChildSession: (childSessionId: string) => void;
  closeBuilderSession: (sessionId: string) => Promise<void>;
  onFinally: () => void;
}

export async function executeBuilderDelegation(
  parentSessionId: string,
  args: DelegateTaskArgs,
  delegation: ActiveDelegation,
  env: RunDelegationEnv,
): Promise<DelegateTaskResult> {
  const runToken = Symbol("builder-run");
  let record: BuilderRecord | null = null;
  let unregisteredBuilderId: string | undefined;
  let setupError = "";

  try {
    const config = env.getConfig();
    if (env.isStopped() || !config.enabled || env.isStaleParent()) {
      return { status: "cancelled", error: "Delegation cancelled while queued" };
    }
    const parent = env.store.getSession(parentSessionId);
    if (!parent || delegation.cancelled) {
      return { status: "cancelled", error: "Parent session is no longer active" };
    }

    let recycled = false;
    if (args.session_id) {
      const candidate = env.builders.get(args.session_id);
      if (env.canReuseBuilder(candidate, parentSessionId)) {
        record = candidate;
      } else {
        recycled = true;
      }
    }

    const childSession = record ? env.store.getSession(record.sessionId) : undefined;
    const currentModel = childSession?.modelId || record?.modelId || undefined;
    const targetModel = args.model ?? currentModel ?? config.builder.model;
    requireValidBuilderEffort(args.effort, targetModel);

    if (!record) {
      const childId = await env.client.createBuilderSession(parent.cwd);
      unregisteredBuilderId = childId;
      if (env.isStopped() || delegation.cancelled || env.isStaleParent() || !env.store.getSession(parentSessionId)) {
        return {
          status: "cancelled",
          session_id: childId,
          reusable_for_seconds: 0,
          summary: "",
          files_changed: [],
        };
      }
      const now = env.now();
      const effectiveModel = targetModel ?? env.store.getSession(childId)?.modelId;
      if (!targetModel) requireValidBuilderEffort(args.effort, effectiveModel);
      const targetEffort = resolveBuilderEffort(config, args.effort, effectiveModel);
      const targetMode = parent.modeId || undefined;

      const warnings = await applySessionSettings(
        env.client,
        env.store,
        childId,
        {
          ...(targetModel ? { modelId: targetModel } : {}),
          effort: targetEffort,
          ...(targetMode ? { modeId: targetMode } : {}),
        },
        { missingModel: "warn" },
      );

      if (env.isStopped() || delegation.cancelled || env.isStaleParent() || !env.store.getSession(parentSessionId)) {
        return {
          status: "cancelled",
          session_id: childId,
          reusable_for_seconds: 0,
          summary: "",
          files_changed: [],
        };
      }
      setupError = warnings.join(" · ");

      const createdSession = env.store.getSession(childId);
      record = {
        sessionId: childId,
        parentSessionId,
        modelId: createdSession?.modelId ?? targetModel ?? "",
        effort: createdSession?.thoughtLevel || targetEffort,
        turns: 0,
        consecutiveFailures: 0,
        lastActivityAt: now,
        cold: false,
        active: true,
        activeRunToken: runToken,
      };
    } else {
      record.active = true;
      record.activeRunToken = runToken;
      const updates: { modelId?: string; effort?: string; modeId?: string } = {};
      const currentEffort = childSession?.thoughtLevel || record.effort;
      if (args.model && args.model !== currentModel) {
        updates.modelId = args.model;
      }
      const effort = resolveBuilderEffort(config, args.effort ?? currentEffort, targetModel);
      if (effort !== currentEffort || updates.modelId) {
        updates.effort = effort;
      }
      if (parent.modeId && childSession && childSession.modeId !== parent.modeId) {
        updates.modeId = parent.modeId;
      }
      if (Object.keys(updates).length > 0) {
        const warnings = await applySessionSettings(env.client, env.store, record.sessionId, updates, {
          missingModel: "warn",
        });
        if (warnings.length > 0) setupError = warnings.join(" · ");
        const updated = env.store.getSession(record.sessionId);
        if (updated) {
          record.modelId = updated.modelId;
          record.effort = updated.thoughtLevel || record.effort;
        }
      }
    }

    delegation.childSessionId = record.sessionId;
    env.onAttachChildSession(record.sessionId);
    if (delegation.cancelled || env.isStaleParent()) {
      record.cold = true;
      return {
        status: "cancelled",
        session_id: record.sessionId,
        reusable_for_seconds: 0,
        summary: "",
        files_changed: [],
      };
    }

    const childBeforePrompt = env.store.getSession(record.sessionId);
    requireValidBuilderEffort(args.effort, childBeforePrompt?.modelId);
    if (
      parent.modeId &&
      childBeforePrompt &&
      childBeforePrompt.availableModes.some((m) => m.id === parent.modeId) &&
      childBeforePrompt.modeId !== parent.modeId
    ) {
      setupError = `Failed to enforce parent permission mode "${parent.modeId}" on builder`;
    }
    if (setupError) {
      record.cold = true;
      return {
        status: "error",
        session_id: record.sessionId,
        reusable_for_seconds: 0,
        error: setupError,
      };
    }

    if (unregisteredBuilderId !== undefined) {
      env.store.setSessionRole(unregisteredBuilderId, "builder", parentSessionId);
      env.store.touchSessionActivity(unregisteredBuilderId, record.lastActivityAt);
      env.builders.set(unregisteredBuilderId, record);
      unregisteredBuilderId = undefined;
    }

    const prevEntryCount = env.store.getSession(record.sessionId)?.entries.length ?? 0;
    let promptError: string | null = null;
    try {
      await env.client.sendPrompt(record.sessionId, args.task);
    } catch (err) {
      promptError = errorMessage(err);
    }

    const completedAt = env.now();
    const stillOwnsBuilder = record.activeRunToken === runToken;
    if (stillOwnsBuilder) {
      record.turns += 1;
      record.lastActivityAt = completedAt;
      env.store.touchSessionActivity(record.sessionId, completedAt);
    }

    const afterSession = env.store.getSession(record.sessionId);
    const assistantEntry = afterSession ? findLatestAssistantEntry(afterSession.entries, prevEntryCount) : undefined;
    const summary = boundText(assistantEntry?.text ?? "", env.maxSummaryChars);
    const filesChanged = extractChangedFiles(assistantEntry?.toolCalls ?? []);

    if (
      delegation.cancelled ||
      env.isStaleParent() ||
      afterSession?.status === "interrupted" ||
      !afterSession ||
      !env.builders.has(record.sessionId)
    ) {
      if (stillOwnsBuilder) {
        record.cold = true;
      }
      return {
        status: "cancelled",
        session_id: record.sessionId,
        reusable_for_seconds: 0,
        summary,
        files_changed: filesChanged,
      };
    }

    const turnFailure = promptError ?? inspectTurnFailure(assistantEntry?.toolCalls ?? []);
    const liveConfig = env.getConfig();

    if (turnFailure !== null) {
      record.consecutiveFailures += 1;
      if (record.consecutiveFailures >= liveConfig.maxConsecutiveBuilderFailures) {
        record.cold = true;
        return {
          status: "escalated",
          session_id: record.sessionId,
          reusable_for_seconds: 0,
          summary,
          files_changed: filesChanged,
          last_error: turnFailure,
          ...(recycled ? { recycled: true } : {}),
        };
      }
      return {
        status: promptError ? "error" : "completed",
        session_id: record.sessionId,
        reusable_for_seconds: env.reusableForSeconds(),
        summary,
        files_changed: filesChanged,
        last_error: turnFailure,
        ...(recycled ? { recycled: true } : {}),
      };
    }

    record.consecutiveFailures = 0;
    return {
      status: "completed",
      session_id: record.sessionId,
      reusable_for_seconds: env.reusableForSeconds(),
      summary,
      files_changed: filesChanged,
      ...(recycled ? { recycled: true } : {}),
    };
  } finally {
    if (record && record.activeRunToken === runToken) {
      record.active = false;
      delete record.activeRunToken;
    }
    env.onFinally();
    if (unregisteredBuilderId !== undefined) {
      await env.closeBuilderSession(unregisteredBuilderId).catch(() => {});
      env.store.setSessionMetaBatch(unregisteredBuilderId, {
        modelId: undefined,
        thoughtLevel: undefined,
        modeId: undefined,
        role: undefined,
        parentSessionId: undefined,
      });
    }
  }
}
