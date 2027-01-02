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

function hasNonWhitespaceRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a) continue;
    if (code < 0x80 || text[i]!.trim().length > 0) return true;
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

function boundDisplayFieldWithLoss(
  raw: string,
  cap = MAX_TOOL_FIELD_CHARS,
  scope: HiddenFormatScope = "prose",
): { text: string; lossy: boolean } {
  const head = stripHead(raw, cap, { keepLayout: false, normalizeCr: false });
  const bounded = revealHeadWithin(head.text, cap, scope);
  const lossy = !head.whole || bounded !== raw;
  return { text: raw.length > cap || bounded !== raw ? detachString(bounded) : bounded, lossy };
}

function boundDisplayField(raw: string, cap = MAX_TOOL_FIELD_CHARS, scope: HiddenFormatScope = "prose"): string {
  return boundDisplayFieldWithLoss(raw, cap, scope).text;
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
  const headLimit = (options.stripPreamble ? cap + PREAMBLE_MARGIN : cap) + 1;
  const normalizeCr = Boolean(options.normalizeCr);
  const re = createTerminalControlScanner({ keepLayout: true, normalizeCr });

  const headParts: string[] = [];
  let headLen = 0;
  let headText: string | null = null;
  let overflowed = false;
  let afterHeadHasNonWs = false;

  let tailChunks: string[] = [];
  let tailBufferedLen = 0;
  const compactThreshold = Math.max(2, half * 2);

  const pushTail = (segment: string) => {
    const len = segment.length;
    if (len === 0) return;
    if (options.dropBlank && !afterHeadHasNonWs && hasNonWhitespaceRange(segment, 0, len)) {
      afterHeadHasNonWs = true;
    }
    if (half <= 0) return;
    if (len >= half) {
      tailChunks = [len === half ? segment : segment.slice(len - half)];
      tailBufferedLen = half;
      return;
    }
    tailChunks.push(segment);
    tailBufferedLen += len;
    if (tailBufferedLen >= compactThreshold) {
      const joined = tailChunks.join("");
      const kept = joined.slice(joined.length - half);
      tailChunks = [kept];
      tailBufferedLen = kept.length;
    }
  };

  const finalizeHead = (): string => {
    if (headText !== null) return headText;
    const joined = headParts.join("");
    headParts.length = 0;
    headText = options.stripPreamble ? joined.replace(OUTPUT_PREAMBLE_RE, "") : joined;
    return headText;
  };

  const pushClean = (segment: string) => {
    if (segment.length === 0) return;
    if (!overflowed) {
      const need = headLimit - headLen;
      if (segment.length <= need) {
        headParts.push(segment);
        headLen += segment.length;
        return;
      }
      let take = need;
      if (
        take > 0 &&
        take < segment.length &&
        isHighSurrogate(segment.charCodeAt(take - 1)) &&
        isLowSurrogate(segment.charCodeAt(take))
      ) {
        take += 1;
      }
      if (take > 0) {
        headParts.push(segment.slice(0, take));
        headLen += take;
      }
      overflowed = true;
      const finalized = finalizeHead();
      if (half > 0 && finalized.length > 0) {
        const seed = finalized.length > half ? finalized.slice(finalized.length - half) : finalized;
        tailChunks = [seed];
        tailBufferedLen = seed.length;
      }
      if (take < segment.length) {
        pushTail(segment.slice(take));
      }
      return;
    }
    pushTail(segment);
  };

  let pos = 0;
  for (;;) {
    const m = re.exec(raw);
    const cleanEnd = m ? m.index : raw.length;
    if (cleanEnd > pos) {
      pushClean(pos === 0 && cleanEnd === raw.length ? raw : raw.slice(pos, cleanEnd));
    }
    if (!m) break;
    if (normalizeCr && m[0].charCodeAt(0) === 0x0d) {
      pushClean("\n");
    }
    pos = m.index + m[0].length;
  }

  const finalHead = finalizeHead();
  if (options.dropBlank && finalHead.trim().length === 0) {
    if (!overflowed || !afterHeadHasNonWs) return undefined;
  }
  if (!overflowed && finalHead.length <= cap) {
    const revealed = revealHiddenFormat(finalHead, "all");
    if (revealed.length <= cap) {
      return { text: raw.length > cap || revealed !== raw ? detachString(revealed) : revealed };
    }
  }
  const first = revealHeadWithin(finalHead, half);
  let tailSource: string;
  if (!overflowed) {
    tailSource = finalHead;
  } else {
    const joined = tailChunks.length === 1 ? tailChunks[0]! : tailChunks.join("");
    tailSource = joined.length > half ? joined.slice(joined.length - half) : joined;
  }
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
  diffPathsTruncated?: true;
  diffs?: ToolCallDiff[];
} {
  if (!Array.isArray(content)) return {};
  const paths: string[] = [];
  const diffs: ToolCallDiff[] = [];
  let diffPathsTruncated = false;
  for (const item of content) {
    if (isRecord(item) && item.type === "diff") {
      const rawPath = nonEmptyString(item.path);
      if (!rawPath) continue;
      const { text: p, lossy } = boundDisplayFieldWithLoss(rawPath, MAX_TOOL_FIELD_CHARS, "all");
      if (lossy) diffPathsTruncated = true;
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
            ...(lossy ? { pathTruncated: true as const } : {}),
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
          diffs.push({ path: p, ...(lossy ? { pathTruncated: true as const } : {}), oldText, newText });
        }
      }
    }
  }
  return {
    ...(paths.length > 0 ? { diffPaths: paths } : {}),
    ...(diffPathsTruncated ? { diffPathsTruncated: true as const } : {}),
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
  const diffPathsTruncated =
    parsedDiffs.diffPaths !== undefined ? parsedDiffs.diffPathsTruncated : existing?.diffPathsTruncated;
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
    const hasStepPayload =
      hasInputPayload &&
      toolInputRecords(undefined, update).some((src) => Object.hasOwn(src, "steps") && src.steps !== undefined);
    if (hasStepPayload) {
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
    ...(diffPathsTruncated ? { diffPathsTruncated: true } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
    ...(outputText !== undefined ? { outputText } : {}),
    ...(outputTextCut !== undefined ? { outputTextCut } : {}),
    ...(resultText !== undefined ? { resultText } : {}),
    ...(resultTextCut !== undefined ? { resultTextCut } : {}),
    ...(hasValidSteps !== undefined ? { hasValidSteps } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(subagentHints !== undefined ? { subagentHints } : {}),
    ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
    ...(existing?.local ? { local: true } : {}),
    ...(existing?.interrupted ? { interrupted: true } : {}),
  };
}

export const OUTPUT_LOSS_TEXT = "… (output too long: middle not kept)";
export const COMMAND_LOSS_TEXT = "… (command too long: middle not kept)";

export interface OutputSource {
  text: string;
  cut?: number;
  sanitized?: boolean;
}

function rawOutputSource(toolCall: ToolCallRecord): OutputSource | null {
  if (toolCall.outputText !== undefined) {
    if (toolCall.outputTextCut === undefined && !toolCall.outputText.trim()) return null;
    return toolCall.outputTextCut !== undefined
      ? { text: toolCall.outputText, cut: toolCall.outputTextCut, sanitized: true }
      : { text: toolCall.outputText, sanitized: true };
  }
  const raw = toolCall.rawOutput;
  if (typeof raw !== "object" || raw === null) return null;
  const output = (raw as { output?: unknown }).output;
  if (typeof output !== "string") return null;
  const bounded = boundToolOutputText(output);
  if (!bounded) return null;
  return bounded.cut !== undefined
    ? { text: bounded.text, cut: bounded.cut, sanitized: true }
    : { text: bounded.text, sanitized: true };
}

export function toolCallOutputSource(toolCall: ToolCallRecord, allowFallback = true): OutputSource | null {
  const raw = rawOutputSource(toolCall);
  if (raw !== null && (raw.cut === undefined || raw.text.trim().length > 0)) return raw;
  if (!allowFallback) return raw;
  const result = toolCall.resultText;
  if (result === undefined || (toolCall.resultTextCut === undefined && !result.trim())) return raw;
  return toolCall.resultTextCut !== undefined ? { text: result, cut: toolCall.resultTextCut } : { text: result };
}
