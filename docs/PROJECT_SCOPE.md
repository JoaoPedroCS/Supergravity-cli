# Supergravity — Scope and Behavior

This is the source of truth for what the app does and why. It lists only current behavior; earlier decisions are in git history. The invariants are in `AGENTS.md`.

## What it is
A Claude Code-style TUI for Google's **unmodified** `agy acp` (Antigravity CLI 1.5.0+), using ACP JSON-RPC over stdio.
- **It adds:** keyboard-first pickers and approvals, parallel background sessions, token, context and quota visibility, images, and per-model art.
- **It leaves alone:** agy's agent loop, prompts, auth, tools and token usage.
- **Stack:**
  - Node 24+, TypeScript 7 (ESM), React 19 and Ink 8.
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
  - Unknown arguments exit with code 2 and usage. Valid `--help` and `--version` invocations return before loading the React/Ink app or starting agy. Normal startup dynamically loads the UI and session helpers; large overlays are loaded only when opened.
  - Startup checks `agy acp --help`. A missing agy, an agy older than 1.5.0 or no login exits with code 1 and a hint to run `agy acp --login`. On Windows, `agy` is resolved on `PATH` (`.exe`/`.com` preferred over `.cmd`/`.bat`, running batch shims via `ComSpec` with `windowsHide: true`).
  - The quota probe starts in parallel with agy startup. The ACP process starts with automatic agy updates and browser launch disabled. On Windows, these overrides and the configured auto-compact override replace environment keys regardless of case.
- **Crash recovery:**
  1. In-flight turns become `interrupted`, and their permission prompts clear.
  2. agy is respawned and `initialize` runs again.
  3. `session/load` runs for every session that is open and not closed, with its `additionalDirectories` when advertised, then restores each session's previous model, effort, and mode via `session/set_model` and `session/set_config_option`.
  - Each session waits for its own replay and settings restoration. Recovery can proceed independently for other sessions. A load failure marks only that session `error`.
  - A `start()` call waiting on crash recovery receives any initialization failure. Starting after an explicit stop restores the Orchestrator bridge for new sessions.
- **Terminal:**
  - The app runs in the alternate screen with the cursor hidden, auto-wrap off, and SGR mouse (clicks, wheel, and button-event drag `?1002h`) on unless `--no-mouse` is given.
  - Every exit path restores the terminal (including `?1002l`, `?1000l`, `?1006l`): normal exit, Ctrl+C, SIGINT/SIGTERM, `uncaughtException`/`unhandledRejection` and `exit`.
- **Shutdown:** `session/cancel` for in-flight turns, then SIGTERM, then SIGKILL after about 2 s (using `taskkill /PID <pid> /T /F` on Windows for wrapped `.cmd`/`.bat` trees or stubborn processes).
- **Ctrl+C:**
  - With a prompt selection, Ctrl+C (legacy `\x03`) copies it and never clears the draft or arms exit.
  - Otherwise the 1st press clears a non-empty input, images included. Clearing doesn't count toward exiting.
  - On an empty input the 1st press shows "Press Ctrl+C again to exit" for 2 s. A 2nd press within that window exits with 130.
  - With an overlay open, Ctrl+C never clears the draft. An AskQuestion "Other" field is cleared first.
  - The kitty keyboard protocol is enabled in auto mode (`disambiguateEscapeCodes`), so Ctrl+Shift+C arrives as its own key (CSI `99;6u`). It copies the prompt selection and is a no-op without one. Raw Esc matchers also accept CSI `27u`.
  - Limit: on terminals without the kitty protocol, Ctrl+Shift+C is the same as Ctrl+C, so with no app selection it clears the draft. A terminal's own Shift+mouse selection is copied only if the terminal handles Ctrl+Shift+C itself.
- **Debug log:**
  - It is turned on with `--debug` or `SUPERGRAVITY_DEBUG=1`. `ANTI_FRICTION_DEBUG=1` is still read as a fallback.
  - It is written to `$XDG_STATE_HOME/supergravity/` (default `~/.local/state/supergravity/`): a 0700 directory, with each file created 0600 with `O_EXCL` and never reused.
  - The path is printed to stderr.
  - Base64 image `data` is redacted.
  - Writes are batched, and synchronous exit cleanup flushes pending frames before closing the file.

