import type { AvailableCommand, ContextUsage } from "../types/acp.js";
import { fuzzyScore } from "../util/fuzzy.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { formatAddDirArg, unquoteAddDirQuery } from "../util/workspace-path.js";
import {
  CONFIG_KEY_OPTIONS,
  getConfigValueCompletions,
  isFreeFormConfigKey,
  resolveConfigKey,
  type ConfigOption,
} from "./config-keys.js";
import { chipId, pasteChipId } from "./prompt-editing.js";
import { normalizeSessionColor, SESSION_ACCENT_COLORS } from "./session-colors.js";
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
  destructive?: boolean;
  aliases?: readonly string[];
  group: SlashCommandGroup;
}

interface SlashSuggestionCatalog {
  local: SlashSuggestion[];
  agy: SlashSuggestion[];
  skills: SlashSuggestion[];
}

const slashSuggestionCatalogs = new WeakMap<readonly AvailableCommand[], SlashSuggestionCatalog>();

export function getSlashSuggestionCatalog(availableCommands: readonly AvailableCommand[]): SlashSuggestionCatalog {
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
    if (!isValidSlashCommandName(cmd.name)) {
      continue;
    }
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

export function classifyAgentCommand(name: string): "agy" | "skills" {
  return AGY_BUILTIN_COMMANDS.has(name.toLowerCase()) ? "agy" : "skills";
}

interface CommandDef {
  name: string;
  description: string;
  hint?: string;
  pickerKind?: PickerKind;
  destructive?: boolean;
  aliasOf?: undefined;
}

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
  { name: "export", description: "Save transcript locally (/export [md|json|html] [path])" },
  { name: "context", description: "Open context window occupancy panel" },
  { name: "find", description: "Search the transcript, failures and edits (/find [text])" },
  { name: "scrollback", description: "View transcript in native terminal scrollback" },
  { name: "view", description: "Show a tool call in full (command, whole diff, all output)" },
  { name: "review", description: "Draft a review prompt (/review [base|staged|uncommitted])" },
  { name: "diff", description: "Review local changes or compare against [ref]" },
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "commands", aliasOf: "help" },
  { name: "rename", description: "Rename the current session locally", hint: "name" },
  { name: "resume", description: "Resume a past session (/resume [text], Alt+P pin, Alt+A archive, Tab archived)" },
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
    description: "Rebuild this session's transcript from agy's history",
  },
  {
    name: "restore",
    description: "Restore local files from a pre-turn checkpoint (files only, not chat)",
  },
  {
    name: "restart",
    description: "Restart agy acp and reload open sessions",
    destructive: true,
  },
  { name: "logout", description: "Log out of agy (asks first)" },
  { name: "doctor", description: "Check agy, git, clipboard, editor, state dir, and terminal" },
  { name: "init", description: "Inspect the repo and write or update AGENTS.md" },
  {
    name: "remote-control",
    description: "Check agy remote control (start | stop)",
  },
];

export const LOCAL_COMMAND_NAMES: ReadonlySet<string> = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));

export function isLocalSlashCommand(name: string): boolean {
  return LOCAL_COMMAND_NAMES.has(name.toLowerCase());
}

export const EXTERNAL_TURNS_NOTE = "Turns made in a separate agy window appear after restarting Supergravity.";

