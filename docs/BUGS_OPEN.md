# Supergravity — Open Bugs

When you fix one, move it to [BUGS_FIXED.md](./BUGS_FIXED.md) with its commit.

## Needs a person at a real terminal
These can't be checked in a pty:
- Ctrl+V image paste on X11 (verified on Wayland).
- Dragging image files in (verify `.png`/`.jpg`/`.webp` turns into `[Image #N]` instead of staying a raw path).
- The usage gradient in a 16-color terminal (truecolor verified; test with `COLORTERM= TERM=xterm sgy`).

Verified on a real terminal (Konsole and Zed on Arch/Wayland):
- `Ctrl+V` image paste on Wayland, mouse wheel scrolling, clicking model art tiles, footer at narrow/wide widths, `/resume` preserving model/effort/mode, `/config` default model + `/new`, Agents view draft bar, Konsole Kitty keyboard protocol (`Shift+Tab`, `Ctrl+Enter`, `Esc`, double `Ctrl+C`), and Konsole `Shift+Arrow` + `Ctrl+Shift+C` (in Zed, `Ctrl+Shift+C` is intercepted by Zed's `terminal::Copy`; `Ctrl+C` with a prompt selection copies without clearing the prompt).

Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (L2 in BUGS_FIXED.md).
