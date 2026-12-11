import type {
  ToolCallDiff,
  ToolCallKind,
  ToolCallRecord,
  ToolCallStatus,
} from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines } from "../util/diff.js";
import { isRecord, nonEmptyString } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";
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

export function isUnfinishedToolCall(tc: ToolCallRecord): boolean {
  return tc.status === "in_progress" || tc.status === "pending";
}

export type ToolCallOutcome = "running" | "pending" | "succeeded" | "failed" | "interrupted";

/**
 * What a call amounts to for display: a completed command with a non-zero exit failed, and a
 * late completing update overrides `interrupted`.
 */
export function toolCallOutcome(
  tc: Pick<ToolCallRecord, "status" | "interrupted" | "exitCode">,
): ToolCallOutcome {
  switch (tc.status) {
    case "in_progress":
      return tc.interrupted ? "interrupted" : "running";
    case "pending":
      return tc.interrupted ? "interrupted" : "pending";
    case "failed":
      return "failed";
    case "completed":
      return tc.exitCode !== undefined && tc.exitCode !== 0 ? "failed" : "succeeded";
    case "answered":
      return "succeeded";
  }
}

/** Return candidate input objects (`update.args`, `update.rawInput`, `record.rawInput`) in priority order. */
export function toolInputRecords(
  record: Pick<ToolCallRecord, "rawInput"> | undefined,
  update?: Record<string, unknown>,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (update) {
    if (isRecord(update.args)) out.push(update.args);
    if (isRecord(update.rawInput)) out.push(update.rawInput);
  }
  if (record && isRecord(record.rawInput) && record.rawInput !== update?.rawInput) {
    out.push(record.rawInput);
  }
  return out;
}

function parseSummary(u: Record<string, unknown>): string | undefined {
  for (const src of toolInputRecords(undefined, u)) {
    const s = nonEmptyString(src.toolSummary);
    if (s) return s;
  }
  return undefined;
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

const MAX_RAW_DIFF_CHARS = 64_000;
const MAX_PRECOMPUTED_DIFF_OPS = 250;

const MAX_RESULT_TEXT_CHARS = 4096;

function parseResultText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap((item) =>
    isRecord(item) &&
    item.type === "content" &&
    isRecord(item.content) &&
    item.content.type === "text" &&
    typeof item.content.text === "string"
      ? [item.content.text]
      : [],
  );
  if (texts.length === 0) return undefined;
  return stripCapped(texts.join("\n"));
}

/**
 * Strip escapes from the start of `raw` until the cap is filled. Escapes can be
 * most of a coloured output, so the window doubles until the stripped text runs
 * past the cap (with room for a sequence cut at the window's edge), covers it all,
 * or reaches 64 times the cap.
 */
function stripCapped(raw: string): string {
  const margin = 64;
  // Bound the work on output that is almost all escapes (spinners, progress bars).
  const maxEnd = MAX_RESULT_TEXT_CHARS * 64;
  let end = MAX_RESULT_TEXT_CHARS * 2;
  for (;;) {
    const stripped = stripTerminalControls(raw.slice(0, end), { keepLayout: true });
    if (end >= maxEnd || end >= raw.length || stripped.length >= MAX_RESULT_TEXT_CHARS + margin) {
      return stripped.slice(0, MAX_RESULT_TEXT_CHARS);
    }
    end = Math.min(end * 2, maxEnd);
  }
}

function parseToolDiffs(content: unknown): {
  diffPaths?: string[];
  diffs?: ToolCallDiff[];
} {
  if (!Array.isArray(content)) return {};
  const paths: string[] = [];
  const diffs: ToolCallDiff[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === "diff") {
      const p = nonEmptyString(item.path);
      if (!p) continue;
      if (!paths.includes(p)) paths.push(p);
      if (typeof item.newText === "string") {
        const oldText = typeof item.oldText === "string" ? item.oldText : null;
        const newText = item.newText;
        if ((oldText?.length ?? 0) + newText.length > MAX_RAW_DIFF_CHARS) {
          const ops = diffLines(oldText, newText);
          const stats = computeDiffStats(ops);
          const collapsed = collapseDiffOps(ops, 3);
          const boundedOps =
            collapsed.length > MAX_PRECOMPUTED_DIFF_OPS
              ? [
                  ...collapsed.slice(0, MAX_PRECOMPUTED_DIFF_OPS),
                  {
                    op: "…" as const,
                    line: `… +${collapsed.length - MAX_PRECOMPUTED_DIFF_OPS} more diff lines`,
                  },
                ]
              : collapsed;
          diffs.push({
            path: p,
            oldText: null,
            newText: "",
            precomputed: {
              added: stats.added,
              removed: stats.removed,
              ops: boundedOps,
            },
          });
        } else {
          diffs.push({ path: p, oldText, newText });
        }
      }
    }
  }
  return {
    ...(paths.length > 0 ? { diffPaths: paths } : {}),
    ...(diffs.length > 0 ? { diffs } : {}),
  };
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
  toolCall: Pick<ToolCallRecord, "name" | "title" | "rawInput">,
  raw: Record<string, unknown>,
): { role: string } | null {
  if (!SUBAGENT_TOOL_NAMES.has(toolCall.name)) return null;
  const args = toolInputRecords(toolCall, raw)[0] ?? {};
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
  const name = typeof update.name === "string" ? update.name : existing?.name ?? "";
  const title =
    typeof update.title === "string"
      ? update.title
      : existing?.title ?? (typeof update.name === "string" ? update.name : "");
  const hasInputPayload = update.args !== undefined || update.rawInput !== undefined;
  const isAskQuestion = name === "ask_question" || (name === "" && title === "ask_question");
  const questions =
    (isAskQuestion && hasInputPayload ? extractQuestions(update) : undefined) ??
    existing?.questions;
  const kind =
    typeof update.kind === "string" && TOOL_KINDS.has(update.kind)
      ? (update.kind as ToolCallKind)
      : existing?.kind;
  const summary = parseSummary(update) ?? existing?.summary;
  const locations = parseLocations(update.locations) ?? existing?.locations ?? [];
  const exitCode = parseExitCode(update.rawOutput) ?? existing?.exitCode;
  const parsedDiffs = parseToolDiffs(update.content);
  const diffPaths = parsedDiffs.diffPaths ?? existing?.diffPaths;
  const diffs = parsedDiffs.diffs ?? existing?.diffs;
  const resultText = parseResultText(update.content) ?? existing?.resultText;
  const rawInput = update.rawInput !== undefined ? update.rawInput : existing?.rawInput;
  const rawOutput = update.rawOutput !== undefined ? update.rawOutput : existing?.rawOutput;
  const hasValidSteps =
    name === "update_steps"
      ? existing?.name === "update_steps" && !hasInputPayload
        ? existing.hasValidSteps
        : toolInputRecords({ rawInput }, update).some((src) => Array.isArray(src.steps))
      : undefined;
  const subagent =
    extractSubagent({ name, title, rawInput }, update) ?? existing?.subagent;

  return {
    toolCallId,
    name,
    title,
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
    ...(diffs !== undefined ? { diffs } : {}),
    ...(resultText !== undefined ? { resultText } : {}),
    ...(hasValidSteps !== undefined ? { hasValidSteps } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(existing?.interrupted ? { interrupted: true } : {}),
  };
}
