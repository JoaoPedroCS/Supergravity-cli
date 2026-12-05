# Anti-Friction — Scope & Decisions

This is the source of truth for what the app is and why it behaves the way it does. It merges the original scope, the design spec (2026-12-04), the implementation plan (2026-12-05) and the follow-up batches. When an older decision was later changed, only the current behavior is listed here. The previous files are in git history.

## What it is
Anti-Friction is a Claude Code-style TUI that talks to Google's **unmodified** `agy acp` (Antigravity CLI v1.5.0 or later) over stdin/stdout JSON-RPC.
- **What it adds:** keyboard-first pickers and approvals, a reactive pixel genie, parallel background sessions, token and context visibility, and images.
- **What it leaves alone:** agy's agent loop, prompts, auth, tools and token usage.

**Stack:**
- Node 24+, TypeScript 7 (ESM), React 19 and Ink 8.
- `@agentclientprotocol/sdk` 2.12+, using the `unstable` `client()` plus `ndJsonStream`.
- `pngjs`, used only by the build-time sprite generator.
- vitest with ink-testing-library.

## Goals, non-goals, anti-goals
- **Goals:**
  - Integrate only the documented ACP way.
  - Add zero tokens.
  - Leave agy's behavior unchanged.
  - Use agy's own auth and quota.
- **Non-goals:**
  - Rebuilding the agent loop or context manager.
  - Adding LLM-facing commands.
  - Providing fs/terminal services to the agent.
  - Locking files between parallel sessions.
  - Deleting agy's transcripts.
- **Anti-goals (never do these):**
  - Inject wrapper text into prompts, `ask_question` answers or picker changes.
  - Advertise `fs` or `terminal`.
  - Mutate agy's disk history.
  - Serialize parallel sessions behind a global lock.

## Verified agy acp baseline (v1.5.20)
- **`initialize` capabilities:**
  - `loadSession`.
  - `sessionCapabilities` covering resume, close, load, list and additionalDirectories.
  - `promptCapabilities`: `image: true`, `audio: false`, `embeddedContext: true`.
- **`session/new` returns:**
  - models (`availableModels`, `currentModelId`).
  - modes (`default`, `accept-edits`, `auto`, `plan`).
  - configOptions (`model`, `thought_level` from low to xhigh, `mode`).
  - It then emits `available_commands_update` and `usage_update`.
- **Parallel turns stream in parallel in one shared process.**

  | Mode | Memory | Session start |
  |---|---|---|
  | Shared process | about 274 MB peak; the 2nd session adds about 12 ms | 1st session about 1.2 s |
  | `--process-per-session` | about 183 MB front process + about 249 MB per worker | about 1.3 s per session |
- **`session/prompt` response:** carries `usage` (input, output, cachedRead, cachedWrite, thought and total tokens) plus `stopReason`.
- **`ask_question` is not ACP elicitation:**
  1. agy emits a `tool_call` named `ask_question` with `args.questions`.
  2. It updates that call to `pending`.
  3. It streams the numbered choices as plain text.
  4. It ends the turn with `end_turn`.
