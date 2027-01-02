import type { KeyHint } from "./KeyHints.js";

export const KEYS = {
  upDown: "↑/↓",
  leftRight: "←/→",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  enter: "Enter",
  esc: "Esc",
  altP: "Alt+P",
  altA: "Alt+A",
  compact: "c",
  fork: "f",
  clear: "x",
  tab: "Tab",
  shiftTab: "Shift+Tab",
  space: "Space",
  pgUpDn: "PgUp/PgDn",
  homeEnd: "Home/End",
  ctrlHome: "Ctrl+Home",
  ctrlEnd: "Ctrl+End",
  ctrlO: "Ctrl+O",
  ctrlP: "Ctrl+P",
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
  digits: "1-9",
} as const;

export interface Shortcut {
  keys: string;
  action: string;
  terms?: string;
  hint?: string;
}

export const SHORTCUTS = {
  lineBreak: { keys: "Shift+Enter / Alt+Enter / \\+Enter", action: "Insert a line break", terms: "newline multiline" },
  deleteWordBack: { keys: "Ctrl+W / Alt+Backspace", action: "Delete the previous word" },
  deleteWordForward: { keys: "Alt+D", action: "Delete the next word" },
  deleteToLineEdge: { keys: "Ctrl+U / Ctrl+K", action: "Delete to the start / end of the line" },
  deleteChar: { keys: "Ctrl+D / Delete", action: "Delete the character under the cursor" },
  undo: { keys: "Ctrl+_ / Alt+Z", action: "Undo the last prompt edit", terms: "revert history" },
  redo: { keys: "Alt+Shift+Z", action: "Redo the undone prompt edit", terms: "restore" },
  yank: { keys: "Ctrl+Y", action: "Paste the text deleted last", terms: "yank kill ring" },
  yankPop: { keys: "Alt+Y", action: "Cycle older kills after Ctrl+Y", terms: "kill ring paste" },
  stashDraft: { keys: "Alt+S", action: "Stash or swap the current draft", terms: "save pop buffer" },
  selectText: { keys: "Shift+arrows", action: "Select text" },
  copySelection: { keys: "Ctrl+Shift+C", action: "Copy the selection", terms: "clipboard" },
  clearPrompt: { keys: "Ctrl+C", action: "Clear the prompt (↑ brings it back); twice to exit", terms: "quit stash" },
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
  switchSessionSlot: {
    keys: "Alt+1–9",
    action: "Switch directly to open session 1–9",
    terms: "session switch jump slot",
  },
  switchSessionPrev: {
    keys: "Alt+0",
    action: "Switch to the previously active open session",
    terms: "session switch previous mru back",
  },
  switchSessionAttention: {
    keys: "Alt+A",
    action: "Jump to the next background session needing attention",
    terms: "session attention approval input error jump",
  },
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
  queueManage: {
    keys: "Alt+Q",
    action: "Focus the prompt queue on an empty prompt",
    terms: "queue manage focus",
    hint: "manage",
  },
  queueNavigate: {
    keys: KEYS.upDown,
    action: "Select a queued prompt",
    terms: "queue select",
    hint: "select",
  },
  queueEdit: {
    keys: `${KEYS.enter}/e`,
    action: "Pop the selected queued prompt into the composer",
    terms: "queue edit",
    hint: "edit",
  },
  queueDelete: {
    keys: "d/Del",
    action: "Remove the selected queued prompt",
    terms: "queue delete remove",
    hint: "delete",
  },
  queueReorder: {
    keys: "Shift+↑/↓",
    action: "Reorder the selected queued prompt",
    terms: "queue move reorder",
    hint: "reorder",
  },
  queuePause: {
    keys: "p",
    action: "Pause or resume the prompt queue",
    terms: "queue pause resume",
    hint: "pause",
  },
  queueForceSend: {
    keys: KEYS.ctrlEnter,
    action: "Interrupt and send the selected queued prompt now",
    terms: "queue send now force",
    hint: "send now",
  },
  queueClear: {
    keys: "c",
    action: "Clear all queued prompts",
    terms: "queue clear",
    hint: "clear",
  },
  queueExit: {
    keys: KEYS.esc,
    action: "Return focus from the queue to the prompt",
    terms: "queue back",
    hint: "back",
  },
  cycleMode: { keys: KEYS.shiftTab, action: "Cycle the permission mode", terms: "permissions" },
  runCommand: { keys: KEYS.slash, action: "Run a command", terms: "slash" },
  mention: { keys: "@", action: "Mention a file or folder", terms: "path" },
  pasteClipboard: { keys: "Ctrl+V", action: "Paste an image or text from the clipboard", terms: "screenshot" },
  openHelp: { keys: KEYS.question, action: "Show commands and shortcuts (on an empty prompt)", terms: "help keys" },
  commandPalette: {
    keys: KEYS.ctrlP,
    action: "Open the command palette (run commands and search shortcuts)",
    terms: "help palette commands",
  },
  suspend: { keys: "Ctrl+Z", action: "Suspend to the shell; fg resumes (not on Windows)", terms: "background job" },
  redraw: { keys: "Ctrl+L", action: "Clear and redraw the screen", terms: "repaint refresh" },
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
  listQuickPick: {
    keys: KEYS.digits,
    action: "Pick a visible option in approval, question, or copy modals",
    terms: "hotkey number digit select",
    hint: "pick",
  },
  settingsTabs: {
    keys: `${KEYS.tab} / ${KEYS.shiftTab}`,
    action: "Switch Settings tabs (r refreshes quota, t cycles the Stats range)",
    terms: "config usage stats",
  },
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
  viewScroll: {
    keys: `${KEYS.upDown} ${KEYS.pgUpDn} ${KEYS.homeEnd}`,
    action: "Scroll the tool call",
    terms: "view pager output",
    hint: "scroll",
  },
  viewCalls: { keys: KEYS.brackets, action: "Previous / next tool call", terms: "view pager", hint: "calls" },
  viewCopy: { keys: "c", action: "Copy the full tool output", terms: "view pager copy clipboard", hint: "copy" },
  viewQuote: {
    keys: "a",
    action: "Append the tool output to the prompt as a folded paste",
    terms: "view pager quote append attach",
    hint: "quote",
  },
  viewClose: { keys: KEYS.esc, action: "Close the tool call viewer", terms: "view pager", hint: "close" },
  diffFiles: { keys: KEYS.upDown, action: "Move between changed files", terms: "diff changes", hint: "files" },
  diffBack: { keys: KEYS.left, action: "Return to the changed files", terms: "diff changes", hint: "files" },
  diffOpen: { keys: KEYS.enter, action: "Open the file's diff", terms: "diff changes", hint: "diff" },
  diffHunk: { keys: "n/p", action: "Next / previous hunk", terms: "diff changes hunk", hint: "hunk" },
  diffSplit: { keys: "v", hint: "split", action: "Toggle split view at 140 columns" },
  diffFilter: { keys: "f", hint: "session", action: "Filter by session tool paths (incomplete)" },
  diffQuote: { keys: "a", hint: "quote", action: "Append hunk range to prompt" },
  diffStage: { keys: "Space", hint: "stage/unstage", action: "Stage or unstage selected file" },
  diffDiscard: { keys: "d", hint: "discard", action: "Confirm discard of unstaged changes against the index" },
  diffReload: { keys: "r", action: "Reload the changes", terms: "diff refresh", hint: "reload" },
  diffClose: { keys: KEYS.esc, action: "Close the changes view", terms: "diff", hint: "close" },
  restoreSelect: {
    keys: KEYS.upDown,
    action: "Move between checkpoints or files",
    terms: "restore checkpoint",
    hint: "select",
  },
  restoreOpen: {
    keys: KEYS.enter,
    action: "Preview checkpoint or confirm restore",
    terms: "restore checkpoint",
    hint: "open/apply",
  },
  restoreToggle: {
    keys: KEYS.space,
    action: "Toggle file inclusion in restore preview",
    terms: "restore toggle",
    hint: "toggle",
  },
  restoreBack: { keys: KEYS.left, action: "Return to checkpoint list", terms: "restore back", hint: "list" },
  restoreClose: { keys: KEYS.esc, action: "Close the restore view", terms: "restore close", hint: "close" },
} as const satisfies Record<string, Shortcut>;

