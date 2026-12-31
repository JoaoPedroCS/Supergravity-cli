import type { TaskStep, ToolCallDiff, ToolCallKind, ToolCallRecord, ToolCallStatus } from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines } from "../util/diff.js";
import { isRecord, nonEmptyString } from "../util/guards.js";
import { cleanTranscriptText, revealHiddenFormat, stripTerminalControls } from "../util/terminal-text.js";
import { extractQuestions } from "./ask-question.js";
import { parseStepList, sanitizeSteps } from "./task-steps.js";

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

export const MAX_TOOL_DISPLAY_CHARS = 65_536;
export const MAX_RAW_PAYLOAD_CHARS = 65_536;
export const OUTPUT_PREAMBLE_RE = /^\s*Command exited with code -?\d+\.(?:\s*Command output:)?(?:[ \t]*\r?\n|[ \t]?)/;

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
const STRIP_MARGIN = 64;
const PREAMBLE_MARGIN = 256;
const MIN_STRIP_WINDOW = MAX_RESULT_TEXT_CHARS * 64;

export interface BoundedText {
  text: string;
  cut?: number;
}

function detachString(value: string): string {
  if (value.length === 0) return "";
  return Buffer.from(value, "utf16le").toString("utf16le");
}

function exceedsRawPayloadLimit(value: unknown, limit = MAX_RAW_PAYLOAD_CHARS): boolean {
  const seen = new WeakSet<object>();
  let used = 0;

  function measure(current: unknown, depth: number): boolean {
    if (depth > 32) return true;
    if (typeof current === "string") {
      used += current.length + 2;
      return used > limit;
    }
    if (current === null || current === undefined) {
      used += 4;
      return used > limit;
    }
    if (typeof current === "number" || typeof current === "boolean") {
      used += 8;
      return used > limit;
    }
    if (typeof current !== "object") {
      used += 16;
      return used > limit;
    }
    if (seen.has(current)) return true;
    seen.add(current);
    try {
      if (Array.isArray(current)) {
        used += 2;
        if (used > limit) return true;
        for (const item of current) {
          if (measure(item, depth + 1)) return true;
        }
        return false;
      }
      used += 2;
      if (used > limit) return true;
      for (const [key, val] of Object.entries(current)) {
        used += key.length + 3;
        if (used > limit || measure(val, depth + 1)) return true;
      }
      return false;
    } finally {
      seen.delete(current);
    }
  }

  return measure(value, 0);
}

function parseResultText(content: unknown): BoundedText | undefined {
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
  return boundText(texts.join("\n"), MAX_RESULT_TEXT_CHARS);
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function stripHead(
  raw: string,
  cap: number,
  maxStripWindow: number,
  normalizeCr: boolean,
): { text: string; whole: boolean } {
  let end = cap * 2;
  for (;;) {
    let slice = raw.slice(0, end);
    if (normalizeCr) slice = slice.replace(/\r\n?/g, "\n");
    const stripped = stripTerminalControls(slice, { keepLayout: true });
    if (end >= raw.length) return { text: stripped, whole: true };
    if (end >= maxStripWindow || stripped.length >= cap + STRIP_MARGIN) {
      return { text: stripped, whole: false };
    }
    end = Math.min(end * 2, maxStripWindow);
  }
}

/** If the window starts inside an OSC, its terminator precedes any opening OSC.
 * Drop that fragment before measuring the tail, even on a very long single line. */
function stripTail(raw: string, cap: number, maxStripWindow: number, normalizeCr: boolean): string {
  let length = cap * 2;
  for (;;) {
    const start = Math.max(0, raw.length - length);
    let window = raw.slice(start);
    if (start > 0 && window.length > 0 && isLowSurrogate(window.charCodeAt(0))) {
      window = window.slice(1);
    }
    if (start > 0) {
      const boundary = /\u001b\]|\u009d|\u0007|\u001b\\|\u009c/.exec(window);
      if (boundary && boundary[0] !== "\u001b]" && boundary[0] !== "\u009d") {
        window = window.slice(boundary.index + boundary[0].length);
      }
    }
    if (normalizeCr) window = window.replace(/\r\n?/g, "\n");
    const stripped = stripTerminalControls(window, { keepLayout: true });
    if (start === 0 || length >= maxStripWindow || stripped.length >= cap + STRIP_MARGIN) {
      if (stripped.length <= cap) return stripped;
      let tailStart = stripped.length - cap;
      if (isLowSurrogate(stripped.charCodeAt(tailStart))) {
        tailStart += 1;
      }
      return stripped.slice(tailStart);
    }
    length = Math.min(length * 2, maxStripWindow);
  }
}

