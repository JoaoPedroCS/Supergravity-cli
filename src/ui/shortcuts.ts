import type { KeyHint } from "./KeyHints.js";

/**
 * Canonical key labels shared between `SHORTCUTS` (Help / search) and `KeyHints`
 * across every overlay, so key naming stays consistent in one place.
 */
export const KEYS = {
  upDown: "↑/↓",
  leftRight: "←/→",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  enter: "Enter",
  esc: "Esc",
  tab: "Tab",
  shiftTab: "Shift+Tab",
  space: "Space",
  pgUpDn: "PgUp/PgDn",
  homeEnd: "Home/End",
  ctrlHome: "Ctrl+Home",
  ctrlEnd: "Ctrl+End",
  ctrlO: "Ctrl+O",
  ctrlT: "Ctrl+T",
  ctrlR: "Ctrl+R",
  ctrlS: "Ctrl+S",
  ctrlU: "Ctrl+U",
  ctrlX: "Ctrl+X",
  ctrlEnter: "Ctrl+Enter",
  slash: "/",
  question: "?",
  brackets: "[ ]",
  yn: "y/n",
} as const;

export interface Shortcut {
  keys: string;
  action: string;
  /** Words that describe the action apart from its key, so search survives a key change. */
  terms?: string;
  /** The short label a hint line puts after the keys (`[ ] calls`). */
  hint?: string;
}

/**
 * Every key the app answers to, by action. Help, search and every hint line that names a
 * key read it from here, so moving a key is a one-string change.
 */
