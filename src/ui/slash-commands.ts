import type { AvailableCommand, ContextUsage, SessionState } from "../types/acp.js";
import type { QuotaViewState } from "../acp/quota.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
} from "../store/auto-compact.js";
import { formatTokenCount } from "./StatusLine.js";
import { formatQuotaReport } from "./quota-format.js";

export type PickerKind = "model" | "mode" | "thought_level" | "color";

export interface LocalCommandDef {
  name: string;
  description: string;
  /** Argument hint when the command expects arguments (omitted for no-arg commands). */
  hint?: string;
  /** Opens a local config picker when present. */
  pickerKind?: PickerKind;
}

export const LOCAL_SLASH_COMMANDS: readonly LocalCommandDef[] = [
  { name: "clear", description: "Start a fresh session in this workspace (alias: /new)" },
  { name: "new", description: "Start a fresh session in this workspace (alias for /clear)" },
  { name: "model", description: "Switch ACP model", pickerKind: "model" },
  { name: "mode", description: "Switch ACP mode", pickerKind: "mode" },
  { name: "thought", description: "Switch thinking level", pickerKind: "thought_level" },
  {
    name: "effort",
    description: "Switch reasoning effort level (alias for /thought)",
    pickerKind: "thought_level",
  },
  { name: "usage", description: "Show session token totals and context usage" },
  { name: "context", description: "Open context window occupancy panel" },
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "rename", description: "Rename the current session locally", hint: "name" },
  { name: "resume", description: "Resume a past session (optional: /resume <text>)" },
  {
    name: "color",
    description: "Set the session accent color (optional: /color <name>)",
    pickerKind: "color",
  },
  { name: "quota", description: "Show account quota usage (refresh | on | off)" },
  { name: "config", description: "Open settings, status, usage, and stats panel" },
];

/**
 * Format the local `/usage` output: cumulative session token totals, context
 * window usage, and the account quota report (when a quota state is provided).
 */
export function formatUsageText(
  session: SessionState,
  quotaState?: QuotaViewState | null,
  now?: number,
  autoCompactOverride?: string,
): string {
  const lines: string[] = [];
  const totals = session.sessionUsage;
  if (totals && totals.turns > 0) {
    const parts = [
      `${formatTokenCount(totals.inputTokens)} in`,
      `${formatTokenCount(totals.outputTokens)} out`,
    ];
    if (totals.cachedReadTokens > 0) {
      parts.push(`${formatTokenCount(totals.cachedReadTokens)} cached`);
    }
    if (totals.thoughtTokens > 0) {
      parts.push(`${formatTokenCount(totals.thoughtTokens)} thought`);
    }
    const turnLabel = totals.turns === 1 ? "1 turn" : `${totals.turns} turns`;
    lines.push(`Session tokens (${turnLabel}): ${parts.join(" · ")}`);
  } else {
    lines.push("Session tokens: no completed turns yet");
  }

  if (session.contextUsage) {
    const { used, size } = session.contextUsage;
    const pct = size > 0 ? Math.round((used / size) * 100) : 0;
    lines.push(
      `Context window: ${formatTokenCount(used)} / ${formatTokenCount(size)} (${pct}%)`,
    );
    if (size > 0) {
      lines.push(formatAutoCompactLine(session.contextUsage, autoCompactOverride));
    }
  } else {
    lines.push("Context window: —");
  }

  if (quotaState) {
    lines.push("", "Account quota", formatQuotaReport(quotaState, now));
  } else {
    lines.push("Account quota: not available (run /quota for details).");
  }
  return lines.join("\n");
}

/** Auto-compact line matching the status bar `Ctx:` percentage. */
function formatAutoCompactLine(
  contextUsage: ContextUsage,
  autoCompactOverride?: string,
): string {
  const { label } = resolveAutoCompactWindow(contextUsage.size, autoCompactOverride);
  return `Auto-compact (${label}): ${computeAutoCompactPercent(contextUsage, autoCompactOverride)}%`;
}

/**
 * Format the visible completion notice appended after a `/compact` turn finishes.
 */
export function formatCompactFeedback(
  before: ContextUsage | null,
  after: ContextUsage | null,
  autoCompactOverride?: string,
): string {
  const hasBefore = before !== null && before.size > 0;
  const hasAfter = after !== null && after.size > 0;
  if (hasBefore && hasAfter) {
    const beforePct = computeAutoCompactPercent(before, autoCompactOverride);
    const afterPct = computeAutoCompactPercent(after, autoCompactOverride);
    return `Conversation compacted · context ${beforePct}% → ${afterPct}%`;
  }
  if (hasAfter) {
    const afterPct = computeAutoCompactPercent(after, autoCompactOverride);
    return `Conversation compacted · context ${afterPct}%`;
  }
  return "Conversation compacted.";
}

/** Format a non-negative token count with locale thousands separators. */
export function formatExactTokens(count: number): string {
  return Math.max(0, Math.round(count)).toLocaleString("en-US");
}