export function formatCompactFeedback(
  before: ContextUsage | null,
  after: ContextUsage | null,
  autoCompact: ParsedAutoCompactOverride | null,
): string {
  const percentOf = (usage: ContextUsage): number =>
    computeAutoCompactPercent(usage.used, resolveAutoCompactWindow(usage.size, autoCompact).windowTokens);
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

function matchTier(query: string, name: string): number {
  if (name === query) {
    return 3;
  }
  if (name.startsWith(query)) {
    return 2;
  }
  return name.split(/[-_]/).some((word) => word.startsWith(query)) ? 1 : 0;
}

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
  const ranked: { suggestion: SlashSuggestion; tier: number; score: number; order: number }[] = [];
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

const LEADING_SKILL_QUERY_RE = /^[a-zA-Z][a-zA-Z0-9._:-]*$/;

export function parseLeadingSkillQuery(value: string): string | null {
  if (!value.startsWith("$") || /\s/.test(value)) {
    return null;
  }
  const query = value.slice(1);
  if (query.length === 0) {
    return "";
  }
  return LEADING_SKILL_QUERY_RE.test(query) ? query : null;
}

export function buildSkillSuggestions(
  query: string,
  availableCommands: readonly AvailableCommand[],
): SlashSuggestion[] {
  const { skills } = getSlashSuggestionCatalog(availableCommands);
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return skills;
  }
  const ranked: { suggestion: SlashSuggestion; tier: number; score: number; order: number }[] = [];
  skills.forEach((suggestion, order) => {
    const score = fuzzyScore(needle, suggestion.name);
    if (score === null) {
      return;
    }
    const tier = matchTier(needle, suggestion.name.toLowerCase());
    ranked.push({ suggestion, tier, score, order });
  });
  ranked.sort((a, b) => b.tier - a.tier || b.score - a.score || a.order - b.order);
  return ranked.map((entry) => entry.suggestion);
}

export type HelpSection = string;

export interface HelpCommandMeta {
  name: string;
  source: "local" | "advertised";
  hint?: string;
  pickerKind?: PickerKind;
  destructive?: boolean;
}

export interface HelpItem {
  id: string;
  section: HelpSection;
  keys?: string;
  text: string;
  terms?: string;
  command?: HelpCommandMeta;
}

const TIPS_SECTION = "Tips";
const COMPACT_TIP =
  "Use /compact [instructions] to summarize the conversation when context gets high. Hold Shift+drag to select text while mouse scrolling is enabled (or launch with --no-mouse for native selection and PgUp/PgDn scrolling).";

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
    items.push({
      id: `/${cmd.name}`,
      section: SLASH_GROUP_LABELS.supergravity,
      text: `${sig} — ${cmd.description}`,
      command: {
        name: cmd.name,
        source: "local",
        ...(cmd.hint ? { hint: cmd.hint } : {}),
        ...(cmd.pickerKind ? { pickerKind: cmd.pickerKind } : {}),
        ...(cmd.destructive ? { destructive: true } : {}),
      },
    });
  }

  const seen = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  const advertised: HelpItem[] = [];
  for (const cmd of availableCommands) {
    if (!isValidSlashCommandName(cmd.name)) {
      continue;
    }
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
      command: {
        name: cmd.name,
        source: "advertised",
        ...(cmd.input?.hint ? { hint: cmd.input.hint } : {}),
      },
    });
  }
  items.push(
    ...advertised.filter((item) => item.section === SLASH_GROUP_LABELS.agy),
    ...advertised.filter((item) => item.section === SLASH_GROUP_LABELS.skills),
    { id: "tip:external-turns", section: TIPS_SECTION, text: EXTERNAL_TURNS_NOTE },
    { id: "tip:compact", section: TIPS_SECTION, text: COMPACT_TIP },
  );
  return items;
}

export function filterHelpItems(items: readonly HelpItem[], query: string): HelpItem[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = [item.keys, item.text, item.terms, item.section, item.id].join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export function formatHelpItem(item: HelpItem): string {
  return item.keys ? `${item.keys} — ${item.text}` : item.text;
}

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
  name: string;
  args: string;
  raw: string;
}

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const withoutSlash = trimmed.slice(1);
  const spaceIdx = withoutSlash.search(/\s/);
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

export function isValidSlashCommandName(name: string): boolean {
  if (name.length === 0 || /\s/.test(name) || name.includes("/")) {
    return false;
  }
  const parsed = parseSlashCommand(`/${name}`);
  return parsed !== null && parsed.name === name.toLowerCase() && parsed.args === "";
}

