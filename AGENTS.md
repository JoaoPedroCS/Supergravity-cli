# AGENTS.md — Anti-Friction

## Project Overview
**Anti-Friction** is a lightweight, Claude Code-style React 19 / Ink 8 / TypeScript 7 (ESM) Terminal User Interface (TUI) that acts as an Agent Client Protocol (ACP) client for Google's unmodified `agy acp` server over `stdin`/`stdout` JSON-RPC.

## Key Files & Commands
- **Approved Design Spec:** `docs/superpowers/specs/2026-12-04-anti-friction-tui-design.md`
- **Implementation Plan:** `docs/superpowers/plans/2026-12-05-anti-friction-tui.md`
- **SDD Progress Ledger:** `.superpowers/sdd/2026-12-05-anti-friction-tui/progress.md` (local only: `.superpowers/` is gitignored and may be absent from a checkout)
  - When resuming after `/clear`, read `/home/joao/.gemini/config/plugins/superpowers/skills/subagent-driven-development/references/resuming.md` and the ledger first, if they exist.
- **Commands:**
  - `npm test` (`npx vitest run`) — run full test suite
  - `npx tsc --noEmit` — typecheck
  - `npm run build` — compile `src/` to `dist/`
  - `npm run generate:mascot` — regenerate `src/mascot/sprites.generated.ts` from `Mascot-look/genie_34x48.png` (native resolution, no resizing: each vertical pixel pair → one `▀` cell, fg = top, bg = bottom, transparent = terminal background; full 34×24 sprite + 34×10 head crop, truecolor and 256-color)

## Current Progress & Resume Rules
- **Completed (Tasks 1–10 + final review):**
  - Task 1 (`c1e9535`): Project scaffold (`package.json`, `tsconfig.json`, `vitest.config.ts`), `src/types/acp.ts`, `src/acp/debug-log.ts`
  - Task 2 (`1390f14`): `src/acp/workspace.ts` (`resolveWorkspaceRoot`, `isUnderRoot`, `filterSessionsByRoot`)
  - Task 3 (`5305719`): `src/store/session-store.ts` (`SessionStore`, throttled badges, `useSyncExternalStore`-safe)
  - Task 4 (`d1ff59c`, `a570270`): `src/acp/client.ts` (`AcpClient`, `checkAgyAvailability`, parallel multiplexing, crash recovery)
  - Task 5 (`c9a9b2d`): `scripts/generate-mascot.ts`, `src/mascot/sprites.generated.ts`, `src/mascot/Mascot.tsx`
  - Task 6 (`08b5ed1`): `src/ui/Header.tsx`, `src/ui/ChatStream.tsx`, `src/ui/StatusLine.tsx`
  - Task 7 (`5932fcf`): `src/ui/PromptInput.tsx`, `src/ui/ConfigPicker.tsx`
  - Task 8 (`e73f05d`): `src/ui/PermissionModal.tsx`, `src/ui/AskQuestionPicker.tsx`
  - Task 9 (`9f34160`): `src/ui/SessionSwitcher.tsx`
  - Task 10 (`65a623a`, `68876f8`): `src/ui/App.tsx`, `src/cli.ts`, `tests/ui/app-integration.test.tsx`
  - Final whole-branch review fixes (`4dcfaa6`)
- **Post-review fixes (`0fbd1e4`..):** one commit per fix — thoughts in a separate block, Enter completes slash suggestions, multi-line input + bracketed paste, two-step Ctrl+X, full permission previews with diffs, alternate screen, terminal-sized layout, scrollable transcript, XDG debug log, graceful shutdown, config-failure banner, surfaced prompt/list errors, portable tests.
- **Next:** no planned task is pending. Ask the user before starting new feature work.