function revealHeadWithin(text: string, limit: number): string {
  if (limit <= 0 || text.length === 0) return "";
  let sliceEnd = Math.min(text.length, limit);
  if (sliceEnd < text.length && sliceEnd > 0 && isHighSurrogate(text.charCodeAt(sliceEnd - 1))) {
    sliceEnd -= 1;
  }
  const candidate = text.slice(0, sliceEnd);
  const revealed = revealHiddenFormat(candidate, "all");
  if (revealed.length <= limit) return revealed;

  let out = "";
  for (let i = 0; i < candidate.length; ) {
    const code = candidate.charCodeAt(i);
    const step =
      isHighSurrogate(code) && i + 1 < candidate.length && isLowSurrogate(candidate.charCodeAt(i + 1)) ? 2 : 1;
    const piece = revealHiddenFormat(candidate.slice(i, i + step), "all");
    if (out.length + piece.length > limit) break;
    out += piece;
    i += step;
  }
  return out;
}

function revealTailWithin(text: string, limit: number): string {
  if (limit <= 0 || text.length === 0) return "";
  let sliceStart = Math.max(0, text.length - limit);
  if (sliceStart < text.length && isLowSurrogate(text.charCodeAt(sliceStart))) {
    sliceStart += 1;
  }
  const candidate = text.slice(sliceStart);
  const revealed = revealHiddenFormat(candidate, "all");
  if (revealed.length <= limit) return revealed;

  const parts: string[] = [];
  let used = 0;
  for (let i = candidate.length; i > 0; ) {
    const code = candidate.charCodeAt(i - 1);
    const step = isLowSurrogate(code) && i >= 2 && isHighSurrogate(candidate.charCodeAt(i - 2)) ? 2 : 1;
    const piece = revealHiddenFormat(candidate.slice(i - step, i), "all");
    if (used + piece.length > limit) break;
    parts.push(piece);
    used += piece.length;
    i -= step;
  }
  return parts.reverse().join("");
}

function boundText(
  raw: string,
  cap: number,
  options: { stripPreamble?: boolean; dropBlank?: boolean; normalizeCr?: boolean } = {},
): BoundedText | undefined {
  const half = cap >>> 1;
  const maxStripWindow = Math.max(cap * 8, MIN_STRIP_WINDOW);
  const headCap = options.stripPreamble ? cap + PREAMBLE_MARGIN : cap;
  const normalizeCr = Boolean(options.normalizeCr);
  const head = stripHead(raw, headCap, maxStripWindow, normalizeCr);
  const headText = options.stripPreamble ? head.text.replace(OUTPUT_PREAMBLE_RE, "") : head.text;
  if (options.dropBlank && headText.trim().length === 0) {
    if (head.whole || raw.trim().length === 0) return undefined;
    const fullStripped = stripTerminalControls(normalizeCr ? raw.replace(/\r\n?/g, "\n") : raw, { keepLayout: true });
    const fullText = options.stripPreamble ? fullStripped.replace(OUTPUT_PREAMBLE_RE, "") : fullStripped;
    if (fullText.trim().length === 0) return undefined;
  }
  if (head.whole && headText.length <= cap) {
    const revealed = revealHiddenFormat(headText, "all");
    if (revealed.length <= cap) {
      return { text: raw.length > cap || revealed !== raw ? detachString(revealed) : revealed };
    }
  }
  const first = revealHeadWithin(headText, half);
  const tailSource = head.whole ? headText : stripTail(raw, half, maxStripWindow, normalizeCr);
  const last = revealTailWithin(tailSource, half);
  return { text: detachString(first + last), cut: first.length };
}

