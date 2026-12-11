import type { AvailableCommand, ContextUsage } from "../types/acp.js";
import { fuzzyScore } from "../util/fuzzy.js";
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
  /** Other names that find this row and still run as typed. */
  aliases?: readonly string[];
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
  const local: SlashSuggestion[] = LOCAL_SLASH_COMMANDS.filter((cmd) => !cmd.aliasOf).map(
    ({ name, description, hint, pickerKind, destructive }) => {
      const aliases = aliasesOf(name);
      return {
        name,
        description,
        group: "supergravity",
        ...(hint ? { hint } : {}),
        ...(pickerKind ? { pickerKind } : {}),
        ...(destructive ? { destructive } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
      };
    },
  );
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
  /** Another name for this command: it runs locally and finds that command's menu row. */
  aliasOf?: string;
}

function aliasesOf(name: string): string[] {
  return LOCAL_SLASH_COMMANDS.filter((cmd) => cmd.aliasOf === name).map((cmd) => cmd.name);
}

export const LOCAL_SLASH_COMMANDS: readonly LocalCommandDef[] = [
  { name: "new", description: "Start a new session alongside current ones" },
  { name: "clear", description: "Reset current session context in place", destructive: true },
  { name: "model", description: "Switch ACP model", pickerKind: "model" },
  { name: "permissions-mode", description: "Switch permission mode", pickerKind: "mode" },
  {
    name: "permissions",
    description: "Switch permission mode",
    pickerKind: "mode",
    aliasOf: "permissions-mode",
  },
  {
    name: "mode",
    description: "Switch permission mode",
    pickerKind: "mode",
    aliasOf: "permissions-mode",
  },
  { name: "plan", description: "Enter plan mode, or run /plan <task>" },
  {
    name: "thought",
    description: "Switch thinking level",
    pickerKind: "thought_level",
    aliasOf: "effort",
  },
  { name: "effort", description: "Switch reasoning effort level", pickerKind: "thought_level" },
  { name: "usage", description: "Show session token totals and context usage" },
  { name: "context", description: "Open context window occupancy panel" },
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "commands", description: "Show available commands and shortcuts", aliasOf: "help" },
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

/**
 * Format the visible completion notice appended after a `/compact` turn finishes.
 */
export interface Shortcut {
  keys: string;
  action: string;
}

export interface ShortcutGroup {
  title: string;
  shortcuts: readonly Shortcut[];
}

