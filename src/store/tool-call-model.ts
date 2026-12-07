import type {
  ToolCallKind,
  ToolCallRecord,
  ToolCallStatus,
} from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { extractQuestions } from "./ask-question.js";

const TOOL_KINDS: ReadonlySet<string> = new Set<ToolCallKind>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "other",
]);

const TOOL_STATUSES: ReadonlySet<string> = new Set<ToolCallStatus>([
  "in_progress",
  "pending",
  "completed",
  "failed",
  "answered",
]);

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseSummary(u: Record<string, unknown>): string | undefined {
  if (isRecord(u.args)) {
    const s = nonEmptyString(u.args.toolSummary);
    if (s) return s;
  }
  return isRecord(u.rawInput) ? nonEmptyString(u.rawInput.toolSummary) : undefined;
}

function parseLocations(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (isRecord(item)) {
      const p = nonEmptyString(item.path);
      if (p) out.push(p);
    }
  }
  return out;
}

function parseExitCode(rawOutput: unknown): number | undefined {
  if (!isRecord(rawOutput)) return undefined;
  const code = rawOutput.exit_code;
  return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}

function parseDiffPaths(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const paths: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === "diff") {
      const p = nonEmptyString(item.path);
      if (p && !paths.includes(p)) paths.push(p);
    }
  }
  return paths.length > 0 ? paths : undefined;
}

/** Tool names agy uses to start subagents (`invoke_subagent` observed on 1.5.25). */
const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "run_workflow",
  "swarm",
]);

/**
 * Subagent info for a subagent-starting tool call, else null. The role is the
 * first non-empty of args.Role, args.TypeName, args.toolSummary and the title.
 */
export function extractSubagent(
  toolCall: ToolCallRecord,
  raw: Record<string, unknown>,
): { role: string } | null {
  if (!SUBAGENT_TOOL_NAMES.has(toolCall.name)) return null;
  const args = isRecord(raw.args)
    ? raw.args
    : isRecord(toolCall.rawInput)
      ? toolCall.rawInput
      : {};
  if (
    toolCall.name === "swarm" &&
    typeof args.action === "string" &&
    args.action !== "add"
  ) {
    return null;
  }
  const role =
    nonEmptyString(args.Role) ??
    nonEmptyString(args.TypeName) ??
    nonEmptyString(args.name) ??
    nonEmptyString(args.toolSummary) ??
    nonEmptyString(toolCall.title) ??
    toolCall.name;
  return { role };
}

/**
 * Pure parse of an ACP `tool_call` / `tool_call_update` payload, merged over any
 * existing record. Malformed fields are ignored; it never throws.
 */
export function parseToolCall(
  update: Record<string, unknown>,
  existing?: ToolCallRecord,
): ToolCallRecord {
  const toolCallId =
    typeof update.toolCallId === "string" ? update.toolCallId : existing?.toolCallId ?? "";
  const questions = extractQuestions(update) ?? existing?.questions;
  const kind =
    typeof update.kind === "string" && TOOL_KINDS.has(update.kind)
      ? (update.kind as ToolCallKind)
      : existing?.kind;
  const summary = parseSummary(update) ?? existing?.summary;
  const locations = parseLocations(update.locations) ?? existing?.locations ?? [];
  const exitCode = parseExitCode(update.rawOutput) ?? existing?.exitCode;
  const diffPaths = parseDiffPaths(update.content) ?? existing?.diffPaths;
  const rawInput = update.rawInput !== undefined ? update.rawInput : existing?.rawInput;
  const rawOutput = update.rawOutput !== undefined ? update.rawOutput : existing?.rawOutput;

  const record: ToolCallRecord = {
    toolCallId,
    name: typeof update.name === "string" ? update.name : existing?.name ?? "",
    title:
      typeof update.title === "string"
        ? update.title
        : existing?.title ?? (typeof update.name === "string" ? update.name : ""),
    status:
      typeof update.status === "string" && TOOL_STATUSES.has(update.status)
        ? (update.status as ToolCallStatus)
        : existing?.status ?? "in_progress",
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(summary !== undefined ? { summary } : {}),
    locations,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(diffPaths !== undefined ? { diffPaths } : {}),
    ...(existing?.steps !== undefined ? { steps: existing.steps } : {}),
    ...(existing?.subagent !== undefined ? { subagent: existing.subagent } : {}),
  };
  const subagent = extractSubagent(record, update);
  return subagent ? { ...record, subagent } : record;
}
