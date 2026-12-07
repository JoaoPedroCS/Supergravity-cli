# Supergravity — Open Bugs

When you fix one, move it to [BUGS_FIXED.md](./BUGS_FIXED.md) with its commit.

## Needs a person at a real terminal
These can't be checked in a pty:
- Ctrl+V image paste on Wayland and on X11.
- Dragging files in.
- The mouse wheel and a click on the mascot.
- How the themes and animations look.

Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (L2 in BUGS_FIXED.md).
