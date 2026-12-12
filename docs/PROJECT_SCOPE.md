# Supergravity — Scope and Behavior

This is the source of truth for what the app does and why. It lists only current behavior; earlier decisions are in git history. The invariants are in `AGENTS.md`.

## What it is
A Claude Code-style TUI for Google's **unmodified** `agy acp` (Antigravity CLI 1.5.0+), using ACP JSON-RPC over stdio.
- **It adds:** keyboard-first pickers and approvals, parallel background sessions, token, context and quota visibility, images, and per-model art.
- **It leaves alone:** agy's agent loop, prompts, auth, tools and token usage.
- **Stack:**
  - Node 22.15+ (CI: 22.15.0 floor, latest 22 and 24), TypeScript 7 (ESM), React 19 and Ink 8.
  - Review Node 22 support before its end of life on 30 April 2027. If the minimum changes, update `engines.node`, the exact `@types/node` pin and the CI floor job together.
  - `@agentclientprotocol/sdk` 2.12+, using the `unstable` `client()` and `ndJsonStream`.
  - `pngjs`, used only at build time for the sprites.
  - vitest for tests.
- **Non-goals:**
  - Rebuilding the agent loop or the context manager.
  - LLM-facing commands.
  - fs/terminal services for the agent.
  - File locking between sessions.
  - In-TUI login.

## Verified agy baseline (1.5.25)
- **`initialize`:**
  - `loadSession`.
  - `sessionCapabilities`: resume, close, load, list, fork and additionalDirectories.
  - `promptCapabilities`: `image: true`, `audio: false`, `embeddedContext: true`.
  - `auth.logout`.
  - `_meta.antigravity.tier`: the plan tier, also sent on session/new, load and fork.
- **`session/new`:**
  - models: `availableModels` lists the expanded (model, effort) combinations.
  - modes: `default`, `accept-edits`, `auto` and `plan`.
  - `configOptions`: `model`, `thought_level` (low to xhigh) and `mode`.
    - `model` lists 8 base models, including 3 Orchestrator presets: Neon, Carbon and Argon.
    - With an Orchestrator preset, `thought_level` is omitted, and there are no Planner/Executor controls over ACP.
  - It is followed by `available_commands_update` and `usage_update`.
  - `available_commands_update` sends flat `{ name, description }` entries with no source field.
- **`session/prompt` response:** carries `stopReason` and `usage` (input, output, cachedRead, cachedWrite, thought and total tokens).
  - `/compact` compacts server-side, but during the compaction turn `agy` emits `usage_update` for the summarization call itself (often ≥ pre-compaction usage) and only emits the reduced post-compaction count on the next turn.
- **Parallel turns:** they stream in parallel in one shared process.
- **`ask_question`:** it is not ACP elicitation.
  1. agy sends a `tool_call` named `ask_question` with `args.questions`.
  2. It sets that call to `pending`.
  3. It streams numbered choices as text.
  4. It ends the turn with `end_turn`.
- **Tool calls:**
  - A failing command reports `status: completed` with a nonzero `rawOutput.exit_code`. Tools carry real summaries.
  - Subagents use `invoke_subagent` (`args.Role`, `args.TypeName`).
  - Checklists arrive as `update_steps` tool calls, not as the ACP `plan` update.
- **Commands and sessions:**
  - ACP session IDs equal `agy --conversation <id>` IDs.
  - `/model` and `/mode` are native-TUI-only, so they are not advertised over ACP.
  - Account quota is not exposed over ACP. `agy usage --json` (1.5.22+) provides it.
- **Stale cache:** a running `agy acp` caches each conversation. `session/load`, close then load, and `session/resume` don't see turns made by another agy process. Only a fresh process does.
- **Images and commands:** agy runs an advertised `/command` even from a text block that follows an image.
- **Mentions:** plain `@path` text works for files and folders, with no wrapper and without inlining the file.

## Architecture
One `agy acp` process is shared by all sessions and multiplexed by `sessionId`. An external `SessionStore` (a `Map`) lives outside React. `--isolated` opts in to agy's `--process-per-session`.
The store coalesces active-session notifications during update bursts. The append-only stats store reads `stats.jsonl` lazily, so startup does not parse the full history.

| Mode | Memory | Session start |
|---|---|---|
| Shared (default) | about 274 MB peak; each extra session adds about 12 ms | about 1.2 s for the 1st |
| `--process-per-session` | about 183 MB front process plus about 249 MB per worker | about 1.3 s each |

The client spawning N processes was rejected: it needs about 2.5× the RAM and creates sessions about 100× slower.

## Behavior

