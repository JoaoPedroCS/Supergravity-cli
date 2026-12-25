import type { SessionId } from "../../domain/ids.js";
import type { Overlay } from "./overlay.js";

export type InteractionOwner = "too-small" | "overlay" | "permission" | "ask-question" | "search" | "shell" | "prompt";

export const ALL_INTERACTION_OWNERS: readonly InteractionOwner[] = [
  "too-small",
  "overlay",
  "permission",
  "ask-question",
  "search",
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
  readonly overlay: Overlay | null;
  readonly search: InteractionSearchState | null;
  readonly shellSessionId: SessionId | null;
  readonly chord: InteractionChordState;
  readonly epoch: number;
}

export interface InteractionCapabilities {
  readonly owner: InteractionOwner;
  readonly effectiveOverlay: Overlay | null;
  readonly hasBlockingOverlay: boolean;
  readonly showTooSmall: boolean;
  readonly showSetup: boolean;
  readonly showSessions: boolean;
  readonly renderOverlay: Overlay | null;
  readonly renderPermission: boolean;
  readonly renderAskQuestion: boolean;
  readonly scrollKeysActive: boolean;
  readonly mouseScrollActive: boolean;
  readonly transcriptShortcutsActive: boolean;
  readonly searchBarVisible: boolean;
  readonly promptActive: boolean;
  readonly shellActive: boolean;
  readonly chordEnabled: boolean;
  readonly ctrlCClearsDraft: boolean;
  readonly ctrlCClearsAskOther: boolean;
}

export type UiEffect =
  | {
      readonly kind: "focus_owner";
      readonly owner: InteractionOwner;
      readonly previousOwner: InteractionOwner;
      readonly stamp: EffectStamp;
    }
  | { readonly kind: "clear_banner_error"; readonly stamp: EffectStamp }
  | { readonly kind: "show_notice"; readonly message: string; readonly stamp: EffectStamp }
  | { readonly kind: "capture_scroll"; readonly query: string; readonly stamp: EffectStamp }
  | { readonly kind: "restore_scroll"; readonly stamp: EffectStamp }
  | { readonly kind: "close_search"; readonly restoreScroll: boolean; readonly stamp: EffectStamp }
  | { readonly kind: "arm_chord"; readonly stamp: EffectStamp }
  | { readonly kind: "disarm_chord"; readonly stamp: EffectStamp }
  | { readonly kind: "park_shell"; readonly fromSessionId: SessionId; readonly stamp: EffectStamp }
  | { readonly kind: "restore_shell"; readonly toSessionId: SessionId; readonly stamp: EffectStamp }
  | { readonly kind: "stop_local_command"; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_turn"; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_background_tasks"; readonly stamp: EffectStamp }
  | { readonly kind: "resolve_permission"; readonly optionId: string; readonly stamp: EffectStamp }
  | { readonly kind: "cancel_permission"; readonly stamp: EffectStamp }
  | { readonly kind: "submit_ask_question"; readonly answerText: string; readonly stamp: EffectStamp }
  | { readonly kind: "dismiss_ask_question"; readonly stamp: EffectStamp };

export type InteractionEvent =
  | { readonly kind: "reconcile" }
  | { readonly kind: "open_overlay"; readonly overlay: Overlay; readonly clearBanner?: boolean }
  | { readonly kind: "close_overlay"; readonly clearBanner?: boolean }
  | { readonly kind: "open_search"; readonly query?: string }
  | { readonly kind: "close_search"; readonly restoreScroll: boolean }
  | { readonly kind: "toggle_search" }
  | { readonly kind: "open_search_tool_view"; readonly overlay: Extract<Overlay, { kind: "tool_view" }> }
  | { readonly kind: "enter_shell"; readonly restore?: boolean }
  | { readonly kind: "exit_shell" }
  | { readonly kind: "arm_chord"; readonly notice?: string }
  | { readonly kind: "disarm_chord" }
  | { readonly kind: "chord_timeout"; readonly stamp: EffectStamp }
  | { readonly kind: "prompt_escape"; readonly localConsumed: boolean }
  | { readonly kind: "permission_select"; readonly optionId: string }
  | { readonly kind: "permission_cancel" }
  | { readonly kind: "ask_question_submit"; readonly answerText: string }
  | { readonly kind: "ask_question_dismiss" };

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
    overlay: options.firstLaunch ? { kind: "setup", firstLaunch: true } : null,
    search: null,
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

