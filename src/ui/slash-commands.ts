import type { AvailableCommand, ContextUsage } from "../types/acp.js";
import { fuzzyFilter } from "../util/fuzzy.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";

export type PickerKind = "model" | "mode" | "thought_level" | "color";

export type SlashCommandGroup = "supergravity" | "agy" | "skills";

export const SLASH_GROUP_LABELS: Readonly<Record<SlashCommandGroup, string>> = {
  supergravity: "Supergravity",
  agy: "agy",
  skills: "Skills",
};

export const AGY_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "swarm",
]);

export interface SlashSuggestion {
  name: string;
  description: string;
  hint?: string;
  pickerKind?: PickerKind;
  /** Runs from the menu only when its full name was typed. */
  destructive?: boolean;
  group: SlashCommandGroup;
}

interface SlashSuggestionCatalog {
  local: SlashSuggestion[];
  agy: SlashSuggestion[];
  skills: SlashSuggestion[];
}

const slashSuggestionCatalogs = new WeakMap<
  readonly AvailableCommand[],
  SlashSuggestionCatalog
>();

function getSlashSuggestionCatalog(
  availableCommands: readonly AvailableCommand[],
): SlashSuggestionCatalog {
  const cached = slashSuggestionCatalogs.get(availableCommands);
  if (cached) {
    return cached;
  }
  const local: SlashSuggestion[] = LOCAL_SLASH_COMMANDS.filter(
    (cmd) => cmd.hiddenFromAutocomplete !== true,
  ).map((cmd) => ({
    ...cmd,
    group: "supergravity",
  }));
  const seen = new Set<string>(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  const agy: SlashSuggestion[] = [];
  const skills: SlashSuggestion[] = [];

  for (const cmd of availableCommands) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const group = classifyAgentCommand(cmd.name);
    const entry: SlashSuggestion = {
      name: cmd.name,
      description: cmd.description,
      hint: cmd.input?.hint,
      group,
    };
    if (group === "agy") {
      agy.push(entry);
    } else {
      skills.push(entry);
    }
  }
  const catalog = { local, agy, skills };
  slashSuggestionCatalogs.set(availableCommands, catalog);
  return catalog;
}

/**
 * Classify an agent-advertised slash command into built-in `agy` vs `skills`.
 * Unknown commands default to `skills` so future agent skills are never dropped.
 */
export function classifyAgentCommand(name: string): "agy" | "skills" {
  return AGY_BUILTIN_COMMANDS.has(name.toLowerCase()) ? "agy" : "skills";
}

interface LocalCommandDef {
  name: string;
  description: string;
  /** Argument hint when the command expects arguments (omitted for no-arg commands). */
  hint?: string;
  /** Opens a local config picker when present. */
  pickerKind?: PickerKind;
  /** Runs from the menu only when its full name was typed. */
  destructive?: boolean;
  /** Keep command runnable locally and suppress advertised duplicates without listing it in menus. */
  hiddenFromAutocomplete?: boolean;
}

export const LOCAL_SLASH_COMMANDS: readonly LocalCommandDef[] = [
  { name: "clear", description: "Reset current session context in place", destructive: true },
  { name: "new", description: "Start a new session alongside current ones" },
  { name: "model", description: "Switch ACP model", pickerKind: "model" },
  {
    name: "permissions-mode",
    description: "Switch permission mode (aliases: /permissions, /mode)",
    pickerKind: "mode",
  },
  {
    name: "permissions",
    description: "Switch permission mode",
    pickerKind: "mode",
  },
  {
    name: "mode",
    description: "Switch permission mode",
    pickerKind: "mode",
    hiddenFromAutocomplete: true,
  },
  { name: "plan", description: "Enter plan mode, or run /plan <task>" },
  { name: "thought", description: "Switch thinking level", pickerKind: "thought_level" },
  {
    name: "effort",
    description: "Switch reasoning effort level (alias for /thought)",
    pickerKind: "thought_level",
  },
  { name: "usage", description: "Show session token totals and context usage" },
  { name: "context", description: "Open context window occupancy panel" },
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "commands", description: "Show available commands and shortcuts" },
  { name: "rename", description: "Rename the current session locally", hint: "name" },
  { name: "resume", description: "Resume a past session (optional: /resume <text>)" },
  {
    name: "color",
    description: "Set the session accent color (optional: /color <name>)",
    pickerKind: "color",
  },
  { name: "quota", description: "Show account quota usage (refresh | on | off)" },
  { name: "config", description: "Open settings, status, usage, and stats panel" },
  { name: "focus", description: "Cycle chat view (detailed | balanced | minimal)" },
  { name: "copy", description: "Copy the last response or a code block" },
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
  {
    name: "restart",
    description: "Restart agy acp and reload open sessions",
    destructive: true,
  },
  { name: "logout", description: "Log out of agy (asks first)" },
  { name: "init", description: "Inspect the repo and write or update AGENTS.md" },
  {
    name: "remote-control",
    description: "Check agy remote control (start | stop)",
  },
];

