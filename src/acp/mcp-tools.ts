import { parseSessionId, parseTaskId, type SessionId, type TaskId } from "../domain/ids.js";
import { isOrchestratorModel } from "../domain/models.js";
import { isRecord, nonEmptyString } from "../util/guards.js";

export const DELEGATE_TASK_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type DelegateTaskEffort = (typeof DELEGATE_TASK_EFFORTS)[number];

export const DELEGATE_TASK_MODES = ["blocking", "background"] as const;
export type DelegateTaskMode = (typeof DELEGATE_TASK_MODES)[number];

export interface DelegateTaskArgs {
  task: string;
  session_id?: SessionId;
  model?: string;
  effort?: DelegateTaskEffort;
  mode?: DelegateTaskMode;
}

export interface TaskStatusArgs {
  task_id: TaskId;
}

export interface TaskCancelArgs {
  task_id: TaskId;
}

export interface DelegateTaskResult {
  status: string;
  [key: string]: unknown;
}

export interface DelegateTaskToolOptions {
  builderModel: string;
  builderEffort: string;
  maxParallel: number;
  availableModels: readonly string[];
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
}

export type McpToolCallOutcome =
  | "ok"
  | "error"
  | "cancelled"
  | "escalated"
  | "completed-with-error"
  | "invalid-arguments"
  | "unknown-tool"
  | "handler-threw";

const ALLOWED_DELEGATE_ARG_KEYS = new Set(["task", "session_id", "model", "effort", "mode"]);
const ALLOWED_TASK_ID_ARG_KEYS = new Set(["task_id"]);

export const HYDROGEN_MODEL_RE = /(?:^|[-_.\s])hydrogen(?:$|[-_.\s])/i;
const NEON_MODEL_RE = /(?:^|[-_.\s])neon(?:$|[-_.\s])/i;

function resolveGuideModelId(models: readonly string[], pattern: RegExp, fallback: string): string {
  return models.find((id) => pattern.test(id)) ?? fallback;
}

export function buildDelegateTaskTool(options: DelegateTaskToolOptions): McpToolDefinition {
  const builderModels = options.availableModels.filter((id) => !isOrchestratorModel(id));
  const modelProperty: Record<string, unknown> = {
    type: "string",
    description: "Optional override; defaults to configured Builder model.",
  };
  if (builderModels.length > 0) {
    modelProperty.enum = builderModels;
  }

  const hydro = resolveGuideModelId(builderModels, HYDROGEN_MODEL_RE, "gemini-4-hydrogen");
  const neon = resolveGuideModelId(builderModels, NEON_MODEL_RE, "gemini-4-neon");
  const routingGuide = [
    "Builder routing (if user didn't specify; pick lowest tier that finishes in one pass; require concise digests only: files, findings, verification):",
    `- ${hydro} (low): grep, file discovery, log/test triage, large cold-cache summaries.`,
    `- ${hydro} (medium): input-heavy mechanical work, boilerplate, docs, bulk edits/extraction.`,
    `- ${neon} (low): lightweight judgment, codebase Q&A, quick triage, small intuitive fixes.`,
    `- ${hydro} (high): pre-planned implementation, unit tests, scoped multi-file edits (exact spec).`,
    `- ${neon} (medium): ambiguous specs, cross-module features, non-trivial debugging.`,
    `- ${neon} (high): complex refactors, architecture, hard root-cause debugging.`,
    `- ${neon} (xhigh): last resort only after ${neon} (high) fails.`,
    `Rules: hydro-med (large/cold-cache input) vs neon-low (judgment); hydro-high (exact spec) vs neon-med (debugging or uncertain path); never use ${hydro} (xhigh) — escalate to ${neon} (medium); escalate on failure only; lean context (minimal paths/constraints; Neon input costs 2x Hydrogen).`,
  ].join("\n");

  const backgroundGuide =
    'Execution modes: omit mode (or use "blocking") when you need the result before answering this turn. Use mode: "background" for longer or independent work when you want to return a task_id immediately, end your turn, and stay responsive to user follow-ups; retrieve results later with task_status or stop work with task_cancel.';

  return {
    name: "delegate_task",
    description: `Delegate multi-file coding or test loops to a Builder (default: ${options.builderModel}/${options.builderEffort}). Use delegate_task instead of invoke_subagent to hand work to a Builder. Call invoke_subagent only when the user explicitly asks for a native subagent. Handle tiny 1-file edits yourself. Max parallel: ${options.maxParallel}. Pass session_id only for immediate follow-ups on the same files; omit for new tasks.\n${backgroundGuide}\n${routingGuide}`,
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained goal, target file paths, and verification command.",
        },
        session_id: {
          type: "string",
          description: "Optional warm Builder ID from a recent result for quick follow-up fixes.",
        },
        model: modelProperty,
        effort: {
          type: "string",
          enum: [...DELEGATE_TASK_EFFORTS],
        },
        mode: {
          type: "string",
          enum: [...DELEGATE_TASK_MODES],
          description:
            'Optional execution mode. Omit or "blocking" to wait for completion; "background" to return a task_id and queued/running state immediately.',
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  };
}

