import type { SessionId } from "../../domain/ids.js";
import type { OpenedOverlay, Overlay } from "./overlay.js";

export type InteractionOwner =
  "too-small" | "overlay" | "permission" | "ask-question" | "search" | "queue" | "shell" | "prompt";

export const ALL_INTERACTION_OWNERS: readonly InteractionOwner[] = [
  "too-small",
  "overlay",
  "permission",
  "ask-question",
  "search",
  "queue",
  "shell",
  "prompt",
];

export interface EffectStamp {
  readonly epoch: number;
  readonly sessionId: SessionId | null;
  readonly requestId: string | null;
  readonly turnId: string | null;
}

export interface EffectValidationTarget {
  readonly mounted: boolean;
  readonly epoch: number;
  readonly sessionId: SessionId | null;
  readonly permissionRequestId: string | null;
  readonly askQuestionId: string | null;
  readonly turnId: string | null;
}

export interface InteractionFacts {
  readonly sessionId: SessionId | null;
  readonly turnId: string | null;
  readonly tooSmall: boolean;
  readonly permissionRequestId: string | null;
  readonly askQuestionId: string | null;
  readonly isTurnRunning: boolean;
  readonly hasActiveBackgroundTasks: boolean;
  readonly hasRunningLocalCommand: boolean;
  readonly activeQueueLength?: number;
  readonly queueVisible?: boolean;
  readonly mouseEnabled: boolean;
  readonly chordKeys: boolean;
}

export interface InteractionSearchState {
  readonly sessionId: SessionId;
}

export interface InteractionChordState {
  readonly armed: boolean;
  readonly sessionId: SessionId | null;
  readonly turnId: string | null;
}

export interface InteractionState {
  readonly sessionId: SessionId | null;
  readonly overlay: OpenedOverlay | null;
  readonly nextOverlayInstanceId: number;
  readonly search: InteractionSearchState | null;
  readonly queueSessionId: SessionId | null;
  readonly shellSessionId: SessionId | null;
  readonly chord: InteractionChordState;
  readonly epoch: number;
}

export interface InteractionCapabilities {
  readonly owner: InteractionOwner;
  readonly effectiveOverlay: OpenedOverlay | null;
  readonly hasBlockingOverlay: boolean;
  readonly showTooSmall: boolean;
  readonly showSetup: boolean;
  readonly showSessions: boolean;
  readonly renderOverlay: OpenedOverlay | null;
  readonly renderPermission: boolean;
  readonly renderAskQuestion: boolean;
  readonly scrollKeysActive: boolean;
  readonly mouseScrollActive: boolean;
  readonly transcriptShortcutsActive: boolean;
  readonly searchBarVisible: boolean;
  readonly queueActive: boolean;
  readonly promptActive: boolean;
  readonly shellActive: boolean;
  readonly chordEnabled: boolean;
  readonly ctrlCClearsDraft: boolean;
  readonly ctrlCClearsAskOther: boolean;
}

