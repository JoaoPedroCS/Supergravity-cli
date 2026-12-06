# Supergravity — Open Bugs (to fix)

These are the bugs still open after Batch 4 (the rest of the follow-up batch 2 review list is fixed; see `BUGS_FIXED.md`). Scope and decisions are in `PROJECT_SCOPE.md`; fixed bugs are in `BUGS_FIXED.md`.

## Images (Section N)
1. **Throwing in `sendPrompt` loses the input.** The capability check is now fail-fast and runs after `waitForRecovery()` (see `BUGS_FIXED.md`, Batch 4), but when it throws the prompt input was already cleared, so the draft and its images are lost (`src/acp/client.ts`, `src/ui/App.tsx`). Fix: restore the draft (or clear it only after `sendPrompt` succeeds).

## Other
2. **`ConfigPicker` overflows short terminals.** It has no height-aware windowing or scrolling, and its root box uses `flexShrink={0}` (`src/ui/ConfigPicker.tsx`).
    - With many options (for example `/model` with about 10+ models) at 24 rows, the prompt box and status line are pushed off-screen while the picker is open. The frame is clipped, not garbled, and the prompt is disabled under the picker anyway.
    - Below about 18 rows even `/color` clips the prompt and status line, and at 12–15 rows the picker itself is cut.
    - Fix: window the option list to the available height, scroll with ↑/↓, and show "N more" indicators like the slash menu.

## Not yet verified
- Prompts whose first chip is an image (`[Image #1] /etc/hosts …`) send image blocks before the text block so the prompt never starts with `/x` text. Not verified live whether agy parses a `/command` from a text block that is not the first block (e.g. `[Image #1] /compact` could run an advertised agy command).
- Nothing has been smoke-tested against a real `agy acp` in a real terminal. That includes the alternate screen, resize, mascot rendering, Ctrl+V on Wayland/X11, dragging files in, and the mouse wheel.