export const SHORTCUTS = {
  // Editing
  lineBreak: { keys: "Shift+Enter / Alt+Enter / \\+Enter", action: "Insert a line break", terms: "newline multiline" },
  deleteWordBack: { keys: "Ctrl+W / Alt+Backspace", action: "Delete the previous word" },
  deleteWordForward: { keys: "Alt+D", action: "Delete the next word" },
  deleteToLineEdge: { keys: "Ctrl+U / Ctrl+K", action: "Delete to the start / end of the line" },
  deleteChar: { keys: "Ctrl+D / Delete", action: "Delete the character under the cursor" },
  yank: { keys: "Ctrl+Y", action: "Paste the text deleted last", terms: "yank kill ring" },
  selectText: { keys: "Shift+arrows", action: "Select text" },
  copySelection: { keys: "Ctrl+Shift+C", action: "Copy the selection", terms: "clipboard" },
  clearPrompt: { keys: "Ctrl+C", action: "Clear the prompt (↑ brings it back); twice to exit", terms: "quit stash" },
  // Navigation
  lineStartEnd: { keys: "Ctrl+A / Ctrl+E", action: "Start / end of the line" },
  rowStartEnd: { keys: "Home / End", action: "Start / end of the visual row (Shift selects)" },
  charBackForward: { keys: "Ctrl+B / Ctrl+F", action: "Back / forward one character" },
  wordBackForward: { keys: "Alt+B / Alt+F, Ctrl+← / Ctrl+→, Alt+← / Alt+→", action: "Back / forward one word" },
  historyArrows: { keys: "↑ / ↓", action: "Move between lines, then through prompt history" },
  historySearch: {
    keys: KEYS.ctrlR,
    action: "Search prompt history (Ctrl+R / ↑ older, Ctrl+S / ↓ newer)",
    terms: "reverse search recall",
  },
  agentsArrows: {
    keys: "← / →",
    action: "Open the Agents view (← on an empty prompt) / open a session",
    terms: "sessions switcher",
  },
  // Transcript
  scrollChat: { keys: KEYS.pgUpDn, action: "Scroll the chat", terms: "transcript page" },
  jumpOldest: { keys: KEYS.ctrlHome, action: "Jump to the start of the chat", terms: "transcript top" },
  jumpLatest: {
    keys: KEYS.ctrlEnd,
    action: "Jump to the latest output",
    terms: "transcript bottom tail follow",
    hint: "for latest",
  },
  expandTranscript: {
    keys: KEYS.ctrlO,
    action: "Expand or collapse thoughts, tool groups and diffs",
    terms: "transcript details",
  },
  find: { keys: KEYS.ctrlT, action: "Search the transcript or keep the current match", terms: "find" },
  findMove: { keys: KEYS.upDown, action: "Older / newer match (Enter goes older)", hint: "match" },
  findScope: { keys: KEYS.tab, action: "Cycle text, failures and edits (Shift+Tab reverses)", hint: "scope" },
  findExpand: { keys: KEYS.ctrlO, action: "Toggle only the matched entry" },
  findView: { keys: KEYS.right, action: "Open the matched call at this line", hint: "view" },
  findBack: { keys: KEYS.esc, action: "Return to the previous scroll position", hint: "back" },
  findClear: { keys: KEYS.ctrlU, action: "Clear the search query" },
  // Turns & queue
  submitOrQueue: { keys: KEYS.enter, action: "Send, or queue while a turn runs", terms: "submit queue" },
  forceSend: {
    keys: `${KEYS.ctrlX} ${KEYS.ctrlS} / ${KEYS.ctrlEnter}`,
    action: "Interrupt and send now",
    terms: "send now force interrupt queue chord",
    hint: "send now",
  },
  cancelTurn: {
    keys: `${KEYS.esc} / ${KEYS.ctrlX}`,
    action: "Cancel the running turn (Esc also cancels active background builders while idle)",
    terms: "stop interrupt background builders",
    hint: "interrupt",
  },
  localCommand: { keys: "!", action: "Run a local command from an empty prompt", terms: "shell terminal" },
  stopCommand: {
    keys: KEYS.esc,
    action: "Stop the local command before cancelling the turn",
    terms: "shell interrupt",
  },
  externalEditor: {
    keys: "Ctrl+G",
    action: "Edit the draft in $VISUAL / $EDITOR (never sends)",
    terms: "editor vim nano code compose",
  },
  recallQueued: {
    keys: KEYS.up,
    action: "Edit the last queued prompt when the prompt is empty",
    terms: "queue",
    hint: "edit",
  },
  resumeQueue: {
    keys: KEYS.enter,
    action: "Resume a paused queue when the prompt is empty",
    terms: "queue",
    hint: "sends next",
  },
  cycleMode: { keys: KEYS.shiftTab, action: "Cycle the permission mode", terms: "permissions" },
  // Input
  runCommand: { keys: KEYS.slash, action: "Run a command", terms: "slash" },
  mention: { keys: "@", action: "Mention a file or folder", terms: "path" },
  pasteClipboard: { keys: "Ctrl+V", action: "Paste an image or text from the clipboard", terms: "screenshot" },
  openHelp: { keys: KEYS.question, action: "Show commands and shortcuts (on an empty prompt)", terms: "help keys" },
  suspend: { keys: "Ctrl+Z", action: "Suspend to the shell; fg resumes (not on Windows)", terms: "background job" },
  redraw: { keys: "Ctrl+L", action: "Clear and redraw the screen", terms: "repaint refresh" },
  // Lists, pickers and settings
  listMove: {
    keys: `${KEYS.upDown} / Ctrl+P / Ctrl+N`,
    action: "Move in a list or picker",
    terms: "select picker menu",
  },
  listJump: {
    keys: `${KEYS.pgUpDn} / ${KEYS.homeEnd}`,
    action: "Page or jump to the ends of a list",
    terms: "picker menu",
  },
  listChoose: {
    keys: `${KEYS.enter} / ${KEYS.esc}`,
    action: "Choose / cancel in a picker",
    terms: "select picker menu",
  },
  settingsTabs: {
    keys: `${KEYS.tab} / ${KEYS.shiftTab}`,
    action: "Switch Settings tabs (r refreshes quota, t cycles the Stats range)",
    terms: "config usage stats",
  },
  // Agents view
  agentsNavigate: {
    keys: KEYS.upDown,
    action: "Move between sessions (on an empty draft)",
    terms: "agents select",
    hint: "navigate",
  },
  agentsOpen: {
    keys: `${KEYS.right}/${KEYS.enter}`,
    action: "Open the selected session (on an empty draft)",
    terms: "agents",
    hint: "open",
  },
  agentsCancel: {
    keys: KEYS.ctrlX,
    action: "Cancel the selected session's running turn",
    terms: "agents stop",
    hint: "cancel/close",
  },
  agentsClose: {
    keys: `${KEYS.ctrlX} twice`,
    action: "Close the selected session (second press within 2 s)",
    terms: "agents remove",
  },
  agentsBack: { keys: KEYS.esc, action: "Back to the chat (twice clears a draft)", terms: "agents", hint: "back" },
  // Tool call viewer (/view)
  viewScroll: {
    keys: `${KEYS.upDown} ${KEYS.pgUpDn} ${KEYS.homeEnd}`,
    action: "Scroll the tool call",
    terms: "view pager output",
    hint: "scroll",
  },
  viewCalls: { keys: KEYS.brackets, action: "Previous / next tool call", terms: "view pager", hint: "calls" },
  viewClose: { keys: KEYS.esc, action: "Close the tool call viewer", terms: "view pager", hint: "close" },
  // Changes (/diff)
  diffFiles: { keys: KEYS.upDown, action: "Move between changed files", terms: "diff changes", hint: "files" },
  diffBack: { keys: KEYS.left, action: "Return to the changed files", terms: "diff changes", hint: "files" },
  diffOpen: { keys: KEYS.enter, action: "Open the file's diff", terms: "diff changes", hint: "diff" },
  diffHunk: { keys: "n/p", action: "Next / previous hunk", terms: "diff changes hunk", hint: "hunk" },
  diffReload: { keys: "r", action: "Reload the changes", terms: "diff refresh", hint: "reload" },
  diffClose: { keys: KEYS.esc, action: "Close the changes view", terms: "diff", hint: "close" },
} as const satisfies Record<string, Shortcut>;

