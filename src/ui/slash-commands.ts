import type { AvailableCommand, ContextUsage } from "../types/acp.js";
import { fuzzyScore } from "../util/fuzzy.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { SHORTCUT_GROUPS, SHORTCUTS, type Shortcut } from "./shortcuts.js";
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
  const local: SlashSuggestion[] = LOCAL_SLASH_COMMANDS.filter(
    (cmd): cmd is CommandDef => cmd.aliasOf === undefined,
  ).map(({ name, description, hint, pickerKind, destructive }) => {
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
  });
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

interface CommandDef {
  name: string;
  description: string;
  /** Argument hint when the command expects arguments (omitted for no-arg commands). */
  hint?: string;
  /** Opens a local config picker when present. */
  pickerKind?: PickerKind;
  /** Runs from the menu only when its full name was typed. */
  destructive?: boolean;
  aliasOf?: undefined;
}

/** Another name for a command: it runs locally and finds that command's menu row. */
interface AliasDef {
  name: string;
  aliasOf: string;
  pickerKind?: PickerKind;
  description?: undefined;
  hint?: undefined;
  destructive?: undefined;
}

type LocalCommandDef = CommandDef | AliasDef;

function aliasesOf(name: string): string[] {
  return LOCAL_SLASH_COMMANDS.filter((cmd) => cmd.aliasOf === name).map((cmd) => cmd.name);
}

export const LOCAL_SLASH_COMMANDS: readonly LocalCommandDef[] = [
  { name: "new", description: "Start a new session alongside current ones" },
  { name: "clear", description: "Reset current session context in place", destructive: true },
  { name: "model", description: "Switch ACP model", pickerKind: "model" },
  { name: "permissions-mode", description: "Switch permission mode", pickerKind: "mode" },
  { name: "permissions", pickerKind: "mode", aliasOf: "permissions-mode" },
  { name: "mode", pickerKind: "mode", aliasOf: "permissions-mode" },
  { name: "plan", description: "Enter plan mode, or run /plan <task>" },
  { name: "thought", pickerKind: "thought_level", aliasOf: "effort" },
  { name: "effort", description: "Switch reasoning effort level", pickerKind: "thought_level" },
  { name: "usage", description: "Show session token totals and context usage" },
  { name: "context", description: "Open context window occupancy panel" },
  { name: "find", description: "Search the transcript, failures and edits (/find [text])" },
  { name: "view", description: "Show a tool call in full (command, whole diff, all output)" },
  { name: "diff", description: "Review working-tree changes (staged, unstaged, untracked)" },
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "commands", aliasOf: "help" },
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

/** One-line note shown in `/help` and the `/resume` picker. */
export const EXTERNAL_TURNS_NOTE = "Turns made in a separate agy window appear after restarting Supergravity.";

/**
 * Format the visible completion notice appended after a `/compact` turn finishes.
 */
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

export type HelpSection = string;

/** One row of help: a shortcut (with `keys`), a command or a tip. */
export interface HelpItem {
  /** A `SHORTCUTS` id, `/name` for a command, or `tip:<name>`. */
  id: string;
  section: HelpSection;
  keys?: string;
  text: string;
  terms?: string;
}

const TIPS_SECTION = "Tips";
const COMPACT_TIP =
  "Use /compact [instructions] to summarize the conversation when context gets high. Hold Shift+drag to select text while mouse scrolling is enabled (or launch with --no-mouse for native selection and PgUp/PgDn scrolling).";

/**
 * Every help row, in the overlay's order: shortcuts first (commands also have the `/`
 * menu), then Supergravity, agy and skill commands, then tips. Advertised names and
 * descriptions are untrusted and cleaned here.
 */
