# Supergravity — Scope & Decisions

This is the source of truth for what the app is and why it behaves the way it does. It merges the original scope, the design spec (2026-12-04), the implementation plan (2026-12-05) and the follow-up batches. When an older decision was later changed, only the current behavior is listed here. The previous files are in git history.

## What it is
Supergravity (npm `supergravity-cli`, binaries `sgy` and `supergravity-cli`; formerly Anti-Friction) is a Claude Code-style TUI that talks to Google's **unmodified** `agy acp` (Antigravity CLI v1.5.0 or later) over stdin/stdout JSON-RPC.
- **What it adds:** keyboard-first pickers and approvals, a reactive pixel genie, parallel background sessions, token and context visibility, and images.
- **What it leaves alone:** agy's agent loop, prompts, auth, tools and token usage.

**Stack:**
- Node 24+, TypeScript 7 (ESM), React 19 and Ink 8.
- `@agentclientprotocol/sdk` 2.12+, using the `unstable` `client()` plus `ndJsonStream`.
- `pngjs`, used only by the build-time sprite generator.
- vitest with ink-testing-library; tests run the real `AcpClient` against an in-process fake `agy acp` over JSON-RPC (`tests/helpers/fake-agy.ts`), and `npm run typecheck` checks the tests too.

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

## Verified agy acp baseline (v1.5.25)
- **`initialize` capabilities:**
  - `loadSession`.
  - `sessionCapabilities` covering resume, close, load, list and additionalDirectories.
  - `promptCapabilities`: `image: true`, `audio: false`, `embeddedContext: true`.
- **`session/new` returns:**
  - models (`availableModels`, `currentModelId`).
  - modes (`default`, `accept-edits`, `auto`, `plan`).
  - configOptions (`model`, `thought_level` from low to xhigh, `mode`). On `agy v1.5.25`, `configOptions[id="model"]` lists 8 clean base models (including 3 Orchestrator presets: Neon, Carbon, Argon) while `models.availableModels` lists the expanded `(model, effort)` combinations; switching to an Orchestrator preset omits `thought_level` from `configOptions` (no separate Planner/Executor controls are exposed over ACP).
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
- **Native-TUI-only commands:** `/model` and `/mode` are not advertised over ACP. Account quota is not exposed over ACP, but agy 1.5.22+ has the first-party `agy usage --json` (verified on v1.5.25), which the quota feature uses.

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
  - Enter during a running turn queues the prompt for that session (local slash commands still run at once). Queued prompts are pinned above the prompt (`⏳ N queued`, up to three shown) and sent verbatim, one per turn, in order, when that session's turn ends with `done`/`idle`. Each session drains on its own, also in the background. An interrupted or errored turn, or a queued send that fails, pauses the queue (`⏸ … paused`; a failed prompt goes back to the front); Enter on an empty prompt sends the next one. `↑` on an empty prompt moves the newest queued prompt back into the input. The queue lives in memory only.
- **Debug log:**
  - Off by default; turned on with `--debug` or `SUPERGRAVITY_DEBUG=1` (`ANTI_FRICTION_DEBUG=1` still read as a fallback for one release).
  - Written to `$XDG_STATE_HOME/supergravity/`, falling back to `~/.local/state/supergravity/`. The old `anti-friction/` directory is migrated once automatically and never deleted; if both exist, `supergravity/` is left untouched. The directory is 0700 and each file is created 0600 with `O_EXCL`, with no chmod afterwards and no reuse of an existing file.
  - The log path is printed to stderr at startup.
  - Base64 image `data` payloads are redacted so the log stays small.