export function isAdvertisedCommand(name: string, availableCommands: readonly AvailableCommand[]): boolean {
  if (!isValidSlashCommandName(name)) {
    return false;
  }
  const needle = name.toLowerCase();
  return availableCommands.some((cmd) => isValidSlashCommandName(cmd.name) && cmd.name.toLowerCase() === needle);
}

export interface SlashArgCandidate {
  value: string;
  description?: string;
  needsNextArg?: boolean;
  isDirPath?: boolean;
}

export interface ActiveSlashArg {
  command: string;
  kind: "static" | "add-dir";
  query: string;
  replaceStart: number;
  replaceEnd: number;
  candidates: SlashArgCandidate[];
  allowSubmitAsTyped: boolean;
  quote?: '"' | "'" | null;
  dirRawQuery?: string;
}

const CONFIG_SUBCOMMANDS: readonly ConfigOption[] = [
  { value: "get", description: "Read a configuration value" },
  { value: "set", description: "Update a configuration value" },
];

const QUOTA_SUBCOMMANDS: readonly ConfigOption[] = [
  { value: "refresh", description: "Force-refresh account quota" },
  { value: "on", description: "Enable quota polling" },
  { value: "off", description: "Disable quota polling" },
];

const FOCUS_OPTIONS: readonly ConfigOption[] = [
  { value: "detailed", description: "Show full tool calls and output" },
  { value: "balanced", description: "Compact routine tool calls" },
  { value: "minimal", description: "Show only replies and active tools" },
];

const COLOR_OPTIONS: readonly ConfigOption[] = [
  { value: "default", description: "Reset session accent color to default" },
  ...SESSION_ACCENT_COLORS.map((color) => ({ value: color, description: `Set session accent color to ${color}` })),
];

const REMOTE_CONTROL_OPTIONS: readonly ConfigOption[] = [
  { value: "start", description: "Start agy remote control" },
  { value: "status", description: "Check remote control status" },
  { value: "stop", description: "Stop agy remote control" },
];

const ARG_COMPLETER_COMMANDS: ReadonlySet<string> = new Set([
  "config",
  "quota",
  "focus",
  "color",
  "remote-control",
  "add-dir",
]);

function filterArgOptions(options: readonly ConfigOption[], query: string, needsNextArg = false): SlashArgCandidate[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return options.map((opt) => ({
      value: opt.value,
      description: opt.description,
      ...(needsNextArg ? { needsNextArg: true } : {}),
    }));
  }
  const ranked: Array<{ option: ConfigOption; tier: number; score: number; order: number }> = [];
  options.forEach((option, order) => {
    const score = fuzzyScore(needle, option.value);
    if (score === null) return;
    const tier = matchTier(needle, option.value.toLowerCase());
    ranked.push({ option, tier, score, order });
  });
  ranked.sort((a, b) => b.tier - a.tier || b.score - a.score || a.order - b.order);
  return ranked.map(({ option }) => ({
    value: option.value,
    description: option.description,
    ...(needsNextArg ? { needsNextArg: true } : {}),
  }));
}

interface ArgToken {
  text: string;
  start: number;
  end: number;
}

function isArgDelimiter(ch: string): boolean {
  return /[ \t]/.test(ch) || chipId(ch) !== null || pasteChipId(ch) !== null;
}

function scanArgTokens(line: string, startOffset: number): ArgToken[] {
  const tokens: ArgToken[] = [];
  let i = startOffset;
  while (i < line.length) {
    while (i < line.length && isArgDelimiter(line[i]!)) i += 1;
    if (i >= line.length) break;
    const start = i;
    while (i < line.length && !isArgDelimiter(line[i]!)) i += 1;
    tokens.push({ text: line.slice(start, i), start, end: i });
  }
  return tokens;
}

