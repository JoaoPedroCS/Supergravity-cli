# Anti-Friction — Follow-up fixes (batch 2)

Send after the current batch (A–D) is finished. Continue the numbering from it. Verify each finding in the code before changing anything, and make one commit per fix.

Some of these may overlap with what batch A–D already did (e.g. #22 vs. the #2 fix). Check what's already covered first and skip it. One difference in #22: picking a no-argument command from the menu with Enter runs it right away, instead of just completing it.

---

## E. Slash commands never reach the model

Found in manual testing: `/clear`, `/usage` and even a bare `/` were sent to the model as ordinary prompts. Each one cost a full turn of quota, and `/usage` even triggered two web searches.

17. **Gate everything starting with `/`.** Send it as a prompt only if the command is in the agent's `available_commands_update` list. Handle everything else locally, or show "Unknown command: /x". Never send it to the model.
18. **`/clear` (alias `/new`) is handled by the TUI.** It calls `session/new` in the same cwd and switches the view to the new session. The old session stays in the ← list and can be resumed. It costs zero tokens.
19. **`/help` is rendered locally.** It lists the TUI's own commands (`/clear`, `/new`, `/model`, `/mode`, `/thought`, `/usage`, `/help`) plus the agent's advertised commands.
20. **`/usage` (basic) is rendered locally.** It shows this session's token totals (from per-turn `usage`) and context usage (from `usage_update`). Also check `agy --help` for a command that reports quota and can run outside agy's own interface. If one exists, show its output too; if not, say quota isn't available here.
21. **Command inventory.** List agy's native TUI commands (from agy's docs or its native `/help`). Put each in a category: (a) offered over ACP, so pass it through; (b) can be done locally with ACP methods or data we already have, so implement it in the TUI; (c) not possible over ACP, so show "/x isn't available in Anti-Friction". **Report the table before implementing anything beyond 17–20 and section M.**

## F. Slash menu behavior

22. **Enter uses the highlighted item.** Today, typing `/`, moving with ↓ and pressing Enter sends the typed text instead of the selection. With the menu open:
    - If the command takes no arguments (e.g. `/clear`, `/help`), Enter runs it right away.
    - If the command takes arguments (e.g. `/goal`), Enter inserts `/goal ` and keeps the cursor in the input.
    - Typed text is never sent while the menu is open. Tab also completes.
    - Add a test for "/", then ↓, then Enter.

## G. Slash menu layout

Today each row works out its own column widths, so names and descriptions start at different places. Long names break in the middle (`/finishing-a-developmen` / `t-branch`), descriptions wrap onto 3–5 lines, and there is no gap between name and description (`/compactCompact`).

23. **Columns:**
    - One fixed name-column width for all rows: the longest name, capped at about 30% of terminal width.
    - Longer names are cut with `…` and never wrap.
    - Always 2 spaces between the name and description columns.
24. **Descriptions:** one line each, cut with `…`. Only the highlighted item shows its full description, wrapped and indented to the description column.
25. **Height:** at most about 8 items visible. Arrow keys scroll the list, with a dim "↑/↓ N more" hint.
26. **Resize and tests:** recalculate widths on resize. Add a snapshot test with a long name (e.g. `/finishing-a-development-branch`) and a multi-line description at 80 and 120 columns.

## H. Status

27. **Wrong "Interrupted" status.** The header showed "Interrupted" after a turn that seemed to finish normally (a `/clear` that was sent by mistake, ending with completed tool calls and text). Check how `stopReason` is mapped against a `--debug` log, and fix it if it's wrong.

## I. Escape hatch (investigate only; implement in v1.1)

28. **Check the IDs:** do ACP session IDs match agy's `--conversation <id>`? Report what you find. If they match, the planned `/native` command will:
    - `session/close` the active session;
    - leave the alternate screen;
    - run `agy --conversation <id>` in the same terminal, sharing its input and output;
    - on exit, re-enter fullscreen and `session/load` the session.

    Don't implement it yet. It's on the roadmap for v1.1.

## J. Home screen (←)

From testing round 2: ← currently opens a sessions overlay above the prompt. It should open the full home screen instead.

29. **Full-screen home.** ← (on empty input) opens a full home screen, replacing the overlay. It holds the mascot, then Open Sessions, + New Session and Resume Past Session, with the key hints at the bottom. Esc goes back to the active session.
30. **Mascot placement:**
    - Empty session (welcome): big centered genie, exactly as now. Keep it.
    - Home screen with the sessions list: the genie moves to the top and the list goes below it. Use the full sprite if it fits, otherwise the head crop. If even that doesn't fit, hide it.
31. **Header mascot: no more crop.** Replace the cropped head with the new hand-drawn small genie `Mascot-look/genie_18x26.png`: full body with the lamp, 18 cols × 13 rows, already at native resolution (6-color palette, no scaling). Convert it with the same half-block pipeline (truecolor + 256-color). The big `genie_34x48.png` stays for the welcome and home screens. Remove the head-crop code.
31b. **Keep the header sticky.** It stays pinned at the top while the chat scrolls underneath. Keep that behavior.
31c. **Prompt box gets squeezed when the chat is long (bug).** With a long chat, the input box loses its top border, and its border line runs through the middle of the placeholder text. Give the header, prompt box and status line `flexShrink={0}`. The message viewport takes the remaining height (`flexGrow={1}`, overflow hidden), and only the viewport shrinks.

