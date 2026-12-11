import { useEffect, useMemo, useRef, useState } from "react";
import type { AvailableCommand, PromptAttachments } from "../types/acp.js";
import {
  filterWorkspaceEntries,
  findActiveMention,
  formatMentionInsertion,
  type ActiveMention,
  type WorkspaceEntry,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { EMPTY_STATE, type InputState } from "./prompt-editing.js";
import {
  adjustScrollWindow,
  MAX_VISIBLE_SUGGESTIONS,
  formatSlashCommandLabel,
} from "./slash-menu-layout.js";
import { iconForPath } from "./file-icons.js";
import type { DropdownItem } from "./PromptDropdown.js";
import {
  buildSlashSuggestions,
  SLASH_GROUP_LABELS,
  type SlashSuggestion,
} from "./slash-commands.js";

const MAX_MENTION_RESULTS = 50;
const WORKSPACE_REFRESH_MS = 5_000;

interface ActiveMentionMatches {
  mention: ActiveMention;
  matches: WorkspaceEntry[];
}

interface PromptDropdownOptions {
  state: InputState;
  availableCommands: readonly AvailableCommand[];
  workspaceRoot?: string;
  listWorkspaceEntries: (root: string) => Promise<WorkspaceEntry[]>;
  fileIcons: FileIconMode;
  commitState: (state: InputState) => void;
  resetInput: (state: InputState) => void;
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
}

export function usePromptDropdown({
  state,
  availableCommands,
  workspaceRoot,
  listWorkspaceEntries,
  fileIcons,
  commitState,
  resetInput,
  onSubmit,
}: PromptDropdownOptions): {
  items: DropdownItem[];
  selectedIndex: number;
  windowStart: number;
  /** Shown in place of rows when an `@` mention has none: indexing, or no match. */
  emptyLabel: string | undefined;
  handleEscape: (current: InputState) => boolean;
  handleEnter: (current: InputState) => boolean;
  handleTab: (current: InputState) => void;
  handleArrow: (current: InputState, direction: -1 | 1, shift: boolean) => boolean;
} {
  const [workspaceEntries, setWorkspaceEntries] = useState<WorkspaceEntry[]>([]);
  const [indexedRoot, setIndexedRoot] = useState<string | null>(null);
  const workspaceEntriesRef = useRef<WorkspaceEntry[]>([]);
  const loadedRootRef = useRef<string | null>(null);
  const loadedAtRef = useRef(0);
  const fetchGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    fetchGenRef.current += 1;
    loadedRootRef.current = null;
    loadedAtRef.current = 0;
    workspaceEntriesRef.current = [];
    setWorkspaceEntries([]);
    setIndexedRoot(null);
  }, [workspaceRoot]);

  const suggestions = useMemo(
    () => getSlashSuggestions(state.value, availableCommands),
    [state.value, availableCommands],
  );
  const mentionState = useMemo(
    () =>
      suggestions.length > 0
        ? null
        : getActiveMentionMatches(state.value, state.cursor, workspaceRoot, workspaceEntries),
    [suggestions.length, state.value, state.cursor, workspaceRoot, workspaceEntries],
  );

  useEffect(() => {
    if (
      !mentionState ||
      state.dropdownDismissed ||
      workspaceRoot === undefined ||
      (loadedRootRef.current === workspaceRoot &&
        Date.now() - loadedAtRef.current < WORKSPACE_REFRESH_MS)
    ) {
      return;
    }
    loadedRootRef.current = workspaceRoot;
    const gen = ++fetchGenRef.current;
    void listWorkspaceEntries(workspaceRoot).then(
      (entries) => {
        if (!mountedRef.current || gen !== fetchGenRef.current) {
          return;
        }
        loadedAtRef.current = Date.now();
        workspaceEntriesRef.current = entries;
        setWorkspaceEntries(entries);
        setIndexedRoot(workspaceRoot);
      },
      () => {
        if (gen === fetchGenRef.current) {
          loadedRootRef.current = null;
          setIndexedRoot(workspaceRoot);
        }
      },
    );
  }, [
    mentionState,
    state.dropdownDismissed,
    workspaceRoot,
    listWorkspaceEntries,
  ]);

  const getCurrentSuggestions = (current: InputState): SlashSuggestion[] =>
    current.dropdownDismissed
      ? []
      : getSlashSuggestions(current.value, availableCommands);
  const getCurrentMention = (
    current: InputState,
    currentSuggestions: readonly SlashSuggestion[],
  ): ActiveMentionMatches | null =>
    current.dropdownDismissed || currentSuggestions.length > 0
      ? null
      : getActiveMentionMatches(
          current.value,
          current.cursor,
          workspaceRoot,
          workspaceEntriesRef.current,
        );

  const applyMentionCompletion = (
    current: InputState,
    mention: ActiveMention,
    entry: WorkspaceEntry,
  ): void => {
    const insertion = formatMentionInsertion(entry);
    const nextValue =
      current.value.slice(0, mention.start) + insertion + current.value.slice(mention.end);
    commitState({
      ...current,
      value: nextValue,
      cursor: mention.start + insertion.length,
      selectionAnchor: null,
      suggestionIndex: 0,
      windowStart: 0,
    });
  };

  const handleEscape = (current: InputState): boolean => {
    const currentSuggestions = getCurrentSuggestions(current);
    const currentMention = getCurrentMention(current, currentSuggestions);
    if (
      currentSuggestions.length === 0 &&
      (currentMention?.matches.length ?? 0) === 0
    ) {
      return false;
    }
    commitState({ ...current, dropdownDismissed: true });
    return true;
  };

  const handleEnter = (current: InputState): boolean => {
    const currentSuggestions = getCurrentSuggestions(current);
    const currentMention = getCurrentMention(current, currentSuggestions);
    const selected =
      currentSuggestions.length > 0
        ? currentSuggestions[
            wrapIndex(current.suggestionIndex, currentSuggestions.length)
          ]
        : undefined;
    if (selected) {
      const typed = current.value.trim();
      if (typed === "/" && !current.suggestionNavigated) {
        return true;
      }
      if (!current.suggestionNavigated && selected.aliases?.includes(typed.slice(1).toLowerCase())) {
        resetInput(EMPTY_STATE);
        onSubmit(typed);
        return true;
      }
      if (selected.destructive && typed.toLowerCase() !== `/${selected.name}`) {
        const name = `/${selected.name}`;
        resetInput({ ...EMPTY_STATE, value: name, cursor: name.length });
      } else if (selected.pickerKind || !selected.hint) {
        resetInput(EMPTY_STATE);
        onSubmit(`/${selected.name}`);
      } else {
        const completed = completionFor(selected);
        resetInput({
          ...EMPTY_STATE,
          value: completed,
          cursor: completed.length,
          selectionAnchor: null,
          suggestionIndex: 0,
          windowStart: 0,
          images: [],
        });
      }
      return true;
    }
    const selectedMention =
      currentMention && currentMention.matches.length > 0
        ? currentMention.matches[
            wrapIndex(current.suggestionIndex, currentMention.matches.length)
          ]
        : undefined;
    if (currentMention && selectedMention) {
      applyMentionCompletion(current, currentMention.mention, selectedMention);
      return true;
    }
    return false;
  };

  const handleTab = (current: InputState): void => {
    const currentSuggestions = getCurrentSuggestions(current);
    const currentMention = getCurrentMention(current, currentSuggestions);
    const selected =
      currentSuggestions.length > 0
        ? currentSuggestions[
            wrapIndex(current.suggestionIndex, currentSuggestions.length)
          ]
        : undefined;
    if (selected) {
      const completed = completionFor(selected);
      resetInput({
        ...EMPTY_STATE,
        value: completed,
        cursor: completed.length,
        selectionAnchor: null,
        suggestionIndex: 0,
        windowStart: 0,
        images: [],
      });
      return;
    }
    const selectedMention =
      currentMention && currentMention.matches.length > 0
        ? currentMention.matches[
            wrapIndex(current.suggestionIndex, currentMention.matches.length)
          ]
        : undefined;
    if (currentMention && selectedMention) {
      applyMentionCompletion(current, currentMention.mention, selectedMention);
    }
  };

  const handleArrow = (
    current: InputState,
    direction: -1 | 1,
    shift: boolean,
  ): boolean => {
    if (shift) {
      return false;
    }
    const currentSuggestions = getCurrentSuggestions(current);
    const currentMention = getCurrentMention(current, currentSuggestions);
    const activeCount =
      currentSuggestions.length > 0
        ? currentSuggestions.length
        : (currentMention?.matches.length ?? 0);
    if (activeCount === 0) {
      return false;
    }
    const nextIndex = wrapIndex(current.suggestionIndex + direction, activeCount);
    commitState({
      ...current,
      suggestionNavigated: true,
      suggestionIndex: nextIndex,
      windowStart: adjustScrollWindow(
        current.windowStart,
        nextIndex,
        activeCount,
        MAX_VISIBLE_SUGGESTIONS,
      ),
    });
    return true;
  };

  const activeSuggestions = state.dropdownDismissed ? [] : suggestions;
  const activeMentions =
    state.dropdownDismissed || activeSuggestions.length > 0
      ? []
      : (mentionState?.matches ?? []);
  const activeCount =
    activeSuggestions.length > 0 ? activeSuggestions.length : activeMentions.length;
  const emptyMention =
    !state.dropdownDismissed && activeSuggestions.length === 0 && mentionState?.matches.length === 0
      ? mentionState.mention
      : null;
  const emptyLabel =
    emptyMention === null
      ? undefined
      : indexedRoot === workspaceRoot
        ? `No files match "${emptyMention.query}"`
        : "Indexing files…";
  const selectedIndex =
    activeCount > 0 ? wrapIndex(state.suggestionIndex, activeCount) : 0;
  const windowStart = adjustScrollWindow(
    state.windowStart,
    selectedIndex,
    activeCount,
    MAX_VISIBLE_SUGGESTIONS,
  );
  const items = useMemo<DropdownItem[]>(() => {
    if (activeSuggestions.length > 0) {
      return activeSuggestions.map((command) => ({
        id: command.name,
        label: stripTerminalControls(formatSlashCommandLabel(command)),
        description: stripTerminalControls(command.description),
        ...(state.value === "/" ? { group: SLASH_GROUP_LABELS[command.group] } : {}),
      }));
    }
    return activeMentions.map((entry) => {
      const icon = iconForPath(entry.path, fileIcons, entry.isDir);
      const displayPath = entry.isDir ? `${entry.path}/` : entry.path;
      const label = stripTerminalControls(icon.length > 0 ? `${icon} ${displayPath}` : displayPath);
      return { id: displayPath, label };
    });
  }, [activeSuggestions, activeMentions, fileIcons, state.value]);

  return {
    items,
    selectedIndex,
    windowStart,
    emptyLabel,
    handleEscape,
    handleEnter,
    handleTab,
    handleArrow,
  };
}

function getSlashSuggestions(
  value: string,
  availableCommands: readonly AvailableCommand[],
): SlashSuggestion[] {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }
  return buildSlashSuggestions(value.slice(1), availableCommands);
}

function getActiveMentionMatches(
  value: string,
  cursor: number,
  workspaceRoot: string | undefined,
  entries: readonly WorkspaceEntry[],
): ActiveMentionMatches | null {
  if (workspaceRoot === undefined) {
    return null;
  }
  const mention = findActiveMention(value, cursor);
  if (!mention) {
    return null;
  }
  return {
    mention,
    matches: filterWorkspaceEntries(entries, mention.query, MAX_MENTION_RESULTS),
  };
}

function completionFor(suggestion: SlashSuggestion): string {
  return suggestion.pickerKind ? `/${suggestion.name}` : `/${suggestion.name} `;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}