export function getActiveSlashArg(
  value: string,
  cursor: number,
  slashFilter?: (name: string) => boolean,
): ActiveSlashArg | null {
  if (!value.startsWith("/")) return null;
  const clampedCursor = Math.max(0, Math.min(cursor, value.length));
  const newlineIdx = value.indexOf("\n");
  if (newlineIdx !== -1 && clampedCursor > newlineIdx) return null;
  const firstLine = newlineIdx === -1 ? value : value.slice(0, newlineIdx);
  const firstSpace = firstLine.search(/[ \t]/);
  if (firstSpace === -1 || clampedCursor <= firstSpace) return null;
  const command = firstLine.slice(1, firstSpace).toLowerCase();
  if (command.includes("/") || !ARG_COMPLETER_COMMANDS.has(command)) return null;
  if (slashFilter && !slashFilter(command)) return null;

  let argStart = firstSpace;
  while (argStart < firstLine.length && /[ \t]/.test(firstLine[argStart]!)) argStart += 1;
  if (clampedCursor < argStart) argStart = clampedCursor;

  if (command === "add-dir") {
    const replaceStart = argStart;
    let replaceEnd = firstLine.length;
    for (let i = replaceStart; i < firstLine.length; i += 1) {
      if (chipId(firstLine[i]!) !== null || pasteChipId(firstLine[i]!) !== null) {
        replaceEnd = i;
        break;
      }
    }
    if (clampedCursor > replaceEnd) return null;
    const rawArg = firstLine.slice(replaceStart, replaceEnd);
    const { query: unquoted, quote } = unquoteAddDirQuery(rawArg);
    const sepIdx =
      process.platform === "win32"
        ? Math.max(unquoted.lastIndexOf("/"), unquoted.lastIndexOf("\\"))
        : unquoted.lastIndexOf("/");
    const activeSegment = sepIdx === -1 ? unquoted : unquoted.slice(sepIdx + 1);
    return {
      command,
      kind: "add-dir",
      query: activeSegment,
      replaceStart,
      replaceEnd,
      candidates: [],
      allowSubmitAsTyped: unquoted === "~" || (unquoted.length > 0 && activeSegment.length === 0),
      quote,
      dirRawQuery: unquoted,
    };
  }

  const tokens = scanArgTokens(firstLine, firstSpace);
  let activeIndex = tokens.length;
  let replaceStart = clampedCursor;
  let replaceEnd = clampedCursor;
  let query = "";

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (clampedCursor < token.start) {
      activeIndex = i;
      break;
    }
    if (clampedCursor <= token.end) {
      activeIndex = i;
      replaceStart = token.start;
      replaceEnd = token.end;
      query = firstLine.slice(token.start, clampedCursor);
      break;
    }
  }

  const prevTokens = tokens.slice(0, activeIndex).map((t) => t.text);
  let candidates: SlashArgCandidate[] = [];
  let allowSubmitAsTyped = false;

  if (command === "config") {
    if (activeIndex === 0) {
      candidates = filterArgOptions(CONFIG_SUBCOMMANDS, query, true);
      allowSubmitAsTyped = query.length === 0 && tokens.length === 0;
    } else if (activeIndex === 1) {
      const sub = prevTokens[0]?.toLowerCase();
      if (sub === "get" || sub === "set") {
        candidates = filterArgOptions(CONFIG_KEY_OPTIONS, query, sub === "set");
      }
    } else if (activeIndex === 2 && prevTokens[0]?.toLowerCase() === "set") {
      const configKey = prevTokens[1] ?? "";
      candidates = filterArgOptions(getConfigValueCompletions(configKey), query, false);
      allowSubmitAsTyped = query.length > 0 && isFreeFormConfigKey(configKey);
    }
  } else if (command === "quota" && activeIndex === 0) {
    candidates = filterArgOptions(QUOTA_SUBCOMMANDS, query);
    allowSubmitAsTyped = query.length === 0 && tokens.length === 0;
  } else if (command === "focus" && activeIndex === 0) {
    candidates = filterArgOptions(FOCUS_OPTIONS, query);
    allowSubmitAsTyped = query.length === 0 && tokens.length === 0;
  } else if (command === "color" && activeIndex === 0) {
    candidates = filterArgOptions(COLOR_OPTIONS, query);
    allowSubmitAsTyped = query.length === 0 && tokens.length === 0;
  } else if (command === "remote-control" && activeIndex === 0) {
    candidates = filterArgOptions(REMOTE_CONTROL_OPTIONS, query);
    allowSubmitAsTyped = query.length === 0 && tokens.length === 0;
  }

  if (candidates.length === 0) return null;
  const activeToken = tokens[activeIndex]?.text ?? "";
  if (!allowSubmitAsTyped && activeToken.length > 0 && isCompleteSlashArgCommand(value)) {
    allowSubmitAsTyped = true;
  }
  return {
    command,
    kind: "static",
    query,
    replaceStart,
    replaceEnd,
    candidates,
    allowSubmitAsTyped,
  };
}