export function buildHelpItems(availableCommands: readonly AvailableCommand[]): HelpItem[] {
  const items: HelpItem[] = SHORTCUT_GROUPS.flatMap((group) =>
    group.ids.map((id): HelpItem => {
      const shortcut: Shortcut = SHORTCUTS[id];
      return {
        id,
        section: group.title,
        keys: shortcut.keys,
        text: shortcut.action,
        ...(shortcut.terms ? { terms: shortcut.terms } : {}),
      };
    }),
  );
  for (const cmd of LOCAL_SLASH_COMMANDS) {
    if (cmd.aliasOf) {
      continue;
    }
    const names = [cmd.name, ...aliasesOf(cmd.name)].map((name) => `/${name}`).join(", ");
    const sig = cmd.hint ? `${names} <${cmd.hint}>` : names;
    items.push({ id: `/${cmd.name}`, section: SLASH_GROUP_LABELS.supergravity, text: `${sig} — ${cmd.description}` });
  }

  const seen = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  const advertised: HelpItem[] = [];
  for (const cmd of availableCommands) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const sig = cmd.input?.hint ? `/${cmd.name} <${cmd.input.hint}>` : `/${cmd.name}`;
    const firstLine = cmd.description.split(/\r?\n/)[0] ?? "";
    advertised.push({
      id: `/${cleanTranscriptText(cmd.name)}`,
      section: classifyAgentCommand(cmd.name) === "agy" ? SLASH_GROUP_LABELS.agy : SLASH_GROUP_LABELS.skills,
      text: cleanTranscriptText(`${sig} — ${firstLine}`),
    });
  }
  // agy commands before skills, each in advertised order.
  items.push(
    ...advertised.filter((item) => item.section === SLASH_GROUP_LABELS.agy),
    ...advertised.filter((item) => item.section === SLASH_GROUP_LABELS.skills),
    { id: "tip:external-turns", section: TIPS_SECTION, text: EXTERNAL_TURNS_NOTE },
    { id: "tip:compact", section: TIPS_SECTION, text: COMPACT_TIP },
  );
  return items;
}

/** Items whose keys, text, terms, section or id contain every word of `query` (any case). */
export function filterHelpItems(items: readonly HelpItem[], query: string): HelpItem[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = [item.keys, item.text, item.terms, item.section, item.id].join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** One help row as text: `keys — action` for a shortcut, the text otherwise. */
export function formatHelpItem(item: HelpItem): string {
  return item.keys ? `${item.keys} — ${item.text}` : item.text;
}

/**
 * Format the local `/help` text: Supergravity, agy and skill commands, then shortcuts
 * and tips.
 */
export function formatHelpText(
  availableCommands: readonly AvailableCommand[],
  extraNotes: readonly string[] = [],
): string {
  const items = buildHelpItems(availableCommands);
  const lines: string[] = [];
  const appendSection = (label: string, indent = "  "): void => {
    const rows = items.filter((item) => item.section === label);
    if (rows.length === 0) return;
    if (lines.length > 0 && indent === "  ") lines.push("");
    lines.push(`${indent.slice(2)}${label}:`, ...rows.map((item) => `${indent}${formatHelpItem(item)}`));
  };
  appendSection(SLASH_GROUP_LABELS.supergravity);
  appendSection(SLASH_GROUP_LABELS.agy);
  appendSection(SLASH_GROUP_LABELS.skills);
  if (extraNotes.length > 0) {
    lines.push("", ...extraNotes);
  }
  lines.push("", "Shortcuts:");
  for (const group of SHORTCUT_GROUPS) appendSection(group.title, "    ");
  lines.push("", EXTERNAL_TURNS_NOTE, "", `Tips: ${COMPACT_TIP}`);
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
 * Returns `null` if the trimmed input does not begin with `/`, or if its first word
 * is a path (holds a second `/`, as in `/etc/hosts`), which makes it a normal prompt.
 * `/foo.bar` stays a command lookup, so `/compact.` never reaches agy as text.
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const withoutSlash = trimmed.slice(1);
  const spaceIdx = withoutSlash.search(/\s/);
  // `/etc/hosts …` or `/tmp/x.log` is a path at the start of a normal prompt, not a command.
  const firstWord = spaceIdx === -1 ? withoutSlash : withoutSlash.slice(0, spaceIdx);
  if (firstWord.includes("/")) {
    return null;
  }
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
