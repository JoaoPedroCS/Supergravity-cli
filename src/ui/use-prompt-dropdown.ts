import { useEffect, useMemo, useRef, useState } from "react";
import type { AvailableCommand, PromptAttachments } from "../types/acp.js";
import {
  findActiveMention,
  formatMentionInsertion,
  matchWorkspaceListing,
  normalizeMentionQuery,
  type ActiveMention,
  type WorkspaceEntry,
  type WorkspaceListing,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { EMPTY_STATE, type InputState } from "./prompt-editing.js";
import { formatSlashCommandLabel } from "./slash-menu-layout.js";
import { iconForPath } from "./file-icons.js";
import type { DropdownItem } from "./PromptDropdown.js";
import {
  buildSlashSuggestions,
  SLASH_GROUP_LABELS,
  type SlashSuggestion,
} from "./slash-commands.js";

const MAX_MENTION_RESULTS = 50;
const WORKSPACE_REFRESH_MS = 5_000;
const NO_LISTING: WorkspaceListing = { entries: [], complete: true, source: "readdir" };

/** The listing of one folder. `failed` holds the `@` query it failed on, retried only on a new one. */
interface WorkspaceIndex {
  root: string;
  listing: WorkspaceListing;
  loadedAt: number;
  /** Bumped per published listing: a probe result belongs to one revision. */
  revision: number;
  failed?: string;
}

/** A path lookup's identity: the folder, its listing revision and the normalized query. */
const probeKeyOf = (root: string, revision: number, query: string): string =>
  `${root}\0${revision}\0${query}`;

/** A readdir listing that stopped early may miss an exact path: look that one up on disk. */
function wantsProbe(listing: WorkspaceListing, query: string): boolean {
  if (listing.complete || listing.source !== "readdir") return false;
  const normalized = normalizeMentionQuery(query).replace(/\/+$/, "");
  if (normalized.length === 0) return false;
  const lower = normalized.toLowerCase();
  return !listing.entries.some((entry) => (entry.lowerPath ?? entry.path.toLowerCase()) === lower);
}

interface ActiveMentionMatches {
  mention: ActiveMention;
  matches: WorkspaceEntry[];
}

interface PromptDropdownOptions {
  state: InputState;
  availableCommands: readonly AvailableCommand[];
  workspaceRoot?: string;
  listWorkspaceEntries: (root: string) => Promise<WorkspaceListing>;
  probeWorkspacePath?: (root: string, query: string) => Promise<WorkspaceEntry | null>;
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
  probeWorkspacePath,
  fileIcons,
  commitState,
  resetInput,
  onSubmit,
}: PromptDropdownOptions): {
  items: DropdownItem[];
  selectedIndex: number;
  /** Shown in place of rows when an `@` mention has none: indexing, or no match. */
  emptyLabel: string | undefined;
  handleEscape: (current: InputState) => boolean;
  handleEnter: (current: InputState) => boolean;
  handleTab: (current: InputState) => void;
  handleArrow: (current: InputState, direction: -1 | 1, shift: boolean) => boolean;
} {
  // One index, tagged with the folder it lists: matching only ever uses the entries of the
  // current folder, so a folder switch can never show the previous folder's files. The ref
  // is for key handlers, which read it before the next render.
  const [index, setIndex] = useState<WorkspaceIndex | null>(null);
  const indexRef = useRef<WorkspaceIndex | null>(null);
  const rootRef = useRef(workspaceRoot);
  rootRef.current = workspaceRoot;
  // At most one listing in flight per folder. A listing is published only if it is still the
  // newest request for its folder and that folder is still the current one.
  const inFlightRef = useRef(new Map<string, number>());
  const requestCountRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const revisionRef = useRef(0);
  // Path lookups: one in flight, the newest wanted one waiting; settled results per key.
  const probeResultsRef = useRef(new Map<string, WorkspaceEntry | null>());
  const probeInFlightRef = useRef<string | null>(null);
  const probeNextRef = useRef<{ key: string; root: string; query: string } | null>(null);
  const [probeRevision, setProbeRevision] = useState(0);
  const matchCacheRef = useRef<{ index: WorkspaceIndex | null; query: string; probe: number; matches: WorkspaceEntry[] } | null>(null);

  const indexFor = (idx: WorkspaceIndex | null): WorkspaceIndex | null =>
    idx !== null && idx.root === workspaceRoot ? idx : null;

  /** One matcher for render and keys, so Enter and Tab pick exactly the row shown. */
  const matchesFor = (idx: WorkspaceIndex | null, query: string): WorkspaceEntry[] => {
    const current = indexFor(idx);
    const probeStamp = probeRevision;
    const cached = matchCacheRef.current;
    if (cached && cached.index === current && cached.query === query && cached.probe === probeStamp) {
      return cached.matches;
    }
    const listing = current?.listing ?? NO_LISTING;
    let matches = matchWorkspaceListing(listing, query, MAX_MENTION_RESULTS);
    if (current && wantsProbe(listing, query)) {
      const key = probeKeyOf(current.root, current.revision, normalizeMentionQuery(query).replace(/\/+$/, ""));
      const hit = probeResultsRef.current.get(key);
      if (hit) {
        matches = [hit, ...matches.filter((m) => m.path !== hit.path || m.isDir !== hit.isDir)].slice(0, MAX_MENTION_RESULTS);
      }
    }
    matchCacheRef.current = { index: current, query, probe: probeStamp, matches };
    return matches;
  };

  const suggestions = useMemo(
    () => getSlashSuggestions(state.value, availableCommands),
    [state.value, availableCommands],
  );
  const mentionState = useMemo(
    () =>
      suggestions.length > 0
        ? null
        : getActiveMention(state.value, state.cursor, workspaceRoot, (q) => matchesFor(index, q)),
    [suggestions.length, state.value, state.cursor, workspaceRoot, index, probeRevision],
  );

  // Look up an exact path a partial readdir listing does not hold.
  const probeKey =
    mentionState && !state.dropdownDismissed && index !== null && index.root === workspaceRoot && probeWorkspacePath && wantsProbe(index.listing, mentionState.mention.query)
      ? probeKeyOf(index.root, index.revision, normalizeMentionQuery(mentionState.mention.query).replace(/\/+$/, ""))
      : null;
  const probeKeyRef = useRef<string | null>(null);
  probeKeyRef.current = probeKey;
  const probePending = probeKey !== null && !probeResultsRef.current.has(probeKey);
  useEffect(() => {
    if (probeKey === null || probeResultsRef.current.has(probeKey) || !probeWorkspacePath) return;
    const [root, , query] = probeKey.split("\0") as [string, string, string];
    const start = (key: string, probeRoot: string, probeQuery: string): void => {
      probeInFlightRef.current = key;
      const settle = (hit: WorkspaceEntry | null): void => {
        if (!mountedRef.current) return;
        probeInFlightRef.current = null;
        // Only the key still wanted is kept; a stale answer is dropped.
        if (probeKeyRef.current === key) {
          probeResultsRef.current.set(key, hit);
          setProbeRevision((n) => n + 1);
        }
        const next = probeNextRef.current;
        probeNextRef.current = null;
        if (next && next.key === probeKeyRef.current && !probeResultsRef.current.has(next.key)) {
          start(next.key, next.root, next.query);
        }
      };
      probeWorkspacePath(probeRoot, probeQuery).then(settle, () => settle(null));
    };
    if (probeInFlightRef.current !== null) {
      if (probeInFlightRef.current !== probeKey) probeNextRef.current = { key: probeKey, root, query };
      return;
    }
    start(probeKey, root, query);
  }, [probeKey, probeWorkspacePath]);

  useEffect(() => {
    if (!mentionState || state.dropdownDismissed || workspaceRoot === undefined) {
      return;
    }
    const current = indexRef.current;
    const query = mentionState.mention.query;
    if (current !== null && current.root === workspaceRoot) {
      if (current.failed !== undefined ? current.failed === query : Date.now() - current.loadedAt < WORKSPACE_REFRESH_MS) {
        return;
      }
    }
    if (inFlightRef.current.has(workspaceRoot)) {
      return;
    }
    const root = workspaceRoot;
    const token = ++requestCountRef.current;
    inFlightRef.current.set(root, token);
    const settle = (next: WorkspaceIndex): void => {
      if (!mountedRef.current || inFlightRef.current.get(root) !== token) {
        return;
      }
      inFlightRef.current.delete(root);
      if (rootRef.current !== root) {
        return; // a later visit to this folder lists it again
      }
      // A new listing starts a new revision: earlier path lookups no longer apply.
      probeResultsRef.current.clear();
      indexRef.current = next;
      setIndex(next);
    };
    void listWorkspaceEntries(root).then(
      (listing) => settle({ root, listing, loadedAt: Date.now(), revision: ++revisionRef.current }),
      () =>
        settle({
          root,
          listing: { entries: [], complete: false, source: "readdir" },
          loadedAt: 0,
          revision: ++revisionRef.current,
          failed: query,
        }),
    );
  }, [mentionState, state.dropdownDismissed, workspaceRoot, listWorkspaceEntries]);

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
      : getActiveMention(current.value, current.cursor, workspaceRoot, (q) =>
          matchesFor(indexRef.current, q),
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
  const shownIndex = indexFor(index);
  const emptyLabel =
    emptyMention === null
      ? undefined
      : shownIndex === null || probePending
        ? "Indexing files…"
        : shownIndex.listing.complete
          ? `No files match "${emptyMention.query}"`
          : `No indexed file matches "${emptyMention.query}" (the index is incomplete)`;
  const selectedIndex =
    activeCount > 0 ? wrapIndex(state.suggestionIndex, activeCount) : 0;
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

function getActiveMention(
  value: string,
  cursor: number,
  workspaceRoot: string | undefined,
  match: (query: string) => WorkspaceEntry[],
): ActiveMentionMatches | null {
  if (workspaceRoot === undefined) {
    return null;
  }
  const mention = findActiveMention(value, cursor);
  if (!mention) {
    return null;
  }
  return { mention, matches: match(mention.query) };
}

function completionFor(suggestion: SlashSuggestion): string {
  return suggestion.pickerKind ? `/${suggestion.name}` : `/${suggestion.name} `;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}