/** Every key the prompt and chat answer to, for `/help` and the help overlay. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "Editing",
    shortcuts: [
      { keys: "Shift+Enter / Alt+Enter / \\+Enter", action: "Insert a line break" },
      { keys: "Ctrl+W / Alt+Backspace", action: "Delete the previous word" },
      { keys: "Alt+D", action: "Delete the next word" },
      { keys: "Ctrl+U / Ctrl+K", action: "Delete to the start / end of the line" },
      { keys: "Ctrl+D / Delete", action: "Delete the character under the cursor" },
      { keys: "Ctrl+Y", action: "Paste the text deleted last" },
      { keys: "Shift+arrows", action: "Select text" },
      { keys: "Ctrl+Shift+C", action: "Copy the selection" },
      { keys: "Ctrl+C", action: "Clear the prompt (↑ brings it back); twice to exit" },
    ],
  },
  {
    title: "Navigation",
    shortcuts: [
      { keys: "Ctrl+A / Ctrl+E", action: "Start / end of the line" },
      { keys: "Home / End", action: "Start / end of the visual row (Shift selects)" },
      { keys: "Ctrl+B / Ctrl+F", action: "Back / forward one character" },
      { keys: "Alt+B / Alt+F, Ctrl+← / Ctrl+→, Alt+← / Alt+→", action: "Back / forward one word" },
      { keys: "↑ / ↓", action: "Move between lines, then through prompt history" },
      { keys: "Ctrl+R", action: "Search prompt history (Ctrl+R / ↑ older, Ctrl+S / ↓ newer)" },
      { keys: "← / →", action: "Open the Agents view (← on an empty prompt) / open a session" },
      { keys: "PgUp/PgDn", action: "Scroll the chat" },
      { keys: "Ctrl+O", action: "Expand or collapse thoughts, tool groups and diffs" },
    ],
  },
  {
    title: "Turns & queue",
    shortcuts: [
      { keys: "Enter", action: "Send, or queue while a turn runs" },
      { keys: "Ctrl+G / Ctrl+Enter", action: "Interrupt and send now" },
      { keys: "Esc / Ctrl+X", action: "Cancel the running turn" },
      { keys: "↑ on an empty prompt", action: "Edit the last queued prompt" },
      { keys: "Enter on an empty prompt", action: "Resume a paused queue" },
      { keys: "Shift+Tab", action: "Cycle the permission mode" },
    ],
  },
  {
    title: "Input",
    shortcuts: [
      { keys: "/", action: "Run a command" },
      { keys: "@", action: "Mention a file or folder" },
      { keys: "Ctrl+V", action: "Paste an image or text from the clipboard" },
      { keys: "?", action: "Show commands and shortcuts (on an empty prompt)" },
    ],
  },
];

/** Empty-prompt hints, longest first: the prompt shows the longest that fits. */
export const PROMPT_PLACEHOLDERS: readonly string[] = [
  "/commands to see available commands",
  "/ commands · ? help",
  "? for help",
];

export function promptPlaceholder(width: number): string {
  return PROMPT_PLACEHOLDERS.find((text) => text.length <= width) ?? PROMPT_PLACEHOLDERS.at(-1)!;
}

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

/** Exact name 3, prefix 2, prefix of a `-`/`_` word 1, any other fuzzy match 0. */
function matchTier(query: string, name: string): number {
  if (name === query) {
    return 3;
  }
  if (name.startsWith(query)) {
    return 2;
  }
  return name.split(/[-_]/).some((word) => word.startsWith(query)) ? 1 : 0;
}

/**
 * Deduplicate local and agent-advertised slash commands (local wins) and rank them for
 * `query` by match tier, then fuzzy score, then group (`supergravity` -> `agy` ->
 * `skills`) and catalog order. A row matches through its name or any alias.
 */
export function buildSlashSuggestions(
  query: string,
  availableCommands: readonly AvailableCommand[],
): SlashSuggestion[] {
  const { local, agy, skills } = getSlashSuggestionCatalog(availableCommands);
  const catalog = [...local, ...agy, ...skills];
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return catalog;
  }
  const ranked: { suggestion: SlashSuggestion; tier: number; score: number; order: number }[] =
    [];
  catalog.forEach((suggestion, order) => {
    let best: { tier: number; score: number } | null = null;
    for (const name of [suggestion.name, ...(suggestion.aliases ?? [])]) {
      const score = fuzzyScore(needle, name);
      if (score === null) {
        continue;
      }
      const tier = matchTier(needle, name.toLowerCase());
      if (!best || tier > best.tier || (tier === best.tier && score > best.score)) {
        best = { tier, score };
      }
    }
    if (best) {
      ranked.push({ suggestion, ...best, order });
    }
  });
  ranked.sort((a, b) => b.tier - a.tier || b.score - a.score || a.order - b.order);
  return ranked.map((entry) => entry.suggestion);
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
    if (cmd.aliasOf) {
      continue;
    }
    const names = [cmd.name, ...aliasesOf(cmd.name)].map((name) => `/${name}`).join(", ");
    const sig = cmd.hint ? `${names} <${cmd.hint}>` : names;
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
    ...SHORTCUT_GROUPS.flatMap((group) => [
      `  ${group.title}:`,
      ...group.shortcuts.map(({ keys, action }) => `    ${keys} — ${action}`),
    ]),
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
