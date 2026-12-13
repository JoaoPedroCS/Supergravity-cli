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
    keys: "Ctrl+R",
    action: "Search prompt history (Ctrl+R / ↑ older, Ctrl+S / ↓ newer)",
    terms: "reverse search recall",
  },
  agentsArrows: {
    keys: "← / →",
    action: "Open the Agents view (← on an empty prompt) / open a session",
    terms: "sessions switcher",
  },
  // Transcript
  scrollChat: { keys: "PgUp/PgDn", action: "Scroll the chat", terms: "transcript page" },
  jumpOldest: { keys: "Ctrl+Home", action: "Jump to the start of the chat", terms: "transcript top" },
  jumpLatest: {
    keys: "Ctrl+End",
    action: "Jump to the latest output",
    terms: "transcript bottom tail follow",
    hint: "for latest",
  },
  expandTranscript: {
    keys: "Ctrl+O",
    action: "Expand or collapse thoughts, tool groups and diffs",
    terms: "transcript details",
  },
  find: { keys: "Ctrl+T", action: "Search the transcript or keep the current match", terms: "find" },
  findMove: { keys: "↑/↓", action: "Older / newer match (Enter goes older)", hint: "match" },
  findScope: { keys: "Tab", action: "Cycle text, failures and edits (Shift+Tab reverses)", hint: "scope" },
  findExpand: { keys: "Ctrl+O", action: "Toggle only the matched entry" },
  findView: { keys: "→", action: "Open the matched call at this line", hint: "view" },
  findBack: { keys: "Esc", action: "Return to the previous scroll position", hint: "back" },
  findClear: { keys: "Ctrl+U", action: "Clear the search query" },
  // Turns & queue
  submitOrQueue: { keys: "Enter", action: "Send, or queue while a turn runs", terms: "submit queue" },
  forceSend: {
    keys: "Ctrl+X Ctrl+S / Ctrl+Enter",
    action: "Interrupt and send now",
    terms: "send now force interrupt queue chord",
    hint: "send now",
  },
  cancelTurn: { keys: "Esc / Ctrl+X", action: "Cancel the running turn", terms: "stop interrupt", hint: "interrupt" },
  localCommand: { keys: "!", action: "Run a local command from an empty prompt", terms: "shell terminal" },
  stopCommand: { keys: "Esc", action: "Stop the local command before cancelling the turn", terms: "shell interrupt" },
  externalEditor: {
    keys: "Ctrl+G",
    action: "Edit the draft in $VISUAL / $EDITOR (never sends)",
    terms: "editor vim nano code compose",
  },
  recallQueued: {
    keys: "↑",
    action: "Edit the last queued prompt when the prompt is empty",
    terms: "queue",
    hint: "edit",
  },
  resumeQueue: {
    keys: "Enter",
    action: "Resume a paused queue when the prompt is empty",
    terms: "queue",
    hint: "sends next",
  },
  cycleMode: { keys: "Shift+Tab", action: "Cycle the permission mode", terms: "permissions" },
  // Input
  runCommand: { keys: "/", action: "Run a command", terms: "slash" },
  mention: { keys: "@", action: "Mention a file or folder", terms: "path" },
  pasteClipboard: { keys: "Ctrl+V", action: "Paste an image or text from the clipboard", terms: "screenshot" },
  openHelp: { keys: "?", action: "Show commands and shortcuts (on an empty prompt)", terms: "help keys" },
  suspend: { keys: "Ctrl+Z", action: "Suspend to the shell; fg resumes (not on Windows)", terms: "background job" },
  redraw: { keys: "Ctrl+L", action: "Clear and redraw the screen", terms: "repaint refresh" },
  // Lists, pickers and settings
  listMove: { keys: "↑/↓ / Ctrl+P / Ctrl+N", action: "Move in a list or picker", terms: "select picker menu" },
  listJump: { keys: "PgUp/PgDn / Home/End", action: "Page or jump to the ends of a list", terms: "picker menu" },
  listChoose: { keys: "Enter / Esc", action: "Choose / cancel in a picker", terms: "select picker menu" },
  settingsTabs: {
    keys: "Tab / Shift+Tab",
    action: "Switch Settings tabs (r refreshes quota, t cycles the Stats range)",
    terms: "config usage stats",
  },
  // Agents view
  agentsNavigate: {
    keys: "↑/↓",
    action: "Move between sessions (on an empty draft)",
    terms: "agents select",
    hint: "navigate",
  },
  agentsOpen: {
    keys: "→/Enter",
    action: "Open the selected session (on an empty draft)",
    terms: "agents",
    hint: "open",
  },
  agentsCancel: {
    keys: "Ctrl+X",
    action: "Cancel the selected session's running turn",
    terms: "agents stop",
    hint: "cancel/close",
  },
  agentsClose: {
    keys: "Ctrl+X twice",
    action: "Close the selected session (second press within 2 s)",
    terms: "agents remove",
  },
  agentsBack: { keys: "Esc", action: "Back to the chat (twice clears a draft)", terms: "agents", hint: "back" },
  // Tool call viewer (/view)
  viewScroll: { keys: "↑↓ PgUp/PgDn Home/End", action: "Scroll the tool call", terms: "view pager output" },
  viewCalls: { keys: "[ ]", action: "Previous / next tool call", terms: "view pager", hint: "calls" },
  viewClose: { keys: "Esc", action: "Close the tool call viewer", terms: "view pager", hint: "close" },
  // Changes (/diff)
  diffFiles: { keys: "↑↓", action: "Move between changed files", terms: "diff changes", hint: "files" },
  diffOpen: { keys: "Enter", action: "Open the file's diff", terms: "diff changes", hint: "diff" },
  diffHunk: { keys: "n/p", action: "Next / previous hunk", terms: "diff changes hunk", hint: "hunk" },
  diffReload: { keys: "r", action: "Reload the changes", terms: "diff refresh", hint: "reload" },
  diffClose: { keys: "Esc", action: "Close the changes view", terms: "diff", hint: "close" },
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
  { title: "Changes (/diff)", ids: ["diffFiles", "diffOpen", "diffHunk", "diffReload", "diffClose"] },
];

/** `keys hint` for each id, joined as a hint line (`↑↓ files · Enter diff`). */
export function keyHints(...ids: readonly ShortcutId[]): string {
  return ids
    .map((id) => {
      const shortcut: Shortcut = SHORTCUTS[id];
      return shortcut.hint ? `${shortcut.keys} ${shortcut.hint}` : shortcut.keys;
    })
    .join(" · ");
}
