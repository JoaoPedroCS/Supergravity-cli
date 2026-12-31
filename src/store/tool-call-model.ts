import type { TaskStep, ToolCallDiff, ToolCallKind, ToolCallRecord, ToolCallStatus } from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines } from "../util/diff.js";
import { isRecord, nonEmptyString } from "../util/guards.js";
import { createTerminalControlScanner, revealHiddenFormat, type HiddenFormatScope } from "../util/terminal-text.js";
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
const MAX_TOOL_FIELD_CHARS = 4096;
const MAX_SUBAGENT_ACTION_CHARS = 64;
const PREAMBLE_MARGIN = 256;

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

const FIRST_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FIRST_CTRL_LAYOUT_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function stripHead(
  raw: string,
  targetLen: number,
  options: { keepLayout: boolean; normalizeCr: boolean },
): { text: string; whole: boolean; endPos: number } {
  const { keepLayout, normalizeCr } = options;
  const re = createTerminalControlScanner({ keepLayout, normalizeCr });
  const firstCtrlRe = keepLayout ? FIRST_CTRL_LAYOUT_RE : FIRST_CTRL_RE;
  const parts: string[] = [];
  let cleanLen = 0;
  let pos = 0;
  while (pos < raw.length && cleanLen < targetLen) {
    const remaining = targetLen - cleanLen;
    const probeEnd = Math.min(raw.length, pos + Math.max(remaining, 4096));
    const chunk = raw.slice(pos, probeEnd);
    const firstCtrl = firstCtrlRe.exec(chunk);
    if (!firstCtrl) {
      let take = Math.min(remaining, probeEnd - pos);
      if (
        pos + take < raw.length &&
        take > 0 &&
        isHighSurrogate(raw.charCodeAt(pos + take - 1)) &&
        isLowSurrogate(raw.charCodeAt(pos + take))
      ) {
        take += 1;
      }
      parts.push(raw.slice(pos, pos + take));
      cleanLen += take;
      pos += take;
      continue;
    }
    const ctrlOffset = firstCtrl.index;
    if (ctrlOffset > 0) {
      let take = Math.min(remaining, ctrlOffset);
      if (
        take < ctrlOffset &&
        take > 0 &&
        isHighSurrogate(raw.charCodeAt(pos + take - 1)) &&
        isLowSurrogate(raw.charCodeAt(pos + take))
      ) {
        take += 1;
      }
      parts.push(raw.slice(pos, pos + take));
      cleanLen += take;
      pos += take;
      if (cleanLen >= targetLen) break;
    }
    re.lastIndex = pos;
    const m = re.exec(raw);
    if (!m || m.index !== pos) {
      pos += 1;
      continue;
    }
    if (normalizeCr && m[0].charCodeAt(0) === 0x0d) {
      parts.push("\n");
      cleanLen += 1;
    }
    pos = m.index + m[0].length;
  }
  return { text: parts.join(""), whole: pos >= raw.length, endPos: pos };
}

function stripLineTail(raw: string, lineStart: number, lineEnd: number, need: number, normalizeCr: boolean): string {
  const re = createTerminalControlScanner({ keepLayout: true, normalizeCr });
  re.lastIndex = lineStart;
  let prev = "";
  let curr = "";
  let pos = lineStart;
  const pushClean = (start: number, end: number) => {
    if (end <= start) return;
    const len = end - start;
    if (len >= need) {
      prev = "";
      curr = raw.slice(end - need, end);
      return;
    }
    curr += raw.slice(start, end);
    if (curr.length >= need) {
      prev = curr.slice(curr.length - need);
      curr = "";
    }
  };
  for (;;) {
    const m = re.exec(raw);
    if (!m || m.index >= lineEnd) {
      pushClean(pos, lineEnd);
      break;
    }
    pushClean(pos, m.index);
    pos = m.index + m[0].length;
    if (pos >= lineEnd) break;
  }
  const combined = prev + curr;
  return combined.length > need ? combined.slice(combined.length - need) : combined;
}

function stripTail(raw: string, cap: number, normalizeCr: boolean): string {
  const lineParts: string[] = [];
  let total = 0;
  let lineEnd = raw.length;
  while (lineEnd > 0 && total < cap) {
    let breakIdx = raw.lastIndexOf("\n", lineEnd - 1);
    let breakLen = 1;
    if (normalizeCr) {
      const crIdx = raw.lastIndexOf("\r", lineEnd - 1);
      if (crIdx > breakIdx) {
        breakIdx = crIdx;
      } else if (breakIdx > 0 && raw.charCodeAt(breakIdx - 1) === 0x0d) {
        breakIdx -= 1;
        breakLen = 2;
      }
    }
    const lineStart = breakIdx >= 0 ? breakIdx + breakLen : 0;
    const need = cap - total;
    const cleanLine = stripLineTail(raw, lineStart, lineEnd, need, normalizeCr);
    lineParts.push(cleanLine);
    total += cleanLine.length;
    if (breakIdx < 0) break;
    if (total < cap) {
      lineParts.push("\n");
      total += 1;
    }
    lineEnd = breakIdx;
  }
  const combined = lineParts.reverse().join("");
  if (combined.length <= cap) return combined;
  let tailStart = combined.length - cap;
  if (isLowSurrogate(combined.charCodeAt(tailStart))) {
    tailStart += 1;
  }
  return combined.slice(tailStart);
}