- **Remote control:** `/remote-control [start|status|stop]` runs only the first-party `agy remote-control` subcommand via `runAgyCommand` (30 s timeout, 64 KiB output cap that fails on overflow, one in-flight call per subcommand, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `BROWSER=false`); the StatusLine shows `⇄ remote` while the daemon is active (dropped before the quota segment when narrow). No prompt text is sent.
- **Quota (`% used`):**
  - Runs only `agy usage --json` (agy 1.5.22+), never reading agy tokens or files. Env `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `BROWSER=false`; 30 s timeout, 1 MiB cap, one in-flight probe, 5-min background cadence (1-min floor after a turn).
  - Shows `% used` (= 100 - remaining) for Gemini and Claude/GPT in `<SettingsModal />`'s Usage tab (opened by `/usage` or `/quota [refresh|on|off]`). The full layout draws one `█░` bar per bucket (filled = % used, 10–40 cells fitted to the modal width, severity or accent colored) followed by `% used · resets in …`; compact layouts keep the ring summary. The StatusLine shows only the active model's pool as a ring plus `% used`. Unused buckets show `0% used (not started)`; invalid fractions are rejected.
  - The last successful snapshot is cached in `quota-cache.json` in the state dir (0600), and the probe starts in parallel with agy startup, so the first `/usage` and StatusLine after launch are instant.
  - StatusLine colors: yellow at >= 80% used, red at >= 95%, dim when older than 10 min. agy older than 1.5.22 is classified `too_old`: Usage / `/quota` says to run `agy update`, polling stops and the StatusLine shows nothing.
  - `/quota off` (or toggling Quota polling in `/config`) disables probing (stored in `config.json`).
- **Mode bar:** `<ModeBar />` sits under the prompt input; `Shift+Tab` cycles agy's permission modes via `session/set_config_option` (no prompt overhead, guarded against overlapping requests). It is hidden while a picker, modal or switcher is open, so bottom chrome is 5 rows normally and 4 with an overlay.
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
  - The root is terminal columns × rows. The prompt box and status line never shrink; only the message viewport does. Resize is debounced by 50 ms, then the screen is cleared and redrawn.
  - `stickyHeader` (`config.json` / `/config`) controls header placement: `pinned` (default) keeps `<Header />` fixed above the chat viewport; `scroll with chat` renders `<Header />` at the top of `<ChatStream />` once the session has messages so the header scrolls up with the transcript.
  - `fileIcons` (`unicode` default, `nerd`, `off`) prefixes tool-call paths with a file-type icon; `chatDetail` (`detailed` default, `focused`) is toggled by `/focus` or `/config`: focused collapses thoughts to one `✻ Thinking…` line while a turn runs and renders one-line tool pills, detailed also shows the raw command and the first 3 output lines.
  - The transcript scrolls with PgUp/PgDn and the mouse wheel (3 lines) and follows the tail while streaming.
  - Each turn is drawn in arrival order: thought, then text, then tool calls. Thoughts appear as a dimmed "Thinking…" block, and active thinking uses `<ThinkingIndicator />` tinted with the active model's theme color (static under `NO_COLOR` / non-TTY).
  - User messages (`entry.role === "user"`) are highlighted with a left accent bar (`▌`) in the active model's theme color down every wrapped line (replacing `>`) and brighter text with a subtle background tint (omitted when `NO_COLOR` or color is unsupported), for both live turns and resumed history.
  - **Model theme engine & shared animation clock:** `src/ui/theme.ts` maps the active session's model and effort level to dynamic accent/dim/intensity tokens (Gemini 4 Neon `#FF2E4D`, Hydrogen `#EEF3FF`, Argon `#A970FF`, Carbon `#7A8491`, Orchestrator `#F7BC1B`, Claude Opus 5.5 `#D9622B`, Fable 5.2 `#E8735A`, Sonnet 5.5 `#F59E0B`, Haiku 5.5 `#FDBA74`, unknown models `#4285F4`), with `NO_COLOR` / `TERM=dumb` / non-truecolor fallbacks; explicit `/color` still takes precedence on `PromptInput` borders and `<SessionLabel />`. `src/ui/animation-clock.ts` runs a single throttled timer that stops when no subscriber is active and stays static under `NO_COLOR` or non-TTY.
  - Markdown links become OSC 8 hyperlinks, with a `text (url)` fallback. `supportsHyperlinks()` no longer treats `COLORTERM=truecolor` as OSC 8 support. `file://` links show paths relative to the workspace.