### State dir (`$XDG_STATE_HOME/supergravity/` on POSIX, `%LOCALAPPDATA%\supergravity` on Windows)
- **Resolution:** on Linux/macOS, `$XDG_STATE_HOME/supergravity` (fallback `~/.local/state/supergravity`). On Windows, `$XDG_STATE_HOME` if set and absolute, else `%LOCALAPPDATA%\supergravity` (fallback `USERPROFILE\AppData\Local\supergravity`).
- **Migration:** the old `anti-friction/` directory is migrated once and never deleted. If both exist, `supergravity/` is left as is.
- **Files:** each is 0600, written atomically (retrying transient `EPERM`/`EBUSY` renames on Windows).
  - `config.json`: `quotaEnabled`, `notifications`, `defaultModel`, `defaultEffort`, `defaultRole` (optional `"planner"` when Custom Orchestrator is saved as default), `defaultMode` (default `auto`), `stickyHeader`, `headerSize`, `autoCompactOverride`, `fileIcons`, `chatDetail`, `orchestrator` (`enabled: false` by default).
  - `history.json`: per-workspace prompt history (up to 500 entries per workspace, 5,000 overall ceiling, consecutive duplicates deduplicated) powering `↑`/`↓` boundary recall and inline `Ctrl+R` reverse search.
  - `sessions.json`: local renames, colors, extra directories, optional `role` (`planner`/`builder`) and `parentSessionId`, and each session's `modelId`, `thoughtLevel` and `modeId`, restored on `/resume`. Settings replayed during `session/load` are never persisted. A saved model agy no longer offers is skipped silently on resume. Saves read, merge, then write, so concurrent instances keep each other's changes.
  - `open-sessions.json`: per-workspace list of open (non-closed) Agents-view sessions (up to 50 per workspace, read-merge-write across concurrent workspaces) so a fresh launch restores them immediately under `Idle` on `←` without calling `session/list` or `session/load` until opened.
  - `quota-cache.json`: the last good quota snapshot, so the first `/usage` is instant.
  - `stats.jsonl`: append-only, one record per visible ACP turn response. Failed appends retain a bounded retry buffer.
    - Malformed or truncated lines are skipped, and an append after a truncated line starts on a new line.
    - A legacy `stats.json` is imported once, only when `stats.jsonl` doesn't exist.
    - The in-memory view doesn't pick up other processes' appends until the next load.

### Layout
- **Sizing:**
  - The root is terminal columns × rows. The prompt box and footer never shrink; only the chat viewport does.
  - Resize events are coalesced on a ~34 ms (~30 fps) cadence through a synchronized stdout proxy that suppresses Ink's unsynchronized resize clears and stale-dimension frames, then repaints atomically from cursor home inside DEC 2026 synchronized output (`BSU`/`ESU`).
- **Rendering:** Ink incremental rendering is enabled. `<ChatStream />` virtualizes the transcript and caches measured row heights by terminal width for long-chat scrolling.
- **Header:**
  - `stickyHeader` sets where it goes: `pinned` (default) keeps it above the chat, and `scroll with chat` puts it at the top of the transcript. When the header scrolls with the chat, the effort is shown as a label on the prompt's top border instead.
  - `headerSize` (`full` default, or `small`) sets the preferred header mode. The full header shows `Supergravity · <title>` + geometric status badge (`○ Idle`, `◐ Thinking`, `● Working`, `◆ Needs Approval`, `◈ Needs Input`, `✓ Done`, `✕ Error`), `<model> · <effort>`, and the workspace folder basename (`+N dirs` when extra directories are attached) with the `normal` `11×3` model tile in 5 rows (`6` with an error line). `small` or tight vertical space (fewer than 8 chat rows) uses the 4-row compact header with the `small` `5×2` model tile (hidden on narrow terminals).
  - `Supergravity` uses the consistent default foreground color across models, while model and effort values use the active model theme accent and dim accent.
