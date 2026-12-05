import type { AvailableCommand } from "../types/acp.js";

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
