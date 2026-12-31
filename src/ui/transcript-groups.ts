import path from "node:path";
import { extractSteps } from "../store/task-steps.js";
import type { TaskStep, ToolCallRecord, TranscriptEntry, TurnBlock } from "../types/acp.js";
import { stripTrailingNumberedChoices } from "./chat-markdown.js";
import { truncateCells } from "./text-layout.js";
import { oneLine } from "./ToolCallRow.js";
import { explicitToolCallCommandSource } from "./tool-output.js";

export type BalancedRenderItem =
  | { kind: "thought_summary"; key: string; label: string; isLive: boolean }
  | {
      kind: "action_group";
      key: string;
      summary: string;
      readCount: number;
      searchCount: number;
      executeCount: number;
      otherCount: number;
    }
  | { kind: "collapsed_run"; key: string; summary: string }
  | { kind: "tool_call"; key: string; toolCall: ToolCallRecord }
  | { kind: "text"; key: string; text: string }
  | { kind: "steps"; key: string; steps: TaskStep[] };

const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(["update_steps"]);

function isHidden(tc: ToolCallRecord): boolean {
  return HIDDEN_TOOL_NAMES.has(tc.name) && (tc.hasValidSteps ?? extractSteps(tc, {}) !== null);
}

function isLiveOrFailed(tc: ToolCallRecord): boolean {
  return (
    tc.status === "in_progress" ||
    tc.status === "pending" ||
    tc.status === "failed" ||
    (typeof tc.exitCode === "number" && tc.exitCode !== 0)
  );
}

function isEditKind(tc: ToolCallRecord): boolean {
  return tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move";
}

function isExploreKind(tc: ToolCallRecord): boolean {
  return tc.subagent === undefined && (tc.kind === "read" || tc.kind === "search" || tc.kind === "fetch");
}

function isExecuteKind(tc: ToolCallRecord): boolean {
  return tc.subagent === undefined && tc.kind === "execute";
}

function basenameLabel(p: string): string {
  const base = path.basename(p);
  return base.length > 0 ? base : p;
}

function commandLabel(tc: ToolCallRecord): string {
  const cmd = explicitToolCallCommandSource(tc);
  if (cmd) {
    const end =
      cmd.text.length > 256
        ? cmd.text.charCodeAt(255) >= 0xd800 && cmd.text.charCodeAt(255) <= 0xdbff
          ? 255
          : 256
        : cmd.text.length;
    const snippet =
      end < cmd.text.length && cmd.text.slice(0, end).trim().length > 0 ? cmd.text.slice(0, end) : cmd.text;
    const lines = (cmd.sanitized ? snippet : oneLine(snippet))
      .replace(/\t/g, " ")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const text = cmd.sanitized ? (lines.length > 1 ? `${lines[0]} …` : (lines[0] ?? "")) : (lines[0] ?? "");
    if (text.length > 0) {
      return truncateCells(text, 32);
    }
  }
  return truncateCells(oneLine(tc.summary || tc.title || tc.name), 32);
}