export type UiEffect =
  | { readonly kind: "clear_banner_error"; readonly stamp: EffectStamp }
  | { readonly kind: "capture_scroll"; readonly query: string; readonly stamp: EffectStamp }
  | { readonly kind: "restore_scroll"; readonly stamp: EffectStamp }
  | { readonly kind: "close_search"; readonly restoreScroll: boolean; readonly stamp: EffectStamp }
  | { readonly kind: "arm_chord"; readonly stamp: EffectStamp }
  | { readonly kind: "disarm_chord"; readonly stamp: EffectStamp }
  | { readonly kind: "stop_local_command"; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_turn"; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_background_tasks"; readonly stamp: EffectStamp }
  | { readonly kind: "resolve_permission"; readonly optionId: string; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_permission"; readonly stamp: EffectStamp }
  | { readonly kind: "submit_ask_question"; readonly answerText: string; readonly stamp: EffectStamp }
  | { readonly kind: "dismiss_ask_question"; readonly stamp: EffectStamp };

export type InteractionEvent =
  | { readonly kind: "reconcile" }
  | {
      readonly kind: "open_overlay";
      readonly overlay: Overlay;
      readonly clearBanner?: boolean;
      readonly preserveInstance?: boolean;
    }
  | { readonly kind: "close_overlay"; readonly clearBanner?: boolean }
  | { readonly kind: "open_search"; readonly query?: string }
  | { readonly kind: "close_search"; readonly restoreScroll: boolean }
  | { readonly kind: "toggle_search" }
  | { readonly kind: "open_search_tool_view"; readonly overlay: Extract<Overlay, { kind: "tool_view" }> }
  | { readonly kind: "focus_queue" }
  | { readonly kind: "blur_queue" }
  | { readonly kind: "enter_shell"; readonly restore?: boolean }
  | { readonly kind: "exit_shell" }
  | { readonly kind: "arm_chord" }
  | { readonly kind: "disarm_chord" }
  | { readonly kind: "chord_timeout"; readonly stamp: EffectStamp }
  | { readonly kind: "prompt_escape"; readonly localConsumed: boolean }
  | {
      readonly kind: "permission_select";
      readonly optionId: string;
      readonly sessionId?: SessionId;
      readonly requestId?: string;
    }
  | { readonly kind: "permission_cancel"; readonly sessionId?: SessionId; readonly requestId?: string }
  | {
      readonly kind: "ask_question_submit";
      readonly answerText: string;
      readonly sessionId?: SessionId;
      readonly requestId?: string;
    }
  | { readonly kind: "ask_question_dismiss"; readonly sessionId?: SessionId; readonly requestId?: string };

export interface InteractionTransitionResult {
  readonly state: InteractionState;
  readonly effects: readonly UiEffect[];
}

const DISARMED_CHORD: InteractionChordState = { armed: false, sessionId: null, turnId: null };

function assertNeverOwner(owner: never): never {
  throw new Error(`Unhandled InteractionOwner: ${String(owner)}`);
}

export function createInitialInteractionState(options: {
  firstLaunch: boolean;
  sessionId?: SessionId | null;
}): InteractionState {
  return {
    sessionId: options.sessionId ?? null,
    overlay: options.firstLaunch ? { kind: "setup", firstLaunch: true, instanceId: 1 } : null,
    nextOverlayInstanceId: options.firstLaunch ? 2 : 1,
    search: null,
    queueSessionId: null,
    shellSessionId: null,
    chord: DISARMED_CHORD,
    epoch: 0,
  };
}

export function isFullscreenOverlay(overlay: Overlay | null): boolean {
  return overlay?.kind === "setup" || overlay?.kind === "sessions";
}

export function doesOverlayYield(
  overlay: Overlay | null,
  facts: Pick<InteractionFacts, "sessionId" | "permissionRequestId" | "askQuestionId">,
): boolean {
  if (overlay?.kind !== "tool_view") {
    return false;
  }
  const askingUser = facts.permissionRequestId !== null || facts.askQuestionId !== null;
  return askingUser || overlay.target.sessionId !== facts.sessionId;
}

export function resolveEffectiveOverlay<T extends Overlay>(
  overlay: T | null,
  facts: Pick<InteractionFacts, "sessionId" | "permissionRequestId" | "askQuestionId">,
): T | null {
  return doesOverlayYield(overlay, facts) ? null : overlay;
}

export function isSearchActiveForFacts(
  search: InteractionSearchState | null,
  facts: Pick<InteractionFacts, "sessionId" | "permissionRequestId" | "askQuestionId">,
): boolean {
  if (search === null || facts.sessionId === null) {
    return false;
  }
  if (facts.permissionRequestId !== null || facts.askQuestionId !== null) {
    return false;
  }
  return search.sessionId === facts.sessionId;
}

function canFocusQueue(facts: Pick<InteractionFacts, "sessionId" | "activeQueueLength" | "queueVisible">): boolean {
  return facts.sessionId !== null && (facts.activeQueueLength ?? 0) > 0 && facts.queueVisible !== false;
}

export function deriveInteractionOwner(
  state: Pick<InteractionState, "overlay" | "search" | "queueSessionId" | "shellSessionId">,
  facts: Pick<
    InteractionFacts,
    "sessionId" | "tooSmall" | "permissionRequestId" | "askQuestionId" | "activeQueueLength" | "queueVisible"
  >,
): InteractionOwner {
  const effectiveOverlay = resolveEffectiveOverlay(state.overlay, facts);
  if (isFullscreenOverlay(effectiveOverlay)) {
    return "overlay";
  }
  if (facts.sessionId !== null && facts.tooSmall) {
    return "too-small";
  }
  if (effectiveOverlay !== null) {
    return "overlay";
  }
  if (facts.sessionId !== null && facts.permissionRequestId !== null) {
    return "permission";
  }
  if (facts.sessionId !== null && facts.askQuestionId !== null) {
    return "ask-question";
  }
  if (isSearchActiveForFacts(state.search, facts)) {
    return "search";
  }
  if (canFocusQueue(facts) && state.queueSessionId === facts.sessionId) {
    return "queue";
  }
  if (facts.sessionId !== null && state.shellSessionId === facts.sessionId) {
    return "shell";
  }
  return "prompt";
}

export function canPromptHandleInput(owner: InteractionOwner): boolean {
  switch (owner) {
    case "prompt":
    case "shell":
      return true;
    case "too-small":
    case "overlay":
    case "permission":
    case "ask-question":
    case "search":
    case "queue":
      return false;
    default:
      return assertNeverOwner(owner);
  }
}

export function canTranscriptSearchHandleKey(owner: InteractionOwner): boolean {
  switch (owner) {
    case "search":
    case "queue":
    case "shell":
    case "prompt":
      return true;
    case "too-small":
    case "overlay":
    case "permission":
    case "ask-question":
      return false;
    default:
      return assertNeverOwner(owner);
  }
}

export function isChordAllowedForOwner(owner: InteractionOwner, chordKeys: boolean): boolean {
  switch (owner) {
    case "prompt":
      return chordKeys;
    case "too-small":
    case "overlay":
    case "permission":
    case "ask-question":
    case "search":
    case "queue":
    case "shell":
      return false;
    default:
      return assertNeverOwner(owner);
  }
}

export function isStandaloneShellTrigger(
  input: string,
  key: { ctrl?: boolean; meta?: boolean },
  isEmptyDraft: boolean,
  owner: InteractionOwner,
  shellEnabled: boolean,
): boolean {
  return shellEnabled && owner === "prompt" && isEmptyDraft && !key.ctrl && !key.meta && input === "!";
}

export function deriveInteractionCapabilities(
  state: Pick<InteractionState, "overlay" | "search" | "queueSessionId" | "shellSessionId">,
  facts: Pick<
    InteractionFacts,
    | "sessionId"
    | "tooSmall"
    | "permissionRequestId"
    | "askQuestionId"
    | "activeQueueLength"
    | "queueVisible"
    | "mouseEnabled"
    | "chordKeys"
  >,
): InteractionCapabilities {
  const effectiveOverlay = resolveEffectiveOverlay(state.overlay, facts);
  const askingUser = facts.permissionRequestId !== null || facts.askQuestionId !== null;
  const hasBlockingOverlay = effectiveOverlay !== null || askingUser;
  const owner = deriveInteractionOwner(state, facts);
  const base: InteractionCapabilities = {
    owner,
    effectiveOverlay,
    hasBlockingOverlay,
    showTooSmall: false,
    showSetup: false,
    showSessions: false,
    renderOverlay: null,
    renderPermission: false,
    renderAskQuestion: false,
    scrollKeysActive: false,
    mouseScrollActive: false,
    transcriptShortcutsActive: false,
    searchBarVisible: false,
    queueActive: false,
    promptActive: false,
    shellActive: false,
    chordEnabled: false,
    ctrlCClearsDraft: false,
    ctrlCClearsAskOther: false,
  };

  switch (owner) {
    case "too-small":
      return { ...base, showTooSmall: true };
    case "overlay":
      return {
        ...base,
        showSetup: effectiveOverlay?.kind === "setup",
        showSessions: effectiveOverlay?.kind === "sessions",
        renderOverlay: effectiveOverlay,
      };
    case "permission":
      return { ...base, renderPermission: true };
    case "ask-question":
      return {
        ...base,
        renderAskQuestion: true,
        scrollKeysActive: true,
        mouseScrollActive: facts.mouseEnabled,
        ctrlCClearsAskOther: true,
      };
    case "search":
      return {
        ...base,
        scrollKeysActive: true,
        mouseScrollActive: facts.mouseEnabled,
        transcriptShortcutsActive: true,
        searchBarVisible: true,
      };
    case "queue":
      return {
        ...base,
        scrollKeysActive: true,
        mouseScrollActive: facts.mouseEnabled,
        transcriptShortcutsActive: true,
        queueActive: true,
      };
    case "shell":
      return {
        ...base,
        scrollKeysActive: true,
        mouseScrollActive: facts.mouseEnabled,
        transcriptShortcutsActive: true,
        promptActive: true,
        shellActive: true,
        ctrlCClearsDraft: true,
      };
    case "prompt":
      return {
        ...base,
        scrollKeysActive: true,
        mouseScrollActive: facts.mouseEnabled,
        transcriptShortcutsActive: true,
        promptActive: true,
        chordEnabled: facts.chordKeys && facts.sessionId !== null,
        ctrlCClearsDraft: true,
      };
    default:
      return assertNeverOwner(owner);
  }
}

export function isEffectStampCurrent(stamp: EffectStamp, target: EffectValidationTarget): boolean {
  if (!target.mounted) {
    return false;
  }
  if (stamp.epoch !== target.epoch) {
    return false;
  }
  if (stamp.sessionId !== null && stamp.sessionId !== target.sessionId) {
    return false;
  }
  if (
    stamp.requestId !== null &&
    stamp.requestId !== target.permissionRequestId &&
    stamp.requestId !== target.askQuestionId
  ) {
    return false;
  }
  if (stamp.turnId !== null && stamp.turnId !== target.turnId) {
    return false;
  }
  return true;
}

function makeStamp(
  epoch: number,
  sessionId: SessionId | null,
  requestId: string | null = null,
  turnId: string | null = null,
): EffectStamp {
  return { epoch, sessionId, requestId, turnId };
}

function shouldDisarmChord(
  chord: InteractionChordState,
  owner: InteractionOwner,
  facts: Pick<InteractionFacts, "sessionId" | "turnId" | "chordKeys">,
): boolean {
  if (!chord.armed) {
    return false;
  }
  if (!isChordAllowedForOwner(owner, facts.chordKeys)) {
    return true;
  }
  if (chord.sessionId !== facts.sessionId) {
    return true;
  }
  return facts.turnId !== null && facts.turnId !== chord.turnId;
}

export function isChordArmedForFacts(
  state: Pick<InteractionState, "overlay" | "search" | "queueSessionId" | "shellSessionId" | "chord">,
  facts: Pick<
    InteractionFacts,
    | "sessionId"
    | "turnId"
    | "tooSmall"
    | "permissionRequestId"
    | "askQuestionId"
    | "activeQueueLength"
    | "queueVisible"
    | "chordKeys"
  >,
): boolean {
  return state.chord.armed && !shouldDisarmChord(state.chord, deriveInteractionOwner(state, facts), facts);
}

function openSearchTransition(
  state: InteractionState,
  facts: InteractionFacts,
  query: string,
): InteractionTransitionResult {
  if (facts.sessionId === null) {
    return { state, effects: [] };
  }
  const nextEpoch = state.epoch + 1;
  const disarmingChord = state.chord.armed;
  const nextState: InteractionState = {
    ...state,
    sessionId: facts.sessionId,
    search: { sessionId: facts.sessionId },
    queueSessionId: null,
    chord: disarmingChord ? DISARMED_CHORD : state.chord,
    epoch: nextEpoch,
  };
  const stamp = makeStamp(nextEpoch, facts.sessionId);
  const effects: UiEffect[] = [];
  if (disarmingChord) {
    effects.push({ kind: "disarm_chord", stamp });
  }
  effects.push({ kind: "capture_scroll", query, stamp });
  return { state: nextState, effects };
}

function closeSearchTransition(
  state: InteractionState,
  facts: InteractionFacts,
  restoreScroll: boolean,
): InteractionTransitionResult {
  const nextEpoch = state.epoch + 1;
  const nextState: InteractionState = {
    ...state,
    sessionId: facts.sessionId,
    search: null,
    epoch: nextEpoch,
  };
  const stamp = makeStamp(nextEpoch, facts.sessionId);
  const effects: UiEffect[] = [];
  if (restoreScroll) {
    effects.push({ kind: "restore_scroll", stamp });
  }
  effects.push({ kind: "close_search", restoreScroll, stamp });
  return { state: nextState, effects };
}

function resolveRequestTransition(
  state: InteractionState,
  facts: InteractionFacts,
  previousOwner: InteractionOwner,
  expectedOwner: "permission" | "ask-question",
  activeRequestId: string | null,
  eventSessionId: SessionId | undefined,
  eventRequestId: string | undefined,
  buildEffect: (stamp: EffectStamp) => UiEffect,
): InteractionTransitionResult {
  if (previousOwner !== expectedOwner || facts.sessionId === null || activeRequestId === null) {
    return { state, effects: [] };
  }
  if (eventSessionId !== undefined && eventSessionId !== facts.sessionId) {
    return { state, effects: [] };
  }
  if (eventRequestId !== undefined && eventRequestId !== activeRequestId) {
    return { state, effects: [] };
  }
  const nextEpoch = state.epoch + 1;
  const nextState: InteractionState = { ...state, epoch: nextEpoch };
  const stamp = makeStamp(nextEpoch, facts.sessionId, activeRequestId, null);
  return {
    state: nextState,
    effects: [{ kind: "clear_banner_error", stamp }, buildEffect(stamp)],
  };
}

export function transitionInteraction(
  state: InteractionState,
  event: InteractionEvent,
  facts: InteractionFacts,
): InteractionTransitionResult {
  const previousOwner = deriveInteractionOwner(state, facts);

  switch (event.kind) {
    case "reconcile": {
      let nextOverlay = state.overlay;
      if (
        ((nextOverlay?.kind === "diff" || nextOverlay?.kind === "restore") && state.sessionId !== facts.sessionId) ||
        (nextOverlay !== null && doesOverlayYield(nextOverlay, facts))
      ) {
        nextOverlay = null;
      } else if (
        state.sessionId !== null &&
        facts.sessionId === null &&
        nextOverlay !== null &&
        !isFullscreenOverlay(nextOverlay)
      ) {
        nextOverlay = null;
      }

      let nextSearch = state.search;
      let closingSearch = false;
      if (nextSearch !== null && !isSearchActiveForFacts(nextSearch, facts)) {
        nextSearch = null;
        closingSearch = true;
      }

      let nextShellSessionId = state.shellSessionId;
      if (state.sessionId !== facts.sessionId) {
        if (state.shellSessionId !== null && state.shellSessionId !== facts.sessionId) {
          nextShellSessionId = null;
        }
      } else if (facts.sessionId === null && state.shellSessionId !== null) {
        nextShellSessionId = null;
      }

      let nextQueueSessionId = state.queueSessionId;
      if (nextQueueSessionId !== null && (!canFocusQueue(facts) || nextQueueSessionId !== facts.sessionId)) {
        nextQueueSessionId = null;
      }

      const tentativeState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: nextOverlay,
        search: nextSearch,
        queueSessionId: nextQueueSessionId,
        shellSessionId: nextShellSessionId,
      };
      const tentativeOwner = deriveInteractionOwner(tentativeState, facts);
      if (nextQueueSessionId !== null && tentativeOwner !== "queue") {
        nextQueueSessionId = null;
      }

      let nextChord = state.chord;
      let disarmingChord = false;
      if (shouldDisarmChord(state.chord, tentativeOwner, facts)) {
        nextChord = DISARMED_CHORD;
        disarmingChord = true;
      }

      const stateChanged =
        state.sessionId !== facts.sessionId ||
        nextOverlay !== state.overlay ||
        nextSearch !== state.search ||
        nextQueueSessionId !== state.queueSessionId ||
        nextShellSessionId !== state.shellSessionId ||
        nextChord !== state.chord;

      if (!stateChanged) {
        return { state, effects: [] };
      }

      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        sessionId: facts.sessionId,
        overlay: nextOverlay,
        nextOverlayInstanceId: state.nextOverlayInstanceId,
        search: nextSearch,
        queueSessionId: nextQueueSessionId,
        shellSessionId: nextShellSessionId,
        chord: nextChord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (closingSearch) {
        effects.push({ kind: "close_search", restoreScroll: false, stamp });
      }
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      return { state: nextState, effects };
    }

    case "open_overlay": {
      if (doesOverlayYield(event.overlay, facts)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const reuseInstance =
        event.preserveInstance === true && state.overlay !== null && state.overlay.kind === event.overlay.kind;
      const instanceId = reuseInstance ? state.overlay!.instanceId : state.nextOverlayInstanceId;
      const nextOverlayInstanceId = reuseInstance ? state.nextOverlayInstanceId : state.nextOverlayInstanceId + 1;
      const openedOverlay: OpenedOverlay = { ...event.overlay, instanceId };
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: openedOverlay,
        nextOverlayInstanceId,
        queueSessionId: null,
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (event.clearBanner) {
        effects.push({ kind: "clear_banner_error", stamp });
      }
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      return { state: nextState, effects };
    }

    case "close_overlay": {
      if (state.overlay === null && !event.clearBanner) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: null,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: nextState,
        effects: event.clearBanner ? [{ kind: "clear_banner_error", stamp }] : [],
      };
    }

    case "toggle_search": {
      if (facts.sessionId === null || !canTranscriptSearchHandleKey(previousOwner)) {
        return { state, effects: [] };
      }
      return previousOwner === "search"
        ? closeSearchTransition(state, facts, false)
        : openSearchTransition(state, facts, "");
    }

    case "open_search": {
      if (facts.sessionId === null || !canTranscriptSearchHandleKey(previousOwner)) {
        return { state, effects: [] };
      }
      return openSearchTransition(state, facts, event.query ?? "");
    }

    case "close_search": {
      if (previousOwner !== "search" || state.search === null) {
        return { state, effects: [] };
      }
      return closeSearchTransition(state, facts, event.restoreScroll);
    }

    case "open_search_tool_view": {
      if (previousOwner !== "search" || doesOverlayYield(event.overlay, facts)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const openedOverlay: OpenedOverlay = { ...event.overlay, instanceId: state.nextOverlayInstanceId };
      return {
        state: {
          ...state,
          sessionId: facts.sessionId,
          overlay: openedOverlay,
          nextOverlayInstanceId: state.nextOverlayInstanceId + 1,
          epoch: nextEpoch,
        },
        effects: [],
      };
    }

    case "focus_queue": {
      if (previousOwner !== "prompt" || !canFocusQueue(facts)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        queueSessionId: facts.sessionId,
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: nextState,
        effects: disarmingChord ? [{ kind: "disarm_chord", stamp }] : [],
      };
    }

    case "blur_queue": {
      if (state.queueSessionId === null) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          sessionId: facts.sessionId,
          queueSessionId: null,
          epoch: state.epoch + 1,
        },
        effects: [],
      };
    }

    case "enter_shell": {
      if (facts.sessionId === null || (!event.restore && previousOwner !== "prompt")) {
        return { state, effects: [] };
      }
      if (state.shellSessionId === facts.sessionId) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        queueSessionId: null,
        shellSessionId: facts.sessionId,
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: nextState,
        effects: disarmingChord ? [{ kind: "disarm_chord", stamp }] : [],
      };
    }

    case "exit_shell": {
      if (state.shellSessionId === null) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          sessionId: facts.sessionId,
          shellSessionId: null,
          epoch: state.epoch + 1,
        },
        effects: [],
      };
    }

    case "arm_chord": {
      if (facts.sessionId === null || !isChordAllowedForOwner(previousOwner, facts.chordKeys)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        chord: { armed: true, sessionId: facts.sessionId, turnId: facts.turnId },
        epoch: nextEpoch,
      };
      // Leave turnId unstamped on the chord timeout so an ending cancelled turn keeps the chord alive;
      // a newly started turn disarms via reconcile and bumps epoch.
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return { state: nextState, effects: [{ kind: "arm_chord", stamp }] };
    }

    case "disarm_chord": {
      if (!state.chord.armed) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: { ...state, chord: DISARMED_CHORD, epoch: nextEpoch },
        effects: [{ kind: "disarm_chord", stamp }],
      };
    }

    case "chord_timeout": {
      const target: EffectValidationTarget = {
        mounted: true,
        epoch: state.epoch,
        sessionId: facts.sessionId,
        permissionRequestId: facts.permissionRequestId,
        askQuestionId: facts.askQuestionId,
        turnId: facts.turnId,
      };
      if (!state.chord.armed || !isEffectStampCurrent(event.stamp, target)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: { ...state, chord: DISARMED_CHORD, epoch: nextEpoch },
        effects: [{ kind: "disarm_chord", stamp }],
      };
    }

    case "prompt_escape": {
      if (!canPromptHandleInput(previousOwner) || event.localConsumed || facts.sessionId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = { ...state, epoch: nextEpoch };
      if (facts.hasRunningLocalCommand) {
        return {
          state: nextState,
          effects: [{ kind: "stop_local_command", stamp: makeStamp(nextEpoch, facts.sessionId) }],
        };
      }
      if (facts.isTurnRunning) {
        return {
          state: nextState,
          effects: [{ kind: "cancel_turn", stamp: makeStamp(nextEpoch, facts.sessionId, null, facts.turnId) }],
        };
      }
      if (facts.hasActiveBackgroundTasks) {
        return {
          state: nextState,
          effects: [{ kind: "cancel_background_tasks", stamp: makeStamp(nextEpoch, facts.sessionId) }],
        };
      }
      return { state, effects: [] };
    }

    case "permission_select":
      return resolveRequestTransition(
        state,
        facts,
        previousOwner,
        "permission",
        facts.permissionRequestId,
        event.sessionId,
        event.requestId,
        (stamp) => ({ kind: "resolve_permission", optionId: event.optionId, stamp }),
      );

    case "permission_cancel":
      return resolveRequestTransition(
        state,
        facts,
        previousOwner,
        "permission",
        facts.permissionRequestId,
        event.sessionId,
        event.requestId,
        (stamp) => ({ kind: "cancel_permission", stamp }),
      );

    case "ask_question_submit":
      return resolveRequestTransition(
        state,
        facts,
        previousOwner,
        "ask-question",
        facts.askQuestionId,
        event.sessionId,
        event.requestId,
        (stamp) => ({ kind: "submit_ask_question", answerText: event.answerText, stamp }),
      );

    case "ask_question_dismiss":
      return resolveRequestTransition(
        state,
        facts,
        previousOwner,
        "ask-question",
        facts.askQuestionId,
        event.sessionId,
        event.requestId,
        (stamp) => ({ kind: "dismiss_ask_question", stamp }),
      );
  }
}