- **ACP session IDs match `agy --conversation <id>`** (checked for #28).
- **Native-TUI-only commands:** `/model` and `/mode` are not advertised over ACP. Account quota is not exposed over ACP or the CLI.

## Architecture decision
**Approach A** is used: one `agy acp` process shared by all sessions, multiplexed by `sessionId`, with an external `SessionStore` (a `Map`) kept outside React.

Approaches B (`--process-per-session` as the default) and C (the client spawning N processes) were rejected because they use about 2.5× the RAM and are about 100× slower to create a session. `--isolated` opts in to `--process-per-session`.

## Current behavior (decided)
- **Startup:**
  - Runs `agy acp --help`; exits with code 1 if agy is missing, older than v1.5.0 or unauthenticated, and tells the user to run `agy acp --login`. There is no login screen inside the TUI.
  - Advertises `clientCapabilities: {}`.
- **Crash recovery:**
  1. Marks in-flight turns `interrupted` and clears their permission prompts.
  2. Respawns agy and runs `initialize` again.
  3. Runs `session/load` on every open session that has not been closed. A load failure marks only that session `error`.
- **Shutdown and terminal:**
  - The app runs in the alternate screen with the cursor hidden. Auto-wrap is off and SGR mouse reporting is on, unless `--no-mouse` is given.
  - Every exit path restores the terminal: normal exit, Ctrl+C, SIGINT/SIGTERM, `uncaughtException`/`unhandledRejection` and `exit`.
  - Shutdown sends `session/cancel` for in-flight turns, then SIGTERM, then SIGKILL after about 2 s.
  - Exit codes: Ctrl+C → 130, SIGTERM → 143.
- **Ctrl+C is a double press:**
  - The 1st press clears a non-empty input, including images. On an empty input it shows "Press Ctrl+C again to exit" for 2 s.
  - A 2nd press within that window exits.
  - Clearing the input does not count toward exiting.
  - Esc cancels a running turn.
- **Debug log:**
  - Off by default; turned on with `--debug` or `ANTI_FRICTION_DEBUG=1`.
  - Written to `$XDG_STATE_HOME/anti-friction/`, falling back to `~/.local/state/anti-friction/`. The directory is 0700 and each file is created 0600 with `O_EXCL`, with no chmod afterwards and no reuse of an existing file.
  - The log path is printed to stderr at startup.
- **Statuses and badges:**

  | Status | Badge |
  |---|---|
  | `thinking`, `working` | Working |
  | `waiting_approval` | Needs Approval |
  | `waiting_input` | Needs Input |
  | `idle`, `done` | Idle |
  | `interrupted` | Interrupted |
  | `error` | Error |

  Background sessions only update throttled badges.
- **Layout:**
  - The root is terminal columns × rows. The header, prompt box and status line never shrink; only the message viewport does. Resize is debounced by 50 ms, then the screen is cleared and redrawn.
  - The transcript scrolls with PgUp/PgDn and the mouse wheel (3 lines) and follows the tail while streaming.
  - Each turn is drawn in arrival order: thought, then text, then tool calls. Thoughts appear as a dimmed "Thinking…" block.
  - Markdown links become OSC 8 hyperlinks, with a `text (url)` fallback. `file://` links show paths relative to the workspace.
- **Status line:**
  - Left: the last turn's usage.
  - Right: context `used / size (%)`.
  - Center: a rotating hint, or a transient notice.
- **Mascot:**
  - Shown on the welcome screen (an empty session) as the big genie, 34×24 cells from `genie_34x48.png`, only if it fits.
  - Shown in the header as the small genie, 18×13 cells from `genie_18x26.png`. It is never cropped; if the full header would leave fewer than about 8 chat rows, the header becomes compact with no mascot.
  - On the Home screen the full genie is used if it fits, else the small one, else none.
  - Hidden below 70 columns and while the permission modal is open.
  - Rendering: each vertical pixel pair becomes one `▀` cell, with no resizing. Frames exist in truecolor and 256 colors, chosen by `COLORTERM`. All states use the same frames for now.
- **Input:**
  - Text, `/` commands and images.
  - Line breaks: `\`+Enter or Alt+Enter.
  - Pastes use bracketed paste, with newlines normalized to `\n`.
  - ← on an empty input opens the Home screen.
- **Slash commands never leak to the model:**
  - Text starting with `/` goes to agy only if agy advertised that command.
  - Local commands: `/clear` (same as `/new`), `/model`, `/mode`, `/thought`, `/usage`, `/context`, `/help`, `/rename <name>`, `/resume [text]` and `/color [name]`.
  - Anything else shows "Unknown command: /x".
  - In the slash menu, Enter on a no-argument command runs it, Enter on a command with arguments inserts `/cmd `, and Tab completes. The menu has fixed columns and shows at most 8 rows.
- **Pickers:** `/model` uses `session/set_model`. `/mode` and `/thought` use `session/set_config_option`. If a change fails, a banner shows the error and the session is not marked as an error.
- **Permission modal:**
  - Shows agy's own options.
  - Shows the full command, raw input and `toolCall.content` (text and diffs), wrapped and scrollable. Nothing is truncated.
  - Esc, or closing the session, answers `cancelled`.
  - If a model or config change fails, the pending permission stays up to be answered; it is not auto-cancelled.
- **`ask_question`:**
  - The picker shows with single-select, multi-select and "Other" options, and agy's numbered text is hidden while it is up.
  - It submits only the chosen text, one line per question, and marks the tool call `answered`.
  - Esc dismisses the picker, shows the numbered choices again and returns the session to `idle`.
- **Home screen (← or `/resume`):**
  - Lists Open Sessions, + New Session and Resume Past Session (`session/list`, filtered to the workspace).
  - The workspace is `git rev-parse --show-toplevel`, falling back to the current directory.
  - Ctrl+X on a session: the 1st press sends `session/cancel` only. A 2nd press within 2 s sends `session/close`, moves the session to Resume Past Session at once and removes it from Open Sessions. Esc keeps it.
  - agy's disk history is never deleted.
- **Session names and colors:**
  - The title comes from agy; otherwise it is the first ~40 characters of the first prompt, otherwise a dim "New session". Raw UUIDs are never shown.
  - `/rename` and `/color` are stored only locally, in `$XDG_STATE_HOME/anti-friction/sessions.json` (0700 directory, 0600 file, written atomically).
- **Images:**
  - Ctrl+V reads a PNG with `wl-paste`, or with `xclip` on X11.
  - A paste that is a single path to a `.png`, `.jpg`, `.jpeg` or `.webp` file is attached too. The path can be absolute or start with `~/`, `./`, `../` or `file://`, and may be quoted or backslash-escaped.
  - Each image shows as an atomic `[Image #N]` chip: one private-use character in the input value, so it can't be broken by editing or faked by typed text.
  - Images are sent as ACP `image` blocks after the text, with the chips removed from the text. The transcript still shows the chips.
  - This only works when agy advertises `promptCapabilities.image`; otherwise a banner says "Images aren't supported by this agy version".
- **`/usage` and `/context`:** run locally from per-turn `usage` and `usage_update`. Quota is shown as not available.

## Rulings made during implementation
| Ruling | Why | Cost if wrong |
|---|---|---|
| Clearing the input on Ctrl+C does not count toward exiting | A habitual double-tap can't discard a draft and quit | One extra press to quit with text in the box |
| Only path-like pastes become images; a bare `a.png` stays text; multi-file drops are not split | A filename mentioned in text isn't turned into an attachment | Dropping several files inserts them as text |
| `[Image #N]` chips are removed from the text sent to agy | Zero prompt overhead | The model can't tell where each image was referenced |
| A typed command with no arguments (e.g. `/compact`) is sent on the first Enter | Avoids pressing Enter twice | — |

## Deferred / roadmap
- `@` file mentions (`embeddedContext`), "show all projects" and a custom-directory picker for sessions.
- `/native` (v1.1):
  1. `session/close` the active session.
  2. Leave the alternate screen.
  3. Run `agy --conversation <id>` in the same terminal.
  4. On exit, re-enter full screen and `session/load` the session.
- Different mascot frames or tints per state.
- Command inventory (#21): sort each native agy command into pass-through, can be done locally, or not available. The table is not stored in the repo yet.
- Clipboard support on macOS and Windows.