- **Transcript:**
  - It scrolls with PgUp/PgDn and the mouse wheel (3 lines) and follows the tail while streaming.
  - Dragging across the chat viewport matches Ink's exact text wrapping and terminal cell widths (preserving indentation and wide Unicode glyphs), clips the inverse highlight strictly above the `↓ N more lines` indicator, ignores Shift-modified wheel events, anchors to content rows synchronously across wheel scrolling, excludes empty left-margin spaces on right-aligned user bubbles, and auto-copies the plain selection on mouse release (`Copied selection`), while clicks without drag and wheel scrolling work normally.
  - Each turn is drawn in arrival order: thoughts (a dim "Thinking…" block), text, then tool calls. Live thinking uses the themed `<ThinkingIndicator />` with a braille spinner (`⠋`–`⠏`), falling back to `· Thinking…` when inactive or static.
  - User messages are right-aligned inside a bounded rounded bubble (up to 80% of the viewport width, clamped on narrow terminals) using the model or session accent border color.
  - Sent/completed `HH:MM` local timestamps are shown under live user messages and completed assistant messages (omitted on replayed history without timestamps, in-flight turns, and system notices).
- **Chat detail:** `chatDetail` is cycled by `/focus [minimal|balanced|detailed]` or `/config` (legacy `"focused"` in `config.json` migrates silently to `"minimal"`). `Ctrl+O` toggles per-session in-place expansion of collapsed thoughts, action groups, tool output, and inline diffs without changing `config.json`.
  - `minimal`: compact focus mode — shows live `<ThinkingIndicator />` and only the currently active tool call while running, then collapses finished tool activity into a single summary line above the final output (hiding completed thoughts).
  - `balanced`: groups consecutive thoughts (`◦ Thought for 18s`), reads/searches (`• Explored …`), and commands (`• Ran …`), collapses `>= 4` consecutive middle action groups into a single expandable summary, and keeps edits (with `+N −M` stats and 4-line diff preview), active calls, and failures visible.
  - `detailed` (default): shows every thought, tool call, raw command, first 3 output lines, and up to 8 inline diff lines per edit (syntax-colored context + intra-line emphasis).
- **Markdown & code:** Zero-dependency syntax highlighting for JS/TS, Python, Shell, JSON, Go/Rust/C/C++/Java, YAML/TOML/SQL/CSS/HTML, and diffs; headings (`#`–`######`), bold, italic, strikethrough, blockquotes, lists, and responsive GFM tables (falling back to stacked `▎ Header: Value` cards on narrow terminals, with record spacers occupying a transcript row in rendering, scrolling, and copied text).
- **Background attention & OSC 52:** The footer prioritizes a background attention badge (`◆ N needs approval` / `◈ N need input`) above hints/remote/usage, and emits a throttled terminal bell + OSC 9 alert when a background session transitions into `waiting_approval` or `waiting_input` (toggleable via `notifications` in `/config`). Session titles are stripped of ANSI/OSC/DCS escape sequences and C0/C1 control characters at ingest and before writing OSC 9 alerts. Clipboard writes fall back to OSC 52 (with tmux DCS passthrough, capped at 100 KB) on TTYs when native clipboard tools are unavailable.
- **Links:** Markdown links become OSC 8 hyperlinks, with a `text (url)` fallback. Control characters are stripped from URLs, and `file://` paths are shown relative to the workspace.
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
  - `/color` offers 12 curated truecolor accents (`coral`, `peach`, `amber`, `lime`, `mint`, `teal`, `sky`, `indigo`, `lavender`, `pink`, `rose`, `sand`) with ANSI16 fallbacks and legacy alias support (`cyan → teal`, `green → mint`, `yellow → amber`, `magenta → lavender`, `blue → sky`, `red → coral`, `white → sand`). An explicit `/color` wins on prompt borders, session pills, and checklist accents.
  - It falls back under `NO_COLOR`, `TERM=dumb` and terminals without truecolor. Truecolor is enabled for `COLORTERM=truecolor|24bit`, `WT_SESSION` (Windows Terminal), and `TERM_PROGRAM=iTerm.app` (macOS `Terminal.app` falls back to ANSI16/256-color).
- **Animation:** one shared, auto-stopping `AnimationClock` drives every animation. Animations are static under `NO_COLOR` and without a TTY.

### Footer
- **`Ctx:` measures against `min(model window, auto-compact window)`:**
  - The auto-compact window is 400K, or `autoCompactOverride`, which is passed to agy as `AGY_CLI_AUTO_COMPACT_OVERRIDE`.
  - The value is parsed once at launch (and refreshed on `/restart`). Editing it in `/config` shows "Applies on next launch".
  - The footer, `/context`, `/usage` and `/compact` feedback all share this calculation, and the footer colors `Ctx:` by step of the auto-compact window: ≤25% plain, ≤50% yellow, below 90% orange, ≥90% red. `/context` keeps the 80% / 95% severity colors.
