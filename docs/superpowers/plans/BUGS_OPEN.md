# Supergravity — Open Bugs (to fix)

These are the bugs still open after Batch 5A (fixed bugs are in `BUGS_FIXED.md`; scope and decisions are in `PROJECT_SCOPE.md`).

## Not yet verified
- Prompts whose first chip is an image (`[Image #1] /etc/hosts …`) send image blocks before the text block so the prompt never starts with `/x` text. Not verified live whether agy parses a `/command` from a text block that is not the first block (e.g. `[Image #1] /compact` could run an advertised agy command).
- Nothing has been smoke-tested against a real `agy acp` in a real terminal. That includes the alternate screen, resize, mascot rendering, Ctrl+V on Wayland/X11, dragging files in, and the mouse wheel.