export type ShortcutId = keyof typeof SHORTCUTS;

export interface ShortcutGroup {
  title: string;
  ids: readonly ShortcutId[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "Editing",
    ids: [
      "lineBreak",
      "deleteWordBack",
      "deleteWordForward",
      "deleteToLineEdge",
      "deleteChar",
      "undo",
      "redo",
      "yank",
      "yankPop",
      "stashDraft",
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
      "switchSessionSlot",
      "switchSessionPrev",
      "switchSessionAttention",
    ],
  },
  { title: "Transcript", ids: ["scrollChat", "jumpOldest", "jumpLatest", "expandTranscript"] },
  {
    title: "Transcript search",
    ids: ["find", "findMove", "findScope", "findExpand", "findView", "findClear", "findBack"],
  },
  {
    title: "Turns & queue",
    ids: [
      "submitOrQueue",
      "forceSend",
      "cancelTurn",
      "recallQueued",
      "resumeQueue",
      "queueManage",
      "queueNavigate",
      "queueEdit",
      "queueDelete",
      "queueReorder",
      "queuePause",
      "queueForceSend",
      "queueClear",
      "queueExit",
      "cycleMode",
    ],
  },
  {
    title: "Input",
    ids: ["runCommand", "mention", "pasteClipboard", "openHelp", "commandPalette", "suspend", "redraw"],
  },
  { title: "Lists and pickers", ids: ["listMove", "listJump", "listChoose", "listQuickPick", "settingsTabs"] },
  { title: "Agents view", ids: ["agentsNavigate", "agentsOpen", "agentsCancel", "agentsClose", "agentsBack"] },
  { title: "Tool call viewer (/view)", ids: ["viewScroll", "viewCalls", "viewCopy", "viewQuote", "viewClose"] },
  {
    title: "Changes (/diff)",
    ids: [
      "diffFiles",
      "diffOpen",
      "diffBack",
      "diffHunk",
      "diffSplit",
      "diffFilter",
      "diffQuote",
      "diffStage",
      "diffDiscard",
      "diffReload",
      "diffClose",
    ],
  },
  {
    title: "Restore (/restore)",
    ids: ["restoreSelect", "restoreOpen", "restoreToggle", "restoreBack", "restoreClose"],
  },
];

export function shortcutHints(...ids: readonly ShortcutId[]): KeyHint[] {
  return ids.map((id) => {
    const shortcut: Shortcut = SHORTCUTS[id];
    return { keys: shortcut.keys, action: shortcut.hint ?? "" };
  });
}

export function keyHints(...ids: readonly ShortcutId[]): string {
  return ids
    .map((id) => {
      const shortcut: Shortcut = SHORTCUTS[id];
      return shortcut.hint ? `${shortcut.keys} ${shortcut.hint}` : shortcut.keys;
    })
    .join(" · ");
}