- **Footer:** `<Footer />` is one row under the prompt, always shown (also with an overlay open). Left: the mode (`▸ default` dim, `▸▸ accept-edits` green, `▸▸ auto` amber `#f59e0b` / yellow, `▸▸ plan` blue `#4285F4`), ` (shift+tab to cycle)`, then the notice or `Esc to interrupt` or `? for shortcuts`. Right: `Orch:` (when `orchestrator.enabled` is true, showing planner → builder models/efforts, active/max builders, and Planner cache warmth), `⇄ remote`, quota and `Ctx:`. The footer is always 1 row, so the bottom chrome is 4 rows (prompt 3 + footer 1). Segments drop in order cycle hint, remote, usage, then the default hint; mode and Ctx stay, and the mode is cut with `…` as a last resort. A transient notice is never dropped: if it does not fit with the mode, the mode is hidden and the notice is truncated with `…` next to Ctx. Effort is not in the footer.
  - `Shift+Tab` cycles agy's permission modes via `session/set_config_option`, guarded against overlapping requests.

### Quota (`% used`)
- **Source:** only `agy usage --json` (agy 1.5.22+).
  - Run with a 30 s timeout, a 1 MiB cap and one probe in flight.
  - Polled every 5 min in the background, with a 1-min floor after a turn.
  - `/quota off` or the Config tab turns it off. `/quota on` probes at once.
- **Display:** always `% used` (100 − remaining), for the Gemini pool and the third-party (Claude) pool.
  - The Usage tab shows a `█░` bar per bucket (10–40 cells) plus `% used · resets in …`. Compact layouts show a `% used` summary.
  - The footer shows only the active model's pool, as `<Pool> <N>%` (`(wk)` for weekly), with no glyph.
    - Colored by a fixed blue → green → yellow → red gradient (`usage-color.ts`; 4 steps in 16-color terminals), dim when older than 10 min.
    - The same gradient colors the Agents strip and the `/usage` bars. `/usage` headers are neutral.
  - Unused buckets show `0% used (not started)`. Invalid fractions are rejected.
- **agy older than 1.5.22:** classified `too_old`. Usage says to run `agy update`, polling stops, and the footer shows nothing.