- **Status line:**
  - Left: a rotating hint (including `/compact`), or a transient notice. There is no `Turn:` usage field any more.
  - Right: `Ctx: N%` and the quota ring.
  - `Ctx:` measures against `min(model window, autoCompactWindow)`, where `autoCompactWindow` defaults to `400K` or the configured `autoCompactOverride` (`AGY_CLI_AUTO_COMPACT_OVERRIDE`), so it can read above 100% on large-window models past the threshold. `StatusLine`, `<ContextPanel />`, `<SettingsModal />`, and `/compact` feedback all share this calculation, and all use the launch-time override (parsed once in `cli.ts`): editing the threshold in `/config` shows `Applies on next launch` and changes no percentage until restart.
  - The quota segment is a circular ring (`○ ◔ ◑ ◕ ●`) with `% used` for the active model's pool only (Gemini or Claude/GPT).
- **Mascot:**
  - Shown on the welcome screen (an empty session) as the big genie, 34×24 cells from `genie_34x48.png`, only if it fits.
  - Shown in the header as the small genie, 18×13 cells from `genie_18x26.png`. It is never cropped; if the full header would leave fewer than about 8 chat rows, the header becomes compact with no mascot.
  - On the Home screen the full genie is used if it fits, else the small one, else none.
  - Hidden below 70 columns and while the permission modal is open.
  - Rendering: each vertical pixel pair becomes one `▀` cell, with no resizing. Frames exist in truecolor and 256 colors, chosen by `COLORTERM`. The genie animates with flowing gas while working and when clicked (via SGR mouse click coordinates), driven by the shared animation clock (static under `NO_COLOR` / non-TTY).