## K. Session names

32. **No raw UUIDs.** New sessions currently show their raw ID (e.g. `0b720136-543b-…`). Until agy sends a title, show the first ~40 characters of the first prompt, or a dim "New session" if nothing has been sent yet.
33. **`/rename <name>`.** First check whether agy/ACP supports setting a session title (a title field in `session/update`, session info, or a set-title method). If it does, use it. If not, store a local override in `~/.local/state/anti-friction/sessions.json`, keyed by session ID, and show it everywhere (header, home screen, resume list).

## L. Closing and resuming

34. **Closed sessions show up in the resume list right away.** After Ctrl+X closes a session, add it to Resume Past Session immediately and reconcile with `session/list` afterwards. Today it only appears after a later refresh.
35. **`/resume`.** Opens the home screen with the cursor on Resume Past Session. `/resume <text>` filters the list by title.

## M. Most-wanted commands (priority over the rest of the inventory in #21)

The user named these as the important ones. Implement them as part of this batch, not after the inventory report:

36. **`/clear`, `/usage`, `/resume`, `/rename`:** covered by 18, 20, 35 and 33.
37. **`/context`:** shown locally. Tokens used / context window and %, from `usage_update`, plus the last turn's in/out/thought/cached breakdown.
38. **`/color [name]`:** local only. Sets the active session's accent color (prompt border, header title, badge on the home screen). With no argument it opens a picker. Stored per session in the same local `sessions.json`.

Everything else from the inventory (#21) is still reported as a table first.

## N. Images (moved up from the v1.1 roadmap)

39. **Ctrl+V pastes an image from the clipboard.**
    - Read the clipboard with `wl-paste --type image/png` (Wayland) or `xclip -selection clipboard -t image/png -o` (X11).
    - Send the image as an ACP `image` content block, but only if `agy acp` advertises `promptCapabilities.image`. Otherwise show "Images aren't supported by this agy version".
    - Show an `[Image #1]` chip in the input. Backspace on the chip removes it.
40. **Pasted image paths.** If pasted or dragged text is a path to a `.png`/`.jpg`/`.webp` file, attach it as an image the same way.

## P. Layout and reading (testing round 3)

42. **Header never crops the mascot.** In a long chat the header got squeezed: the mascot was cut in half and the Model line disappeared. Rules:
    - The header's height is the larger of the text lines and the mascot's height, and it never shrinks below that.
    - If the terminal is too short for the full header plus at least ~8 rows of chat, switch to a compact header: one or two text lines, no mascot.
    - Never draw part of the mascot.
43. **The status line is always visible**, below the prompt box, and never squeezed out (it disappears in long chats today). It shows:
    - left: last-turn usage;
    - right: context used / window and %;
    - a short rotating hint, e.g. "← sessions · /help · Ctrl+C×2 exit · PgUp/PgDn scroll".

    Combined with 31c, the header, prompt box and status line all have fixed heights, and only the message viewport shrinks.
44. **Render each turn in the order things happened.** Today the final answer text appears above the tool calls, even though the tools ran first. Build each turn as a timeline of events in arrival order (thought, message chunks, tool calls and their updates, more chunks), and render it in that order. Consecutive message chunks merge into one text block, and a tool call starts a new block.
45. **Mouse-wheel scrolling** in the message viewport.
    - Enable SGR mouse reporting on start (`\x1b[?1000h\x1b[?1006h`) and disable it on every exit path.
    - Map wheel up/down to scrolling about 3 lines. Ignore other mouse events.
    - Trade-off: while mouse reporting is on, most terminals need Shift+drag to select text. Mention it in `/help`, and add a `--no-mouse` flag that keeps native selection (PgUp/PgDn only).
46. **Markdown links.** `[text](url)` currently shows up raw. Render it as the link text, made clickable with an OSC 8 hyperlink, and fall back to `text (url)` on terminals that don't support OSC 8. Show `file://` links as a path relative to the workspace root.

47. **Glitches during a resize (low priority).** The final frame after a resize is clean. While the window is being dragged narrower, though, the terminal wraps the old, now-too-wide lines before we redraw: mascot rows split apart and borders break.
    - Disable auto-wrap while the app runs (`\x1b[?7l` on start, `\x1b[?7h` restored on every exit path), so overflowing lines are clipped instead of wrapped.
    - Debounce `resize` by ~50 ms, then fully clear (`\x1b[2J\x1b[H`) and redraw once at the new size.

## O. Exit

41. **Double Ctrl+C to exit, like Claude Code.**
    - Turn off Ink's `exitOnCtrlC` and handle the key ourselves.
    - First press: if the input has text, clear it. If it's empty, show a dim "Press Ctrl+C again to exit" for 2 s.
    - Second press within 2 s: exit through the normal cleanup path (cancel turns, SIGTERM then SIGKILL, restore the screen, exit code 130).
    - A real SIGINT/SIGTERM sent from outside (e.g. `kill`) still exits right away.
    - Esc remains the key to cancel a running turn.

---

At the end: run tests, typecheck and build, and give a summary of what changed.