### Input
- **Editing:**
  - The prompt defaults to the placeholder `"/commands to see available commands"` and takes text, `/` commands, `@` mentions and images.
  - Pressing `?` on an empty input (with no images) opens `/help` without inserting `?`.
  - `Shift+Enter`, `Alt+Enter`, or `\`+Enter adds a line break.
  - `↑`/`↓` navigates soft-wrapped visual lines (accounting for `[Image #N]` chip widths and keeping a sticky visual column) when no dropdown is open and not recalling a queued prompt; at the top/bottom visual line boundary, `↑` jumps to the start (`0`) and `↓` jumps to the end (`value.length`), extending selection with `Shift`.
  - Readline & selection shortcuts: `Ctrl+A`/`Ctrl+E` (line start/end), `Ctrl+U`/`Ctrl+K` (kill to line start/end), `Ctrl+W`/`Alt+Backspace`/`Ctrl+Backspace` (delete previous word), `Ctrl+Left`/`Ctrl+Right` and `Alt+B`/`Alt+F` (word jump), `Shift+Arrow` selection (`Ctrl+Shift+Left/Right` by word, replace on typing/Backspace/Delete, `Ctrl+Shift+C` copy, `Esc` clear).
  - Mouse click-to-position cursor and drag-to-select + auto-copy work inside the prompt input bar (disabled with `--no-mouse` or when an overlay is open).
  - Pastes use bracketed paste, with newlines normalized. Pastes of 10 or more lines fold into an inline `[Pasted N lines]` chip and expand verbatim on send, copy, queue recall, history and failed-send restore; the prompt text area caps at roughly one-third of the terminal height with cursor-following scroll.
  - Forward Delete deletes at the cursor.
  - ← on an empty input (with no selection) opens the Agents view.
- **`@` mentions:**
  - `@` opens the fuzzy `<PromptDropdown />` over workspace files and folders. It respects `.gitignore` and skips `.git/` and `node_modules/`.
  - `Tab` or `Enter` inserts `@rel/path ` (folders get `@rel/dir/` so you can drill in). Paths with spaces are quoted.
  - `Esc` dismisses it.
- **Running turns:**
  - `Esc` (after dismissing any open dropdown) or `Ctrl+X` interrupts the running turn via `session/cancel`, preserves the draft, shows `"Interrupting…"`, and cancels any pending force-send.
  - `Ctrl+G` or `Ctrl+Enter` cancels the running turn and force-sends the current draft (or queued head on empty input) as soon as cancellation settles, without overlapping turns.
  - Enter during a turn queues the prompt for that session. Local slash commands still run at once.
- **Prompt queue:** in memory only.
  - Queued prompts are pinned above the prompt (`⏳ N queued · ↑ edit · Ctrl+G / Ctrl+Enter send now · Esc interrupt`, up to 3 shown).
  - They are sent verbatim, one per turn, when that session's turn ends `done`/`idle`. Each session drains on its own, in the background too.
  - An interrupted or errored turn, or a failed send, pauses the queue (`⏸ … paused`). A failed prompt goes back to the front.
  - Enter on an empty prompt resumes the queue. `↑` on an empty prompt pulls the newest queued prompt back into the input.
- **Send errors:**
  - A failed send restores the draft and its images (only into an empty input) and shows `Failed to send prompt: …`.
  - Submitting a non-command prompt or session-only command with no session shows "No active session". Account slash commands work without an active session.

### Slash commands
- **Routing:** text starting with `/` goes to agy only if agy advertised it. Local commands run locally. Anything else shows "Unknown command: /x".
  - `/usage`, `/quota`, `/config`, `/help`, `/commands`, `/resume`, `/restart`, `/logout`, `/remote-control`, `/new` and `/clear` work without an active session (from the "No active session" screen and the Agents view).
- **Slash menu:**
  - Grouped under **Supergravity** (local), **agy** (built-ins, listed in `AGY_BUILTIN_COMMANDS`) and **Skills**. Every advertised command is shown (except hidden local aliases like `/mode`).
  - At most 8 rows, with fixed columns.
  - Highlighted suggestion selection takes precedence on `Enter` and `Tab`: `Enter` opens a picker, runs a no-argument command, or inserts `/cmd ` for one with arguments; `Tab` completes the highlighted item.
- **Local commands:**
  - `/clear`: resets the current session in place with a fresh underlying session (carrying over `cwd`, model, effort, permission mode, and local title/color/extra directories), then closes and removes the old session without deleting disk history (or starts a fresh session when sessionless).
  - `/new`: starts a new session alongside current ones with the current new-session defaults.
  - `/model`, `/effort` (`/thought`), `/permissions-mode` (aliases `/permissions`, hidden `/mode`), `/color [name]`: pickers (see below).
  - `/plan`: with no args, it switches to ACP `plan` mode. With args, it forwards `/plan <task>` to agy.
  - `/usage`, `/quota [refresh|on|off]`, `/config [get|set <key> [value]]`: opens the settings modal, or reads/updates `config.json` keys directly (including `orchestrator.*` and the `subagents.maxParallel` alias; setting builder effort to `xhigh` shows a warning).
  - `/context`: the context panel.
  - `/help`, `/commands`: lists commands and keyboard shortcuts.
  - `/focus`: toggles chat detail.
  - `/rename <name>`: a local title.
  - `/resume [text]`: the resume picker. When restoring session settings produces several warnings, the UI shows them together.
  - `/copy`: copies the last reply, or picks a code block or a recent reply, via `wl-copy`/`xclip`.
    - Picker previews are limited to 256 characters; copied content remains complete.
    - Transcript selections preserve blank lines in fenced code, including rows outside the rendered viewport.
  - `/init`: sends an explicit prompt to write or update `AGENTS.md`. It asks `y/N` first if `AGENTS.md` exists.
  - `/fork`: `session/fork`, titled `<title> (fork)`, then `session/load` to fill the transcript and restore the source session's model, effort, and mode.
    - It needs advertised `fork`. It is blocked mid-turn, and a closed source stays closed.
  - `/add-dir <path>`: re-attaches the session via `session/resume` with the full `additionalDirectories` list, which replays nothing.
    - It needs `resume` and `additionalDirectories`, and is blocked mid-turn.
    - Quote paths containing spaces. On POSIX, unquoted shell escapes from terminal drag-and-drop are decoded. On Windows, backslashes remain path separators and `\ ` escapes a space. The folders persist per session and are passed on load, resume, fork and recovery. The header shows `+N dirs`.
  - `/reload`: clears the transcript and replays agy's in-process history via `session/load`, restoring the session's model, effort, and mode afterward.
    - It is refused while a turn runs. If the load fails, the old transcript stays.
    - Turns from another agy window appear after `/restart` or restarting Supergravity (see the baseline).
  - `/restart`: stops `agy acp` in-place, respawns and re-initializes it (picking up updated `autoCompactOverride`, new skills/commands, and external turns), and reloads every open non-closed session with replay while restoring each session's model, effort, and mode (restoring a session's transcript if its load fails).
    - Works without an active session (from the empty screen and Agents view).
    - Asks `y/N` confirmation first when any session has a running turn; confirming cancels in-flight turns before restarting.
    - Restart requests during an explicit shutdown fail. Override changes received after the replacement process has spawned trigger a follow-up restart with the latest value.
  - `/logout`: only when agy advertises `auth.logout`. It asks `y/N`, then sends ACP `logout`. Every session becomes `error`, and prompts are blocked with a hint to log in and restart.
  - `/remote-control [start|status|stop]`: runs the first-party `agy remote-control` (30 s timeout, 64 KiB cap that fails on overflow). No prompt text is sent.
    - If a background process keeps a pipe open after agy exits, the runner collects any remaining output until both pipes close or output has been idle for 250 ms, within the command deadline.
