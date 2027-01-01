import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AvailableCommand, PromptAttachments } from "../types/acp.js";
import { readWorkingTreeStatus as defaultReadWorkingTreeStatus, type WorkingTreeStatus } from "../git/working-tree.js";
import {
  findActiveMention,
  formatMentionInsertion,
  hasExactListingPath,
  matchWorkspaceListing,
  normalizeDirtyPathsForWorkspace,
  normalizeMentionQuery,
  parseMentionRange,
  readWorkspaceFileLineCount as defaultReadWorkspaceFileLineCount,
  suggestWorkspaceDirectories as defaultSuggestWorkspaceDirectories,
  type ActiveMention,
  type MentionRange,
  type WorkspaceEntry,
  type WorkspaceListing,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { fuzzyMatch } from "../util/fuzzy.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { EMPTY_STATE, type InputState } from "./prompt-editing.js";
import { formatSlashCommandLabel } from "./slash-menu-layout.js";
import { iconForPath } from "./file-icons.js";
import type { DropdownItem } from "./PromptDropdown.js";
import {
  applySlashArgCompletion,
  buildSkillSuggestions,
  buildSlashSuggestions,
  getActiveSlashArg,
  getSlashSuggestionCatalog,
  parseLeadingSkillQuery,
  SLASH_GROUP_LABELS,
  type ActiveSlashArg,
  type SlashArgCandidate,
  type SlashSuggestion,
} from "./slash-commands.js";

const MAX_MENTION_RESULTS = 50;
const WORKSPACE_REFRESH_MS = 5_000;
const DIRTY_STATUS_TIMEOUT_MS = 1_500;
const MAX_DIRTY_CACHE_ROOTS = 16;
const NO_LISTING: WorkspaceListing = { entries: [], complete: true, source: "readdir" };

interface DirtyPathsCacheEntry {
  root: string;
  paths: ReadonlySet<string>;
  loadedAt: number;
}

const dirtyPathsCache = new Map<string, DirtyPathsCacheEntry>();

interface WorkspaceIndex {
  root: string;
  listing: WorkspaceListing;
  loadedAt: number;
  revision: number;
  failed?: string;
}

const probeKeyOf = (root: string, revision: number, query: string): string => `${root}\0${revision}\0${query}`;

function wantsProbe(listing: WorkspaceListing, normalized: string): boolean {
  if (listing.complete || listing.source !== "readdir") return false;
  if (!normalized || normalized.endsWith("/") || normalized.includes("\0")) return false;
  const lower = normalized.toLowerCase();
  return !listing.entries.some((entry) => (entry.lowerPath ?? entry.path.toLowerCase()) === lower);
}

interface ActiveMentionMatches {
  mention: ActiveMention;
  matches: WorkspaceEntry[];
  range?: MentionRange;
}

interface MentionMatchResult {
  matches: WorkspaceEntry[];
  range?: MentionRange;
}

interface PromptDropdownOptions {
  state: InputState;
  availableCommands: readonly AvailableCommand[];
  workspaceRoot?: string;
  sessionKey?: string;
  listWorkspaceEntries: (root: string) => Promise<WorkspaceListing>;
  probeWorkspacePath?: (root: string, query: string) => Promise<WorkspaceEntry | null>;
  readWorkspaceFileLineCount?: (root: string, relPath: string) => Promise<number | null>;
  suggestDirectories?: (root: string, query: string) => Promise<string[]>;
  readWorkingTreeStatus?: (folder: string, budgetMs?: number) => Promise<WorkingTreeStatus>;
  fileIcons: FileIconMode;
  commitState: (state: InputState) => void;
  resetInput: (state: InputState) => void;
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  onSubmitState?: (next: InputState) => void;
  slashFilter?: ((name: string) => boolean) | undefined;
}

export function usePromptDropdown({
  state,
  availableCommands,
  workspaceRoot,
  sessionKey,
  listWorkspaceEntries,
  probeWorkspacePath,
  readWorkspaceFileLineCount = defaultReadWorkspaceFileLineCount,
  suggestDirectories = defaultSuggestWorkspaceDirectories,
  readWorkingTreeStatus,
  fileIcons,
  commitState,
  resetInput,
  onSubmit,
  onSubmitState,
  slashFilter,
}: PromptDropdownOptions): {
  items: DropdownItem[];
  selectedIndex: number;
  emptyLabel: string | undefined;
  handleEscape: (current: InputState) => boolean;
  handleEnter: (current: InputState) => boolean;
  handleTab: (current: InputState) => void;
  handleArrow: (current: InputState, direction: -1 | 1, shift: boolean) => boolean;
} {
  const [index, setIndex] = useState<WorkspaceIndex | null>(null);
  const indexRef = useRef<WorkspaceIndex | null>(null);
  const rootRef = useRef(workspaceRoot);
  rootRef.current = workspaceRoot;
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
  const probing = useRef(false);
  const waiting = useRef<(() => void) | null>(null);
  const [probeResult, setProbeResult] = useState<{
    key: string;
    hit: WorkspaceEntry | null;
    literal: boolean;
  } | null>(null);
  const [lineCountState, setLineCountState] = useState<{ key: string; count: number | null } | null>(null);
  const [dirSuggestState, setDirSuggestState] = useState<{ key: string; dirs: string[] } | null>(null);
  const dirSuggestRef = useRef<{ key: string; dirs: string[] } | null>(null);
  dirSuggestRef.current = dirSuggestState;
  const dirSuggestTokenRef = useRef(0);
  const [dirtyState, setDirtyState] = useState<{ root: string; paths: ReadonlySet<string> } | null>(null);
  const dirtyStateRef = useRef<{ root: string; paths: ReadonlySet<string> } | null>(null);
  dirtyStateRef.current = dirtyState;
  const dirtyInFlightRef = useRef(new Map<string, number>());
  const dirtyRequestCountRef = useRef(0);
  const matchCacheRef = useRef<{
    index: WorkspaceIndex | null;
    query: string;
    probe: typeof probeResult;
    dirty: ReadonlySet<string> | undefined;
    result: MentionMatchResult;
  } | null>(null);

  const indexFor = useCallback(
    (idx: WorkspaceIndex | null): WorkspaceIndex | null => (idx !== null && idx.root === workspaceRoot ? idx : null),
    [workspaceRoot],
  );
  const dirtyFor = useCallback(
    (state: { root: string; paths: ReadonlySet<string> } | null): ReadonlySet<string> | undefined =>
      state !== null && state.root === workspaceRoot && state.paths.size > 0 ? state.paths : undefined,
    [workspaceRoot],
  );

  const matchesFor = useCallback(
    (idx: WorkspaceIndex | null, query: string, dirty?: ReadonlySet<string>): MentionMatchResult => {
      const current = indexFor(idx);
      const cached = matchCacheRef.current;
      if (
        cached &&
        cached.index === current &&
        cached.query === query &&
        cached.probe === probeResult &&
        cached.dirty === dirty
      ) {
        return cached.result;
      }
      const listing = current?.listing ?? NO_LISTING;
      const parsed = parseMentionRange(query);
      const hasRangeSyntax = parsed.range !== undefined || parsed.partialRange === true;
      const exactLiteralInListing = hasRangeSyntax && hasExactListingPath(listing, parsed.literalQuery);
      let matches = matchWorkspaceListing(
        listing,
        query,
        MAX_MENTION_RESULTS,
        dirty ? { dirtyPaths: dirty } : undefined,
      );
      let literalProbeHit = false;
      if (current && wantsProbe(listing, parsed.literalQuery)) {
        const key = probeKeyOf(current.root, current.revision, parsed.literalQuery);
        const hit = probeResult?.key === key ? probeResult.hit : null;
        if (hit) {
          literalProbeHit = hasRangeSyntax && probeResult!.literal;
          matches = literalProbeHit
            ? [hit]
            : [hit, ...matches.filter((m) => m.path !== hit.path || m.isDir !== hit.isDir)].slice(
                0,
                MAX_MENTION_RESULTS,
              );
        }
      }
      const range = exactLiteralInListing || literalProbeHit ? undefined : parsed.range;
      const result: MentionMatchResult = range ? { matches, range } : { matches };
      matchCacheRef.current = { index: current, query, probe: probeResult, dirty, result };
      return result;
    },
    [indexFor, probeResult],
  );

  const suggestions = useMemo(
    () => getSlashSuggestions(state.value, availableCommands, slashFilter),
    [state.value, availableCommands, slashFilter],
  );
  const skillQuery = useMemo(
    () => (slashFilter !== undefined || suggestions.length > 0 ? null : parseLeadingSkillQuery(state.value)),
    [slashFilter, suggestions.length, state.value],
  );
  const skillSuggestions = useMemo(
    () => (skillQuery !== null ? buildSkillSuggestions(skillQuery, availableCommands) : []),
    [skillQuery, availableCommands],
  );
  const rawSlashArg = useMemo(
    () =>
      suggestions.length > 0 || skillQuery !== null ? null : getActiveSlashArg(state.value, state.cursor, slashFilter),
    [suggestions.length, skillQuery, state.value, state.cursor, slashFilter],
  );

  const isDropdownSuppressed = (current: Pick<InputState, "dropdownDismissed" | "literalInput">): boolean =>
    current.dropdownDismissed || current.literalInput;
  const stateSuppressed = isDropdownSuppressed(state);

  const dirSuggestKey =
    !stateSuppressed && rawSlashArg?.kind === "add-dir" && workspaceRoot !== undefined
      ? `${sessionKey ?? ""}\0${workspaceRoot}\0${rawSlashArg.dirRawQuery ?? ""}`
      : null;

  useEffect(() => {
    if (dirSuggestKey === null || workspaceRoot === undefined || rawSlashArg?.kind !== "add-dir") {
      setDirSuggestState(null);
      return;
    }
    const token = ++dirSuggestTokenRef.current;
    const targetRoot = workspaceRoot;
    const targetQuery = rawSlashArg.dirRawQuery ?? "";
    let active = true;
    void suggestDirectories(targetRoot, targetQuery).then(
      (dirs) => {
        if (!active || !mountedRef.current || dirSuggestTokenRef.current !== token) return;
        const next = { key: dirSuggestKey, dirs };
        dirSuggestRef.current = next;
        setDirSuggestState(next);
      },
      () => {
        if (!active || !mountedRef.current || dirSuggestTokenRef.current !== token) return;
        const next = { key: dirSuggestKey, dirs: [] };
        dirSuggestRef.current = next;
        setDirSuggestState(next);
      },
    );
    return () => {
      active = false;
    };
  }, [dirSuggestKey, workspaceRoot, rawSlashArg?.kind, rawSlashArg?.dirRawQuery, suggestDirectories]);

  const resolveSlashArg = useCallback(
    (current: InputState, dirState: { key: string; dirs: string[] } | null): ActiveSlashArg | null => {
      if (current.dropdownDismissed || current.literalInput) return null;
      const base = getActiveSlashArg(current.value, current.cursor, slashFilter);
      if (!base) return null;
      if (base.kind === "static") return base;
      if (workspaceRoot === undefined) return null;
      const key = `${sessionKey ?? ""}\0${workspaceRoot}\0${base.dirRawQuery ?? ""}`;
      if (!dirState || dirState.key !== key || dirState.dirs.length === 0) return null;
      return {
        ...base,
        candidates: dirState.dirs.map(
          (dir): SlashArgCandidate => ({
            value: dir,
            isDirPath: true,
          }),
        ),
      };
    },
    [slashFilter, workspaceRoot, sessionKey],
  );

  const slashArg = useMemo(
    () => (suggestions.length > 0 ? null : resolveSlashArg(state, dirSuggestState)),
    [suggestions.length, state, dirSuggestState, resolveSlashArg],
  );

  const activeDirtyPaths = dirtyFor(dirtyState);
  const mentionState = useMemo(
    () =>
      suggestions.length > 0 || skillQuery !== null || slashArg !== null
        ? null
        : getActiveMention(state.value, state.cursor, workspaceRoot, (q) => matchesFor(index, q, activeDirtyPaths)),
    [
      suggestions.length,
      skillQuery,
      slashArg,
      state.value,
      state.cursor,
      workspaceRoot,
      index,
      activeDirtyPaths,
      matchesFor,
    ],
  );

  const parsedMention = mentionState && !stateSuppressed ? parseMentionRange(mentionState.mention.query) : null;
  const literalQuery = parsedMention?.literalQuery ?? "";
  const pathQuery = parsedMention?.pathQuery ?? "";
  const hasRangeSyntax =
    parsedMention !== null && (parsedMention.range !== undefined || parsedMention.partialRange === true);
  const probeRoot = indexFor(index)?.root;
  const probeWantsLiteral = index !== null && wantsProbe(index.listing, literalQuery);
  const probeWantsPath =
    probeWantsLiteral && hasRangeSyntax && pathQuery !== literalQuery && wantsProbe(index.listing, pathQuery);
  const probeKey =
    index && probeRoot && probeWorkspacePath && probeWantsLiteral
      ? probeKeyOf(probeRoot, index.revision, literalQuery)
      : null;
  const probePending = probeKey !== null && probeResult?.key !== probeKey;
  useEffect(() => {
    if (probeKey === null || !probeRoot || !probeWorkspacePath) return;
    let current = true;
    const start = () => {
      probing.current = true;
      const settle = (hit: WorkspaceEntry | null, literal: boolean) => {
        probing.current = false;
        if (current) setProbeResult({ key: probeKey, hit, literal });
        const next = waiting.current;
        waiting.current = null;
        next?.();
      };
      const run = async (): Promise<void> => {
        const literal = await probeWorkspacePath(probeRoot, literalQuery).catch(() => null);
        if (!current || literal || !probeWantsPath) {
          settle(literal, Boolean(literal) && hasRangeSyntax);
          return;
        }
        const hit = await probeWorkspacePath(probeRoot, pathQuery).catch(() => null);
        settle(hit, false);
      };
      void run();
    };
    if (probing.current) waiting.current = start;
    else start();
    return () => {
      current = false;
      waiting.current = null;
      setProbeResult(null);
    };
  }, [probeKey, probeRoot, literalQuery, pathQuery, probeWantsPath, hasRangeSyntax, probeWorkspacePath]);

  useEffect(() => {
    if (!mentionState || stateSuppressed || workspaceRoot === undefined) {
      return;
    }
    const current = indexRef.current;
    const query = mentionState.mention.query;
    if (current !== null && current.root === workspaceRoot) {
      if (
        current.failed !== undefined ? current.failed === query : Date.now() - current.loadedAt < WORKSPACE_REFRESH_MS
      ) {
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
        return;
      }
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
  }, [mentionState, stateSuppressed, workspaceRoot, listWorkspaceEntries]);

  useEffect(() => {
    if (!mentionState || stateSuppressed || workspaceRoot === undefined) {
      return;
    }
    const root = workspaceRoot;
    const useSharedCache = readWorkingTreeStatus === undefined;
    if (useSharedCache) {
      const cached = dirtyPathsCache.get(root);
      if (cached && Date.now() - cached.loadedAt < WORKSPACE_REFRESH_MS) {
        if (dirtyStateRef.current?.root !== root || dirtyStateRef.current.paths !== cached.paths) {
          const next = { root, paths: cached.paths };
          dirtyStateRef.current = next;
          setDirtyState(next);
        }
        return;
      }
    } else if (dirtyStateRef.current?.root === root) {
      return;
    }
    if (dirtyInFlightRef.current.has(root)) {
      return;
    }
    const token = ++dirtyRequestCountRef.current;
    dirtyInFlightRef.current.set(root, token);
    const reader = readWorkingTreeStatus ?? defaultReadWorkingTreeStatus;
    const settle = (paths: ReadonlySet<string>): void => {
      if (!mountedRef.current || dirtyInFlightRef.current.get(root) !== token) {
        return;
      }
      dirtyInFlightRef.current.delete(root);
      if (useSharedCache) {
        dirtyPathsCache.set(root, { root, paths, loadedAt: Date.now() });
        if (dirtyPathsCache.size > MAX_DIRTY_CACHE_ROOTS) {
          dirtyPathsCache.delete(dirtyPathsCache.keys().next().value!);
        }
      }
      if (rootRef.current !== root) {
        return;
      }
      const next = { root, paths };
      dirtyStateRef.current = next;
      setDirtyState(next);
    };
    void reader(root, DIRTY_STATUS_TIMEOUT_MS).then(
      (status) => {
        if (status.kind === "repo") {
          settle(normalizeDirtyPathsForWorkspace(status.root, status.files, root));
        } else {
          settle(new Set());
        }
      },
      () => settle(new Set()),
    );
  }, [mentionState, stateSuppressed, workspaceRoot, readWorkingTreeStatus]);

  const getCurrentSuggestions = (current: InputState): SlashSuggestion[] =>
    isDropdownSuppressed(current) ? [] : getSlashSuggestions(current.value, availableCommands, slashFilter);
  const getCurrentSkillSuggestions = (
    current: InputState,
    currentSuggestions: readonly SlashSuggestion[],
  ): { query: string; matches: SlashSuggestion[] } | null => {
    if (isDropdownSuppressed(current) || slashFilter !== undefined || currentSuggestions.length > 0) {
      return null;
    }
    const q = parseLeadingSkillQuery(current.value);
    if (q === null) return null;
    return { query: q, matches: buildSkillSuggestions(q, availableCommands) };
  };
  const getCurrentSlashArg = (
    current: InputState,
    currentSuggestions: readonly SlashSuggestion[],
    currentSkills: { query: string; matches: SlashSuggestion[] } | null,
  ): ActiveSlashArg | null =>
    currentSuggestions.length > 0 || currentSkills !== null ? null : resolveSlashArg(current, dirSuggestRef.current);
  const getCurrentMention = (
    current: InputState,
    currentSuggestions: readonly SlashSuggestion[],
    currentSkills: { query: string; matches: SlashSuggestion[] } | null,
    currentSlashArg: ActiveSlashArg | null,
  ): ActiveMentionMatches | null =>
    isDropdownSuppressed(current) || currentSuggestions.length > 0 || currentSkills !== null || currentSlashArg !== null
      ? null
      : getActiveMention(current.value, current.cursor, workspaceRoot, (q) =>
          matchesFor(indexRef.current, q, dirtyFor(dirtyStateRef.current)),
        );

  const applyMentionCompletion = (
    current: InputState,
    mention: ActiveMention,
    entry: WorkspaceEntry,
    range?: MentionRange,
  ): void => {
    const insertion = formatMentionInsertion(entry, range);
    const after = current.value.slice(mention.end);
    const tail = insertion.endsWith(" ") && after.startsWith(" ") ? after.slice(1) : after;
    const nextValue = current.value.slice(0, mention.start) + insertion + tail;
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
    const currentSkills = getCurrentSkillSuggestions(current, currentSuggestions);
    const currentSlashArg = getCurrentSlashArg(current, currentSuggestions, currentSkills);
    const currentMention = getCurrentMention(current, currentSuggestions, currentSkills, currentSlashArg);
    if (
      currentSuggestions.length === 0 &&
      currentSkills === null &&
      currentSlashArg === null &&
      currentMention === null
    ) {
      return false;
    }
    commitState({ ...current, dropdownDismissed: true });
    return true;
  };

  const handleEnter = (current: InputState): boolean => {
    const currentSuggestions = getCurrentSuggestions(current);
    const currentSkills = getCurrentSkillSuggestions(current, currentSuggestions);
    const currentSlashArg = getCurrentSlashArg(current, currentSuggestions, currentSkills);
    const currentMention = getCurrentMention(current, currentSuggestions, currentSkills, currentSlashArg);
    const selected =
      currentSuggestions.length > 0
        ? currentSuggestions[wrapIndex(current.suggestionIndex, currentSuggestions.length)]
        : undefined;
    if (selected) {
      const typed = current.value.trim();
      if (typed === "/" && !current.suggestionNavigated) {
        return true;
      }
      if (!current.suggestionNavigated && selected.aliases?.includes(typed.slice(1).toLowerCase())) {
        onSubmit(typed);
        return true;
      }
      if (selected.destructive && typed.toLowerCase() !== `/${selected.name}`) {
        const name = `/${selected.name}`;
        resetInput({ ...EMPTY_STATE, value: name, cursor: name.length });
      } else if (selected.pickerKind || !selected.hint) {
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
    if (currentSkills && currentSkills.matches.length > 0) {
      const typed = current.value.trim();
      if (typed === "$" && !current.suggestionNavigated) {
        return true;
      }
      const chosenSkill = currentSkills.matches[wrapIndex(current.suggestionIndex, currentSkills.matches.length)]!;
      if (chosenSkill.hint) {
        const completed = `/${chosenSkill.name} `;
        resetInput({
          ...EMPTY_STATE,
          value: completed,
          cursor: completed.length,
          selectionAnchor: null,
          suggestionIndex: 0,
          images: [],
        });
      } else {
        onSubmit(`/${chosenSkill.name}`);
      }
      return true;
    }
    if (currentSlashArg && currentSlashArg.candidates.length > 0) {
      if (!current.suggestionNavigated && (currentSlashArg.query.length === 0 || currentSlashArg.allowSubmitAsTyped)) {
        return false;
      }
      const chosen = currentSlashArg.candidates[wrapIndex(current.suggestionIndex, currentSlashArg.candidates.length)]!;
      const applied = applySlashArgCompletion(current.value, currentSlashArg, chosen, "enter");
      const nextState: InputState = {
        ...current,
        value: applied.value,
        cursor: applied.cursor,
        selectionAnchor: null,
        suggestionIndex: 0,
      };
      if (applied.shouldSubmit) {
        if (onSubmitState) onSubmitState(nextState);
        else onSubmit(applied.value);
      } else {
        commitState(nextState);
      }
      return true;
    }
    const selectedMention =
      currentMention && currentMention.matches.length > 0
        ? currentMention.matches[wrapIndex(current.suggestionIndex, currentMention.matches.length)]
        : undefined;
    if (currentMention && selectedMention) {
      applyMentionCompletion(current, currentMention.mention, selectedMention, currentMention.range);
      return true;
    }
    return false;
  };

  const handleTab = (current: InputState): void => {
    const currentSuggestions = getCurrentSuggestions(current);
    const currentSkills = getCurrentSkillSuggestions(current, currentSuggestions);
    const currentSlashArg = getCurrentSlashArg(current, currentSuggestions, currentSkills);
    const currentMention = getCurrentMention(current, currentSuggestions, currentSkills, currentSlashArg);
    const selected =
      currentSuggestions.length > 0
        ? currentSuggestions[wrapIndex(current.suggestionIndex, currentSuggestions.length)]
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
    if (currentSkills && currentSkills.matches.length > 0) {
      const chosenSkill = currentSkills.matches[wrapIndex(current.suggestionIndex, currentSkills.matches.length)]!;
      const completed = `/${chosenSkill.name} `;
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
    if (currentSlashArg && currentSlashArg.candidates.length > 0) {
      const chosen = currentSlashArg.candidates[wrapIndex(current.suggestionIndex, currentSlashArg.candidates.length)]!;
      const applied = applySlashArgCompletion(current.value, currentSlashArg, chosen, "tab");
      commitState({
        ...current,
        value: applied.value,
        cursor: applied.cursor,
        selectionAnchor: null,
        suggestionIndex: 0,
      });
      return;
    }
    const selectedMention =
      currentMention && currentMention.matches.length > 0
        ? currentMention.matches[wrapIndex(current.suggestionIndex, currentMention.matches.length)]
        : undefined;
    if (currentMention && selectedMention) {
      applyMentionCompletion(current, currentMention.mention, selectedMention, currentMention.range);
    }
  };

  const handleArrow = (current: InputState, direction: -1 | 1, shift: boolean): boolean => {
    if (shift) {
      return false;
    }
    const currentSuggestions = getCurrentSuggestions(current);
    const currentSkills = getCurrentSkillSuggestions(current, currentSuggestions);
    const currentSlashArg = getCurrentSlashArg(current, currentSuggestions, currentSkills);
    const currentMention = getCurrentMention(current, currentSuggestions, currentSkills, currentSlashArg);
    const activeCount =
      currentSuggestions.length > 0
        ? currentSuggestions.length
        : currentSkills !== null
          ? currentSkills.matches.length
          : currentSlashArg !== null
            ? currentSlashArg.candidates.length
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

  const activeSuggestions = stateSuppressed ? [] : suggestions;
  const activeSkills = stateSuppressed || activeSuggestions.length > 0 ? [] : skillSuggestions;
  const activeSlashArgs =
    stateSuppressed || activeSuggestions.length > 0 || skillQuery !== null ? [] : (slashArg?.candidates ?? []);
  const activeMentions =
    stateSuppressed || activeSuggestions.length > 0 || skillQuery !== null || activeSlashArgs.length > 0
      ? []
      : (mentionState?.matches ?? []);
  const activeRange =
    stateSuppressed || activeSuggestions.length > 0 || skillQuery !== null || activeSlashArgs.length > 0
      ? undefined
      : mentionState?.range;
  const activeCount =
    activeSuggestions.length > 0
      ? activeSuggestions.length
      : activeSkills.length > 0
        ? activeSkills.length
        : activeSlashArgs.length > 0
          ? activeSlashArgs.length
          : activeMentions.length;
  const emptySkillQuery =
    !stateSuppressed && activeSuggestions.length === 0 && skillQuery !== null && activeSkills.length === 0
      ? skillQuery
      : null;
  const emptyMention =
    !stateSuppressed &&
    activeSuggestions.length === 0 &&
    emptySkillQuery === null &&
    activeSlashArgs.length === 0 &&
    mentionState?.matches.length === 0
      ? mentionState.mention
      : null;
  const shownIndex = indexFor(index);
  const emptyLabel =
    emptySkillQuery !== null
      ? getSlashSuggestionCatalog(availableCommands).skills.length === 0
        ? "No skills advertised in this session"
        : `No skills match "${emptySkillQuery}"`
      : emptyMention === null
        ? undefined
        : shownIndex === null || probePending
          ? "Indexing files…"
          : shownIndex.listing.complete
            ? `No files match "${emptyMention.query}"`
            : `No indexed file matches "${emptyMention.query}" (the index is incomplete)`;
  const selectedIndex = activeCount > 0 ? wrapIndex(state.suggestionIndex, activeCount) : 0;

  const highlightedEntry = activeSuggestions.length === 0 ? activeMentions[selectedIndex] : undefined;
  const highlightedFilePath =
    !probePending && activeRange !== undefined && highlightedEntry !== undefined && !highlightedEntry.isDir
      ? highlightedEntry.path
      : null;
  const lineCountKey =
    highlightedFilePath !== null && workspaceRoot !== undefined ? `${workspaceRoot}\0${highlightedFilePath}` : null;
  useEffect(() => {
    if (lineCountKey === null || workspaceRoot === undefined || highlightedFilePath === null) {
      setLineCountState(null);
      return;
    }
    let active = true;
    void readWorkspaceFileLineCount(workspaceRoot, highlightedFilePath).then(
      (count) => {
        if (active) setLineCountState({ key: lineCountKey, count });
      },
      () => {
        if (active) setLineCountState({ key: lineCountKey, count: null });
      },
    );
    return () => {
      active = false;
    };
  }, [lineCountKey, workspaceRoot, highlightedFilePath, readWorkspaceFileLineCount]);

  const highlightedLineCount =
    lineCountKey !== null && lineCountState?.key === lineCountKey ? lineCountState.count : undefined;
  const highlightQuery =
    mentionState && !stateSuppressed && activeSuggestions.length === 0 && activeSlashArgs.length === 0
      ? normalizeMentionQuery(activeRange !== undefined || parsedMention?.partialRange ? pathQuery : literalQuery)
      : "";
  const items = useMemo<DropdownItem[]>(() => {
    if (activeSuggestions.length > 0) {
      return activeSuggestions.map((command) => ({
        id: command.name,
        label: stripTerminalControls(formatSlashCommandLabel(command)),
        description: stripTerminalControls(command.description),
        ...(state.value === "/" ? { group: SLASH_GROUP_LABELS[command.group] } : {}),
      }));
    }
    if (activeSkills.length > 0) {
      return activeSkills.map((skill) => ({
        id: skill.name,
        label: stripTerminalControls(`$${skill.name}${skill.hint ? ` <${skill.hint}>` : ""}`),
        description: stripTerminalControls(skill.description),
        ...(state.value === "$" ? { group: SLASH_GROUP_LABELS.skills } : {}),
      }));
    }
    if (activeSlashArgs.length > 0) {
      return activeSlashArgs.map((candidate) => {
        if (candidate.isDirPath) {
          const icon = iconForPath(candidate.value, fileIcons, true);
          const displayPath = candidate.value.endsWith("/") ? candidate.value : `${candidate.value}/`;
          return {
            id: candidate.value,
            label: stripTerminalControls(icon.length > 0 ? `${icon} ${displayPath}` : displayPath),
          };
        }
        return {
          id: candidate.value,
          label: stripTerminalControls(candidate.value),
          ...(candidate.description ? { description: stripTerminalControls(candidate.description) } : {}),
        };
      });
    }
    return activeMentions.map((entry, entryIndex) => {
      const icon = iconForPath(entry.path, fileIcons, entry.isDir);
      const displayPath = entry.isDir ? `${entry.path}/` : entry.path;
      const cleanPrefix = icon.length > 0 ? stripTerminalControls(`${icon} `) : "";
      const cleanPath = stripTerminalControls(displayPath);
      const label = `${cleanPrefix}${cleanPath}`;
      const matched = highlightQuery.length > 0 ? fuzzyMatch(highlightQuery, cleanPath) : null;
      const matchIndices =
        matched && matched.indices.length > 0
          ? cleanPrefix.length > 0
            ? matched.indices.map((idx) => idx + cleanPrefix.length)
            : matched.indices
          : undefined;
      if (activeRange === undefined || entry.isDir) {
        return { id: displayPath, label, ...(matchIndices ? { matchIndices } : {}) };
      }
      const rangeDescription = formatMentionRangeDescription(
        activeRange,
        entryIndex === selectedIndex ? highlightedLineCount : undefined,
      );
      return { id: displayPath, label, ...(matchIndices ? { matchIndices } : {}), ...rangeDescription };
    });
  }, [
    activeSuggestions,
    activeSkills,
    activeSlashArgs,
    activeMentions,
    activeRange,
    highlightQuery,
    selectedIndex,
    highlightedLineCount,
    fileIcons,
    state.value,
  ]);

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
  filter?: (name: string) => boolean,
): SlashSuggestion[] {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }
  const suggestions = buildSlashSuggestions(value.slice(1), availableCommands);
  return filter ? suggestions.filter((suggestion) => filter(suggestion.name)) : suggestions;
}

function getActiveMention(
  value: string,
  cursor: number,
  workspaceRoot: string | undefined,
  match: (query: string) => MentionMatchResult,
): ActiveMentionMatches | null {
  if (workspaceRoot === undefined) {
    return null;
  }
  const mention = findActiveMention(value, cursor);
  if (!mention) {
    return null;
  }
  const result = match(mention.query);
  return { mention, matches: result.matches, ...(result.range ? { range: result.range } : {}) };
}

function formatMentionRangeDescription(
  range: MentionRange,
  lineCount: number | null | undefined,
): { description: string; descriptionTone?: "warning" } {
  const rangeText =
    range.end !== undefined && range.end !== range.start ? `lines ${range.start}-${range.end}` : `line ${range.start}`;
  if (lineCount === undefined) {
    return { description: rangeText };
  }
  if (lineCount === null) {
    return { description: `${rangeText} · line count unknown` };
  }
  const maxLine = range.end ?? range.start;
  if (maxLine > lineCount) {
    return { description: `${rangeText} · file has ${lineCount} lines`, descriptionTone: "warning" };
  }
  return { description: `${rangeText} of ${lineCount}` };
}

function completionFor(suggestion: SlashSuggestion): string {
  return suggestion.pickerKind ? `/${suggestion.name}` : `/${suggestion.name} `;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}
