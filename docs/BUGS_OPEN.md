# Supergravity — Open Bugs

When you fix one, move it to [BUGS_FIXED.md](./BUGS_FIXED.md) with its commit.

## Needs a person at a real terminal
These can't be checked in a pty:
- Ctrl+V image paste on Wayland and on X11.
- Dragging files in.
- The mouse wheel and a click on the mascot.
- How the themes and animations look.
- Konsole and Zed: select prompt text with Shift+Arrow, then Ctrl+Shift+C. It should paste elsewhere and the prompt should stay. Shift-select chat text, then Ctrl+Shift+C, and note whether it copies (depends on the terminal).
- Kitty keyboard protocol in a real terminal: Shift+Tab, Ctrl+Enter, Esc, and Ctrl+C twice (exit 130).
- The usage gradient in truecolor and in a 16-color terminal.
- The footer at about 30, 60, 80 and 120 columns, with the header on and off (effort on the prompt border when off).
- Resume an old Neon session while the default is Hydrogen: it should come back as Neon with its old effort and mode.
- `/config`: set the default model to Hydrogen, then `/new` should open Hydrogen.
- Agents view with the current session on Hydrogen and the default on Neon: the draft bar shows Neon, and Enter creates Neon.

Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (L2 in BUGS_FIXED.md).
