/**
 * What a tool call printed and ran, shared by the transcript row and `/view`: one place
 * decides the output source, the preview kept under a row, and the full command.
 */
import { toolCallOutcome } from "../store/tool-call-model.js";
import type { ToolCallRecord } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";

const OUTPUT_PREVIEW_LINES = 3;
/** Lines of output or diff shown when the transcript is expanded with Ctrl+O. */
export const EXPANDED_MAX_LINES = 200;
const OUTPUT_PREAMBLE_RE = /^\s*Command exited with code -?\d+\.(?:\s*Command output:)?(?:[ \t]*\r?\n|[ \t]?)/;

/** Where the stored result text dropped its middle (see `ToolCallRecord.resultTextCut`). */
export const OUTPUT_LOSS_TEXT = "… (output too long: middle not kept)";

/** A row of output, or the place where stored text was dropped. */
export type OutputItem = { kind: "line"; text: string } | { kind: "loss" };

export interface OutputSource {
  text: string;
  /** Offset in `text` of a dropped middle. */
  cut?: number;
}

/** `rawOutput.output` without agy's preamble, when it says anything. */
function rawOutputText(toolCall: ToolCallRecord): string | null {
  const raw = toolCall.rawOutput;
  if (typeof raw !== "object" || raw === null) return null;
  const output = (raw as { output?: unknown }).output;
  if (typeof output !== "string") return null;
  const text = cleanTranscriptText(output, { keepLayout: true }).replace(OUTPUT_PREAMBLE_RE, "");
  return text.trim().length > 0 ? text : null;
}

/** Everything the call printed: its whole raw output, else its (bounded) result text. */
export function toolCallOutputSource(toolCall: ToolCallRecord, allowFallback = true): OutputSource | null {
  const raw = rawOutputText(toolCall);
  if (raw !== null) return { text: raw };
  if (!allowFallback) return null;
  const result = toolCall.resultText;
  if (result === undefined || (toolCall.resultTextCut === undefined && !result.trim())) return null;
  return toolCall.resultTextCut !== undefined ? { text: result, cut: toolCall.resultTextCut } : { text: result };
}

function cleanLines(text: string): string[] {
  return cleanTranscriptText(text, { keepLayout: true }).replace(/\t/g, "  ").split("\n");
}

/** The source as rows; `keepBlank` keeps empty lines (the viewer), the preview drops them. */
export function outputItems(source: OutputSource, keepBlank: boolean): OutputItem[] {
  const keep = (text: string) => keepBlank || text.trim().length > 0;
  const toItems = (text: string): OutputItem[] =>
    cleanLines(text)
      .filter(keep)
      .map((line) => ({ kind: "line" as const, text: line }));
  if (source.cut === undefined) return toItems(source.text);
  return [
    ...toItems(source.text.slice(0, source.cut)),
    { kind: "loss" },
    ...toItems(source.text.slice(source.cut)),
  ];
}

function hint(total: number, expanded: boolean): string {
  if (expanded) return "/view to see them";
  return total <= EXPANDED_MAX_LINES ? "ctrl+o to expand" : "ctrl+o to expand · /view for all";
}

export interface OutputPreview {
  rows: string[];
  /** Retained lines not shown (the viewer shows them). */
  hidden: number;
}

/**
 * Rows under a tool row: output in detailed views, and at every level why a failed call
 * failed. Over the limit a success keeps its first lines; a failure keeps its first line and
 * its last ones, where test runners and compilers print the summary. The count of the lines
 * left out sits where they are; text dropped on arrival is marked but never counted.
 */
export function toolOutputPreview(
  toolCall: ToolCallRecord,
  detailed: boolean,
  expanded: boolean,
): OutputPreview {
  const failed = toolCallOutcome(toolCall) === "failed";
  if (!toolCall.local && !detailed && !failed) return { rows: [], hidden: 0 };
  const source = toolCallOutputSource(toolCall, failed || toolCall.local);
  if (!source) return { rows: [], hidden: 0 };
  const items = outputItems(source, false);
  const lines = items.filter((item) => item.kind === "line").length;
  const max = expanded ? EXPANDED_MAX_LINES : OUTPUT_PREVIEW_LINES;
  const render = (list: readonly OutputItem[]) =>
    list.map((item) => (item.kind === "line" ? item.text : OUTPUT_LOSS_TEXT));
  if (lines <= max) return { rows: render(items), hidden: 0 };

  const hidden = lines - max;
  const headCount = failed ? 1 : max;
  // Split the items after `headCount` lines and before the last `max - headCount` lines.
  let seen = 0;
  let headEnd = 0;
  while (headEnd < items.length && seen < headCount) {
    if (items[headEnd]!.kind === "line") seen += 1;
    headEnd += 1;
  }
  let tailStart = items.length;
  for (let kept = 0; kept < max - headCount && tailStart > 0; ) {
    tailStart -= 1;
    if (items[tailStart]!.kind === "line") kept += 1;
  }
  const gapHasLoss = items.slice(headEnd, tailStart).some((item) => item.kind === "loss");
  const gap = `… +${hidden} ${hidden === 1 ? "line" : "lines"}${gapHasLoss ? " and a part not kept" : ""} (${hint(lines, expanded)})`;
  return {
    rows: [...render(items.slice(0, headEnd)), gap, ...render(items.slice(tailStart))],
    hidden,
  };
}

/** The call's shell command: what agy ran, else an execute call's title; else null. */
export function toolCallCommand(toolCall: ToolCallRecord): string | null {
  if (toolCall.command !== undefined && toolCall.command.trim().length > 0) return toolCall.command;
  const input = toolCall.rawInput;
  if (typeof input === "object" && input !== null) {
    const cmd = (input as { CommandLine?: unknown }).CommandLine;
    if (typeof cmd === "string" && cmd.trim().length > 0) return cmd;
  }
  return toolCall.kind === "execute" ? toolCall.title || toolCall.name || null : null;
}

/** The command as printable lines (escapes stripped, tabs expanded, blank edges dropped). */
export function commandLines(command: string): string[] {
  const lines = cleanLines(command.replace(/\r\n?/g, "\n"));
  while (lines.length > 0 && lines[0]!.trim().length === 0) lines.shift();
  while (lines.length > 0 && lines.at(-1)!.trim().length === 0) lines.pop();
  return lines;
}