export function isCompleteSlashArgCommand(value: string): boolean {
  const parsed = parseSlashCommand(value);
  if (!parsed) return false;
  const trimmedArgs = parsed.args.trim();
  if (trimmedArgs.length === 0) {
    return parsed.name !== "add-dir";
  }
  const tokens = trimmedArgs.split(/\s+/);
  switch (parsed.name) {
    case "config": {
      const sub = tokens[0]?.toLowerCase();
      if (sub === "get") return tokens.length === 2 && resolveConfigKey(tokens[1]!) !== undefined;
      if (sub === "set" && tokens.length >= 3) {
        const rawKey = tokens[1]!;
        if (resolveConfigKey(rawKey) === undefined) return false;
        if (isFreeFormConfigKey(rawKey)) return true;
        const completions = getConfigValueCompletions(rawKey);
        if (completions.length === 0) return true;
        const val = tokens.slice(2).join(" ").toLowerCase();
        return completions.some((opt) => opt.value.toLowerCase() === val);
      }
      return false;
    }
    case "quota":
      return tokens.length === 1 && ["refresh", "on", "off"].includes(tokens[0]!.toLowerCase());
    case "focus":
      return tokens.length === 1 && ["detailed", "balanced", "minimal", "focused"].includes(tokens[0]!.toLowerCase());
    case "color":
      return tokens.length === 1 && normalizeSessionColor(tokens[0]!) !== null;
    case "remote-control":
      return ["start", "status", "stop"].includes(tokens[0]!.toLowerCase());
    case "add-dir":
      return trimmedArgs.length > 0;
    default:
      return true;
  }
}

export function applySlashArgCompletion(
  value: string,
  active: ActiveSlashArg,
  candidate: SlashArgCandidate,
  mode: "tab" | "enter",
): { value: string; cursor: number; shouldSubmit: boolean } {
  const before = value.slice(0, active.replaceStart);
  const after = value.slice(active.replaceEnd);
  if (active.kind === "add-dir") {
    const formatted = formatAddDirArg(candidate.value, {
      quote: active.quote ?? null,
      trailingSlash: mode === "tab",
    });
    const nextValue = before + formatted.text + after;
    return {
      value: nextValue,
      cursor: active.replaceStart + formatted.cursorOffset,
      shouldSubmit: mode === "enter",
    };
  }
  const trailingSpace = candidate.needsNextArg && !after.startsWith(" ") ? " " : "";
  const inserted = candidate.value + trailingSpace;
  const nextValue = before + inserted + after;
  const nextCursor = active.replaceStart + inserted.length;
  return {
    value: nextValue,
    cursor: nextCursor,
    shouldSubmit: mode === "enter" && isCompleteSlashArgCommand(nextValue),
  };
}