- **Input:**
  - Text, `/` commands, `@` file/folder mentions, and images.
  - Typing `@` opens the shared fuzzy-filtered `<PromptDropdown />` over workspace files and folders (rooted at `workspaceRoot`, respecting `.gitignore`, skipping `.git/` and `node_modules/`). `↑`/`↓` navigates, `Tab`/`Enter` inserts `@rel/path ` (or `@rel/dir/` for folders so you can drill in; whitespace paths are quoted), and `Esc` dismisses without altering text. (**Decision B7-D1:** verified live on `agy 1.5.25` that plain `@path` text works identically for files and folders with zero wrapper text and without reading arbitrary/large files into prompt tokens.)
  - Forward Delete deletes the character at the cursor.
  - Ctrl+C with an overlay open never clears the prompt draft (an AskQuestion "Other" field is cleared first if non-empty).
  - Submitting with no active session (the no-session screen) shows a "No active session" banner.
  - Line breaks: `\`+Enter or Alt+Enter.
  - Pastes use bracketed paste, with newlines normalized to `\n`.
  - ← on an empty input opens the Home screen.
- **Slash commands never leak to the model:**
  - Text starting with `/` goes to agy only if agy advertised that command.
  - Local commands: `/clear` (same as `/new`), `/model`, `/mode`, `/permissions` (alias for `/mode`), `/plan` (no args: switches to ACP `plan` mode via `session/set_config_option` with zero tokens; with args: forwards `/plan <task>` to `agy`'s advertised `/plan` command), `/copy` (copies last assistant reply or opens `<CopyPicker />` for fenced code blocks / recent replies via `wl-copy` or `xclip`), `/init` (sends an explicit user-triggered prompt to inspect the repo and write/update `AGENTS.md`, confirming `y/N` via `<InitConfirm />` if `AGENTS.md` already exists), `/thought`, `/effort` (alias for `/thought`), `/usage`, `/context`, `/config`, `/help`, `/rename <name>`, `/resume [text]`, `/color [name]`, `/quota`, `/fork` (copies the session via `session/fork`, titled `<title> (fork)`, then `session/load` fills its transcript; needs the advertised `sessionCapabilities.fork`), `/add-dir <path>` (re-attaches the session with `session/resume` and the full `additionalDirectories` list, which replays nothing; needs `resume` + `additionalDirectories`; folders persist per session in `sessions.json` and are passed on load, resume, fork and crash recovery; Header shows `+N dirs`, Status tab lists them; probe agy 1.5.25 confirmed resume works mid-session, fixture `tests/fixtures/acp/fork-and-resume.json`), `/logout` (only when agy advertises `auth.logout`; inline `Log out of agy? y/N`, `y` sends ACP `logout` `{}`, then every session is marked error and prompts are blocked with `Logged out of agy. Run agy to log in again, then restart sgy.`), the plan tier from `_meta.antigravity.tier` on session/new, load and fork (Status and Usage tabs; `upgradeUri` ignored), the Status tab agy version/login methods from `initialize`, context labels `<pct>% of auto-compact (<window>) · model window <size>`, and `/reload` (clears the open session's transcript and replays agy's stored history via `session/load`; rejects while a turn runs; no prompt text sent). Probe (agy 1.5.25): a running `agy acp` process caches the conversation; `session/load`, `session/close` then `session/load`, and `session/resume` do not see turns made by another process, while a fresh agy process does. `/reload` resyncs the transcript from agy's in-process history; turns from a separate agy window appear after restarting Supergravity. If the load fails after the transcript was cleared, the banner says to try `/reload` again.
  - `/compact` (advertised by agy) is forwarded unchanged with zero prompt overhead; when the turn finishes with `end_turn`, Supergravity appends a local `[system]` feedback line (`Conversation compacted · context X% → Y%`, or `context Y%` / `Conversation compacted.`). `/compact` is also surfaced in the welcome and status hints.
  - Anything else shows "Unknown command: /x".
  - In the slash menu (`<PromptDropdown />`), Enter on a no-argument command runs it, Enter on a command with arguments inserts `/cmd `, and Tab completes. Commands are grouped under **Supergravity** (local), **agy** (built-in commands), and **Skills** (long descriptions truncated to one line), with fixed columns and at most 8 rows. (**Decision B7-D2:** live `available_commands_update` on `agy 1.5.25` emits flat `{ name, description }` entries with no source/kind field, so `AGY_BUILTIN_COMMANDS` splits built-in agy commands from Skills while never hiding any advertised command.)
- **Pickers:**
  - `/model` opens `<ModelPicker />`: a height-aware windowed vertical model list (`↑`/`↓`, `↑ N more` / `↓ N more`, condensed chrome on short 12–16 row terminals) with concise official model use-cases, an inline horizontal `<EffortBar />` (`←`/`→` for models supporting effort, `"Effort: configured after selecting"` when a non-Orchestrator model's effort levels are unpopulated), and an inline cache-invalidation confirmation (`Enter`/`y` confirm, `Esc`/`n` back) when switching models in a session with history. Orchestrator presets (`Neon`, `Carbon`, `Argon`) are grouped under a single `Orchestrator` row that opens a preset sub-view (`Enter`/`→`) showing each preset's read-only Planner and Executor breakdown (`Carbon`: `Gemini 4 Carbon (High)` + `Gemini 4 Hydrogen (High)`; `Neon`/`Argon`: `preset` effort, never inventing unpublished levels) while preserving mid-session confirmation. Uses `session/set_model` and `session/set_config_option`.
  - `/effort` and `/thought` open the horizontal `<EffortPicker />`: shows the active model name, model-supported levels only (with sourced Gemini/Claude descriptions and default markers), `←`/`→` continuous `<EffortBar />` slider (unbroken track, `◂`/`▸` arrows, filled `●` dots in model theme accent, hollow `○` rest of track, lowercase `low` / `medium` / `high` / `xhigh` labels — never `"Extra"` — and animated `<EffortShimmer />` on `high`/`xhigh` across `/effort`, `/model`, `StatusLine`, and `ModeBar`), `Enter` to apply to the current session only, and `s` to apply and save `defaultEffort` in `config.json` (applied at startup to the initial session when supported by its model), progressively condensing chrome on short terminals (12–16 rows). When `$XDG_STATE_HOME/supergravity/stats.jsonl` has `>= 5` recorded turns on the same base model for both the selected level and the model's default level, displays the measured token-spend multiplier (`≈N× vs <default> · your last K turns`). For fixed-effort models such as Orchestrator, explains that effort cannot be changed and points to `/model`.
  - `/mode` and `/color` open `<ConfigPicker />` with height-aware windowing (`↑`/`↓`, `↑ N more` / `↓ N more`, condensed chrome on short terminals). `/mode` uses `session/set_config_option`.
  - If a model or config change fails, a banner shows the error and the session is not marked as an error.
- **Permission modal:**
  - Shows agy's own options.
  - Shows the full command, raw input and `toolCall.content` (text and diffs), wrapped and scrollable. Nothing is truncated.
  - Esc, or closing the session, answers `cancelled`.
  - If a model or config change fails, the pending permission stays up to be answered; it is not auto-cancelled.
- **`ask_question`:**
  - The picker shows with single-select, multi-select and "Other" options, and agy's numbered text is hidden while it is up.
  - It submits only the chosen text, one line per question, and marks the tool call `answered`.
  - Esc dismisses the picker, shows the numbered choices again and returns the session to `idle`.
- **Agents view (←) and `/resume` picker:**
  - `←` opens the Agents view: open sessions grouped as Needs input / Working / Idle, a `% used` quota line (existing QuotaManager state only, never starts a probe), and + New Session; it never calls `session/list`. The list is windowed so the selected row and footer stay visible; with open sessions only the small genie shows (the full genie only when none are open).
  - A `New sessions use: <label>` row after + New Session opens the model/effort picker (template built from the active session); defaults live in memory only (never `config.json`) and `+ New Session`, `/new` and `/clear` apply them through `session/set_model` / `session/set_config_option` (first failure shown as a banner warning; the session is still selected).
  - `/resume [text]` opens a dedicated Resume Past Session picker (`session/list`, filtered to the workspace, `title · cwd` rows, Enter resumes, Esc goes back).
  - The workspace is `git rev-parse --show-toplevel`, falling back to the current directory.
  - Ctrl+X on a session: the 1st press sends `session/cancel` only. A 2nd press within 2 s sends `session/close` and removes the session from Open Sessions (it can be found again via `/resume`). Esc keeps it.
  - agy's disk history is never deleted.
- **Activity from tool calls (display only):**
  - A typed tool-call model reads `session/update` payloads only; a malformed payload falls back to the plain tool line and never throws. Pills show agy's tool summary, paths relative to the workspace and `exit N` on failure.
  - A pinned activity dock above the prompt shows the live `update_steps` task checklist and a subagent strip; it never steals rows from the permission modal (with the modal open it gets only leftover rows: a one-line summary at most 2 rows, hidden at 0; other overlays give it 0 rows).
  - File-type icons default to Unicode glyphs (**Decision B6-D1:** terminals without a Nerd Font never show tofu boxes; Nerd Font is opt-in via `/config`). `/focus` toggles focused/detailed chat.
- **Session names and colors:**
  - The title comes from agy; otherwise it is the first ~40 characters of the first prompt, otherwise a dim "New session". Raw UUIDs are never shown.
  - `/rename` and `/color` are stored only locally, in `$XDG_STATE_HOME/supergravity/sessions.json` (0700 directory, 0600 file, written atomically). Saves read-merge-write, so concurrent instances keep each other's renames and colors.
- **Probe results (agy 1.5.25, Batch 6):**
  - Task 7: a running `agy acp` caches each conversation; `session/load`, close then load and `session/resume` do not see turns made by another process (a second `agy acp` was the other process). `/reload` therefore resyncs only from agy's in-process history, and turns from a separate agy window appear after restarting Supergravity. Follow-up on the ROADMAP watch list.
  - Task 8: `session/resume` with `additionalDirectories` works mid-session with no fallback needed.
  - Task 11: a failing command reports `status: completed` with `rawOutput.exit_code` (nonzero), and tools carry real summaries (e.g. `List directory contents`); agy sent no permission requests in the probe.
  - Task 13: subagents use the tool `invoke_subagent` with `args.Role` / `args.TypeName`.
- **Decisions made during Batch 6:**
  - The Agents view groups open sessions by state with group headings; there is no separate "Open Sessions" heading (R9). The initial cursor is the first grouped item (usually Needs input), not the active session.
  - `/reload` wording is truthful: "Rebuild this session's transcript from agy's history"; external turns appear after restarting Supergravity (R10).
  - Status tab rows use the existing colon style: `Plan: X`, `Login: available methods: ...` (R11).
  - Tool pills show relative paths on every pill, and a tool with no known kind gets no glyph (R12).
  - The dock yields to the permission modal as described above (R13).
  - Subagent role is the pill label in both focused and detailed modes; there is no separate role line (R14).
- **Images:**
  - Ctrl+V reads a PNG with `wl-paste`, or with `xclip` on X11.
  - A paste that is a single path to a `.png`, `.jpg`, `.jpeg` or `.webp` file is attached too. The path can be absolute or start with `~/`, `./`, `../` or `file://`, and may be quoted or backslash-escaped.
  - Each image shows as an atomic `[Image #N]` chip: one private-use character in the input value, so it can't be broken by editing or faked by typed text.
  - Images are sent as ACP `image` blocks after the text, with the chips removed from the text. The transcript still shows the chips. If the prompt starts with an image chip (`[Image #1] /etc/hosts …`), the image blocks go first so the first block is never text starting with `/`. Whether agy would parse a `/command` from a later text block is not verified.
  - Pasted image paths are checked by magic bytes (not the extension) for the MIME type, and are not read at all when agy doesn't support images (fail-fast).
  - Slash parsing uses the display text (with chips); a real slash command with an image shows "Images can't be attached to slash commands. An image-first prompt whose text starts with an agy-advertised command (`[Image #1] /compact`) is refused the same way, because a live probe (agy 1.5.25) showed agy runs that command from a text block that follows an image; `[Image #1] /etc/hosts` (not advertised) still goes through as a normal prompt."
  - This only works when agy advertises `promptCapabilities.image`; otherwise a banner says "Images aren't supported by this agy version".