export function buildTaskStatusTool(): McpToolDefinition {
  return {
    name: "task_status",
    description:
      "Check the status of a background Builder task started by this Planner session. Returns queued/running state or a bounded result/error on completion.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: 'Task ID returned by delegate_task with mode "background".',
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  };
}

export function buildTaskCancelTool(): McpToolDefinition {
  return {
    name: "task_cancel",
    description: "Cancel a queued or running background Builder task started by this Planner session.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: 'Task ID returned by delegate_task with mode "background".',
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  };
}

export function buildOrchestratorTools(options: DelegateTaskToolOptions): McpToolDefinition[] {
  return [buildDelegateTaskTool(options), buildTaskStatusTool(), buildTaskCancelTool()];
}

function isDelegateTaskEffort(value: unknown): value is DelegateTaskEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function isDelegateTaskMode(value: unknown): value is DelegateTaskMode {
  return value === "blocking" || value === "background";
}

export function parseDelegateTaskArgs(
  raw: unknown,
): { ok: true; value: DelegateTaskArgs } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "arguments must be an object" };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_DELEGATE_ARG_KEYS.has(key)) {
      return { ok: false, error: `unexpected argument: ${key}` };
    }
  }
  if (typeof raw.task !== "string" || raw.task.trim().length === 0) {
    return { ok: false, error: "task must be a non-empty string" };
  }

  const parsed: DelegateTaskArgs = { task: raw.task };

  if (raw.session_id !== undefined) {
    const sid = parseSessionId(raw.session_id);
    if (sid === null) {
      return { ok: false, error: "session_id must be a non-empty string" };
    }
    parsed.session_id = sid;
  }

  if (raw.model !== undefined) {
    const model = nonEmptyString(raw.model);
    if (!model) {
      return { ok: false, error: "model must be a non-empty string" };
    }
    parsed.model = model;
  }

  if (raw.effort !== undefined) {
    if (!isDelegateTaskEffort(raw.effort)) {
      return { ok: false, error: "effort must be one of: low, medium, high, xhigh" };
    }
    parsed.effort = raw.effort;
  }

  if (raw.mode !== undefined) {
    if (!isDelegateTaskMode(raw.mode)) {
      return { ok: false, error: "mode must be one of: blocking, background" };
    }
    parsed.mode = raw.mode;
  }

  return { ok: true, value: parsed };
}

export function parseTaskIdArgs(raw: unknown): { ok: true; value: TaskStatusArgs } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "arguments must be an object" };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TASK_ID_ARG_KEYS.has(key)) {
      return { ok: false, error: `unexpected argument: ${key}` };
    }
  }
  const taskId = parseTaskId(raw.task_id);
  if (taskId === null) {
    return { ok: false, error: "task_id must be a non-empty string" };
  }
  return { ok: true, value: { task_id: taskId } };
}

export function delegateResultOutcome(result: DelegateTaskResult): McpToolCallOutcome {
  if (result.status === "error") return "error";
  if (result.status === "cancelled") return "cancelled";
  if (result.status === "escalated") return "escalated";
  if (result.last_error !== undefined && result.last_error !== null) return "completed-with-error";
  return "ok";
}