/** Format a percentage to one decimal place without a trailing `.0`. */
export function formatContextPercent(numerator: number, denominator: number): string {
  if (denominator <= 0) {
    return "0";
  }
  return ((numerator / denominator) * 100).toFixed(1).replace(/\.0$/, "");
}

/** Format cached token count with `(read, write)` detail when writes are present. */
export function formatCachedTokens(cachedRead: number, cachedWrite: number): string {
  const cachedTotal = cachedRead + cachedWrite;
  return cachedWrite > 0
    ? `${formatExactTokens(cachedTotal)} cached (${formatExactTokens(cachedRead)} read, ${formatExactTokens(cachedWrite)} write)`
    : `${formatExactTokens(cachedTotal)} cached`;
}

/**
 * Format the local `/context` output: context window occupancy from `usage_update`
 * and the last completed turn's in/out/thought/cached token breakdown.
 */
export function formatContextText(
  session: SessionState,
  autoCompactOverride?: string,
): string {
  const lines: string[] = [];

  if (session.contextUsage && session.contextUsage.size > 0) {
    const used = Math.max(0, session.contextUsage.used);
    const size = session.contextUsage.size;
    const pct = formatContextPercent(used, size);
    lines.push(
      `Context window: ${formatExactTokens(used)} / ${formatExactTokens(size)} tokens (${pct}%)`,
    );
    lines.push(formatAutoCompactLine(session.contextUsage, autoCompactOverride));
  } else {
    lines.push("Context window: not yet reported by agent");
  }

  if (session.turnUsage) {
    const inTokens = session.turnUsage.inputTokens ?? 0;
    const outTokens = session.turnUsage.outputTokens ?? 0;
    const thoughtTokens = session.turnUsage.thoughtTokens ?? 0;
    const cachedRead = session.turnUsage.cachedReadTokens ?? 0;
    const cachedWrite = session.turnUsage.cachedWriteTokens ?? 0;
    const cachedLabel = formatCachedTokens(cachedRead, cachedWrite);
    lines.push(
      `Last turn: ${formatExactTokens(inTokens)} in · ${formatExactTokens(outTokens)} out · ${formatExactTokens(thoughtTokens)} thought · ${cachedLabel}`,
    );
  } else {
    lines.push("Last turn: no completed turns yet");
  }

  return lines.join("\n");
}

/**
 * Format the local `/help` output listing TUI commands and agent-advertised commands.
 */
export function formatHelpText(
  availableCommands: readonly AvailableCommand[],
  extraNotes: readonly string[] = [],
): string {
  const lines: string[] = ["TUI commands:"];
  for (const cmd of LOCAL_SLASH_COMMANDS) {
    const sig = cmd.hint ? `/${cmd.name} <${cmd.hint}>` : `/${cmd.name}`;
    lines.push(`  ${sig} — ${cmd.description}`);
  }

  const localNames = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  const agentOnly = availableCommands.filter(
    (c) => !localNames.has(c.name.toLowerCase()),
  );
  if (agentOnly.length > 0) {
    lines.push("", "Agent commands:");
    for (const cmd of agentOnly) {
      const sig = cmd.input?.hint ? `/${cmd.name} <${cmd.input.hint}>` : `/${cmd.name}`;
      const firstLine = cmd.description.split(/\r?\n/)[0] ?? "";
      lines.push(`  ${sig} — ${firstLine}`);
    }
  }

  if (extraNotes.length > 0) {
    lines.push("", ...extraNotes);
  }
  lines.push(
    "",
    "Tips: Use /compact [instructions] to summarize the conversation when context gets high. Hold Shift+drag to select text while mouse scrolling is enabled (or launch with --no-mouse for native selection and PgUp/PgDn scrolling).",
  );

  return lines.join("\n");
}

export interface ParsedSlashCommand {
  /** Command name without leading `/`, lowercased (empty string for bare `/`). */
  name: string;
  /** Trimmed argument text following the command name. */
  args: string;
  /** Original raw text. */
  raw: string;
}

/**
 * Parse an input string starting with `/` into its command name and arguments.
 * Returns `null` if the trimmed input does not begin with `/`.
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const withoutSlash = trimmed.slice(1);
  const spaceIdx = withoutSlash.search(/\s/);
  if (spaceIdx === -1) {
    return {
      name: withoutSlash.toLowerCase(),
      args: "",
      raw: text,
    };
  }
  return {
    name: withoutSlash.slice(0, spaceIdx).toLowerCase(),
    args: withoutSlash.slice(spaceIdx + 1).trim(),
    raw: text,
  };
}

/**
 * Check whether a slash command name is advertised by the agent in
 * `available_commands_update`.
 */
export function isAdvertisedCommand(
  name: string,
  availableCommands: readonly AvailableCommand[],
): boolean {
  if (name.length === 0) {
    return false;
  }
  const needle = name.toLowerCase();
  return availableCommands.some((cmd) => cmd.name.toLowerCase() === needle);
}