## Non-Negotiable Spec Invariants
- **Startup & Auth:** Check `agy acp --help` on startup (v1.5.0+ required); fail fast with exit code `1` if missing/unsupported or unauthenticated (instruct user to run `agy acp --login`).
- **Process Mode:** Single shared `agy acp` process by default; `--isolated` passes `--process-per-session`.
- **Zero Client Capabilities:** Advertise `clientCapabilities: {}` (no `fs`, no `terminal`).
- **Zero Prompt Overhead:** Never inject wrapper text into prompts; model, mode, and thought-level pickers strictly use `session/set_model` and `session/set_config_option`.
- **Debug Log Privacy:** Off by default; enabled only via `--debug` or `ANTI_FRICTION_DEBUG=1`. Written to `$XDG_STATE_HOME/anti-friction/` (fallback `~/.local/state/anti-friction/`, dir `0o700`), created atomically with `O_CREAT|O_EXCL` and mode `0o600` (no `chmod` afterwards, never reuses an existing file/symlink). The path is printed to stderr at startup.
- **`ask_question` Flow:** Hide `agy`'s plain-text numbered choices while the picker is shown; submit plain chosen option text (one line per question, no wrapper); mark tool call `"answered"`; pressing `Esc` dismisses the picker, re-shows the hidden choices, and returns to `idle`; badge `"Needs Input"`, mascot `"waiting_input"`.
- **`Ctrl+X` & Lifecycle:** In the session switcher, the 1st `Ctrl+X` only sends `session/cancel` (the session stays open); a 2nd press within 2s sends `session/close` and removes it from the menu (`Esc` keeps it). Crash recovery never reloads closed sessions; an explicit Resume reopens one. Never delete `agy`'s disk history.
- **Shutdown & Terminal:** Runs full-screen in the alternate screen (Ink `alternateScreen`, cursor hidden); every exit path (normal, `Ctrl+C`, `SIGINT`/`SIGTERM`, `uncaughtException`/`unhandledRejection`, `exit`) unmounts Ink to restore the primary screen and cursor. Shutdown sends `session/cancel` for in-flight turns, then `SIGTERM`, then `SIGKILL` after ~2s. `Ctrl+C` is a double press handled by `<App />` (Ink `exitOnCtrlC: false`): the 1st press clears a non-empty input (text + image chips) or, on an empty input, shows a dim "Press Ctrl+C again to exit" for 2 s (StatusLine notice, or a line under the Home screen); a 2nd press within those 2 s exits through the normal cleanup path with code `130`. External `SIGINT`/`SIGTERM` still exit immediately (`SIGTERM` → `143`). `Esc` cancels a running turn.
- **Workspace Scoping:** New Session and `session/list` Resume are scoped to `git rev-parse --show-toplevel` (fallback `process.cwd()`), filtered client-side via `filterSessionsByRoot`.
- **v1 Input Scope:** Text, `/` slash commands and images (`@` mentions deferred). Ctrl+V attaches a clipboard PNG (`wl-paste --type image/png`, else `xclip -selection clipboard -t image/png -o`; `src/input/clipboard.ts`) as an `[Image #N]` chip in the input. A chip is stored as one private-use character (U+E000 + N) in the input value, so the cursor moves over it as a unit, Backspace on it removes chip + image, and typed `[Image #N]` text stays plain text (private-use characters are stripped from typed/pasted input); numbering restarts per prompt. Images go out as ACP `image` content blocks after the text block, with the chips stripped from the text (no wrapper text), and only when `agy acp` advertised `promptCapabilities.image` at initialize (`AcpClient.supportsImagePrompts()`); otherwise "Images aren't supported by this agy version". A paste (bracketed or one raw chunk) that is a single path to a `.png`/`.jpg`/`.jpeg`/`.webp` file — absolute, `~/`, `./`, `file://`, quoted or backslash-escaped as terminals deliver dragged files — is attached the same way (`src/input/image-path.ts`); without image support the path stays as text. Multi-line: `\` + Enter or Alt+Enter insert a line break; pastes use bracketed paste (`usePaste`) with line breaks normalized to `\n`. Enter on a highlighted slash suggestion completes it (Tab too) instead of sending.
- **Permission Modal:** Never truncate what is being approved: the full command/raw input and `toolCall.content` (text and diffs) are shown, wrapped, with PgUp/PgDn scrolling and above/below indicators.

## Implementation Notes
- `@agentclientprotocol/sdk` v2.12.1 removed `ClientSideConnection`; `AcpClient` uses `@agentclientprotocol/sdk/unstable` `client()` (`ClientConnection`) + `ndJsonStream` and rewrites incoming `session/update` notifications to an internal method after `DebugLogger` capture so `ClientApp`'s strict `SessionUpdateRouter` Zod parser does not drop valid `agy` payloads or print to stderr.
- `ChatStream` renders the whole transcript in a scrollable viewport (`overflow="hidden"` + `contentOffsetY`, measured with `useBoxMetrics`) instead of `<Static>`; it follows the tail while streaming, PgUp/PgDn scroll (disabled while the permission modal owns those keys). Agent thoughts (`agent_thought_chunk`) live in `TranscriptEntry.thought` and render as a separate dimmed "Thinking…" block.
- Mascot: a session without messages shows `<Welcome />` with the full 34×24 sprite (only when it fits vertically); once the chat starts the header shows the 34×10 head crop. The mascot is hidden below 70 columns (`MASCOT_MIN_COLUMNS`), and the header drops the head while the permission modal is open so the modal's detail area (`maxDetailRows`, computed in `App`) fits. All states share the same frames for now.
- The root `<App />` box is sized to `useWindowSize()` (stdout columns × rows); `installResizeClear` (`src/ui/terminal.ts`) clears the screen before Ink redraws on a real resize.
- SDD `review-package` expects short commit SHAs (e.g., `4b847a9`, `9f34160`).

## Git Rules
- Never create git branches or git worktrees; work directly on `master`.
- Never add `Co-Authored-By:` or any AI attribution trailers to commits.
