import type { ChatDetail } from "../store/local-config.js";
import { extractSteps } from "../store/task-steps.js";
import { isUnfinishedToolCall, toolCallOutcome } from "../store/tool-call-model.js";
import type { TaskStep, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { stripTrailingNumberedChoices } from "./chat-markdown.js";
import { toolOutputPreview } from "./tool-output.js";
import { buildBalancedRenderItems, finishedThoughtLabel } from "./transcript-groups.js";

const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(["update_steps"]);

export const isHiddenToolCall = (tc: ToolCallRecord): boolean =>
  HIDDEN_TOOL_NAMES.has(tc.name) && (tc.hasValidSteps ?? extractSteps(tc, {}) !== null);

const TOOL_SUMMARY_BUCKETS = [
  { key: "read", noun: (n: number) => `read ${n} file${n === 1 ? "" : "s"}` },
  { key: "search", noun: (n: number) => `searched ${n} time${n === 1 ? "" : "s"}` },
  { key: "edit", noun: (n: number) => `edited ${n} file${n === 1 ? "" : "s"}` },
  { key: "execute", noun: (n: number) => `ran ${n} shell command${n === 1 ? "" : "s"}` },
  { key: "fetch", noun: (n: number) => `fetched ${n} resource${n === 1 ? "" : "s"}` },
  { key: "subagent", noun: (n: number) => `ran ${n} subagent${n === 1 ? "" : "s"}` },
  { key: "other", noun: (n: number) => `ran ${n} tool${n === 1 ? "" : "s"}` },
] as const;

type ToolSummaryBucket = (typeof TOOL_SUMMARY_BUCKETS)[number]["key"];

function classifySummaryBucket(tc: ToolCallRecord): ToolSummaryBucket {
  if (tc.subagent !== undefined) return "subagent";
  if (tc.kind === "read" || tc.kind === "search" || tc.kind === "execute" || tc.kind === "fetch") {
    return tc.kind;
  }
  if (tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move") {
    return "edit";
  }
  return "other";
}

export interface ToolActivitySummary {
  text: string;
  outcome: "succeeded" | "failed" | "interrupted";
  failureLines: string[];
}

export function summarizeToolActivity(toolCalls: readonly ToolCallRecord[]): ToolActivitySummary | null {
  const counts: Record<ToolSummaryBucket, number> = {
    read: 0,
    search: 0,
    edit: 0,
    execute: 0,
    fetch: 0,
    subagent: 0,
    other: 0,
  };
  let failed = 0;
  let interrupted = 0;
  let unsettled = false;
  let firstFailed: ToolCallRecord | undefined;

  for (const tc of toolCalls) {
    if (isHiddenToolCall(tc)) continue;
    const outcome = toolCallOutcome(tc);
    if (outcome === "succeeded" || outcome === "failed") {
      counts[classifySummaryBucket(tc)] += 1;
      if (outcome === "failed") {
        failed += 1;
        firstFailed ??= tc;
      }
    } else {
      unsettled = true;
      if (outcome === "interrupted") interrupted += 1;
    }
  }

  const phrases = TOOL_SUMMARY_BUCKETS.flatMap((bucket) =>
    counts[bucket.key] > 0 ? [bucket.noun(counts[bucket.key])] : [],
  );
  if (interrupted > 0) phrases.push(`${interrupted} interrupted`);
  if (phrases.length === 0) return null;

  const joined = phrases.join(", ");
  const capitalized = joined[0]!.toUpperCase() + joined.slice(1);
  return {
    text: failed > 0 ? `${capitalized} (${failed} failed)` : capitalized,
    outcome: firstFailed ? "failed" : unsettled ? "interrupted" : "succeeded",
    failureLines: firstFailed ? toolOutputPreview(firstFailed, false, false).rows : [],
  };
}

export function formatToolActivitySummary(toolCalls: readonly ToolCallRecord[]): string {
  return summarizeToolActivity(toolCalls)?.text ?? "";
}

type RawPlanItem =
  | { kind: "thought"; key: string; thought: string; label: string; isLive: boolean }
  | { kind: "thought_summary"; key: string; label: string; isLive: boolean }
  | { kind: "focused_thinking"; key: string; label?: string }
  | { kind: "tool_summary"; key: string; summary: ToolActivitySummary }
  | { kind: "action_group"; key: string; summary: string }
  | { kind: "collapsed_run"; key: string; summary: string }
  | { kind: "tool_call"; key: string; toolCall: ToolCallRecord }
  | { kind: "text"; key: string; text: string }
  | { kind: "steps"; key: string; steps: TaskStep[] };

export type EntryRenderItem = RawPlanItem & { readonly needsGap: boolean };

export interface EntryRenderPlanOptions {
  chatDetail: ChatDetail;
  stripChoices: boolean;
  transcriptExpanded: boolean;
  isStreaming: boolean;
}

function isToolGapKind(kind: RawPlanItem["kind"]): boolean {
  return kind === "tool_call" || kind === "action_group" || kind === "collapsed_run";
}

export function buildEntryRenderPlan(entry: TranscriptEntry, options: EntryRenderPlanOptions): EntryRenderItem[] {
  const isMinimal = !entry.local && !options.transcriptExpanded && options.chatDetail === "minimal";
  const isBalanced = !entry.local && !options.transcriptExpanded && options.chatDetail === "balanced";
  const rawItems: RawPlanItem[] = [];

  if (isBalanced) {
    const balancedItems = buildBalancedRenderItems(entry, {
      isStreaming: options.isStreaming,
      stripChoices: options.stripChoices,
    });
    for (const item of balancedItems) {
      if (item.kind === "thought_summary") {
        rawItems.push({ kind: "thought_summary", key: item.key, label: item.label, isLive: item.isLive });
      } else if (item.kind === "action_group") {
        rawItems.push({ kind: "action_group", key: item.key, summary: item.summary });
      } else if (item.kind === "collapsed_run") {
        rawItems.push({ kind: "collapsed_run", key: item.key, summary: item.summary });
      } else if (item.kind === "tool_call") {
        rawItems.push({ kind: "tool_call", key: item.key, toolCall: item.toolCall });
      } else if (item.kind === "text") {
        rawItems.push({ kind: "text", key: item.key, text: item.text });
      } else if (item.kind === "steps" && item.steps.length > 0) {
        rawItems.push({ kind: "steps", key: item.key, steps: item.steps });
      }
    }
  } else {
    if (isMinimal) {
      const visibleToolCalls = entry.toolCalls.filter((tc) => !isHiddenToolCall(tc));
      const hasThoughts = entry.blocks.some((b) => b.kind === "thought" && b.text.trim().length > 0);
      if (options.isStreaming) {
        const activeTool = visibleToolCalls.findLast(isUnfinishedToolCall);
        const textStreaming = entry.blocks.at(-1)?.kind === "text";
        if (!textStreaming && (hasThoughts || visibleToolCalls.length > 0 || entry.blocks.length === 0)) {
          rawItems.push({
            kind: "focused_thinking",
            key: "blk-focused-thinking",
            ...(activeTool?.status === "in_progress" ? { label: "Working…" } : {}),
          });
        }
        if (activeTool) {
          rawItems.push({ kind: "tool_call", key: `blk-tool-${activeTool.toolCallId}`, toolCall: activeTool });
        }
      } else if (visibleToolCalls.length > 0) {
        const summary = summarizeToolActivity(visibleToolCalls);
        if (summary) {
          rawItems.push({ kind: "tool_summary", key: "blk-tool-summary", summary });
        }
      }
    }

    const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));
    let lastTextBlockIdx = -1;
    for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
      if (entry.blocks[i]?.kind === "text") {
        lastTextBlockIdx = i;
        break;
      }
    }

    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmedThought = block.text.trim();
        if (trimmedThought.length > 0 && !isMinimal) {
          rawItems.push({
            kind: "thought",
            key: `blk-thought-${i}`,
            thought: trimmedThought,
            label: finishedThoughtLabel(block),
            isLive: false,
          });
        }
      } else if (block.kind === "text") {
        const blockText =
          options.stripChoices && i === lastTextBlockIdx ? stripTrailingNumberedChoices(block.text) : block.text;
        if (blockText.length > 0) {
          rawItems.push({ kind: "text", key: `blk-text-${i}`, text: blockText });
        }
      } else if (block.kind === "steps" && block.steps.length > 0) {
        rawItems.push({ kind: "steps", key: `blk-steps-${i}`, steps: block.steps });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          rawItems.push({ kind: "tool_call", key: `blk-tool-${tc.toolCallId}`, toolCall: tc });
        }
      }
    }

    if (!isMinimal) {
      const placedToolCallIds = new Set(
        entry.blocks.flatMap((block) => (block.kind === "tool_call" ? [block.toolCallId] : [])),
      );
      for (const tc of entry.toolCalls) {
        if (!placedToolCallIds.has(tc.toolCallId) && !isHiddenToolCall(tc)) {
          rawItems.push({ kind: "tool_call", key: `blk-tool-${tc.toolCallId}`, toolCall: tc });
        }
      }
    }
  }

  return rawItems.map((item, idx) => {
    const prev = idx > 0 ? rawItems[idx - 1] : undefined;
    const needsGap = prev !== undefined && !(isToolGapKind(prev.kind) && isToolGapKind(item.kind));
    if (item.kind === "thought" && options.isStreaming && idx === rawItems.length - 1) {
      return { ...item, isLive: true, needsGap };
    }
    return { ...item, needsGap };
  });
}
