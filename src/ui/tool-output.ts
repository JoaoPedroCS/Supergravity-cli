import { boundToolCommandText, boundToolOutputText, toolCallOutcome } from "../store/tool-call-model.js";
import type { ToolCallRecord } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";

const OUTPUT_PREVIEW_LINES = 3;
export const EXPANDED_MAX_LINES = 200;

export const OUTPUT_LOSS_TEXT = "… (output too long: middle not kept)";
export const COMMAND_LOSS_TEXT = "… (command too long: middle not kept)";

export type OutputItem = { kind: "line"; text: string } | { kind: "loss" };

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

function splitCleanLines(text: string, sanitized: boolean): string[] {
  const cleaned = sanitized ? text : cleanTranscriptText(text, { keepLayout: true });
  return cleaned.replace(/\t/g, "  ").split("\n");
}

export function outputItems(source: OutputSource, keepBlank: boolean): OutputItem[] {
  const keep = (text: string) => keepBlank || text.trim().length > 0;
  const sanitized = Boolean(source.sanitized);
  const toItems = (text: string): OutputItem[] =>
    splitCleanLines(text, sanitized)
      .filter(keep)
      .map((line) => ({ kind: "line" as const, text: line }));
  if (source.cut === undefined) return toItems(source.text);
  return [...toItems(source.text.slice(0, source.cut)), { kind: "loss" }, ...toItems(source.text.slice(source.cut))];
}

function hint(total: number, expanded: boolean): string {
  if (expanded) return "/view to see them";
  return total <= EXPANDED_MAX_LINES ? "ctrl+o to expand" : "ctrl+o to expand · /view for all";
}

export interface OutputPreview {
  rows: string[];
  hidden: number;
}

export function toolOutputPreview(toolCall: ToolCallRecord, detailed: boolean, expanded: boolean): OutputPreview {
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

export function explicitToolCallCommandSource(toolCall: ToolCallRecord): OutputSource | null {
  if (toolCall.command !== undefined && toolCall.command.trim().length > 0) {
    return toolCall.commandCut !== undefined
      ? { text: toolCall.command, cut: toolCall.commandCut, sanitized: true }
      : { text: toolCall.command, sanitized: true };
  }
  const input = toolCall.rawInput;
  if (typeof input === "object" && input !== null) {
    const raw = input as { CommandLine?: unknown; command?: unknown; cmd?: unknown };
    const cmd =
      typeof raw.CommandLine === "string" && raw.CommandLine.trim().length > 0
        ? raw.CommandLine
        : typeof raw.command === "string" && raw.command.trim().length > 0
          ? raw.command
          : typeof raw.cmd === "string" && raw.cmd.trim().length > 0
            ? raw.cmd
            : null;
    if (cmd !== null) {
      const bounded = boundToolCommandText(cmd);
      if (bounded.text.trim().length === 0) return null;
      return bounded.cut !== undefined
        ? { text: bounded.text, cut: bounded.cut, sanitized: true }
        : { text: bounded.text, sanitized: true };
    }
  }
  return null;
}

export function toolCallCommandSource(toolCall: ToolCallRecord): OutputSource | null {
  const explicit = explicitToolCallCommandSource(toolCall);
  if (explicit !== null) return explicit;
  if (toolCall.kind === "execute") {
    const fallback = toolCall.title || toolCall.name;
    if (fallback) return { text: fallback };
  }
  return null;
}

export function toolCallCommand(toolCall: ToolCallRecord): string | null {
  return toolCallCommandSource(toolCall)?.text ?? null;
}

export function commandItems(command: string | OutputSource): OutputItem[] {
  const source: OutputSource = typeof command === "string" ? { text: command } : command;
  const sanitized = Boolean(source.sanitized);
  const toLines = (text: string) => splitCleanLines(sanitized ? text : text.replace(/\r\n?/g, "\n"), sanitized);
  if (source.cut === undefined) {
    const lines = toLines(source.text);
    while (lines.length > 0 && lines[0]!.trim().length === 0) lines.shift();
    while (lines.length > 0 && lines.at(-1)!.trim().length === 0) lines.pop();
    return lines.map((text) => ({ kind: "line", text }));
  }
  const head = toLines(source.text.slice(0, source.cut));
  while (head.length > 0 && head[0]!.trim().length === 0) head.shift();
  const tail = toLines(source.text.slice(source.cut));
  while (tail.length > 0 && tail.at(-1)!.trim().length === 0) tail.pop();
  return [
    ...head.map((text) => ({ kind: "line" as const, text })),
    { kind: "loss" },
    ...tail.map((text) => ({ kind: "line" as const, text })),
  ];
}

export function commandLines(command: string | OutputSource): string[] {
  return commandItems(command).map((item) => (item.kind === "line" ? item.text : COMMAND_LOSS_TEXT));
}