export function boundToolOutputText(raw: string): BoundedText | undefined {
  return boundText(raw, MAX_TOOL_DISPLAY_CHARS, { stripPreamble: true, dropBlank: true });
}

export function boundToolCommandText(raw: string): BoundedText {
  return boundText(raw, MAX_TOOL_DISPLAY_CHARS, { normalizeCr: true })!;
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
const MAX_SUBAGENT_HINT_CHARS = 4096;

function extractSubagentHints(update: Record<string, unknown>): { role?: string; action?: string } | undefined {
  const args = toolInputRecords(undefined, update)[0];
  if (!args) return undefined;
  const rawRole =
    nonEmptyString(args.Role) ??
    nonEmptyString(args.TypeName) ??
    nonEmptyString(args.name) ??
    nonEmptyString(args.toolSummary);
  const rawAction = typeof args.action === "string" ? args.action : undefined;
  const role =
    rawRole !== undefined
      ? detachString(cleanTranscriptText(rawRole.slice(0, MAX_SUBAGENT_HINT_CHARS), { scope: "prose" }))
      : undefined;
  const action = rawAction !== undefined ? detachString(rawAction.slice(0, 64)) : undefined;
  if (role === undefined && action === undefined) return undefined;
  return {
    ...(role !== undefined ? { role } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

export function extractSubagent(
  toolCall: Pick<ToolCallRecord, "name" | "title" | "rawInput" | "subagent" | "subagentHints">,
  raw: Record<string, unknown>,
): { role: string } | null {
  if (!SUBAGENT_TOOL_NAMES.has(toolCall.name)) return null;
  const records = toolInputRecords(toolCall, raw);
  if (records.length === 0) {
    if (toolCall.subagent !== undefined) {
      return toolCall.subagent;
    }
    if (toolCall.subagentHints !== undefined) {
      if (
        toolCall.name === "swarm" &&
        typeof toolCall.subagentHints.action === "string" &&
        toolCall.subagentHints.action !== "add"
      ) {
        return null;
      }
      const role = nonEmptyString(toolCall.subagentHints.role) ?? nonEmptyString(toolCall.title) ?? toolCall.name;
      return { role };
    }
  }
  const args = records[0] ?? {};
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

function extractStepsFromUpdate(update: Record<string, unknown>): TaskStep[] | undefined {
  for (const src of toolInputRecords(undefined, update)) {
    if (Array.isArray(src.steps)) {
      return sanitizeSteps(parseStepList(src.steps, "title"), MAX_TOOL_DISPLAY_CHARS) ?? undefined;
    }
  }
  return undefined;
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
  const questions =
    isAskQuestion || name === ""
      ? ((hasInputPayload ? extractQuestions(update) : undefined) ?? existing?.questions)
      : undefined;
  const kind =
    typeof update.kind === "string" && TOOL_KINDS.has(update.kind) ? (update.kind as ToolCallKind) : existing?.kind;
  const rawSummary = parseSummary(update);
  const summary =
    (rawSummary !== undefined ? cleanTranscriptText(rawSummary, { scope: "prose" }) : undefined) ?? existing?.summary;
  const rawCommand = parseCommand(update);
  const parsedCommand = rawCommand !== undefined ? boundToolCommandText(rawCommand) : undefined;
  const command = parsedCommand !== undefined ? parsedCommand.text : existing?.command;
  const commandCut = parsedCommand !== undefined ? parsedCommand.cut : existing?.commandCut;
  const locations = parseLocations(update.locations) ?? existing?.locations ?? [];
  const exitCode = parseExitCode(update.rawOutput) ?? existing?.exitCode;
  const parsedDiffs = parseToolDiffs(update.content);
  const diffPaths = parsedDiffs.diffPaths ?? existing?.diffPaths;
  const diffs = parsedDiffs.diffs ?? existing?.diffs;
  const parsedResult = parseResultText(update.content);
  const resultText = parsedResult?.text ?? existing?.resultText;
  const resultTextCut = parsedResult ? parsedResult.cut : existing?.resultTextCut;

  const hasRawOutputText = isRecord(update.rawOutput) && typeof update.rawOutput.output === "string";
  const parsedOutput = hasRawOutputText
    ? boundToolOutputText((update.rawOutput as { output: string }).output)
    : undefined;
  const outputText = hasRawOutputText ? parsedOutput?.text : existing?.outputText;
  const outputTextCut = hasRawOutputText ? parsedOutput?.cut : existing?.outputTextCut;

  let steps: TaskStep[] | undefined;
  let hasValidSteps: boolean | undefined;
  if (name === "update_steps" || name === "") {
    if (hasInputPayload) {
      steps = extractStepsFromUpdate(update);
      hasValidSteps = name === "update_steps" ? steps !== undefined : undefined;
    } else {
      steps = existing?.steps;
      if (name === "update_steps") {
        hasValidSteps =
          steps !== undefined
            ? true
            : existing?.name === "update_steps"
              ? existing.hasValidSteps
              : toolInputRecords(existing).some((src) => Array.isArray(src.steps));
      }
    }
  }

  const subagentHintsInput = hasInputPayload ? extractSubagentHints(update) : existing?.subagentHints;
  const rawSubagent =
    !hasInputPayload && existing !== undefined && existing.name === name
      ? existing.subagent
      : extractSubagent(
          {
            name,
            title,
            rawInput: update.rawInput !== undefined ? update.rawInput : existing?.rawInput,
            ...(hasInputPayload ? {} : existing?.subagentHints ? { subagentHints: existing.subagentHints } : {}),
          },
          update,
        );
  const subagent =
    rawSubagent !== null && rawSubagent !== undefined
      ? { role: cleanTranscriptText(rawSubagent.role, { scope: "prose" }) }
      : undefined;

  let rawInput: unknown;
  let rawInputOmitted: true | undefined;
  if (update.rawInput !== undefined) {
    if (exceedsRawPayloadLimit(update.rawInput)) {
      rawInput = undefined;
      rawInputOmitted = true;
    } else {
      rawInput = update.rawInput;
      rawInputOmitted = undefined;
    }
  } else {
    rawInput = existing?.rawInput;
    rawInputOmitted = existing?.rawInputOmitted;
  }
  const subagentHints = rawInput === undefined ? subagentHintsInput : undefined;

  const rawOutput =
    update.rawOutput !== undefined
      ? hasRawOutputText || exceedsRawPayloadLimit(update.rawOutput)
        ? undefined
        : update.rawOutput
      : existing?.rawOutput;

  return {
    toolCallId,
    name,
    title,
    status:
      typeof update.status === "string" && TOOL_STATUSES.has(update.status)
        ? (update.status as ToolCallStatus)
        : (existing?.status ?? "in_progress"),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawInputOmitted ? { rawInputOmitted: true } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(commandCut !== undefined ? { commandCut } : {}),
    locations,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(diffPaths !== undefined ? { diffPaths } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(outputText !== undefined ? { outputText } : {}),
    ...(outputTextCut !== undefined ? { outputTextCut } : {}),
    ...(resultText !== undefined ? { resultText } : {}),
    ...(resultTextCut !== undefined ? { resultTextCut } : {}),
    ...(hasValidSteps !== undefined ? { hasValidSteps } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(subagentHints !== undefined ? { subagentHints } : {}),
    ...(existing?.local ? { local: true } : {}),
    ...(existing?.interrupted ? { interrupted: true } : {}),
  };
}