function hasNonWhitespaceAfter(raw: string, startPos: number, normalizeCr: boolean): boolean {
  const re = createTerminalControlScanner({ keepLayout: true, normalizeCr });
  let pos = startPos;
  while (pos < raw.length) {
    re.lastIndex = pos;
    const m = re.exec(raw);
    const cleanEnd = m ? m.index : raw.length;
    for (let i = pos; i < cleanEnd; i += 1) {
      const ch = raw[i]!;
      if (ch !== " " && ch !== "\t" && ch !== "\n" && ch.trim().length > 0) {
        return true;
      }
    }
    if (!m) return false;
    pos = m.index + m[0].length;
  }
  return false;
}

function revealHeadWithin(text: string, limit: number, scope: HiddenFormatScope = "all"): string {
  if (limit <= 0 || text.length === 0) return "";
  let sliceEnd = Math.min(text.length, limit);
  if (sliceEnd < text.length && sliceEnd > 0 && isHighSurrogate(text.charCodeAt(sliceEnd - 1))) {
    sliceEnd -= 1;
  }
  const candidate = text.slice(0, sliceEnd);
  const revealed = revealHiddenFormat(candidate, scope);
  if (revealed.length <= limit) return revealed;

  let out = "";
  for (let i = 0; i < candidate.length; ) {
    const code = candidate.charCodeAt(i);
    const step =
      isHighSurrogate(code) && i + 1 < candidate.length && isLowSurrogate(candidate.charCodeAt(i + 1)) ? 2 : 1;
    const piece = revealHiddenFormat(candidate.slice(i, i + step), scope);
    if (out.length + piece.length > limit) break;
    out += piece;
    i += step;
  }
  return out;
}

function sliceHeadSurrogateSafe(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return detachString(text.slice(0, end));
}

function boundDisplayField(raw: string, cap = MAX_TOOL_FIELD_CHARS, scope: HiddenFormatScope = "prose"): string {
  const head = stripHead(raw, cap, { keepLayout: false, normalizeCr: false });
  const bounded = revealHeadWithin(head.text, cap, scope);
  return raw.length > cap || bounded !== raw ? detachString(bounded) : bounded;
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
  const headCap = options.stripPreamble ? cap + PREAMBLE_MARGIN : cap;
  const normalizeCr = Boolean(options.normalizeCr);
  const head = stripHead(raw, headCap + 1, { keepLayout: true, normalizeCr });
  const headText = options.stripPreamble ? head.text.replace(OUTPUT_PREAMBLE_RE, "") : head.text;
  if (options.dropBlank && headText.trim().length === 0) {
    if (head.whole || !hasNonWhitespaceAfter(raw, head.endPos, normalizeCr)) return undefined;
  }
  if (head.whole && headText.length <= cap) {
    const revealed = revealHiddenFormat(headText, "all");
    if (revealed.length <= cap) {
      return { text: raw.length > cap || revealed !== raw ? detachString(revealed) : revealed };
    }
  }
  const first = revealHeadWithin(headText, half);
  const tailSource = head.whole ? headText : stripTail(raw, half, normalizeCr);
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
      const p = boundDisplayField(rawPath, MAX_TOOL_FIELD_CHARS, "all");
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

function extractSubagentHints(update: Record<string, unknown>): { role?: string; action?: string } | undefined {
  const args = toolInputRecords(undefined, update)[0];
  if (!args) return undefined;
  const rawRole =
    nonEmptyString(args.Role) ??
    nonEmptyString(args.TypeName) ??
    nonEmptyString(args.name) ??
    nonEmptyString(args.toolSummary);
  const rawAction = typeof args.action === "string" ? args.action : undefined;
  const role = rawRole !== undefined ? boundDisplayField(rawRole, MAX_TOOL_FIELD_CHARS, "prose") : undefined;
  const action = rawAction !== undefined ? sliceHeadSurrogateSafe(rawAction, MAX_SUBAGENT_ACTION_CHARS) : undefined;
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
  const rawTitle =
    typeof update.title === "string" ? boundDisplayField(update.title, MAX_TOOL_FIELD_CHARS, "prose") : undefined;
  const title =
    rawTitle ??
    existing?.title ??
    (typeof update.name === "string" ? boundDisplayField(update.name, MAX_TOOL_FIELD_CHARS, "all") : "");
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
    (rawSummary !== undefined ? boundDisplayField(rawSummary, MAX_TOOL_FIELD_CHARS, "prose") : undefined) ??
    existing?.summary;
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
      ? { role: boundDisplayField(rawSubagent.role, MAX_TOOL_FIELD_CHARS, "prose") }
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