export function isHiddenLocalSlashCommand(text: string): boolean {
  const commandName = text.trim().slice(1).toLowerCase();
  return (
    text.trim().startsWith("/") &&
    !/\s/.test(commandName) &&
    LOCAL_SLASH_COMMANDS.some(
      (command) =>
        command.name === commandName && command.hiddenFromAutocomplete === true,
    )
  );
}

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
    if (after.used < before.used) {
      return `Conversation compacted · context ${percentOf(before)}% → ${percentOf(after)}%`;
    }
    return "Conversation compacted · context updates on next turn";
  }
  if (hasAfter) {
    return `Conversation compacted · context ${percentOf(after)}%`;
  }
  return "Conversation compacted.";
}

/**
 * Deduplicate local and agent-advertised slash commands (local wins), fuzzy-filter
 * within each group (`supergravity` -> `agy` -> `skills`), and hoist an exact
 * name match to index 0 when `query` is non-empty.
 */
export function buildSlashSuggestions(
  query: string,
  availableCommands: readonly AvailableCommand[],
): SlashSuggestion[] {
  const { local, agy, skills } = getSlashSuggestionCatalog(availableCommands);

  const matches = [
    ...fuzzyFilter(local, query, (c) => c.name),
    ...fuzzyFilter(agy, query, (c) => c.name),
    ...fuzzyFilter(skills, query, (c) => c.name),
  ];

  const trimmedLower = query.trim().toLowerCase();
  if (trimmedLower.length > 0) {
    const exactIdx = matches.findIndex((c) => c.name.toLowerCase() === trimmedLower);
    if (exactIdx > 0) {
      const [exact] = matches.splice(exactIdx, 1);
      matches.unshift(exact!);
    }
  }

  return matches;
}

/**
 * Format the local `/help` output listing Supergravity, agy, and Skills commands.
 */
export function formatHelpText(
  availableCommands: readonly AvailableCommand[],
  extraNotes: readonly string[] = [],
): string {
  const lines: string[] = [`${SLASH_GROUP_LABELS.supergravity}:`];
  for (const cmd of LOCAL_SLASH_COMMANDS) {
    if (cmd.hiddenFromAutocomplete) {
      continue;
    }
    const sig = cmd.hint ? `/${cmd.name} <${cmd.hint}>` : `/${cmd.name}`;
    lines.push(`  ${sig} — ${cmd.description}`);
  }

  const seen = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  const agyCmds: AvailableCommand[] = [];
  const skillCmds: AvailableCommand[] = [];
  for (const cmd of availableCommands) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (classifyAgentCommand(cmd.name) === "agy") {
      agyCmds.push(cmd);
    } else {
      skillCmds.push(cmd);
    }
  }

  const appendGroup = (label: string, cmds: readonly AvailableCommand[]): void => {
    if (cmds.length === 0) {
      return;
    }
    lines.push("", `${label}:`);
    for (const cmd of cmds) {
      const sig = cmd.input?.hint ? `/${cmd.name} <${cmd.input.hint}>` : `/${cmd.name}`;
      const firstLine = cmd.description.split(/\r?\n/)[0] ?? "";
      lines.push(`  ${sig} — ${firstLine}`);
    }
  };

  appendGroup(SLASH_GROUP_LABELS.agy, agyCmds);
  appendGroup(SLASH_GROUP_LABELS.skills, skillCmds);

  if (extraNotes.length > 0) {
    lines.push("", ...extraNotes);
  }
  lines.push(
    "",
    "Shortcuts:",
    "  ? — Show commands and shortcuts (when input is empty)",
    "  ← / → — Open Agents view (← on empty prompt) / open session or switch tabs",
    "  Shift+Tab — Cycle permission mode",
    "  ↑ / ↓ — Navigate lines or recall prompt history at boundary",
    "  Ctrl+R — Reverse-search prompt history",
    "  Ctrl+O — Expand/collapse thoughts, tool groups, and diffs in place",
    "  Ctrl+G / Ctrl+Enter — Interrupt and send immediately",
    "  Ctrl+V — Paste image from clipboard",
    "  PgUp/PgDn — Scroll chat history",
    "  Esc — Cancel turn or dismiss overlay",
    "",
    EXTERNAL_TURNS_NOTE,
    "",
    "Tips: Use /compact [instructions] to summarize the conversation when context gets high. Hold Shift+drag to select text while mouse scrolling is enabled (or launch with --no-mouse for native selection and PgUp/PgDn scrolling).",
  );

  return lines.join("\n");
}

export const INIT_PROMPT =
  "Inspect this repository (structure, build/test scripts, conventions, and architecture) and write or update AGENTS.md in the workspace root.";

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
