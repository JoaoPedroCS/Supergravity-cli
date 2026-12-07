import type { AvailableCommand, ContextUsage } from "../types/acp.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";

export type PickerKind = "model" | "mode" | "thought_level" | "color";

interface LocalCommandDef {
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
  { name: "focus", description: "Toggle focused / detailed chat view" },
  { name: "fork", description: "Copy this conversation into a new session" },
  {
    name: "add-dir",
    description: "Let this session work in another folder",
    hint: "path",
  },
  {
    name: "reload",
    description:
      "Rebuild this session's transcript from agy's history",
  },
  { name: "logout", description: "Log out of agy (asks first)" },
  {
    name: "remote-control",
    description: "Check agy remote control (start | stop)",
  },
];

/**
 * Format the visible completion notice appended after a `/compact` turn finishes.
 */
/** One-line note shown in `/help` and the `/resume` picker. */
export const EXTERNAL_TURNS_NOTE = "Turns made in a separate agy window appear after restarting Supergravity.";

export function formatCompactFeedback(
  before: ContextUsage | null,
  after: ContextUsage | null,
  autoCompact: ParsedAutoCompactOverride | null,
): string {
  const percentOf = (usage: ContextUsage): number =>
    computeAutoCompactPercent(
      usage.used,
      resolveAutoCompactWindow(usage.size, autoCompact).windowTokens,
    );
  const hasBefore = before !== null && before.size > 0;
  const hasAfter = after !== null && after.size > 0;
  if (hasBefore && hasAfter) {
    return `Conversation compacted · context ${percentOf(before)}% → ${percentOf(after)}%`;
  }
  if (hasAfter) {
    return `Conversation compacted · context ${percentOf(after)}%`;
  }
  return "Conversation compacted.";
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
    EXTERNAL_TURNS_NOTE,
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