### Startup, recovery, exit
- **Startup:**
  - An unknown argument prints `sgy: unknown option '<arg>'` (every one listed, with control characters stripped) and `Run 'sgy --help' for usage.` to stderr and exits with code 2. `--cwd <dir>` (or `--cwd=<dir>`) opens sessions in `<dir>`: `~` is expanded, a relative path resolves against the shell's folder, links are followed, and the folder must be a directory that can be listed. A missing value (`--cwd`, `--cwd ""`, or `--cwd` followed by an option), a repeated `--cwd`, or a folder that is missing, not a directory or can't be opened (`--cwd: not a folder: <dir>`, `--cwd: can't open folder: <dir>`) exits with code 2 the same way. All argument errors are reported together, win over `--help` and `--version`, and happen before anything is written or agy starts. Valid `--help` and `--version` invocations return before loading the React, Ink and ACP SDK modules. Normal startup dynamically loads the UI and session helpers; large overlays are loaded only when opened.
  - **A current folder that no longer exists:** it is read only when needed. `--help`, `--version` and an absolute or `~` `--cwd` work from a removed folder; a relative `--cwd` there is an argument error (`--cwd: the current folder no longer exists; use an absolute path`, exit 2); a normal start without `--cwd` prints `sgy: the current folder no longer exists. cd into a folder, or pass --cwd <dir>` and exits 1, before `Starting agy acp…`. The not-a-TTY error stays exit 2.
  - **Launch folder and project root:** two folders, from `resolveLaunchFolders` (`src/acp/workspace.ts`). The **session folder** is where the launch happened (or `--cwd`), as a real path: the first `session/new`, `+ New session` in the Agents view and `/new` with no active session open there (with an active session `/new` opens in that session's folder). The **project root** is the git toplevel of that real path, or the folder itself outside a repository, or when an inherited `GIT_DIR`/`GIT_WORK_TREE` gives a root that does not contain the folder. It groups `/resume` and the open-session rows. A link into another repository is grouped under the target's repository. The `agy acp` process itself keeps the shell's folder; only the ACP session folder changes. `@` mentions, pasted `./` and `../` image paths and transcript path labels resolve from the active session's folder (fallback: the launch folder); links keep their original `file://` target. One rule for both Git lookups of a folder (the project root and the `@` mention listing, `gitEnvForFolder`): inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_COMMON_DIR` apply only when `GIT_DIR` is set with a work tree of its own (`GIT_WORK_TREE` or the repository's `core.worktree`) and that work tree contains the folder (a separate git dir, such as a bare "dotfiles" repository with `GIT_WORK_TREE=~`, or vcsh/yadm); otherwise the mention listing ignores all four. Root discovery also ignores all four without an explicit association, including in linked checkouts. An explicit work tree elsewhere keeps the session folder as its own root. `GIT_DIR` alone is ignored: Git would take the current folder as the work tree of whatever repository it names.
  - `--help` has the sections Requires, Options, Environment (`NO_COLOR`, `NODE_ENV=development`, `SUPERGRAVITY_DEBUG`, `SUPERGRAVITY_REDUCED_MOTION`, `XDG_STATE_HOME`), Files (the state dir, resolved at runtime, and every file in it) and In the app.
  - When stdin or stdout is not a TTY, sgy prints a short `sgy:` error saying it needs an interactive terminal (on Windows also the `winpty sgy` hint) and exits with code 2, before writing any escape sequence or starting agy.
  - Before React or Ink load, `preloadProductionReact()` (`src/react-runtime.ts`) loads React, its JSX runtime, Ink's reconciler and constants and the scheduler as production builds, only when `NODE_ENV` is unset (any value, `""` included, is the user's choice and React applies its own rule). `NODE_ENV` is set and deleted again in one synchronous step, so agy, its probes, git and clipboard tools see exactly the user's environment. If a module already loaded, or a load fails, it loads nothing or rolls back, and the development build runs. `NODE_ENV=development` forces the development build.
  - While agy is checked, a dim `Starting agy acp…` line is shown. It is erased before the first frame, before any startup error, and on Ctrl+C or SIGTERM during the check. A setup error after that line erases it, prints its own `sgy:` line and exits 1.
  - Startup checks `agy acp --help`. A missing agy, an agy older than 1.5.0 or no login exits with code 1. Every startup error starts with `sgy:` and names a fix: an agy not found on `PATH` or not executable, an agy too old to use (update it and check `agy --version`), or no login (`agy acp --login`), with the cause stated once. On Windows, `agy` is resolved on `PATH` (`.exe`/`.com` preferred over `.cmd`/`.bat`, running batch shims via `ComSpec` with `windowsHide: true`).
  - The quota probe starts in parallel with agy startup. The ACP process starts with automatic agy updates and browser launch disabled. On Windows, these overrides and the configured auto-compact override replace environment keys regardless of case.
- **Crash recovery:**
  1. In-flight turns become `interrupted`, and their permission prompts clear.
  2. agy is respawned and `initialize` runs again.
  3. `session/load` runs for every session that is open and not closed, with its `additionalDirectories` when advertised, then restores each session's previous model, effort, and mode via `session/set_model` and `session/set_config_option`.
  - Each session waits for its own replay and settings restoration. Recovery can proceed independently for other sessions. A load failure marks only that session `error`.
  - A `start()` call waiting on crash recovery receives any initialization failure. Starting after an explicit stop restores the Orchestrator bridge for new sessions.
- **Terminal:**
  - The app runs in the alternate screen with the cursor hidden, auto-wrap off, and SGR mouse (clicks, wheel, and button-event drag `?1002h`) on unless `--no-mouse` is given.
  - Every exit path restores the terminal (including `?1002l`, `?1000l`, `?1006l`): normal exit, Ctrl+C, SIGINT/SIGTERM, `uncaughtException` and `exit`.
- **Internal errors:** an `unhandledRejection` is not fatal. It shows `Internal error: <first line> · sessions keep running; /restart if something looks stuck` (terminal controls stripped, the bridge token redacted, at most 200 characters, repeats within 5 s dropped, up to 5 queued before the UI mounts) and logs the stack with `--debug` (direction `app`). An `uncaughtException` stays fatal: restore, exit 1.
- **Shutdown:** `session/cancel` for in-flight turns, then SIGTERM, then SIGKILL after about 2 s (using `taskkill /PID <pid> /T /F` on Windows for wrapped `.cmd`/`.bat` trees or stubborn processes).
- **Resume hint:** after the terminal is restored, a dim `Session "<title>" saved · resume with: sgy, then /resume` line is printed when the active session has a transcript (also after a double Ctrl+C). The title has terminal controls stripped and is capped at 60 characters. The exit code is unchanged.
- **Ctrl+C:**
  - With a prompt selection, Ctrl+C (legacy `\x03`) copies it and never clears the draft or arms exit.
  - Otherwise the 1st press clears a non-empty input, images included. Clearing doesn't count toward exiting. The cleared draft is kept in memory so `↑` brings it back (it isn't saved to `history.json`, is dropped on submit, and is skipped when it equals the newest history entry). Ctrl+C also closes `Ctrl+R` search.
  - On an empty input the 1st press shows "Press Ctrl+C again to exit" for 2 s, adding how many queued prompts will be lost when any are queued. A 2nd press within that window exits with 130.
  - With an overlay open, Ctrl+C never clears the draft. An AskQuestion "Other" field is cleared first.
  - The kitty keyboard protocol is enabled in auto mode (`disambiguateEscapeCodes`), so Ctrl+Shift+C arrives as its own key (CSI `99;6u`). It copies the prompt selection and is a no-op without one. Raw Esc matchers also accept CSI `27u`.
  - Limit: on terminals without the kitty protocol, Ctrl+Shift+C is the same as Ctrl+C, so with no app selection it clears the draft. A terminal's own Shift+mouse selection is copied only if the terminal handles Ctrl+Shift+C itself.
- **Debug log:**
  - It is turned on with `--debug` or `SUPERGRAVITY_DEBUG=1`. `ANTI_FRICTION_DEBUG=1` is still read as a fallback.
  - It is written to `$XDG_STATE_HOME/supergravity/` (default `~/.local/state/supergravity/`): a 0700 directory, with each file created 0600 with `O_EXCL` and never reused.
  - The path is printed to stderr.
  - Base64 image `data` is redacted. The orchestrator bridge token (`SUPERGRAVITY_MCP_TOKEN` in `mcpServers[].env`) is written as `[redacted]`, in every direction. With or without debug logging, the transport also redacts echoes of the token in ACP responses, errors and updates before dispatch. Bridge events and MCP replies receive the same protection.
  - Writes are batched, and synchronous exit cleanup flushes pending frames before closing the file.

### State dir (`$XDG_STATE_HOME/supergravity/` on POSIX, `%LOCALAPPDATA%\supergravity` on Windows)
- **Resolution:** on Linux/macOS, `$XDG_STATE_HOME/supergravity` (fallback `~/.local/state/supergravity`). On Windows, `$XDG_STATE_HOME` if set and absolute, else `%LOCALAPPDATA%\supergravity` (fallback `USERPROFILE\AppData\Local\supergravity`).
- **Migration:** the old `anti-friction/` directory is migrated once and never deleted. If both exist, `supergravity/` is left as is.
- **Files:** each is 0600, written atomically (retrying transient `EPERM`/`EBUSY` renames on Windows).
  - When `history.json`, `sessions.json` or `open-sessions.json` can't be written (disk full, read-only folder), the change stays in memory for this run, one banner names the file, and the next write retries everything unsaved. A prompt is always sent. A failed `config.json` write shows `Failed to save setting`.
  - `config.json`: `quotaEnabled`, `notifications`, `defaultModel`, `defaultEffort`, `defaultRole` (optional `"planner"` when Custom Orchestrator is saved as default), `defaultMode` (default `auto`), `stickyHeader`, `headerSize`, `autoCompactOverride`, `fileIcons`, `chatDetail`, `reducedMotion` (optional boolean), `orchestrator` (`enabled: false` by default).
  - `history.json`: per-workspace prompt history powering `↑`/`↓` boundary recall and inline `Ctrl+R` reverse search. Each prompt is recorded under its session's folder. A session in a subfolder of the project root also recalls the prompts recorded at the root (everything from before a launch in a subfolder), in file order; the root and sibling folders never show the subfolder's prompts. It keeps the newest 500 entries per workspace, 5,000 entries in all, and at most 2 MB of prompt text in all. Prompts longer than 16 KiB (16,384 UTF-16 code units) are not recorded and are skipped when session prompts are merged in. Consecutive duplicates are dropped, image chips are left out, and session prompts already in the stored list are not repeated, after `/resume` or when sessions share a workspace. Writes are atomic.
  - `sessions.json`: local renames, colors, extra directories, optional `role` (`planner`/`builder`) and `parentSessionId`, and each session's `modelId`, `thoughtLevel` and `modeId`, restored on `/resume`. Settings replayed during `session/load` are never persisted. A saved model agy no longer offers is skipped silently on resume. Saves read, merge, then write, but two `sgy` instances saving at the same moment can still lose one update to `history.json`, `sessions.json` or `open-sessions.json`; a lock is planned.
  - `open-sessions.json`: per-workspace list of open (non-closed) Agents-view sessions (up to 50 per workspace, read-merge-write; two instances saving at the same moment can lose one update, a lock is planned) so a fresh launch restores them immediately under `Idle` on `←` without calling `session/list` or `session/load` until opened.
  - `quota-cache.json`: the last good quota snapshot, so the first `/usage` is instant.
  - `stats.jsonl`: append-only, one record per visible ACP turn response. Failed appends retain a bounded retry buffer.
    - Malformed or truncated lines are skipped, and an append after a truncated line starts on a new line.
    - A legacy `stats.json` is imported once, only when `stats.jsonl` doesn't exist.
    - The in-memory view doesn't pick up other processes' appends until the next load.

### Layout
- **Sizing:**
  - The root is terminal columns × rows. The prompt box and footer never shrink; only the header and the chat viewport do. The layout budget uses the measured height of the prompt (dropdown included), and the prompt and its dropdown together never take more rows than the header, banner and footer leave.
  - Below 5 rows the app shows a `Terminal too small` line above the footer. The header, chat and prompt stay mounted but hidden, so the draft is kept, and keys don't reach the hidden prompt, overlays or permission modal until the terminal is big enough again. Ctrl+C doesn't clear the hidden draft, and Ctrl+O and the chat scroll keys do nothing. With a permission request pending the line reads `Terminal too small · an approval is pending`.
  - When the chat viewport has fewer than 3 rows and its content is clipped, it is left blank instead of showing fragments of bordered blocks. A prompt bubble whose text has scrolled out is masked too.
  - Resize events are coalesced on a ~34 ms (~30 fps) cadence through a synchronized stdout proxy that suppresses Ink's unsynchronized resize clears and stale-dimension frames, then repaints atomically from cursor home inside DEC 2026 synchronized output (`BSU`/`ESU`).
- **Rendering:** Ink incremental rendering is enabled. `<ChatStream />` virtualizes the transcript and caches measured row heights by terminal width for long-chat scrolling.
- **Header:**
  - `stickyHeader` sets where it goes: `pinned` (default) keeps it above the chat, and `scroll with chat` puts it at the top of the transcript. When the header scrolls with the chat, the effort is shown as a label on the prompt's top border instead.
  - `headerSize` (`full` default, or `small`) sets the preferred header mode. The full header shows `Supergravity · <title>` + geometric status badge (`○ Idle`, `◐ Thinking`, `● Working`, `◆ Needs Approval`, `◈ Needs Input`, `✓ Done`, `■ Interrupted`, `✕ Error`), `<model> · <effort>`, and the workspace folder basename (`+N dirs` when extra directories are attached) with the `normal` `11×3` model tile in 5 rows (`6` with an error line).
  - The layout picks the largest header mode that fits: `full` when it leaves at least 8 chat rows (3 on the welcome screen, 9 with an overlay open); else `compact`, the 4-row header with the `small` `5×2` model tile (hidden on narrow terminals), when it leaves at least 2 rows; else `line`, one row with the title on the left and the status right-aligned; else no header. `small` skips `full`. A taller draft can shrink the header; opening the slash menu never does, and a taller terminal never makes it smaller.
  - While a permission request is pending, the header shrinks until the modal gets at least 6 detail rows (or all of them, if fewer).
  - A startup or error banner takes 2 rows plus up to 3 wrapped lines (the last one cut with `…`), and drops to one line before the header has to. Startup warnings show as `Warning:`, not `Error:`.
  - Model tiles are hidden under `NO_COLOR`. The `Supergravity` brand is dropped from narrow headers.
  - `Supergravity` uses the consistent default foreground color across models, while model and effort values use the active model theme accent and dim accent.
- **Transcript:**
  - It follows the tail while streaming. PgUp/PgDn move by the viewport height minus 2 rows, and the mouse wheel by 3 lines. `Ctrl+Home` jumps to the top and `Ctrl+End` to the tail, which resumes following. Plain `Home`/`End` belong to the prompt. Submitting a prompt unpins the view and follows the tail.
  - While scrolled up, an inverse hint `↓ N more lines · Ctrl+End for latest` shows below the chat, with `· new output` once entries or the active turn changed since you scrolled. A scrolled-up view keeps its top entry in place across resizes and chat-detail changes.
  - Wheel and page keys don't scroll the transcript while an overlay is open.
  - Dragging across the chat viewport matches Ink's exact text wrapping and terminal cell widths (preserving indentation and wide Unicode glyphs), clips the inverse highlight strictly above the `↓ N more lines` indicator, ignores Shift-modified wheel events, anchors to content rows synchronously across wheel scrolling, excludes empty left-margin spaces on right-aligned user bubbles, and auto-copies the plain selection on mouse release (`Copied selection`), while clicks without drag and wheel scrolling work normally. Rows that the terminal soft-wrapped are joined back into one line with their real whitespace, and real line breaks are kept; masked rows are left out. Rows of entries outside the rendered window are still copied one row per line. Tabs in transcript text are expanded to 8-column stops the way Ink draws them, so row estimates and the highlight match the screen; copied text gets those spaces, not tab characters.
  - Each turn is drawn in arrival order: thoughts, text, then tool calls. Live thinking uses the themed `<ThinkingIndicator />` with a braille spinner (`⠋`–`⠏`), falling back to `· Thinking…` when inactive or static. A finished thought is labelled `Thought for Ns` in every detail level. In `minimal`, the indicator reads `Working…` while a tool runs (not while it awaits approval) and hides once text streams.
  - **Interrupted and failed turns:** when a turn is cancelled, errors, or agy crashes, tool calls still pending or running are marked interrupted (`⊘`, dim, `interrupted`) and the turn ends with a local `Interrupted` line, or `Turn failed` / `Turn failed: <message>` in the error tone. A turn that stops on `max_tokens`, `max_turn_requests` or `refusal` marks its unfinished calls interrupted and ends with a plain notice: `Reply cut off: output token limit reached`, `Stopped: turn request limit reached` or `The model declined to continue` (none for hidden turns). When agy exits unexpectedly, the notice that it is restarting is shown as an error. Calls left unfinished in replayed history (`/reload`, `/resume`, crash recovery) also show as interrupted, and a late unfinished update doesn't revive them. Hidden keepalive turns get no line. These markers are local; nothing is sent to agy and agy history is untouched.
  - User messages are right-aligned inside a bounded rounded bubble (up to 80% of the viewport width, clamped on narrow terminals) using the model or session accent border color.
  - Sent/completed `HH:MM` local timestamps are shown under live user messages and completed assistant messages (omitted on replayed history without timestamps, in-flight turns, and system notices).
- **Chat detail:** `chatDetail` is cycled by `/focus [minimal|balanced|detailed]` or `/config` (legacy `"focused"` in `config.json` migrates silently to `"minimal"`). `Ctrl+O` toggles per-session in-place expansion of collapsed thoughts, action groups, tool output, and inline diffs without changing `config.json`.
  - `minimal`: compact focus mode — shows live `<ThinkingIndicator />` and only the currently active tool call while running, then collapses finished tool activity into a single summary line above the final output (hiding completed thoughts). The summary counts only settled calls (including `N interrupted`) and is marked by the worst outcome (failed, then interrupted, then done).
  - `balanced`: groups consecutive thoughts (`◦ Thought for 18s`), reads/searches (`• Explored …`), and commands (`• Ran …`), collapses `>= 4` consecutive middle action groups into a single expandable summary, and keeps edits (with `+N −M` stats and 4-line diff preview), active calls, and failures visible.
  - `detailed` (default): shows every thought, tool call, raw command, first 3 output lines, and up to 8 inline diff lines per edit (syntax-colored context + intra-line emphasis).
- **Markdown & code:** Zero-dependency syntax highlighting for JS/TS, Python, Shell, JSON, Go/Rust/C/C++/Java, YAML/TOML/SQL/CSS/HTML, and diffs; headings (`#`–`######`), bold, italic, strikethrough, blockquotes, lists, and responsive GFM tables (falling back to stacked `▎ Header: Value` cards on narrow terminals or when a column would be narrower than its longest word, with record spacers occupying a transcript row in rendering, scrolling, and copied text).
  - **Spacing:** a run of blank lines becomes one blank row. Code blocks and tables get one blank row around them, except at the edges of the text, and leading and trailing blank lines are trimmed. Inside prose, runs of spaces collapse to one so wrapped rows start flush.
  - **Blocks:** CommonMark code fences (backtick and `~~~` fences, with the closing run at least as long as the opener; an unclosed fence runs to the end), the same scanner for `/copy`; `---`, `***` and `___` rules; task items (`☐`/`☑`, done items dimmed); `+` bullets and bullets that vary by depth (`•`, `◦`, `▪`); setext headings (`===` or at least 3 `-` under a one-line paragraph, never the last line); a blank row before headings; block quotes with a `│` rail. A fence's language is a one-row `── lang ──` header inside the code rail, cut to the width.
  - **Inline:** nested spans (``**bold `code`**``), backslash escapes, `__bold__` (not inside a bare identifier like `__init__`), `***bold italic***`, and code spans delimited by matching backtick runs.
- **Background attention & OSC 52:** The footer prioritizes a background attention badge (`◆ N needs approval` / `◈ N need input`) above hints/remote/usage, and emits a throttled terminal bell + OSC 9 alert when a background session transitions into `waiting_approval` or `waiting_input` (toggleable via `notifications` in `/config`). The badge and the bell count the active session too while an overlay covers it.
- **Clipboard writes** try, in order: the native tool (`wl-copy` or `xclip`, `pbcopy`, PowerShell); inside tmux (`TMUX` set), `tmux load-buffer -w -` followed by a tmux-wrapped OSC 52; then OSC 52 written both raw and tmux-wrapped, capped at 100 KB, on a TTY. When only OSC 52 was used, the copy can't be confirmed by the terminal, so the notice reads `Sent to terminal clipboard (OSC 52)`. `/copy` picker labels are kept whole and only the preview is cut; both are stripped of terminal controls.
- **Links:** Markdown links and bare `http(s)://` URLs become OSC 8 hyperlinks, with a `text (url)` fallback (a bare URL is shown once). Link targets may contain balanced parentheses, and trailing punctuation is left out of bare URLs. Control characters are stripped from link targets, and `file://` paths are shown relative to the workspace.
- **Untrusted text:** text that comes from agy (session titles, advertised command names and descriptions, tool titles, commands and output, approval details, `/resume` rows and the exit hint) has terminal control sequences stripped before it is drawn. Message and thought text, plans, titles, diffs, mode and model names and error lines are cleaned once as they enter the store, with a sequence split across streamed chunks joined first. Stripping takes linear time, and a stray `ESC]` without a numeric code drops only those two bytes.
- **Theme (`theme.ts`):**
  - The active model and effort set accent, dim and intensity tokens.

    | Model | Color |
    |---|---|
    | Neon | `#FF2E54` |
    | Hydrogen | `#E2F1FF` |
    | Argon | `#A855F7` |
    | Carbon | `#94A3B8` |
    | Orchestrator | `#F5B82E` |
    | Opus | `#E06D3B` |
    | Fable | `#F4726A` |
    | Sonnet | `#F59E0B` |
    | Haiku | `#FB923C` |
    | unknown | `#4285F4` |
  - Model accent stays scoped to model identity and subtle chrome (`<ModelArt />`, `Header` model/effort values, assistant `◆` gutter, user bubble border in `dimAccent`, prompt border in `borderSubtle`/`dimAccent` and `>` caret, Agents preview chrome, live `<ThinkingIndicator />`, `<EffortBar />`, active picker/dropdown `▎` rail, active Settings tab).
  - Semantic palette (`semantic-colors.ts`, exposed as `theme.semantic`) colors in-session content and structural chrome by role with truecolor, ANSI16, and `NO_COLOR` (`undefined`) modes: inline code, links, file paths, shell commands, tool-call category glyphs, diffs, status badges, subtle/strong borders (`borderSubtle`, `borderStrong`), muted/faint text (`textMuted`, `textFaint`), and code surfaces (`surfaceCode`); markdown headings and fenced code bodies (framed by a `▎` left-rail) stay neutral default foreground.
  - `/color` offers 12 curated truecolor accents (`coral`, `peach`, `amber`, `lime`, `mint`, `teal`, `sky`, `indigo`, `lavender`, `pink`, `rose`, `sand`) with ANSI16 fallbacks and legacy alias support (`cyan → teal`, `green → mint`, `yellow → amber`, `magenta → lavender`, `blue → sky`, `red → coral`, `white → sand`). An explicit `/color` wins on prompt borders, session pills, and checklist accents. A pill's label is literal black or white (hex) and bold in truecolor; in 16 colors it is the palette's black or white without bold, since bold palette black is drawn gray by many terminals.
  - It falls back under `NO_COLOR`, `TERM=dumb` and terminals without truecolor. Truecolor is enabled for `COLORTERM=truecolor|24bit`, `WT_SESSION` (Windows Terminal), and `TERM_PROGRAM=iTerm.app` (macOS `Terminal.app` falls back to ANSI16/256-color). `FORCE_COLOR` is honoured: `0` no color, `1` 16 colors, `2`/`3` the full palette.
  - Under `NO_COLOR` no color is written anywhere, Settings and the Agents view included. Bold, dim and inverse still render, so the prompt caret stays visible.
- **Animation:** one shared, auto-stopping `AnimationClock` drives every animation. Animations are static under `NO_COLOR`, without a TTY, and with reduced motion: `reducedMotion` in `config.json` (Settings › Config › Reduced motion) or `SUPERGRAVITY_REDUCED_MOTION=1` (or `true`). Reduced motion keeps colors; turning it off in Settings resumes animations at once.
- **Ctrl+L** clears the screen and repaints the last frame, keeping all state.

### Footer
- **`Ctx:` measures against `min(model window, auto-compact window)`:**
  - The auto-compact window is 400K, or `autoCompactOverride`, which is passed to agy as `AGY_CLI_AUTO_COMPACT_OVERRIDE`.
  - The value is parsed once at launch (and refreshed on `/restart`). Editing it in `/config` shows "Applies on next launch".
  - The footer, `/context`, `/usage` and `/compact` feedback all share this calculation, and the footer colors `Ctx:` by step of the auto-compact window: ≤25% plain, ≤50% yellow, below 90% orange, ≥90% red; the figure is bold above 50%. `/context` keeps the 80% / 95% severity colors.
- **Footer:** `<Footer />` is one row under the prompt, always shown (also with an overlay open, and on the `Terminal too small` screen). Left: the mode (`▸ default` dim, `▸▸ accept-edits`, `▸▸ auto`, `▸▸ plan`, each colored from the semantic palette), ` (shift+tab to cycle)`, then the notice or `Esc to interrupt` or `? for shortcuts`. Right: `Orch:` (when `orchestrator.enabled` is true and the session is a Planner: planner → builder models/efforts, active/max builders, and Planner cache warmth, only once agy has listed `delegate_task` for the session; before that `Orch: waiting for agy`, and `Orch: not attached` for a Planner label without the shim), `⇄ remote`, quota and `Ctx:`. The footer is always 1 row, so the bottom chrome is the measured prompt height (3 rows when empty) plus 1. Segments drop in order cycle hint, remote, usage, then the default hint; mode and Ctx stay, and the mode is cut with `…` as a last resort. A transient notice is never dropped: if it does not fit with the mode, the mode is hidden and the notice is truncated with `…` next to Ctx. Effort is not in the footer.
  - `Shift+Tab` cycles agy's permission modes via `session/set_config_option`, guarded against overlapping requests.

### Quota (`% used`)
- **Source:** only `agy usage --json` (agy 1.5.22+).
  - Run with a 30 s timeout, a 1 MiB cap and one probe in flight.
  - Polled every 5 min in the background, with a 1-min floor after a turn.
  - `/quota off` or the Config tab turns it off. `/quota on` probes at once.
- **Display:** always `% used` (100 − remaining), for the Gemini pool and the third-party (Claude) pool.
  - The Usage tab shows a `█░` bar per bucket (10–40 cells) plus `% used · resets in …`. Compact layouts show a `% used` summary.
  - The footer shows only the active model's pool, as its window and `% used` (for example `5h 82% used` or `Weekly 85% used`), with no glyph.
    - The Agents strip uses the same window names (`Gemini · 5h 20% · Weekly 50% used`). Token counts use lowercase `k` and one-decimal `M` (`1.0M`, never `1048k`) everywhere.
    - Colored by a fixed blue → green → yellow → red gradient (`usage-color.ts`; 4 steps in 16-color terminals), dim when older than 10 min.
    - The same gradient colors the Agents strip and the `/usage` bars. `/usage` headers are neutral.
  - Unused buckets show `0% used (not started)`. Invalid fractions are rejected.
- **agy older than 1.5.22:** classified `too_old`. Usage says to run `agy update`, polling stops, and the footer shows nothing.

### Input
- **Editing:**
  - The empty prompt shows the longest placeholder that fits on one row (the widest is `"/commands to see available commands"`). It takes text, `/` commands, `@` mentions and images.
  - Pressing `?` on an empty input (with no images) opens the help overlay without inserting `?`.
  - `Shift+Enter`, `Alt+Enter`, or `\`+Enter adds a line break (also when `\` and Enter arrive in one chunk). Enter on a draft of only whitespace clears it without sending.
  - **Enter and pastes in one chunk:** a chunk that is one line of text ending in a lone `\r` is that text plus Enter, so fast typing, SSH batching and key replay still submit. A chunk with a line break followed by more text is an unbracketed paste: it keeps its line breaks and tabs and never submits. A non-bracketed single-line paste that ends in `\r` therefore submits.
  - **Height:** the prompt body is capped at 40% of the terminal rows (at least 2, at most 10 rows) and scrolls to keep the caret visible, with a dim `↑ N more lines  ↓ N more lines` row while it scrolls. Rows are drawn from one grapheme-aware row model that wraps by character, so what is on screen is what Home/End, `↑`/`↓` and the mouse use. A full last row adds an empty row for the caret.
  - **Widths and graphemes:** rows are measured in terminal cells (wide characters take 2, combining marks 0, an image chip its label width), and a tab is drawn and measured as 4 spaces. Backspace, Delete, `←`/`→` and Shift selection step over whole grapheme clusters (emoji ZWJ sequences, flags, combining marks), and the caret covers the whole cluster. Image chips stay atomic.
  - `↑`/`↓` navigates soft-wrapped visual lines (accounting for `[Image #N]` chip widths and keeping a sticky visual column) when no dropdown is open and not recalling a queued prompt; at the top/bottom visual line boundary, `↑` jumps to the start (`0`) and `↓` jumps to the end (`value.length`), extending selection with `Shift`.
  - Readline & selection shortcuts: `Ctrl+A`/`Ctrl+E` (line start/end), `Home`/`End` (start/end of the visual row; `Shift` extends the selection), `Ctrl+B`/`Ctrl+F` (back/forward one character, collapsing a selection like `←`/`→`), `Ctrl+U`/`Ctrl+K` (kill to line start/end), `Ctrl+W`/`Alt+Backspace`/`Ctrl+Backspace` (delete previous word), `Alt+D` (delete next word), `Ctrl+D` (delete the character under the cursor; does nothing on an empty prompt), `Ctrl+Y` (paste the text deleted last by `Ctrl+K`, `Ctrl+U`, `Ctrl+W` or `Alt+D`; each kill replaces it), `Ctrl+Left`/`Ctrl+Right`, `Alt+Left`/`Alt+Right` and `Alt+B`/`Alt+F` (word jump; `Alt+Shift` selects), `Shift+Arrow` selection (`Ctrl+Shift+Left/Right` by word, replace on typing/Backspace/Delete, `Ctrl+Shift+C` copy, `Esc` clear).
  - **History:** `↑`/`↓` at the first/last visual row step through prompt history (the draft is kept and restored). `Ctrl+R` opens inline reverse search over the original text: `Ctrl+R` or `↑` step to older matches, `Ctrl+S` or `↓` to newer ones (`Ctrl+S` needs terminal flow control off, which raw mode does), Enter, `←`/`→` or `Home`/`End` accept with the caret placed by that motion, and the matched text is bold. Esc, `Ctrl+G` or `Ctrl+C` closes it. Keys, Enter and pastes that arrive in one chunk go to the search (a paste adds its first line to the query), and `Ctrl+Enter` accepts the match instead of sending the hidden draft.
  - Mouse click-to-position cursor and drag-to-select + auto-copy work inside the prompt input bar (disabled with `--no-mouse` or when an overlay is open).
  - Pastes use bracketed paste, with newlines normalized and escape and control characters removed. Pastes of 10 or more lines fold into an inline `[Pasted N lines]` chip and expand verbatim on send, copy, queue recall, history and failed-send restore.
  - Forward Delete deletes at the cursor.
  - ← on an empty input (with no selection) opens the Agents view.
- **`@` mentions:**
  - `@` opens the fuzzy `<PromptDropdown />` over workspace files and folders. It respects `.gitignore` and skips `.git/`, `node_modules/` and `.sgy/worktrees/`.
  - The index holds at most 10,000 entries. Past the cap, a Git listing still offers exact paths, then exact file names, then fuzzy matches, then the shortest substring matches (at most 50); a non-Git listing that stopped early looks up one exact relative path on disk (one lookup at a time, never outside the workspace, `.git`, `node_modules` or `.sgy/worktrees`).
  - `Tab` or `Enter` inserts `@rel/path ` (folders get `@rel/dir/` so you can drill in). Paths with spaces are quoted.
  - It shows `Indexing files…` until the workspace is indexed (or a lookup is pending), then `No files match "<query>"` for a complete index, or `No indexed file matches "<query>" (the index is incomplete)` for a partial one.
  - `Esc` dismisses it.
- **Running turns:**
  - `Esc` (after dismissing any open dropdown) or `Ctrl+X` interrupts the running turn via `session/cancel`, preserves the draft, shows `"Interrupting…"`, and cancels any pending force-send.
  - `Ctrl+G` or `Ctrl+Enter` cancels the running turn and force-sends the current draft (or queued head on empty input) as soon as cancellation settles, without overlapping turns.
  - Enter during a turn queues the prompt for that session. Local slash commands still run at once.
- **Prompt queue:** in memory only.
  - Queued prompts are pinned above the prompt (`⏳ N queued · ↑ edit · Ctrl+G / Ctrl+Enter send now · Esc interrupt`, up to 3 shown). The title drops hints from the end to fit the width.
  - They are sent verbatim, one per turn, when that session's turn ends `done`/`idle`. Each session drains on its own, in the background too.
  - An interrupted or errored turn, or a failed send, pauses the queue (`⏸ … paused`). A failed prompt goes back to the front.
  - Enter on an empty prompt resumes the queue. `↑` on an empty prompt pulls the newest queued prompt back into the input.
- **Send errors:**
  - A failed send restores the draft and its images (only into an empty input) and shows `Failed to send prompt: …`.
  - Submitting a non-command prompt or session-only command with no session shows "No active session". On that screen the notice keeps its rows, and the prompt and its slash menu get the rows left under it (at least 3). Account slash commands work without an active session.

### Slash commands
- **Routing:** text starting with `/` goes to agy only if agy advertised it. Local commands run locally. Anything else shows "Unknown command: /x" and stays in prompt history. The one exception is a path: text whose first word holds a second `/` (`/etc/hosts …`, `/tmp/x.log`) is sent as a normal prompt. A dot alone does not make a path, so `/compact.` is an unknown command.
  - `/usage`, `/quota`, `/config`, `/help`, `/commands`, `/resume`, `/restart`, `/logout`, `/remote-control`, `/new` and `/clear` work without an active session (from the "No active session" screen and the Agents view).
  - Sent prompts are shown without terminal escapes; agy still gets the original bytes. Drafts sent from the Agents view are recorded in prompt history under the new session's folder.
- **Slash menu:**
  - Grouped under **Supergravity** (local), **agy** (built-ins, listed in `AGY_BUILTIN_COMMANDS`) and **Skills**; group headings show only for an empty query. Every advertised command is shown. Each command takes one row that lists its aliases (`/permissions`, `/mode` → `/permissions-mode`; `/thought` → `/effort`; `/commands` → `/help`); typing an alias matches and runs it.
  - Results are ranked exact > prefix > word prefix > fuzzy, then by fuzzy score, then by catalog order.
  - At most 8 rows, each kept to one line with fixed columns. When a description is cut, the selected one shows in full on a footer line. While scrolling, the menu keeps its height and shows one `↑ N more  ↓ N more` row. It never draws more rows than the layout gives it: it drops the footer first, then shows a one-line summary.
  - Highlighted suggestion selection takes precedence on `Enter` and `Tab`: `Enter` opens a picker, runs a no-argument command, or inserts `/cmd ` for one with arguments; `Tab` completes the highlighted item.
  - A bare `/` followed by Enter does nothing. Typing part of a destructive command (`/clear`, `/restart`) and pressing Enter completes the full name into the input; a second Enter runs it.
- **Local commands:**
  - `/clear`: resets the current session in place with a fresh underlying session (carrying over `cwd`, model, effort, permission mode, and local title/color/extra directories), then closes and removes the old session without deleting disk history (or starts a fresh session when sessionless).
  - `/new`: starts a new session alongside current ones with the current new-session defaults.
  - `/model`, `/effort` (`/thought`), `/permissions-mode` (aliases `/permissions`, `/mode`), `/color [name]`: pickers (see below).
  - `/plan`: with no args, it switches to ACP `plan` mode. With args, it forwards `/plan <task>` to agy.
  - `/usage`, `/quota [refresh|on|off]`, `/config [get|set <key> [value]]`: opens the settings modal, or reads/updates `config.json` keys directly (including `orchestrator.*` and the `subagents.maxParallel` alias; setting builder effort to `xhigh` shows a warning).
  - `/context`: the context panel.
  - `/view`: a pager over the newest tool call whose command, diff or output the transcript hides (`[`/`]` for older and newer ones; Home/End/PgUp/PgDn/↑/↓; End follows output). It opens in the prompt slot, closes when the call goes away, on a session switch, or when a permission or question arrives (which stays pending). Arguments give a usage error; no such call gives a notice.
  - `/help`, `/commands` (and `?` on an empty prompt): open the help overlay, with or without a session. It lists the Supergravity, agy and Skills commands and the shortcut groups Editing, Navigation, Turns & queue and Input. It scrolls with `↑`/`↓`, PgUp/PgDn and Home/End, closes with Esc, `?` or `q`, and writes nothing to the transcript.
  - `/focus`: toggles chat detail. `/focus`, `/rename` and `/color` confirm with a transient footer notice, not a transcript line.
  - `/rename <name>`: a local title.
  - `/resume [text]`: the resume picker. It filters by title as you type (`/resume <text>` seeds the filter; Backspace widens it; the first Esc clears the filter, the next closes). When restoring session settings produces several warnings, the UI shows them together.
  - `/copy`: copies the last reply, or picks a code block or a recent reply, via `wl-copy`/`xclip`.
    - Picker previews are limited to 256 characters; copied content remains complete.
    - Transcript selections preserve blank lines in fenced code, including rows outside the rendered viewport.
  - `/init`: sends an explicit prompt to write or update `AGENTS.md`. It asks for confirmation first if `AGENTS.md` exists.
  - `/fork`: `session/fork`, titled `<title> (fork)`, then `session/load` to fill the transcript and restore the source session's model, effort, and mode.
    - It needs advertised `fork`. It is blocked mid-turn, and a closed source stays closed.
  - `/add-dir <path>`: re-attaches the session via `session/resume` with the full `additionalDirectories` list, which replays nothing.
    - It needs `resume` and `additionalDirectories`, and is blocked mid-turn.
    - Quote paths containing spaces. On POSIX, unquoted shell escapes from terminal drag-and-drop are decoded. On Windows, backslashes remain path separators and `\ ` escapes a space. The folders persist per session and are passed on load, resume, fork and recovery. The header shows `+N dirs`.
  - `/reload`: clears the transcript and replays agy's in-process history via `session/load`, restoring the session's model, effort, and mode afterward.
    - It is refused while a turn runs. If the load fails, the old transcript stays.
    - A prompt sent while `/reload` is replaying waits for the replay to end, then is sent. If the session is closed meanwhile, the prompt goes back to the input.
    - Turns from another agy window appear after `/restart` or restarting Supergravity (see the baseline).
  - `/restart`: stops `agy acp` in-place, respawns and re-initializes it (picking up updated `autoCompactOverride`, new skills/commands, and external turns), and reloads every open non-closed session with replay while restoring each session's model, effort, and mode (restoring a session's transcript if its load fails).
    - Works without an active session (from the empty screen and Agents view).
    - Asks for confirmation first when any session has a running turn; confirming cancels in-flight turns before restarting.
    - Restart requests during an explicit shutdown fail. Override changes received after the replacement process has spawned trigger a follow-up restart with the latest value.
  - `/logout`: only when agy advertises `auth.logout`. It asks for confirmation, then sends ACP `logout`. Every session becomes `error`, and prompts are blocked with a hint to log in and restart.
  - `/remote-control [start|status|stop]`: runs the first-party `agy remote-control` (30 s timeout, 64 KiB cap that fails on overflow). No prompt text is sent.
    - If a background process keeps a pipe open after agy exits, the runner collects any remaining output until both pipes close or output has been idle for 250 ms, within the command deadline.
- **`/compact`** (from agy) is forwarded unchanged. When it ends with `end_turn`, a local system line follows: `Conversation compacted · context X% → Y%` when `after.used < before.used`, or `Conversation compacted · context updates on next turn` otherwise.

### Pickers and modals
- **General:**
  - All pickers are height-aware and windowed (`↑ N more` / `↓ N more`), with condensed chrome on 12–16 row terminals. List pickers also take Home/End, PgUp/PgDn (by the visible count) and `Ctrl+N`/`Ctrl+P`. Selection is updated synchronously, so keys that arrive in one chunk (for example `↓` then Enter) act on the row they reached; the same holds in the permission modal, `ask_question` and the Agents view.
  - **Confirmations** (`/init`, `/restart`, `/logout`, the cache-invalidation confirm) are a `Cancel` / confirm button row. `←`/`→`/Tab move focus and Enter runs the focused button; `y` confirms and `n`/Esc cancel at any time. `/init`, `/restart` and `/logout` focus Cancel; the model and orchestrator cache confirm focuses the confirm button.
  - A failed model or config change shows a banner. It doesn't mark the session as an error or cancel a pending permission.
- **`/model` (`<ModelPicker />`):**
  - Models with their official use-cases, and an inline effort slider (`←`/`→`).
  - Switching in a session that has history asks to confirm the cache invalidation (Switch is focused, so `Enter`/`y` confirm; `Esc`/`n` go back).
  - Orchestrator presets are grouped under one row whose sub-view shows a **Custom Orchestrator** entry (`<CustomOrchestratorView />`: Planner model & effort, Builder model & effort, `Enter` apply, `s` (or `d`) apply & save as default). Custom Orchestrator saves the orchestrator config (and the default) and applies to **new** sessions only: the open session keeps its role and model, so there is no cache confirm, and a notice says `Custom Orchestrator applies to new sessions: Agents → + New session` (or `… saved as default · applies to new sessions: /new`). Only a session created with the shim can delegate alongside each built-in preset's read-only Planner and Executor. When no built-in presets are advertised, the Orchestrator row opens Custom Orchestrator directly. `/config` → Default model opens the same picker in default-only mode.
- **`/effort` (`<EffortPicker />`):**
  - Shows only the levels the model supports, with sourced descriptions and default markers.
  - The `<EffortBar />` slider shows filled `●` dots in the accent color and lowercase labels up to `xhigh`. `high` and `xhigh` shimmer.
  - `←`/`→` and `↑`/`↓` step the level (`↑` lower, `↓` higher). `Enter` applies to this session. `s` also saves `defaultEffort`. The current level reads like `medium · default, current`.
  - With 5 or more recorded turns on the same base model at both the selected level and the default level, it shows `≈N× vs <default> · your last K turns`.
  - For fixed-effort models (Orchestrator), it points to `/model`.
- **`/permissions-mode` (aliases `/permissions`, `/mode`), `/color`:** `<ConfigPicker />`.
- **Permission modal:**
  - Shows agy's own options and everything being approved, wrapped and never truncated: first the command and `toolCall.content` (diffs and text), then the complete raw `Input`, scrollable with PgUp/PgDn. Every value under `Input` is shown verbatim, exactly as agy will use it.
  - Key hints sit on their own bottom row (`Esc` first, so it survives on narrow terminals); Esc is labelled as cancelling the turn. `reject_*` options use the error color, and the focused option is marked `❯`.
  - Initial focus is the first one-time allow, then a rejection, then any option that isn't remembered; it never lands on a lone "always allow".
  - Enter is ignored for 250 ms (monotonic clock) after a request is shown, and every Enter in that window starts it again, so type-ahead or a held Enter can't approve it. Focus and the guard re-arm for every new request, not only a new tool call ID. When the prompt holds a draft, no option is focused until an arrow key picks one.
  - Overlapping requests for a session queue first in, first out (`1 of N` in the title). Each answer carries the `requestId` that was on screen, and `PermissionBroker` drops an answer for a request that is no longer the head of the queue. Cancelling the turn or the session cancels every queued request.
  - `App` memoizes the permission detail lines and passes them directly to its lazy `PermissionModal`. The modal remains outside `OverlayHost`, so `App` preserves permission/ask-question precedence.
  - Esc, or closing the session, answers `cancelled`.
  - Text from agy is shown, not obeyed: control bytes, lone CR, bidi and zero-width marks are spelled out in every line, tabs are expanded, and command arguments show their boundaries. Diff headers show paths under the session's workspace as relative.
  - Every option, and the start of what is approved, is always on screen. In short terminals the modal gives up the Tool row first. When fewer than three detail rows would be left it turns compact: no blank rows, no `Command:` label, and the tool name and key hints move to the title row. The details always scroll (PgUp/PgDn/Home/End) and hidden lines are always marked, with `▲`/`▼` rows or, when only one detail row fits, on its rail. If the title, the options and one detail row still don't fit, the too-small screen says an approval is pending and ignores keys.
  - While the modal is up the prompt is disabled, and a tall draft shrinks to leave the modal its rows. The draft itself is kept.
- **`ask_question` picker:**
  - Single-select, multi-select and "Other". agy's numbered text is hidden while it is up.
  - SGR mouse reports and control characters are ignored in "Other".
  - It submits only the chosen text, one line per question, and marks the call `answered`.
  - The question wraps, so every word is visible. The picker fits the rows the layout gives it; in very short terminals the question is cut with `…` so an option still shows.
  - Esc is layered: it first leaves "Other" editing (keeping the text), then goes back to the previous question (restoring its earlier answer), and on the first question dismisses the picker, which shows the numbered text again and returns the session to `idle`. The hint names what Esc will do. Moving focus off "Other" with any list key stops editing it.
- **`/context` (`<ContextPanel />`):**
  - Model name and an occupancy grid (`█` used, `┆` auto-compact threshold, `░` free).
  - Used and window tokens, free space and the auto-compact window.
  - Real ACP token breakdowns for the last turn and the session; no invented categories.
- **Settings modal (`/config`, `/usage`, `/quota`):** 4 tabs switched with `←`/`→` or Tab/Shift+Tab (Tab keeps Config search and inline edit text); Esc closes it. Config labels are padded so values share one column, and one key-hint line is shown. Works with no active session (global rows stay active; session fields show `no session`).
  - **Status:** app and agy versions, login methods, plan tier, session title and ID (or `no session`), workspace, extra dirs, status, model, effort and mode. For a Planner (labeled or attached), an `Orchestrator:` row: `off`, `not attached`, `attached · waiting for agy`, `connected · tools not listed` or `delegate_task listed`; it updates while the tab is open.
  - **Config:** searchable. Quota polling, Default model, Default mode, Default effort, Session header, Header size (`full` / `small`), Auto-compact threshold (tokens, `K`, `M` or `%`, with no "off"), file icons, chat detail, Reduced motion (when the environment forces it on, the row reads `on (<cause>)` and says the toggle has no effect), and Orchestrator settings (enable toggle, planner/builder model & effort, `maxParallel`, `builderIdleTtlSeconds`, `plannerCacheKeepalive`).
  - **Usage:** session token totals, context and auto-compact `%`, and the quota bars (`r` refreshes).
  - **Stats:** from `stats.jsonl`.
    - A year heatmap, favorite model, token totals and breakdown, sessions, active days and streaks.
    - Per-model tokens per day. `t` cycles All time, 7d and 30d.
- No modal writes system lines to the transcript.

### Sessions and the Agents view
- **Statuses and badges:** background sessions update throttled badges only.

  | Status | Badge |
  |---|---|
  | `thinking`, `working` | Working |
  | `waiting_approval` | Needs Approval |
  | `waiting_input` | Needs Input |
  | `idle`, `done` | Idle |
  | `interrupted` | Interrupted |
  | `error` | Error |
- **Names:**
  - The title comes from agy, else the first ~40 characters of the first prompt, else a dim "Current chat". UUIDs are never shown.
  - `/rename` and `/color` are stored only in `sessions.json`.
- **Agents view (`←`):**
  - Has a 5-row header bar (`AGENTS_HEADER_ROWS = 5`) that dynamically previews the hovered session's `normal` model tile, accent/session color, workspace folder basename, `agy` version and plan tier, model/mode/effort line, and session counts without mutating `activeSessionId` (the default new-session preview is the saved default model if agy still offers it, else agy's own new-session model recorded from the last `session/new`, never the current session's model; it is used when `+ New session` is focused or no sessions are open).
  - Open sessions are grouped as Needs input, Working and Idle, under group headings. Redundant `[Working]`/`[Idle]` badges are omitted under their matching headings (keeping non-redundant badges like `[Needs Approval]`, `[Needs Input]`, `[Error]`, `[Interrupted]`, plus step progress `done/total`), and the active session is marked with `· current`. Active child builder sessions (`role === "builder"`) render nested under their parent Planner with their warm TTL. The cursor starts on the first item. Pressing `→` (when draft is empty) or `Enter` opens the highlighted session.
  - A single `+ New session` row is pinned below a divider at the bottom of the session list; activating it opens `<ModelPicker />` with inline effort selection to create the session (or creates directly with defaults when no models are known yet).
  - Directly above the bottom draft bar sits a compact Gemini-only quota strip (`Gemini · 5h X% · Weekly Y% used` or `Quota off · /quota on`), followed by a model-themed rounded draft box (`New chat with <model>… · ` and the longest prompt placeholder that fits the width, down to `? for help`) and a 1-line default mode and effort strip. Typing a prompt there starts a session; typing a session-less account slash command runs it directly.
  - It never calls `session/list`. On a fresh launch, previously open workspace sessions from `open-sessions.json` appear immediately as `Idle` rows with saved model/effort/mode hover previews and are lazily loaded with `session/load` (restoring their original model, effort, and mode) only when selected.
  - The list is windowed so the selection and footer stay visible, with a `↑ N more · ↓ M more` row when it overflows. On a short terminal the optional rows go first, in this order: the spacer above the key hints, the divider, up to 3 extra list rows, the mode and effort strip, the quota strip, then the header bar. Growing the terminal adds them back in reverse and never removes one, and the view is never taller than the terminal. From 9 rows it keeps the selected row, `+ New session`, the draft box, its hint (while shown), the key hints and, while a close is pending, the Ctrl+X confirmation line.
  - **Shared checkouts:** rows show the branch (or short SHA) and `⚠ shared` when another team (a Planner and its Builders count as one) works in the same Git checkout (same real toplevel; linked worktrees are separate) or the same non-Git folder. The selected shared row adds `⚠ Shares <folder> with N other sessions` to the header. Narrow rows drop the branch first, then shorten the tag to `⚠`. Lookups (`readCheckout`) are bounded Git calls, at most two at a time, refreshed when Agents opens, when its folders change and after each turn, and never persisted.
  - Opening a session that isn't loaded yet shows `Loading "<title>"…` and keeps the view open until `session/load` finishes (it closes on success or failure and ignores a repeated Enter).
  - The draft bar keeps keys that arrive in one chunk, and pasted line breaks and tabs (shown as `↵`). The first Esc on a draft shows "Esc again to clear the draft"; the second clears it; Esc on an empty draft closes the view.
- **New-session defaults:**
  - Saved in `config.json` (`/config`: Default model, Default mode (Enter cycles), Default effort) and applied by every new-session path: startup, `/new`, the Agents draft and Agents `+ New session`. The default mode is `auto`, applied only if agy advertises it; an unadvertised mode is skipped silently. A saved model agy no longer offers shows one warning banner (also at startup).
  - New sessions apply the configured defaults via `session/set_model` and `session/set_config_option`. The first failure shows a warning banner.
- **Closing sessions:**
  - The 1st Ctrl+X sends `session/cancel` (for live sessions) and arms a 2 s confirmation. On an idle session the notice reads `Close "<title>"? Ctrl+X again within 2s · Esc keeps it` instead of saying a turn was cancelled.
  - A 2nd press within 2 s sends `session/close` (for live sessions), removes the session from the Agents view and `open-sessions.json`, and never deletes agy disk history (it stays findable via `/resume`). `/clear` also removes the replaced session from `open-sessions.json`.
  - Esc keeps the session.
- **`/resume [text]`:** `session/list`, filtered to the project root (sessions in folders under it) and excluding child builder sessions (`role === "builder"`), with `title · cwd` rows.
  - The workspace is `git rev-parse --show-toplevel`, else the current directory.

### Activity (display only)
- **Tool-call parsing:**
  - The typed tool-call model reads `session/update` payloads. A malformed payload falls back to a plain line and never throws.
  - Each call's header is one row: agy's summary (its first line, with ` …` when more follow), a middle-truncated workspace-relative path, and words only for `awaiting approval`, `interrupted` and `failed`; there is no status badge. A completed call with a non-zero exit code counts as failed: it leads with `✗` and reads `exit N`. Up to 3 lines of a failed call's result show at every detail level; successful output stays `detailed`-only. Pills use category-differentiated muted completed styling (edits, commands, reads/searches, subagents) so completed tool logs stay distinct without competing with active `in_progress`/`pending`/`failed` states or assistant prose. A tool with no known kind gets no glyph.
  - **Long output:** a success keeps its head; a failure keeps its first line and its end (the last 2 rows collapsed, 199 expanded), with a `… +N lines` row in the gap. `Ctrl+O` shows up to 200 lines and the whole command, hard-wrapped. A result over 4,096 characters is stored as its first and last 2,048, with an `(output too long: middle not kept)` marker. Hints point to `/view` when `Ctrl+O` can't show everything.
- **File icons:** `fileIcons` is `unicode` (default, so there is no tofu without a Nerd Font), `nerd` or `off`.
- **Activity dock:** pinned above the prompt.
  - It shows the live `update_steps` checklist (`pending`, `in_progress`, `done`/`completed`, `failed`, `skipped`, `cancelled`; unknown statuses fall back to `pending`; optional `id` and `description`) styled with a left accent bar, progress header, muted completed steps (`✓`), and an animated braille spinner (`THINKING_GLYPHS`) on `in_progress` steps, plus a subagent strip.
  - Non-swarm subagents show while running (`◇ <role> · working`). Orchestrated child builders show live status, model/effort, and remaining warm TTL in `<SubagentStrip />`. `/swarm` calls render as a checklist section (`swarm <done>/<total> done`) that keeps finished (`✓ <role> · done`) and failed (`✗ <role> · failed`) agents visible alongside working ones.
  - When the turn ends, the checklist is frozen into the transcript, collapsed to one line (`Tasks 2/3 · 1 failed`); `Ctrl+O` shows the full list. A step still in progress when the turn ended shows `◌`, never a spinner. The collapsed dock line reads `Tasks n/m`. The `update_steps` pill is hidden when its steps parse.
  - Long lists and narrow terminals truncate lines and collapse into bounded overflow markers.
- **Dock and modals:**
  - With the permission modal open, the dock gets only leftover rows: a summary of at most 2 rows, or nothing.
  - With any other overlay open, the dock gets no rows.

### Hybrid Orchestrator & Sub-Agent Runner
- **Configuration (`config.json`):** opt-in under `orchestrator` (`enabled: false` by default). Settings: `planner.{model,effort}`, `builder.{model,effort}`, `maxParallel` (default `3`, also accessible as `subagents.maxParallel`), `maxConsecutiveBuilderFailures` (default `2`), `builderIdleTtlSeconds` (default `300`), `maxBuilderTurnsBeforeRecycle` (default `12`), and `plannerCacheKeepalive` (`enabled: false`, `onlyWhileBuildersActive: true`, `intervalSeconds: 240`, `maxPings: 2`, `minContextTokens: 20000`). Editable in `/config` (Config tab or `/config get|set`); setting builder effort to `xhigh` emits a warning.
- **Local MCP bridge & stdio shim (`src/acp/mcp-server.ts`, `src/acp/mcp-shim.ts`):** a localhost JSON-RPC bridge paired with a zero-dependency stdio shim attached to top-level sessions (`session/new`, `session/load`, `session/resume` and `session/fork`). When enabled, it exposes a single token-efficient `delegate_task` tool (`task`, optional `session_id`, `model`, and `effort` of `low|medium|high|xhigh`) with a 9-line routing guide (a header, seven model and effort tiers and a rules line, headed `Builder routing`) in its tool description. The description also tells the Planner to use `delegate_task` instead of the native `invoke_subagent`, and to call `invoke_subagent` only when the user explicitly asks for a native subagent. This is guidance to the model, not a guarantee: agy has no switch to turn native subagents off, so Supergravity never blocks, denies or cancels them. They show in the subagent strip and go through the normal permission flow. The tool also emits `notifications/tools/list_changed` when toggled. Depth Cap = 1 is enforced by passing `mcpServers: []` when creating child builder sessions. The bridge limits authenticated messages to 1 MiB and drains pending responses when shim stdin closes. The shim exits with an error status if the TCP connection fails.
- **Orchestrator runtime (`src/acp/orchestrator.ts`):**
  - Spawns child builder sessions in the shared `agy` process, reuses idle, warm builders by `session_id`, and transparently recycles busy, cold, or over-turn (`maxBuilderTurnsBeforeRecycle`) builders (`recycled: true`).
  - Reports model or settings failures during fresh and reused builder setup and does not send the delegated prompt after a failure. A configured/requested model that the session does not offer is an error, not a fallback to agy's current model.
  - Hydrogen rejects requested `xhigh` when it is the effective model, including when agy selects it by default. It caps a configured `xhigh` or `max` at `high`. When a warm builder switches models without an explicit effort, its previous effort is reapplied within the new model's limits.
  - Enforces `maxParallel` via FIFO queueing and applies a permission ceiling derived from the parent session.
  - Escalates automatically after `maxConsecutiveBuilderFailures` consecutive failures (`status: "escalated"`).
  - Cascades parent cancellation and close to child builders and returns a compact structured payload to the Planner.
- **Attachment facts (`src/acp/orchestrator-links.ts`):** per Planner session, kept in memory only: **attached** (the `session/new|load|fork|resume` that carried the shim succeeded), **connected** (a shim authenticated for it and is still open) and **listed** (agy called `tools/list` on that connection). Each attachment attempt gets its own slot ID, including retries. A fork shares its slot with its follow-up load. Early connections and listings become visible when the request succeeds. Failed attempts discard their slot and ignore later connections. Close, stop, restart and an agy exit clear the applicable bindings. The state is published to the session as `orchestratorLink` (runtime only, never in `sessions.json`).
- **Bridge events in the debug log:** with `--debug`, the bridge writes direction `"mcp"` lines: `connect` (`ok` with the slot or session id, or `rejected`), `initialize` (the client's protocol version, client info and capabilities), `tools/list` (only for a JSON-RPC 2.0 request with a string or safe integer ID and valid list parameters. A notification gets no response and a malformed request gets an error. Neither marks a Planner listed), `tools/call` (tool name, argument keys, outcome `ok` for a clean completion only, `error`, `cancelled`, `escalated`, `completed-with-error` (a completed Builder turn with a `last_error`), `invalid-arguments`, `unknown-tool` or `handler-threw`), `list_changed` and `disconnect`. Never the token or argument values.
- **Idle builder reaper & Planner keepalive (`src/acp/orchestrator-reaper.ts`):**
  - Marks idle builders cold after the soft cutoff (`builderIdleTtlSeconds - 30 s`, default `270 s`) and closes them after the hard TTL (default `300 s`), exempting active, approval-pending, or user-focused builders.
  - Opt-in `plannerCacheKeepalive` sends a hidden `.` turn to an idle Planner. This consumes tokens and writes to agy history. Attempts, including failures, count toward `maxPings` and are spaced by `intervalSeconds`. With `onlyWhileBuildersActive`, a child Builder must also be active. During an active Planner turn awaiting delegation, the next keepalive waits for the Planner to become idle.
- **Hygiene & TUI visibility:** after setup succeeds, child builders are tagged with `role: "builder"` and `parentSessionId` in `sessions.json`, excluded from `/resume`, nested under their parent Planner in the Agents view, displayed with live status and remaining TTL in `<SubagentStrip />`, and summarized in `<Footer />` (`Orch:` with Planner cache warmth).

### Images
- **Attaching:**
  - `Ctrl+V` reads clipboard content (`readClipboardContent`): attaches a PNG when present, falling back to UTF-8 text paste. Backends: Linux (`wl-paste`/`wl-copy` or `xclip`), macOS (`pbpaste`/`pbcopy` for text; `pngpaste` with `osascript` JXA fallback for PNG), and Windows (`powershell.exe` with `pwsh` fallback and `windowsHide: true`). An empty bracketed paste reads a clipboard image.
  - A paste that is a single path to a `.png`, `.jpg`, `.jpeg` or `.webp` file is attached.
    - The path can be absolute (including Windows drive and UNC paths), or start with `~/`, `~\`, `./`, `.\`, `../`, `..\` or `file://`. It can be quoted or escaped.
    - A bare `a.png` stays text, and multi-file drops are not split.
  - The MIME type comes from magic bytes. Nothing is read when agy lacks `promptCapabilities.image`; a banner says images aren't supported.
- **Chips:**
  - Each image is an atomic `[Image #N]` chip: one private-use character, so it can't be broken or faked by typing.
  - Images are kept on resume.
- **Sending:**
  - Images are sent as ACP `image` blocks after the text, with the chips removed from the text. The transcript keeps the chips.
  - If the prompt starts with a chip, the images go first, so the first block is never text starting with `/`.
- **Slash commands and images:**
  - Slash parsing uses the display text, chips included.
  - A slash command with an image is refused ("Images can't be attached to slash commands"). So is an image-first prompt whose text starts with an advertised command, like `[Image #1] /compact`.
  - `[Image #1] /etc/hosts` is sent as a normal prompt.

### Model art
- The former genie sprite assets are removed. The generated `ModelArt` logo uses compact palette run-length encoding.
- **Sizes (`<ModelArt />`):**
  - `small`: `5×2` compact pill with left-rail `▎` (`|` in `NO_COLOR`), atomic number and symbol, shown in the compact header when width allows.
  - `normal`: `11×3` Modern Lab Badge with left-rail `▎`, atomic number + rounded atomic mass (or short tag), centered peak-contrast symbol (`symbolHex`), and element name, shown in the full session header and the Agents view header.
  - `big`: 64×9 pixel-art logo from `model-art.generated.ts` (including dedicated `argon` sprite), shown on the welcome screen (empty session) above a contextual model/effort/workspace subtitle and compact 2-column shortcut grid. Under `NO_COLOR`, below 70 columns or in a short terminal it is replaced by a text wordmark. The welcome screen names the model only when the header can't.
- **Colors and fallbacks:** uses each model's calibrated theme color with truecolor and `ansi256` frames (`COLORTERM`), preserving Hydrogen's ice-blue hue at `low` effort, and falling back to plain text (`|` rail, no background) under `NO_COLOR` or `TERM=dumb`.
- **Animation:** pulses the left-rail and central symbol while working (keeping tile background and metadata stable; stronger at `high`/`xhigh` effort) and flickers when clicked (SGR mouse), driven by the shared `AnimationClock` (static under `NO_COLOR` or without a TTY).

## Rulings
| Ruling | Why | Cost if wrong |
|---|---|---|
| Clearing the input with Ctrl+C doesn't count toward exiting | A habitual double-tap can't discard a draft and quit | One extra press |
| Only path-like pastes become images | A filename in text isn't turned into an attachment | Multi-file drops come in as text |
| Chips are removed from the text sent to agy | Zero prompt overhead | The model can't tell where each image was referenced |
| A typed no-arg command (e.g. `/compact`) is sent on the first Enter | Avoids pressing Enter twice | — |
| File icons default to Unicode | No tofu without a Nerd Font | Nerd Font users must opt in |
| The default mode for new sessions is `auto` (user-confirmed) | Matches what the user runs day to day | Applied only if agy advertises it; otherwise skipped silently |
| `@` mentions are plain `@path` text | Verified to work with zero wrapper text | — |
| A chunk of one line ending in a lone `\r` submits; a chunk with a line break followed by text is a paste | Fast typing and key replay still submit, and multi-line raw pastes never auto-submit | A non-bracketed single-line paste that ends in `\r` is sent |
| Any non-zero exit code shows the call as failed | An honest signal that matches how failed turns are detected | `grep` with no match (exit 1) reads as a failure |
| Plain Home/End belong to the prompt, Ctrl+Home/Ctrl+End to the transcript | Editing keys stay where the caret is | — |
| A new permission request for a session answers the older pending one `cancelled` | One modal per session; kept as is (queueing instead is an open decision) | An agent that sends two requests at once sees the first cancelled |
| Non-TTY runs exit 2 | The app needs raw mode and an alternate screen | Scripts that pipe `sgy` get exit 2 |

## Deferred
- `/native` (v1.1):
  1. `session/close` the active session and leave the alternate screen.
  2. Run `agy --conversation <id>`.
  3. On exit, return to full screen and `session/load` the session.
- "Show all projects" and a custom-directory picker for sessions.
- An inventory of native agy commands (pass-through, can be done locally, or not available).

## Unsupported Commands and Excluded Features
These are commands and features left out on purpose because of ACP limits or policy, and what would unblock each one. The routing rule for slash commands is in `AGENTS.md`.

### Commands
| Command | Why not | Unblocked by |
|---|---|---|
| `/memory` | agy doesn't advertise it. agy's memory and rules live under `~/.gemini/antigravity*`, which we never read. | agy advertising `/memory` or a documented ACP memory API |
| `/rewind` | agy 1.5.25 doesn't advertise it. `session/fork` has no documented fork point; `forkAtStepIndex` is internal. The SDK draft `session/fork { cursorId }` needs the `session.cursors` client capability. | agy advertising `rewind`, or a documented fork point that needs no client capability |
| `/permissions` rule editing | ACP exposes only the 4 permission modes, not per-tool allow and deny rules. Mode switching works through `/permissions`, `/mode` and the mode bar. | A documented ACP permission-rules API |
| `/login` | Login is CLI-only on purpose (`agy acp --login`). | A product decision |

### Excluded features
| Feature | Why not | Unblocked by |
|---|---|---|
| Reading `~/.gemini/antigravity*`, OAuth tokens, the keyring or daemon state (#57) | Privacy and agy policy | Never. Use ACP, `agy usage --json` and `agy remote-control`. |
| `_meta.antigravity.systemPrompt.append` | Adds tokens to every turn | Never |
| `_meta.antigravity.autoReview` | Undocumented internal field | A documented ACP field |

Re-check the ACP-blocked rows on each agy update (see "Blocked on agy" in [PDCA/1-Pre-Plan/PENDING.md](./PDCA/1-Pre-Plan/PENDING.md#7-blocked-on-agy)).
