interface Shortcut {
  keys: string;
  action: string;
}

export interface ShortcutGroup {
  title: string;
  shortcuts: readonly Shortcut[];
}

/** Every key the prompt and chat answer to, for `/help` and the help overlay. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "Editing",
    shortcuts: [
      { keys: "Shift+Enter / Alt+Enter / \\+Enter", action: "Insert a line break" },
      { keys: "Ctrl+W / Alt+Backspace", action: "Delete the previous word" },
      { keys: "Alt+D", action: "Delete the next word" },
      { keys: "Ctrl+U / Ctrl+K", action: "Delete to the start / end of the line" },
      { keys: "Ctrl+D / Delete", action: "Delete the character under the cursor" },
      { keys: "Ctrl+Y", action: "Paste the text deleted last" },
      { keys: "Shift+arrows", action: "Select text" },
      { keys: "Ctrl+Shift+C", action: "Copy the selection" },
      { keys: "Ctrl+C", action: "Clear the prompt (↑ brings it back); twice to exit" },
    ],
  },
  {
    title: "Navigation",
    shortcuts: [
      { keys: "Ctrl+A / Ctrl+E", action: "Start / end of the line" },
      { keys: "Home / End", action: "Start / end of the visual row (Shift selects)" },
      { keys: "Ctrl+B / Ctrl+F", action: "Back / forward one character" },
      { keys: "Alt+B / Alt+F, Ctrl+← / Ctrl+→, Alt+← / Alt+→", action: "Back / forward one word" },
      { keys: "↑ / ↓", action: "Move between lines, then through prompt history" },
      { keys: "Ctrl+R", action: "Search prompt history (Ctrl+R / ↑ older, Ctrl+S / ↓ newer)" },
      { keys: "← / →", action: "Open the Agents view (← on an empty prompt) / open a session" },
      { keys: "PgUp/PgDn", action: "Scroll the chat" },
      { keys: "Ctrl+O", action: "Expand or collapse thoughts, tool groups and diffs" },
    ],
  },
  {
    title: "Turns & queue",
    shortcuts: [
      { keys: "Enter", action: "Send, or queue while a turn runs" },
      { keys: "Ctrl+G / Ctrl+Enter", action: "Interrupt and send now" },
      { keys: "Esc / Ctrl+X", action: "Cancel the running turn" },
      { keys: "↑ on an empty prompt", action: "Edit the last queued prompt" },
      { keys: "Enter on an empty prompt", action: "Resume a paused queue" },
      { keys: "Shift+Tab", action: "Cycle the permission mode" },
    ],
  },
  {
    title: "Input",
    shortcuts: [
      { keys: "/", action: "Run a command" },
      { keys: "@", action: "Mention a file or folder" },
      { keys: "Ctrl+V", action: "Paste an image or text from the clipboard" },
      { keys: "?", action: "Show commands and shortcuts (on an empty prompt)" },
      { keys: "Ctrl+Z", action: "Suspend to the shell; fg resumes (not on Windows)" },
    ],
  },
];