- **`/context` panel:** `/context` opens the Esc-closable, height-aware `<ContextPanel />` pop-up (no `[system]` transcript spam) showing the active model name, character-cell occupancy grid (`█` used, `┆` auto-compact threshold, `░` free), exact tokens used / window size (`%`), free space, configured auto-compact window (`%`), and real ACP last-turn / session-total token breakdowns (never inventing categories).
- **Tabbed settings modal (`/config`, `/usage`, `/quota`):** opens the 4-tab, Esc-closable, height-aware `<SettingsModal />` (`←`/`→` tab switching; never emits `[system]` transcript spam):
  - **Status:** app and `agy` versions, session title and ID, workspace path, status, active model, effort, and mode.
  - **Config:** searchable local settings (`config.json`): Quota polling (`on`/`off`), Default effort, Session header (`pinned` vs `scroll with chat`), and Auto-compact threshold (`default (400K)` or validated tokens / `K` / `M` / `%`, forwarded to `agy acp` as `AGY_CLI_AUTO_COMPACT_OVERRIDE` on next launch; no `"off"` value).
  - **Usage:** session token totals, context window + auto-compact `%`, and account quota `% used` with `r` refresh (or `agy update` / quota-off hints).
  - **Stats:** year activity heatmap, favorite model, total and breakdown tokens, sessions, active days, streaks, and per-model tokens/day (`t` cycles `All time` / `7d` / `30d`), backed by policy-safe append-only `$XDG_STATE_HOME/supergravity/stats.jsonl` (`0o600` file in a `0o700` dir, one JSON record per line from ACP turn responses; malformed or truncated lines are skipped; an existing legacy `stats.json` is imported once on first load and left untouched). The in-memory stats view does not refresh from other processes' appends until the next load.

## Rulings made during implementation
| Ruling | Why | Cost if wrong |
|---|---|---|
| Clearing the input on Ctrl+C does not count toward exiting | A habitual double-tap can't discard a draft and quit | One extra press to quit with text in the box |
| Only path-like pastes become images; a bare `a.png` stays text; multi-file drops are not split | A filename mentioned in text isn't turned into an attachment | Dropping several files inserts them as text |
| `[Image #N]` chips are removed from the text sent to agy | Zero prompt overhead | The model can't tell where each image was referenced |
| A typed command with no arguments (e.g. `/compact`) is sent on the first Enter | Avoids pressing Enter twice | — |

## Deferred / roadmap
- Policy-excluded commands and features are tracked only in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).
- "Show all projects" and a custom-directory picker for sessions.
- `/native` (v1.1):
  1. `session/close` the active session.
  2. Leave the alternate screen.
  3. Run `agy --conversation <id>` in the same terminal.
  4. On exit, re-enter full screen and `session/load` the session.
- Command inventory (#21): sort each native agy command into pass-through, can be done locally, or not available. The table is not stored in the repo yet.
- Clipboard support on macOS and Windows.