- **`/compact`** (from agy) is forwarded unchanged. When it ends with `end_turn`, a local `[system]` line follows: `Conversation compacted · context X% → Y%` when `after.used < before.used`, or `Conversation compacted · context updates on next turn` otherwise.

### Pickers and modals
- **General:**
  - All pickers are height-aware and windowed (`↑ N more` / `↓ N more`), with condensed chrome on 12–16 row terminals.
  - A failed model or config change shows a banner. It doesn't mark the session as an error or cancel a pending permission.
- **`/model` (`<ModelPicker />`):**
  - Models with their official use-cases, and an inline effort slider (`←`/`→`).
  - Switching in a session that has history asks to confirm the cache invalidation (`Enter`/`y` confirm, `Esc`/`n` back).
  - Orchestrator presets are grouped under one row whose sub-view shows a **Custom Orchestrator** entry (`<CustomOrchestratorView />`: Planner model & effort, Builder model & effort, `Enter` apply, `d` apply & save as default, plus mid-session cache-invalidation confirm when switching the Planner model) alongside each built-in preset's read-only Planner and Executor. When no built-in presets are advertised, the Orchestrator row opens Custom Orchestrator directly. `/config` → Default model opens the same picker in default-only mode.
- **`/effort` (`<EffortPicker />`):**
  - Shows only the levels the model supports, with sourced descriptions and default markers.
  - The `<EffortBar />` slider shows filled `●` dots in the accent color and lowercase labels up to `xhigh`. `high` and `xhigh` shimmer.
  - `Enter` applies to this session. `s` also saves `defaultEffort`.
  - With 5 or more recorded turns on the same base model at both the selected level and the default level, it shows `≈N× vs <default> · your last K turns`.
  - For fixed-effort models (Orchestrator), it points to `/model`.
- **`/permissions-mode` (aliases `/permissions`, `/mode`), `/color`:** `<ConfigPicker />`.
- **Permission modal:**
  - Shows agy's own options and the full command, raw input and `toolCall.content` (text and diffs), wrapped and scrollable.
  - On a short terminal it drops the blank rows between its sections and, if needed, shows one combined scroll line, so the prompt and footer stay on screen; the details scroll (PgUp/PgDn/Home/End) and are never cut.
  - `App` memoizes the permission detail lines and passes them directly to its lazy `PermissionModal`. Overlapping permission requests for a session are queued FIFO (`1 of N`) instead of cancelling earlier requests, and turn/session cancellation cancels all queued requests. The modal sends back the `requestId` it showed, and `PermissionBroker` drops the answer when that request is no longer the head. `PermissionModal` guards `Enter` for 500 ms after opening or advancing to the next queued request (and starts unselected when the prompt holds a draft), while `Esc` denies immediately. The modal remains outside `OverlayHost`, so `App` preserves permission/ask-question precedence.
  - Esc, or closing the session, answers `cancelled`.