export type ShortcutId = keyof typeof SHORTCUTS;

export interface ShortcutGroup {
  title: string;
  ids: readonly ShortcutId[];
}

/** The shortcut groups help lists, in order. Every catalog id is in exactly one group. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "Editing",
    ids: [
      "lineBreak",
      "deleteWordBack",
      "deleteWordForward",
      "deleteToLineEdge",
      "deleteChar",
      "yank",
      "selectText",
      "copySelection",
      "clearPrompt",
      "externalEditor",
      "localCommand",
      "stopCommand",
    ],
  },
  {
    title: "Navigation",
    ids: [
      "lineStartEnd",
      "rowStartEnd",
      "charBackForward",
      "wordBackForward",
      "historyArrows",
      "historySearch",
      "agentsArrows",
    ],
  },
  { title: "Transcript", ids: ["scrollChat", "jumpOldest", "jumpLatest", "expandTranscript"] },
  {
    title: "Transcript search",
    ids: ["find", "findMove", "findScope", "findExpand", "findView", "findClear", "findBack"],
  },
  {
    title: "Turns & queue",
    ids: ["submitOrQueue", "forceSend", "cancelTurn", "recallQueued", "resumeQueue", "cycleMode"],
  },
  { title: "Input", ids: ["runCommand", "mention", "pasteClipboard", "openHelp", "suspend", "redraw"] },
  { title: "Lists and pickers", ids: ["listMove", "listJump", "listChoose", "settingsTabs"] },
  { title: "Agents view", ids: ["agentsNavigate", "agentsOpen", "agentsCancel", "agentsClose", "agentsBack"] },
  { title: "Tool call viewer (/view)", ids: ["viewScroll", "viewCalls", "viewClose"] },
  { title: "Changes (/diff)", ids: ["diffFiles", "diffOpen", "diffBack", "diffHunk", "diffReload", "diffClose"] },
];

/** Structured `{ keys, action }` items for `<KeyHints>` from catalog ids. */
export function shortcutHints(...ids: readonly ShortcutId[]): KeyHint[] {
  return ids.map((id) => {
    const shortcut: Shortcut = SHORTCUTS[id];
    return { keys: shortcut.keys, action: shortcut.hint ?? "" };
  });
}

/** `keys hint` for each id, joined as a hint line (`↑/↓ files · Enter diff`). */
export function keyHints(...ids: readonly ShortcutId[]): string {
  return ids
    .map((id) => {
      const shortcut: Shortcut = SHORTCUTS[id];
      return shortcut.hint ? `${shortcut.keys} ${shortcut.hint}` : shortcut.keys;
    })
    .join(" · ");
}