function formatThoughtDuration(ms: number | null, isLive: boolean): string {
  if (isLive) return "◦ Thinking…";
  if (ms === null) return "◦ Thought";
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "◦ Thought for <1s";
  if (seconds < 60) return `◦ Thought for ${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `◦ Thought for ${mins}m ${rem}s` : `◦ Thought for ${mins}m`;
}

export function finishedThoughtLabel(block: Extract<TurnBlock, { kind: "thought" }>): string {
  return formatThoughtDuration(thoughtMs(block), false);
}

function thoughtMs(block: { startedAt?: number; endedAt?: number }): number | null {
  return block.startedAt !== undefined && block.endedAt !== undefined
    ? Math.max(0, block.endedAt - block.startedAt)
    : null;
}

function formatExploreGroup(calls: readonly ToolCallRecord[]): {
  summary: string;
  readCount: number;
  searchCount: number;
} {
  let readCount = 0;
  let searchCount = 0;
  let fetchCount = 0;
  const targets: string[] = [];
  for (const tc of calls) {
    if (tc.kind === "search") searchCount += 1;
    else if (tc.kind === "fetch") fetchCount += 1;
    else readCount += 1;
    const rawPaths = tc.diffPaths ?? tc.locations ?? [];
    for (const p of rawPaths) {
      const base = basenameLabel(p);
      if (!targets.includes(base)) targets.push(base);
    }
  }

  const parts: string[] = [];
  if (readCount > 0) parts.push(`${readCount} file${readCount === 1 ? "" : "s"}`);
  if (searchCount > 0) parts.push(`${searchCount} search${searchCount === 1 ? "" : "es"}`);
  if (fetchCount > 0) parts.push(`${fetchCount} fetch${fetchCount === 1 ? "" : "es"}`);
  const head = `• Explored ${parts.join(", ")}`;
  if (targets.length === 0) return { summary: head, readCount, searchCount };
  const detail = targets.length === 1 ? targets[0]! : `${targets[0]!}, +${targets.length - 1}`;
  return { summary: `${head} (${detail})`, readCount, searchCount };
}

function formatExecuteGroup(calls: readonly ToolCallRecord[]): string {
  const n = calls.length;
  const lastCmd = commandLabel(calls[n - 1]!);
  if (n === 1) {
    return `• Ran 1 command (${lastCmd})`;
  }
  return `• Ran ${n} commands (+${n - 1} · ${lastCmd})`;
}

function formatOtherGroup(calls: readonly ToolCallRecord[]): string {
  const n = calls.length;
  const last = calls[n - 1]!;
  const label = last.subagent?.role ?? last.summary ?? (last.title || last.name);
  if (n === 1) {
    return `• ${label}`;
  }
  return `• Ran ${n} actions (+${n - 1} · ${label})`;
}

type CollapsibleItem = Extract<BalancedRenderItem, { kind: "thought_summary" | "action_group" }>;

function isCollapsibleMiddleItem(item: BalancedRenderItem): item is CollapsibleItem {
  if (item.kind === "thought_summary") return !item.isLive;
  return item.kind === "action_group";
}

function collapseLongMiddleRuns(items: BalancedRenderItem[]): BalancedRenderItem[] {
  const out: BalancedRenderItem[] = [];
  let idx = 0;

  while (idx < items.length) {
    if (!isCollapsibleMiddleItem(items[idx]!)) {
      out.push(items[idx]!);
      idx += 1;
      continue;
    }

    let runEnd = idx;
    while (runEnd < items.length && isCollapsibleMiddleItem(items[runEnd]!)) {
      runEnd += 1;
    }
    const runLen = runEnd - idx;
    if (runLen < 4) {
      for (let k = idx; k < runEnd; k += 1) {
        out.push(items[k]!);
      }
      idx = runEnd;
      continue;
    }

    let reads = 0;
    let searches = 0;
    let commands = 0;
    let others = 0;
    let thoughts = 0;
    for (let k = idx; k < runEnd; k += 1) {
      const it = items[k]!;
      if (it.kind === "thought_summary") {
        thoughts += 1;
      } else if (it.kind === "action_group") {
        reads += it.readCount;
        searches += it.searchCount;
        commands += it.executeCount;
        others += it.otherCount;
      }
    }

    const totalActions = reads + searches + commands + others + thoughts;
    const breakdown: string[] = [];
    if (reads > 0) breakdown.push(`${reads} read${reads === 1 ? "" : "s"}`);
    if (searches > 0) breakdown.push(`${searches} search${searches === 1 ? "" : "es"}`);
    if (commands > 0) breakdown.push(`${commands} command${commands === 1 ? "" : "s"}`);
    if (others > 0) breakdown.push(`${others} tool${others === 1 ? "" : "s"}`);
    if (thoughts > 0) breakdown.push(`${thoughts} thought${thoughts === 1 ? "" : "s"}`);

    out.push({
      kind: "collapsed_run",
      key: `collapsed-${idx}-${runEnd}`,
      summary: `… ${totalActions} more actions (${breakdown.join(", ")}) · ctrl+o to expand`,
    });
    idx = runEnd;
  }

  return out;
}

export function buildBalancedRenderItems(
  entry: TranscriptEntry,
  options: { isStreaming: boolean; stripChoices: boolean },
): BalancedRenderItem[] {
  const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));
  let lastTextBlockIdx = -1;
  for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
    if (entry.blocks[i]?.kind === "text") {
      lastTextBlockIdx = i;
      break;
    }
  }

  type RawEvent =
    | { kind: "thought"; idx: number; startedAt?: number; endedAt?: number }
    | { kind: "text"; idx: number; text: string }
    | { kind: "steps"; idx: number; steps: TaskStep[] }
    | { kind: "tool_call"; toolCall: ToolCallRecord };

  const events: RawEvent[] = [];
  const placedIds = new Set<string>();

  for (let i = 0; i < entry.blocks.length; i += 1) {
    const block = entry.blocks[i]!;
    if (block.kind === "thought") {
      if (block.text.trim().length > 0) {
        events.push({
          kind: "thought",
          idx: i,
          startedAt: block.startedAt,
          endedAt: block.endedAt,
        });
      }
    } else if (block.kind === "text") {
      const text =
        options.stripChoices && i === lastTextBlockIdx ? stripTrailingNumberedChoices(block.text) : block.text;
      if (text.length > 0) {
        events.push({ kind: "text", idx: i, text });
      }
    } else if (block.kind === "steps") {
      events.push({ kind: "steps", idx: i, steps: block.steps });
    } else if (block.kind === "tool_call") {
      placedIds.add(block.toolCallId);
      const tc = toolMap.get(block.toolCallId);
      if (tc && !isHidden(tc)) {
        events.push({ kind: "tool_call", toolCall: tc });
      }
    }
  }

  for (const tc of entry.toolCalls) {
    if (!placedIds.has(tc.toolCallId) && !isHidden(tc)) {
      events.push({ kind: "tool_call", toolCall: tc });
    }
  }

  const grouped: BalancedRenderItem[] = [];
  let i = 0;
  while (i < events.length) {
    const ev = events[i]!;
    if (ev.kind === "text") {
      grouped.push({ kind: "text", key: `bal-text-${ev.idx}`, text: ev.text });
      i += 1;
      continue;
    }
    if (ev.kind === "steps") {
      grouped.push({ kind: "steps", key: `bal-steps-${ev.idx}`, steps: ev.steps });
      i += 1;
      continue;
    }
    if (ev.kind === "thought") {
      const startIdx = i;
      let totalMs: number | null = null;
      while (i < events.length && events[i]!.kind === "thought") {
        const t = events[i] as Extract<RawEvent, { kind: "thought" }>;
        const ms = thoughtMs(t);
        if (ms !== null) totalMs = (totalMs ?? 0) + ms;
        i += 1;
      }
      const isLive = options.isStreaming && i === events.length;
      grouped.push({
        kind: "thought_summary",
        key: `bal-thought-${startIdx}`,
        label: formatThoughtDuration(totalMs, isLive),
        isLive,
      });
      continue;
    }

    const tc = ev.toolCall;
    if (isLiveOrFailed(tc) || isEditKind(tc)) {
      grouped.push({ kind: "tool_call", key: `bal-tool-${tc.toolCallId}`, toolCall: tc });
      i += 1;
      continue;
    }

    if (isExploreKind(tc)) {
      const run: ToolCallRecord[] = [];
      const startIdx = i;
      while (
        i < events.length &&
        events[i]!.kind === "tool_call" &&
        !isLiveOrFailed((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall) &&
        isExploreKind((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall)
      ) {
        run.push((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall);
        i += 1;
      }
      const { summary, readCount, searchCount } = formatExploreGroup(run);
      grouped.push({
        kind: "action_group",
        key: `bal-explore-${startIdx}`,
        summary,
        readCount,
        searchCount,
        executeCount: 0,
        otherCount: 0,
      });
      continue;
    }

    if (isExecuteKind(tc)) {
      const run: ToolCallRecord[] = [];
      const startIdx = i;
      while (
        i < events.length &&
        events[i]!.kind === "tool_call" &&
        !isLiveOrFailed((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall) &&
        isExecuteKind((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall)
      ) {
        run.push((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall);
        i += 1;
      }
      grouped.push({
        kind: "action_group",
        key: `bal-exec-${startIdx}`,
        summary: formatExecuteGroup(run),
        readCount: 0,
        searchCount: 0,
        executeCount: run.length,
        otherCount: 0,
      });
      continue;
    }

    const run: ToolCallRecord[] = [];
    const startIdx = i;
    while (
      i < events.length &&
      events[i]!.kind === "tool_call" &&
      !isLiveOrFailed((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall) &&
      !isEditKind((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall) &&
      !isExploreKind((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall) &&
      !isExecuteKind((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall)
    ) {
      run.push((events[i] as Extract<RawEvent, { kind: "tool_call" }>).toolCall);
      i += 1;
    }
    grouped.push({
      kind: "action_group",
      key: `bal-other-${startIdx}`,
      summary: formatOtherGroup(run),
      readCount: 0,
      searchCount: 0,
      executeCount: 0,
      otherCount: run.length,
    });
  }

  return collapseLongMiddleRuns(grouped);
}