- **`ask_question` picker:**
  - Single-select, multi-select and "Other". agy's numbered text is hidden while it is up.
  - SGR mouse reports and control characters are ignored in "Other".
  - It submits only the chosen text, one line per question, and marks the call `answered`.
  - Esc shows the numbered text again and returns the session to `idle`.
- **`/context` (`<ContextPanel />`):**
  - Model name and an occupancy grid (`█` used, `┆` auto-compact threshold, `░` free).
  - Used and window tokens, free space and the auto-compact window.
  - Real ACP token breakdowns for the last turn and the session; no invented categories.
- **Settings modal (`/config`, `/usage`, `/quota`):** 4 tabs switched with `←`/`→`; Esc closes it. Works with no active session (global rows stay active; session fields show `no session`).
  - **Status:** app and agy versions, login methods, plan tier, session title and ID (or `no session`), workspace, extra dirs, status, model, effort and mode.
  - **Config:** searchable. Quota polling, Default model, Default mode, Default effort, Session header, Header size (`full` / `small`), Auto-compact threshold (tokens, `K`, `M` or `%`, with no "off"), file icons, chat detail, and Orchestrator settings (enable toggle, planner/builder model & effort, `maxParallel`, `builderIdleTtlSeconds`, `plannerCacheKeepalive`).
  - **Usage:** session token totals, context and auto-compact `%`, and the quota bars (`r` refreshes).
  - **Stats:** from `stats.jsonl`.
    - A year heatmap, favorite model, token totals and breakdown, sessions, active days and streaks.
    - Per-model tokens per day. `t` cycles All time, 7d and 30d.
- No modal writes `[system]` lines to the transcript.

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
  - Directly above the bottom draft bar sits a compact Gemini-only quota strip (`Gemini · Session X% · Weekly Y%` or `Quota off · /quota on`), followed by a model-themed rounded draft box (`New chat with <model>… · /commands to see available commands`) and a 1-line default mode and effort strip. Typing a prompt there starts a session; typing a session-less account slash command runs it directly.
  - It never calls `session/list`. On a fresh launch, previously open workspace sessions from `open-sessions.json` appear immediately as `Idle` rows with saved model/effort/mode hover previews and are lazily loaded with `session/load` (restoring their original model, effort, and mode) only when selected.
  - The list is windowed so the selection and footer stay visible. On a short terminal the optional rows go first, in this order: the spacer above the key hints, the divider, up to 3 extra list rows, the mode and effort strip, the quota strip, then the header bar. Growing the terminal adds them back in reverse and never removes one, and the view is never taller than the terminal. From 9 rows it keeps the selected row, `+ New session`, the draft box, its hint (while shown), the key hints and, while a close is pending, the Ctrl+X confirmation line.
- **New-session defaults:**
  - Saved in `config.json` (`/config`: Default model, Default mode (Enter cycles), Default effort) and applied by every new-session path: startup, `/new`, the Agents draft and Agents `+ New session`. The default mode is `auto`, applied only if agy advertises it; an unadvertised mode is skipped silently. A saved model agy no longer offers shows one warning banner (also at startup).
  - New sessions apply the configured defaults via `session/set_model` and `session/set_config_option`. The first failure shows a warning banner.
- **Closing sessions:**
  - The 1st Ctrl+X sends `session/cancel` (for live sessions) and arms a 2 s confirmation.
  - A 2nd press within 2 s sends `session/close` (for live sessions), removes the session from the Agents view and `open-sessions.json`, and never deletes agy disk history (it stays findable via `/resume`). `/clear` also removes the replaced session from `open-sessions.json`.
  - Esc keeps the session.
- **`/resume [text]`:** `session/list`, filtered to the workspace and excluding child builder sessions (`role === "builder"`), with `title · cwd` rows.
  - The workspace is `git rev-parse --show-toplevel`, else the current directory.

### Activity (display only)
- **Tool-call parsing:**
  - The typed tool-call model reads `session/update` payloads. A malformed payload falls back to a plain line and never throws.
  - Pills show agy's summary, workspace-relative paths and `exit N` on failure, with category-differentiated muted completed styling (edits, commands, reads/searches, subagents) so completed tool logs stay distinct without competing with active `in_progress`/`pending`/`failed` states or assistant prose. A tool with no known kind gets no glyph.