export function resolveEffectiveOverlay(
  overlay: Overlay | null,
  facts: Pick<InteractionFacts, "sessionId" | "permissionRequestId" | "askQuestionId">,
): Overlay | null {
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

export function deriveInteractionOwner(
  state: Pick<InteractionState, "overlay" | "search" | "shellSessionId">,
  facts: Pick<InteractionFacts, "sessionId" | "tooSmall" | "permissionRequestId" | "askQuestionId">,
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
      return false;
    default:
      return assertNeverOwner(owner);
  }
}

export function canTranscriptSearchHandleKey(owner: InteractionOwner): boolean {
  switch (owner) {
    case "search":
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
  state: Pick<InteractionState, "overlay" | "search" | "shellSessionId">,
  facts: Pick<
    InteractionFacts,
    "sessionId" | "tooSmall" | "permissionRequestId" | "askQuestionId" | "mouseEnabled" | "chordKeys"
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

export function transitionInteraction(
  state: InteractionState,
  event: InteractionEvent,
  facts: InteractionFacts,
): InteractionTransitionResult {
  const previousOwner =
    event.kind === "reconcile" && state.sessionId !== facts.sessionId
      ? deriveInteractionOwner(state, { ...facts, sessionId: state.sessionId })
      : deriveInteractionOwner(state, facts);

  switch (event.kind) {
    case "reconcile": {
      let nextOverlay = state.overlay;
      if (nextOverlay !== null && doesOverlayYield(nextOverlay, facts)) {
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
      let parkFromSessionId: SessionId | null = null;
      let restoreToSessionId: SessionId | null = null;
      if (state.sessionId !== facts.sessionId) {
        if (state.sessionId !== null && state.shellSessionId === state.sessionId) {
          parkFromSessionId = state.sessionId;
          nextShellSessionId = null;
        } else if (state.shellSessionId !== null && state.shellSessionId !== facts.sessionId) {
          nextShellSessionId = null;
        }
        if (facts.sessionId !== null) {
          restoreToSessionId = facts.sessionId;
        }
      } else if (facts.sessionId === null && state.shellSessionId !== null) {
        nextShellSessionId = null;
      }

      const tentativeState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: nextOverlay,
        search: nextSearch,
        shellSessionId: nextShellSessionId,
      };
      const tentativeOwner = deriveInteractionOwner(tentativeState, facts);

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
        nextShellSessionId !== state.shellSessionId ||
        nextChord !== state.chord;

      if (!stateChanged && !closingSearch && !parkFromSessionId && !restoreToSessionId && !disarmingChord) {
        return { state, effects: [] };
      }

      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        sessionId: facts.sessionId,
        overlay: nextOverlay,
        search: nextSearch,
        shellSessionId: nextShellSessionId,
        chord: nextChord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (closingSearch) {
        effects.push({ kind: "close_search", restoreScroll: false, stamp });
      }
      if (parkFromSessionId !== null) {
        effects.push({ kind: "park_shell", fromSessionId: parkFromSessionId, stamp });
      }
      if (restoreToSessionId !== null) {
        effects.push({ kind: "restore_shell", toSessionId: restoreToSessionId, stamp });
      }
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "open_overlay": {
      if (doesOverlayYield(event.overlay, facts)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: event.overlay,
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
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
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
      const effects: UiEffect[] = [];
      if (event.clearBanner) {
        effects.push({ kind: "clear_banner_error", stamp });
      }
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "toggle_search": {
      if (facts.sessionId === null || !canTranscriptSearchHandleKey(previousOwner)) {
        return { state, effects: [] };
      }
      if (previousOwner === "search") {
        const nextEpoch = state.epoch + 1;
        const nextState: InteractionState = {
          ...state,
          sessionId: facts.sessionId,
          search: null,
          epoch: nextEpoch,
        };
        const stamp = makeStamp(nextEpoch, facts.sessionId);
        const nextOwner = deriveInteractionOwner(nextState, facts);
        const effects: UiEffect[] = [{ kind: "close_search", restoreScroll: false, stamp }];
        if (nextOwner !== previousOwner) {
          effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
        }
        return { state: nextState, effects };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        search: { sessionId: facts.sessionId },
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      effects.push({ kind: "capture_scroll", query: "", stamp });
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "open_search": {
      if (facts.sessionId === null || !canTranscriptSearchHandleKey(previousOwner)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const disarmingChord = state.chord.armed;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        search: { sessionId: facts.sessionId },
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      effects.push({ kind: "capture_scroll", query: event.query ?? "", stamp });
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "close_search": {
      if (previousOwner !== "search" || state.search === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        search: null,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (event.restoreScroll) {
        effects.push({ kind: "restore_scroll", stamp });
      }
      effects.push({ kind: "close_search", restoreScroll: event.restoreScroll, stamp });
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "open_search_tool_view": {
      if (previousOwner !== "search" || doesOverlayYield(event.overlay, facts)) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        overlay: event.overlay,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return {
        state: nextState,
        effects: [{ kind: "focus_owner", owner: "overlay", previousOwner, stamp }],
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
        shellSessionId: facts.sessionId,
        chord: disarmingChord ? DISARMED_CHORD : state.chord,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const effects: UiEffect[] = [];
      if (disarmingChord) {
        effects.push({ kind: "disarm_chord", stamp });
      }
      const nextOwner = deriveInteractionOwner(nextState, facts);
      if (nextOwner !== previousOwner) {
        effects.push({ kind: "focus_owner", owner: nextOwner, previousOwner, stamp });
      }
      return { state: nextState, effects };
    }

    case "exit_shell": {
      if (state.shellSessionId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        sessionId: facts.sessionId,
        shellSessionId: null,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      const nextOwner = deriveInteractionOwner(nextState, facts);
      return {
        state: nextState,
        effects: nextOwner !== previousOwner ? [{ kind: "focus_owner", owner: nextOwner, previousOwner, stamp }] : [],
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
      const effects: UiEffect[] = [{ kind: "arm_chord", stamp }];
      if (event.notice) {
        effects.push({ kind: "show_notice", message: event.notice, stamp });
      }
      return { state: nextState, effects };
    }

    case "disarm_chord": {
      if (!state.chord.armed) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = {
        ...state,
        chord: DISARMED_CHORD,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return { state: nextState, effects: [{ kind: "disarm_chord", stamp }] };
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
      const nextState: InteractionState = {
        ...state,
        chord: DISARMED_CHORD,
        epoch: nextEpoch,
      };
      const stamp = makeStamp(nextEpoch, facts.sessionId);
      return { state: nextState, effects: [{ kind: "disarm_chord", stamp }] };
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

    case "permission_select": {
      if (previousOwner !== "permission" || facts.sessionId === null || facts.permissionRequestId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = { ...state, epoch: nextEpoch };
      const stamp = makeStamp(nextEpoch, facts.sessionId, facts.permissionRequestId, null);
      return {
        state: nextState,
        effects: [
          { kind: "clear_banner_error", stamp },
          { kind: "resolve_permission", optionId: event.optionId, stamp },
        ],
      };
    }

    case "permission_cancel": {
      if (previousOwner !== "permission" || facts.sessionId === null || facts.permissionRequestId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = { ...state, epoch: nextEpoch };
      const stamp = makeStamp(nextEpoch, facts.sessionId, facts.permissionRequestId, null);
      return {
        state: nextState,
        effects: [
          { kind: "clear_banner_error", stamp },
          { kind: "cancel_permission", stamp },
        ],
      };
    }

    case "ask_question_submit": {
      if (previousOwner !== "ask-question" || facts.sessionId === null || facts.askQuestionId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = { ...state, epoch: nextEpoch };
      const stamp = makeStamp(nextEpoch, facts.sessionId, facts.askQuestionId, null);
      return {
        state: nextState,
        effects: [
          { kind: "clear_banner_error", stamp },
          { kind: "submit_ask_question", answerText: event.answerText, stamp },
        ],
      };
    }

    case "ask_question_dismiss": {
      if (previousOwner !== "ask-question" || facts.sessionId === null || facts.askQuestionId === null) {
        return { state, effects: [] };
      }
      const nextEpoch = state.epoch + 1;
      const nextState: InteractionState = { ...state, epoch: nextEpoch };
      const stamp = makeStamp(nextEpoch, facts.sessionId, facts.askQuestionId, null);
      return {
        state: nextState,
        effects: [
          { kind: "clear_banner_error", stamp },
          { kind: "dismiss_ask_question", stamp },
        ],
      };
    }
  }
}
