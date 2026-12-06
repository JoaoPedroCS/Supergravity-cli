# Supergravity — Open Bugs (to fix)

These come from the final review of follow-up batch 2 (`f0f4ce6..6bd984b`) plus known gaps. Scope and decisions are in `PROJECT_SCOPE.md`; fixed bugs are in `BUGS_FIXED.md`.

## Images (Section N)
1. **A late clipboard read revives a chip.** If the Ctrl+V read finishes after Enter or after a Ctrl+C clear, the chip appears in the emptied box. If `PromptInput` has unmounted (← to Home), the image is lost silently. Fix: keep a generation counter, bump it on clear and submit, and drop stale results (`src/ui/PromptInput.tsx`, the Ctrl+V handler).
2. **No feedback when the terminal pastes on Ctrl+V.** Some terminals map Ctrl+V to their own paste. With only an image on the clipboard they send an empty bracketed paste, which `insertPastedText` ignores. Fix: treat an empty paste as a Ctrl+V image attempt.
3. **The image check runs too early.** `sendPrompt` checks image support before `waitForRecovery()`, so the result can be stale after a respawn with a different agy. Throwing there also loses the input, which was already cleared (`src/acp/client.ts`). Fix: move the check after recovery.
4. **Pasted image files are read for nothing, and the type is guessed.**
   - The file is read (up to 20 MB, then base64-encoded) even when images are unsupported, only to be thrown away.
   - The MIME type comes from the file extension alone, so a misnamed file is rejected by agy and the input is lost.
   - Fix: check `imagesSupported` before reading, and check the file's first bytes.
5. **Images are dropped when the text looks like a command.** If the stripped text parses as a slash command, the image is lost. For example, `[Image #1] /etc/hosts …` shows "Unknown command", and `/usage` with an image runs locally. Fix: parse on `displayText`, or warn when attachments are ignored (`src/ui/App.tsx` `handleSubmitPrompt`).
6. **Ctrl+V does nothing on the no-session screen.** The `PromptInput` there gets no `imagesSupported`/`onAttachError`, so Ctrl+V gives no feedback.
7. **Images vanish when a session is resumed.** On resume, non-text `user_message_chunk` content is dropped, so an image-only prompt disappears from the transcript (`src/store/session-store.ts`).
8. **The `--debug` log can grow very large.** It stores full base64 image payloads (about 27 MB each). Consider eliding the `data` field.

## Input / keys
9. **Forward Delete acts like Backspace.** Ink 8's `key.delete` is forward Delete (`\x1b[3~`), but the code deletes the character before the cursor. Next to a chip, that removes the chip and its image. This existed before batch 2.
10. **Ctrl+C with a modal or picker open.** It clears the greyed-out draft behind the overlay, and never clears the AskQuestion "Other" free-text field.

## Other
11. **Links can show without their URL.** `supportsHyperlinks()` treats `COLORTERM=truecolor` as OSC 8 support, so truecolor terminals without hyperlinks lose the `text (url)` fallback and the URL is invisible (`src/ui/terminal.ts`).
12. **Two instances overwrite each other's `sessions.json`.** The file is loaded once and fully overwritten, so concurrent instances lose each other's renames and colors.
13. **A failed close can leave Home stuck.** `loadingPast` can stay `true` if `closeSession` fails (`src/ui/App.tsx`).
14. **Cleanup:**
    - `IMAGES_UNSUPPORTED_MESSAGE` (`client.ts`) and `IMAGES_UNSUPPORTED_NOTICE` (`PromptInput.tsx`) duplicate the same string.
    - The doc comment above `PromptImage` in `src/types/acp.ts` belongs to `PermissionContent`.
15. **`ConfigPicker` overflows short terminals.** It has no height-aware windowing or scrolling, and its root box uses `flexShrink={0}` (`src/ui/ConfigPicker.tsx`).
    - With many options (for example `/model` with about 10+ models) at 24 rows, the prompt box and status line are pushed off-screen while the picker is open. The frame is clipped, not garbled, and the prompt is disabled under the picker anyway.
    - Below about 18 rows even `/color` clips the prompt and status line, and at 12–15 rows the picker itself is cut.
    - Fix: window the option list to the available height, scroll with ↑/↓, and show "N more" indicators like the slash menu.

## Not yet verified
- Nothing has been smoke-tested against a real `agy acp` in a real terminal. That includes the alternate screen, resize, mascot rendering, Ctrl+V on Wayland/X11, dragging files in, and the mouse wheel.