- **File icons:** `fileIcons` is `unicode` (default, so there is no tofu without a Nerd Font), `nerd` or `off`.
- **Activity dock:** pinned above the prompt.
  - It shows the live `update_steps` checklist (`pending`, `in_progress`, `done`/`completed`, `failed`, `skipped`, `cancelled`; unknown statuses fall back to `pending`; optional `id` and `description`) styled with a left accent bar, progress header (`n/m steps`), muted completed steps (`✓`), and an animated braille spinner (`THINKING_GLYPHS`) on `in_progress` steps, plus a subagent strip.
  - Non-swarm subagents show while running (`◇ <role> · working`). Orchestrated child builders show live status, model/effort, and remaining warm TTL in `<SubagentStrip />`. `/swarm` calls render as a checklist section (`swarm <done>/<total> done`) that keeps finished (`✓ <role> · done`) and failed (`✗ <role> · failed`) agents visible alongside working ones.
  - When the turn ends, the checklist is frozen into the transcript. The `update_steps` pill is hidden when its steps parse.
  - Long lists and narrow terminals truncate lines and collapse into bounded overflow markers.
- **Dock and modals:**
  - With the permission modal open, the dock gets only leftover rows: a summary of at most 2 rows, or nothing.
  - With any other overlay open, the dock gets no rows.

### Hybrid Orchestrator & Sub-Agent Runner
- **Configuration (`config.json`):** opt-in under `orchestrator` (`enabled: false` by default). Settings: `planner.{model,effort}`, `builder.{model,effort}`, `maxParallel` (default `3`, also accessible as `subagents.maxParallel`), `maxConsecutiveBuilderFailures` (default `2`), `builderIdleTtlSeconds` (default `300`), `maxBuilderTurnsBeforeRecycle` (default `12`), and `plannerCacheKeepalive` (`enabled: false`, `onlyWhileBuildersActive: true`, `intervalSeconds: 240`, `maxPings: 2`, `minContextTokens: 20000`). Editable in `/config` (Config tab or `/config get|set`); setting builder effort to `xhigh` emits a warning.
- **Local MCP bridge & stdio shim (`src/acp/mcp-server.ts`, `src/acp/mcp-shim.ts`):** a localhost JSON-RPC bridge paired with a zero-dependency stdio shim attached to top-level sessions (`session/new`, `session/load`, and `session/fork`). When enabled, it exposes a single token-efficient `delegate_task` tool (`task`, optional `session_id`, `model`, and `effort` of `low|medium|high|xhigh`) with a concise 3-line routing guide in its tool description, and emits `notifications/tools/list_changed` when toggled. Depth Cap = 1 is enforced by passing `mcpServers: []` when creating child builder sessions. The bridge limits authenticated messages to 1 MiB and drains pending responses when shim stdin closes. The shim exits with an error status if the TCP connection fails.
- **Orchestrator runtime (`src/acp/orchestrator.ts`):**
  - Spawns child builder sessions in the shared `agy` process, reuses idle, warm builders by `session_id`, and transparently recycles busy, cold, or over-turn (`maxBuilderTurnsBeforeRecycle`) builders (`recycled: true`).
  - Reports model or settings failures during fresh and reused builder setup and does not send the delegated prompt after a failure. A configured/requested model that the session does not offer is an error, not a fallback to agy's current model.
  - Hydrogen rejects requested `xhigh` when it is the effective model, including when agy selects it by default. It caps a configured `xhigh` or `max` at `high`. When a warm builder switches models without an explicit effort, its previous effort is reapplied within the new model's limits.
  - Enforces `maxParallel` via FIFO queueing and applies a permission ceiling derived from the parent session.
  - Escalates automatically after `maxConsecutiveBuilderFailures` consecutive failures (`status: "escalated"`).
  - Cascades parent cancellation and close to child builders and returns a compact structured payload to the Planner.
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
  - `big`: 64×9 pixel-art logo from `model-art.generated.ts` (including dedicated `argon` sprite), shown on the welcome screen (empty session) above a contextual model/effort/workspace subtitle and compact 2-column shortcut grid; falls back to the `normal` tile or plain symbol on narrower terminals.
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

Re-check the ACP-blocked rows on each agy update (see the watch list in [ROADMAP.md](./ROADMAP.md#watch-list-blocked-on-agy)).
