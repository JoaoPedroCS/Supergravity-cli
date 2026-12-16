import type { ToolCallDiff, ToolCallKind, ToolCallRecord, ToolCallStatus } from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines } from "../util/diff.js";
import { isRecord, nonEmptyString } from "../util/guards.js";
import { cleanTranscriptText, revealHiddenFormat, stripTerminalControls } from "../util/terminal-text.js";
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

export function toolCallOutcome(tc: Pick<ToolCallRecord, "status" | "interrupted" | "exitCode">): ToolCallOutcome {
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

const COMMAND_INPUT_KEYS = ["CommandLine", "command", "cmd"] as const;

function parseCommand(u: Record<string, unknown>): string | undefined {
  for (const src of toolInputRecords(undefined, u)) {
    for (const key of COMMAND_INPUT_KEYS) {
      const cmd = nonEmptyString(src[key]);
      if (cmd) return cmd;
    }
  }
  return undefined;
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
const RESULT_TEXT_HALF = MAX_RESULT_TEXT_CHARS / 2;
const STRIP_MARGIN = 64;
const MAX_STRIP_WINDOW = MAX_RESULT_TEXT_CHARS * 64;

interface ResultText {
  text: string;
  cut?: number;
}

function parseResultText(content: unknown): ResultText | undefined {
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
  return boundResultText(texts.join("\n"));
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function stripHead(raw: string, cap: number): { text: string; whole: boolean } {
  let end = cap * 2;
  for (;;) {
    const stripped = stripTerminalControls(raw.slice(0, end), { keepLayout: true });
    if (end >= raw.length) return { text: stripped, whole: true };
    if (end >= MAX_STRIP_WINDOW || stripped.length >= cap + STRIP_MARGIN) {
      return { text: stripped, whole: false };
    }
    end = Math.min(end * 2, MAX_STRIP_WINDOW);
  }
}

/** If the window starts inside an OSC, its terminator precedes any opening OSC.
 * Drop that fragment before measuring the tail, even on a very long single line. */
function stripTail(raw: string, cap: number): string {
  let length = cap * 2;
  for (;;) {
    const start = Math.max(0, raw.length - length);
    let window = raw.slice(start);
    if (start > 0) {
      const boundary = /\u001b\]|\u009d|\u0007|\u001b\\|\u009c/.exec(window);
      if (boundary && boundary[0] !== "\u001b]" && boundary[0] !== "\u009d") {
        window = window.slice(boundary.index + boundary[0].length);
      }
    }
    const stripped = stripTerminalControls(window, { keepLayout: true });
    if (start === 0 || length >= MAX_STRIP_WINDOW || stripped.length >= cap + STRIP_MARGIN) {
      return stripped.length > cap ? stripped.slice(-cap) : stripped;
    }
    length = Math.min(length * 2, MAX_STRIP_WINDOW);
  }
}

function boundResultText(raw: string): ResultText {
  const head = stripHead(raw, MAX_RESULT_TEXT_CHARS);
  if (head.whole && head.text.length <= MAX_RESULT_TEXT_CHARS) return { text: revealHiddenFormat(head.text, "all") };
  let first = head.text.slice(0, RESULT_TEXT_HALF);
  if (first.length > 0 && isHighSurrogate(first.charCodeAt(first.length - 1))) first = first.slice(0, -1);
  let last = head.whole ? head.text.slice(-RESULT_TEXT_HALF) : stripTail(raw, RESULT_TEXT_HALF);
  if (last.length > 0 && isLowSurrogate(last.charCodeAt(0))) last = last.slice(1);
  first = revealHiddenFormat(first, "all");
  return { text: first + revealHiddenFormat(last, "all"), cut: first.length };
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
      const rawPath = nonEmptyString(item.path);
      if (!rawPath) continue;
      const p = cleanTranscriptText(rawPath);
      if (!paths.includes(p)) paths.push(p);
      if (typeof item.newText === "string") {
        const oldText = typeof item.oldText === "string" ? item.oldText : null;
        const newText = item.newText;
        if ((oldText?.length ?? 0) + newText.length > MAX_RAW_DIFF_CHARS) {
          const ops = diffLines(oldText, newText);
          const stats = computeDiffStats(ops);
          const collapsed = collapseDiffOps(ops, 3);
          const omittedOps = Math.max(0, collapsed.length - MAX_PRECOMPUTED_DIFF_OPS);
          diffs.push({
            path: p,
            oldText: null,
            newText: "",
            precomputed: {
              added: stats.added,
              removed: stats.removed,
              ops: omittedOps > 0 ? collapsed.slice(0, MAX_PRECOMPUTED_DIFF_OPS) : collapsed,
              ...(omittedOps > 0 ? { omittedOps } : {}),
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

const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["invoke_subagent", "run_workflow", "swarm"]);

export function extractSubagent(
  toolCall: Pick<ToolCallRecord, "name" | "title" | "rawInput">,
  raw: Record<string, unknown>,
): { role: string } | null {
  if (!SUBAGENT_TOOL_NAMES.has(toolCall.name)) return null;
  const args = toolInputRecords(toolCall, raw)[0] ?? {};
  if (toolCall.name === "swarm" && typeof args.action === "string" && args.action !== "add") {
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

export function parseToolCall(update: Record<string, unknown>, existing?: ToolCallRecord): ToolCallRecord {
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : (existing?.toolCallId ?? "");
  const name = typeof update.name === "string" ? update.name : (existing?.name ?? "");
  const rawTitle = typeof update.title === "string" ? cleanTranscriptText(update.title, { scope: "prose" }) : undefined;
  const title =
    rawTitle ??
    existing?.title ??
    (typeof update.name === "string" ? cleanTranscriptText(update.name, { scope: "all" }) : "");
  const hasInputPayload = update.args !== undefined || update.rawInput !== undefined;
  const isAskQuestion = name === "ask_question" || (name === "" && title === "ask_question");
  const questions = (isAskQuestion && hasInputPayload ? extractQuestions(update) : undefined) ?? existing?.questions;
  const kind =
    typeof update.kind === "string" && TOOL_KINDS.has(update.kind) ? (update.kind as ToolCallKind) : existing?.kind;
  const rawSummary = parseSummary(update);
  const summary =
    (rawSummary !== undefined ? cleanTranscriptText(rawSummary, { scope: "prose" }) : undefined) ?? existing?.summary;
  const rawCommand = parseCommand(update);
  const command =
    (rawCommand !== undefined ? cleanTranscriptText(rawCommand, { scope: "all" }) : undefined) ?? existing?.command;
  const locations = parseLocations(update.locations) ?? existing?.locations ?? [];
  const exitCode = parseExitCode(update.rawOutput) ?? existing?.exitCode;
  const parsedDiffs = parseToolDiffs(update.content);
  const diffPaths = parsedDiffs.diffPaths ?? existing?.diffPaths;
  const diffs = parsedDiffs.diffs ?? existing?.diffs;
  const parsedResult = parseResultText(update.content);
  const resultText = parsedResult?.text ?? existing?.resultText;
  const resultTextCut = parsedResult ? parsedResult.cut : existing?.resultTextCut;
  const rawInput = update.rawInput !== undefined ? update.rawInput : existing?.rawInput;
  const rawOutput = update.rawOutput !== undefined ? update.rawOutput : existing?.rawOutput;
  const hasValidSteps =
    name === "update_steps"
      ? existing?.name === "update_steps" && !hasInputPayload
        ? existing.hasValidSteps
        : toolInputRecords({ rawInput }, update).some((src) => Array.isArray(src.steps))
      : undefined;
  const rawSubagent = extractSubagent({ name, title, rawInput }, update);
  const subagent =
    (rawSubagent ? { role: cleanTranscriptText(rawSubagent.role, { scope: "prose" }) } : undefined) ??
    existing?.subagent;

  return {
    toolCallId,
    name,
    title,
    status:
      typeof update.status === "string" && TOOL_STATUSES.has(update.status)
        ? (update.status as ToolCallStatus)
        : (existing?.status ?? "in_progress"),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(command !== undefined ? { command } : {}),
    locations,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(diffPaths !== undefined ? { diffPaths } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(resultText !== undefined ? { resultText } : {}),
    ...(resultTextCut !== undefined ? { resultTextCut } : {}),
    ...(hasValidSteps !== undefined ? { hasValidSteps } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(existing?.interrupted ? { interrupted: true } : {}),
  };
}
