import type { TranscriptEntry } from "../types/acp.js";
import { collapseWhitespace } from "./slash-menu-layout.js";

export interface CopyTarget {
  id: string;
  kind: "response" | "code";
  label: string;
  preview: string;
  text: string;
}

const DEFAULT_MAX_RECENT_REPLIES = 5;
const FENCED_CODE_BLOCK_RE = /```([^\n`]*)\r?\n([\s\S]*?)```/g;

function formatPreview(text: string): string {
  return collapseWhitespace(text).slice(0, 256);
}

/**
 * Extract copyable targets from the transcript in reverse chronological order:
 * the newest assistant response, its fenced code blocks, then older recent replies.
 */
export function extractCopyTargets(
  entries: readonly TranscriptEntry[],
  maxRecentReplies = DEFAULT_MAX_RECENT_REPLIES,
): CopyTarget[] {
  const limit = Math.max(0, Math.floor(maxRecentReplies));
  if (limit === 0) {
    return [];
  }

  const recentReplies: TranscriptEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && recentReplies.length < limit; i -= 1) {
    const entry = entries[i]!;
    if (!entry.hidden && entry.role === "assistant" && entry.text.trim().length > 0) {
      recentReplies.push(entry);
    }
  }

  const newest = recentReplies[0];
  if (!newest) {
    return [];
  }

  const targets: CopyTarget[] = [
    {
      id: `response-${newest.id}`,
      kind: "response",
      label: "Last response",
      preview: formatPreview(newest.text),
      text: newest.text,
    },
  ];

  let codeIndex = 0;
  for (const match of newest.text.matchAll(FENCED_CODE_BLOCK_RE)) {
    codeIndex += 1;
    const lang = (match[1] ?? "").trim();
    const body = (match[2] ?? "").replace(/\r?\n$/, "");
    targets.push({
      id: `code-${newest.id}-${codeIndex}`,
      kind: "code",
      label: lang ? `Code block #${codeIndex} (${lang})` : `Code block #${codeIndex}`,
      preview: formatPreview(body),
      text: body,
    });
  }

  for (let i = 1; i < recentReplies.length; i += 1) {
    const reply = recentReplies[i]!;
    targets.push({
      id: `response-${reply.id}`,
      kind: "response",
      label: `Previous reply #${i + 1}`,
      preview: formatPreview(reply.text),
      text: reply.text,
    });
  }

  return targets;
}
