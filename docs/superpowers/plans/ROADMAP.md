# Supergravity — Consolidated Roadmap

Single source of truth for upcoming work, reconciling the previous `Next_Improvements.md`, `Look_And_Feel.md`, and `BUGS_OPEN.md` against what shipped in Batches 1–4. Current implemented behavior stays in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); completed history stays in [BUGS_FIXED.md](./BUGS_FIXED.md); intentionally unsupported commands are tracked in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).

---

## Policy & Product Guardrails (apply to every batch)

- **Google `agy` policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Account quota uses **only** the first-party `agy usage --json` subcommand (agy 1.5.22+) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, 30 s timeout, 1 MiB cap, single in-flight probe, 5-min background / 1-min post-turn cadence, and `/quota off` opt-out.
  - Remote control uses **only** the first-party `agy remote-control` subcommand (`start`, `status`, `stop`) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` — never reading agy tokens, daemon state files, or `~/.gemini/antigravity*`.
  - **Never** read agy OAuth tokens, OS keyring entries, or `~/.gemini/antigravity*` internal conversation/credential files. (`#57` remains permanently excluded.)
  - **Stats tab** records Supergravity's own turn/token/model activity locally in `$XDG_STATE_HOME/supergravity/stats.json` (mode `0o600`, atomic write) from ACP responses — never reading agy's private files.
  - **`/context` breakdown** displays only real figures exposed by agy via ACP or documented CLI output; never invents categories or reads agy internal files.
- **Quota direction:** Always display **% used** (`100 - remaining%`), including in the StatusLine ring and the Usage tab.
- **CLI binaries:** Keep `sgy` (primary) and `supergravity-cli` (long alias) to avoid clashing with the unrelated `supergravity` npm package.

---

## Already Done (Shipped in Batches 3, 4, and 5A)

### Batch 3
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-3--rename-quota-used--mode-bar-b301660b385ff8):
- **Rename to Supergravity:** npm `supergravity-cli`, GitHub repo `JoaoPedroCS/Supergravity-cli`, binaries `sgy` + `supergravity-cli`, UI title `Supergravity`, state dir `$XDG_STATE_HOME/supergravity/` with one-time non-destructive migration from `anti-friction/`, `SUPERGRAVITY_DEBUG=1` (with `ANTI_FRICTION_DEBUG=1` fallback), README & docs.
- **Account quota core:** Policy-safe `agy usage --json` prober showing `% used` for both Gemini and Claude/GPT models in `/quota`, `/usage`, and `StatusLine`.
- **Permissions mode bar:** `<ModeBar />` directly below the prompt box with `Shift+Tab` cycling.

### Batch 4 — Speed, Clean Status Bar & Open Bugs
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-4--speed-clean-status-bar--open-bugs-f0ad599bcdab63):
- **4.1 Faster startup and rendering:** parallel startup checks, quota probe in parallel with agy startup and hydrated from `quota-cache.json`, `ChatStream` memoization fix, no needless badge timers.
- **4.2 / 4.3 Clean status bar:** no `Turn:` field, active-pool circular quota ring with `% used`, context `%` against the 400K auto-compact window (also shown in `/context` and `/usage`).
- **Open bugs cleanup:** images (late clipboard, empty paste, post-recovery capability check, magic-byte MIME, fail-fast, resume, debug redaction, slash+image), Forward Delete, Ctrl+C behind overlays, hyperlink detection, `sessions.json` merge, failed-close recovery. Still open: input loss when `sendPrompt` throws (`BUGS_OPEN.md` #1); `ConfigPicker` overflow (`BUGS_OPEN.md` #2) was fixed in Batch 5A.

### Batch 5A — `/effort`, Model Picker & Overflow Fix
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-5a--effort-model-picker--overflow-fix-67bfa539d88553):
- **5.1 `/effort` alias & horizontal effort picker:** `/effort` and `/thought` open `<EffortPicker />` with shared painted `<EffortBar />` (`←`/`→`, Claude palette vs. Gemini blue-to-gold), model-aware supported levels, sourced Gemini/Claude descriptions with default markers, fixed-effort Orchestrator guidance pointing to `/model`, session-only `Enter` apply, and explicit `s` save of `defaultEffort` to `config.json` (applied at startup when supported by the initial session's model). *(Note: measured per-level token multipliers from `stats.json` remain deferred to Batch 5B's Stats work in 5.4.)*
- **5.2 Windowed `/model` picker, inline effort & mid-session guard:** `<ModelPicker />` renders a height-aware windowed model list (`↑`/`↓`, condensed chrome on 12–16 row terminals) with official model use-cases, inline `<EffortBar />` (`←`/`→`), and inline cache-invalidation confirmation when switching models in a session with history. Verified `agy v1.5.25` ACP exposes 8 base models in `configOptions[id="model"]` (including 3 Orchestrator presets) and omits `thought_level` for Orchestrator without Planner/Executor sub-controls. `<ConfigPicker />` (`/mode`, `/color`) gained the same height-aware windowing and short-terminal chrome, closing `BUGS_OPEN.md` #2.

---

## Batch 5B — `/context` Pop-up, Tabbed `/config` Window & `/compact` Feedback

Remaining interactive overlay panels and session diagnostics, built with height-aware layout.

### 5.3 `/context` pop-up window *(Next Improvements #9)*
- Opens an Esc-closable pop-up panel instead of appending a `[system]` message to the chat transcript.
- Claude Code-style occupancy grid with model name, tokens used / window size (`%`), free space, and category breakdown beside it **only if** agy officially exposes real category numbers (verify `agy -p "/context"` / ACP capabilities before Batch 5B planning; never invent categories).
- Note: Supergravity does not emit per-turn `[system]` context lines in the chat, so moving `/context` and `/usage` into pop-up panels keeps the transcript completely clean.

### 5.4 Tabbed settings window (`/config`, `/usage`, `/quota`) *(Look & Feel #6 + Quota panel feedback)*
- One Esc-closable modal window with `←`/`→` tab switching across four tabs:
  - **Status:** version, session name & ID, cwd, login/agy status, active model & effort, mode.
  - **Config:** Supergravity's own local settings (`config.json`) in a searchable list, including:
    - Quota polling toggle (`/quota on|off`).
    - Saved default effort (`defaultEffort`, persisted in `config.json` by Batch 5A).
    - **Session header placement (`stickyHeader`):** choose between **pinned** at the top above the chat (current behavior) or **scroll with chat** (rendered at the top of the scrollable transcript so the mascot/path/model header scrolls up behind the conversation text and gives the full terminal height to messages).
    - **Auto-compact threshold:** `default (400K)` or a custom value, passed to the spawned `agy acp` process as `AGY_CLI_AUTO_COMPACT_OVERRIDE` (documented in agy 1.5.15's changelog; present in the 1.5.25 binary). It accepts a token count (`300000`), `K`/`M` shorthand (`300K`, `1M`) or a percentage of the model window (`80%`). Validate the input before saving. It applies from the next launch, because a running `agy acp` process cannot change its environment. The status-bar `Ctx:` %, `/context` and `/usage` must use the configured window instead of the fixed 400K. Offer an "off" value only after a live test proves agy accepts one.
  - **Usage:** full Gemini + Claude/GPT `% used` quota view with refresh (`r`), replacing chat-spam `[system]` messages for `/usage` and `/quota`.
  - **Stats:** year activity heatmap, favorite model, total tokens, sessions, active days, streaks, input/output/cache tokens, and a "tokens per day" chart per model (All time / 7d / 30d), powered by Supergravity's own policy-safe `$XDG_STATE_HOME/supergravity/stats.json`. Each turn record stores model, effort and ACP-reported tokens, which also enables the measured effort token-spend multiplier (`≈N× vs <default> · your last K turns`, shown once both levels have ≥ 5 recorded turns on the same model; never invent official multipliers).

### 5.5 `/compact` feedback & `/rewind` *(user request, 2026-12-06)*

**`/compact` (already works, needs visible feedback):**
- **Live-verified on agy 1.5.25 over ACP (2026-12-06):**
  - agy advertises `compact` in `available_commands_update`, so Supergravity already forwards `/compact` unchanged.
  - The turn ends with `end_turn`, after about 750–880 output tokens spent writing the summary.
  - The next turn still remembered earlier facts and started with `cachedReadTokens: 0`, which shows the history was rewritten.
  - `/compact <message>` guides the summary ([docs](https://antigravity.google/docs/commands/compact/)).
- **Gap:** the compact turn sends **no `agent_message_chunk`**, so today the transcript shows an empty reply and you can't tell it worked. When a `/compact` turn ends, show a local status line such as `Conversation compacted · context 61% → 9%`, built from the `usage_update` before and after. Nothing is sent to agy.
- Add `/compact` to the welcome/help hints. Auto-compact triggered by agy itself gives no ACP signal; if a later agy version adds one, show the same line.

**`/rewind` (verify-first, blocked on agy):**
- **Goal:** like Claude Code's rewind. `/rewind` (and `Esc Esc` on an empty prompt) opens a picker of your previous messages in this session. Choosing one returns the conversation to just before that message and puts its text back in the prompt for editing.
- **What agy exposes today (1.5.25):**
  - agy's own TUI has `/rewind`, but it is **not** advertised over ACP, so Supergravity must not send it (slash-command invariant).
  - ACP offers `session/fork`, which was live-tested: it copies the **whole** conversation into a new session and has no documented "fork at turn N" parameter.
  - The binary has internal names such as `forkAtStepIndex`, but they are undocumented, so we don't guess at them.
- **Implementation rule:** build only on a documented ACP path, either agy advertising `rewind` or `session/fork` gaining a documented fork point. Rewind = fork at the chosen turn, then switch to the new session. The original session stays untouched in agy's history (never delete agy history), and the fork appears as a new session titled `<title> (rewind)`.
- **Files:** a conversation rewind does **not** undo file edits. Say so in the picker. Restore files only if agy exposes file revert over ACP; Supergravity never rewrites workspace files itself.
- **Until then:** re-check on every agy update with the ACP probe (`initialize` → `session/new` → read `available_commands_update` and `sessionCapabilities`). Keep this item out of any batch plan until the probe shows support.

### 5.6 Orchestrator preset sub-view in `/model` *(user request, 2026-12-06)*
- **Context (live-verified on `agy v1.5.25`):** `agy acp` exposes 3 fixed Orchestrator presets (`gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`, `gemini-pro-orchestrator` / `Orchestrator (Carbon)`, `gemini-pro-orchestrator-argon` / `Orchestrator (Argon)`) and omits `thought_level` with no Planner/Executor config options over ACP.
- **Grouped entry & preset selector:** in `<ModelPicker />`, group the Orchestrator presets under a single `Orchestrator` item. Navigating into `Orchestrator` opens the preset selector to choose among the 3 ACP-exposed presets (`Neon`, `Carbon`, `Argon`) and apply the chosen preset via `session/set_config_option` (keeping the mid-session cache-invalidation confirmation when the session has history).
- **Read-only Planner & Executor breakdown:** for whichever preset is highlighted, display its **Planner** (model + effort) and **Executor** (model + effort) underneath, styled consistently with `<ModelPicker />` and `<EffortBar />` (same painted effort track/level colors and model styling, clearly marked read-only since ACP fixes them per preset).
- **Accuracy rule:** populate the Planner/Executor model and effort levels only from officially published Antigravity docs/changelog (never invent effort levels; if a preset's exact effort level isn't published, label it `preset`).

---

## Batch 6 — Agents View (`←`) & Session Color Labels

Workspace-level session management and high-contrast session identification.

### 6.1 Reworked Agents view (`←`) *(Next Improvements #7)*
- `←` shows **open sessions only**, grouped by state (`Needs input` / `Needs approval`, `Working`, `Idle` / `Done`). Past sessions are no longer listed here; `/resume` stays the dedicated way to bring a past session back into the view.
- `Ctrl+X` cancels/closes a session and removes it from the view.
- `+ New Session` stays, plus typing a prompt directly inside the Agents view and pressing Enter starts a new session with that prompt and opens it.
- Quota usage (`% used`) is visible right inside the Agents view without creating or opening a session.
- Choosing a default model & effort in the Agents view applies to every new session until Supergravity restarts.
- **Mascot rule:** big genie only on a new, blank session; in the Agents view when sessions are open, only the small genie in the top bar.

### 6.2 Colored session labels (`/color`) *(Next Improvements #8)*
- Render a session's chosen color as a **background pill/label** behind its name characters (with readable contrasting foreground text) in both the header and the Agents view, instead of a trailing colored dot.

---

## Batch 7 — Model-Driven Dynamic Theme & Animations

Cohesive visual identity applied once across all finished views and panels.

### 7.1 Per-model dynamic theme & effort intensity *(Look & Feel #2, #3, #4)*
- Replace fixed cyan with a theme driven by the active session's model; switching models updates the theme immediately.
- Higher effort intensifies the active model's color (e.g. saturation/brightness scaling per effort level).
- Unknown/future models fall back to agy's default blue.

**Approved model palette:**

| Model | Reference | Color |
|---|---|---|
| Gemini 4 Neon | neon sign | neon red `#FF2E4D` |
| Gemini 4 Hydrogen | hydrogen, the lightest gas | whitish, faintly cool white `#EEF3FF` |
| Gemini 4 Argon | argon's violet glow in a gas tube | violet `#A970FF` |
| Gemini 4 Carbon | graphite | darker graphite gray `#7A8491` (clearly distinct from Hydrogen's white) |
| Orchestrator | the genie's lamp, conducting the others | gold `#F7BC1B` |
| Claude Opus 5.5 | Claude orange family | deep burnt orange `#D9622B` |
| Claude Fable 5.2 | Claude orange family | terracotta / coral `#E8735A` |
| Claude Sonnet 5.5 | Claude orange family | amber `#F59E0B` |
| Claude Haiku 5.5 | Claude orange family | light peach `#FDBA74` |
| Any other model | agy's default | agy blue (as in agy's own prompt text) |

### 7.2 Animated genie mascot *(Look & Feel #5)*
- Animate the pixel genie with flowing gas animations **while working** and **when clicked** (using existing SGR mouse click coordinates when mouse reporting is enabled).

### 7.3 Themed thinking animations *(Look & Feel #7)*
- Replace the static `"◆ Thinking..."` line with subtle, lively thinking animations tinted with the active model's theme color.

### 7.4 Highlighted user messages *(user request, 2026-12-06)*
- Make your own messages stand out from agy's replies, like messaging apps do. Today a user entry is only a bold green `>` followed by plain text (`ChatStream.tsx`, `entry.role === "user"`).
- **Left accent bar:** a solid vertical bar (`▌` or an Ink left-only border) in the highlight color, running down **every wrapped line** of the message, including image chips and multi-line pastes. It replaces the `>` marker.
- **Text emphasis:** brighter or bold message text, optionally with a subtle background tint behind the message block. The tint must stay readable in both light and dark terminals, and no tint when color is unsupported or `NO_COLOR` is set.
- **Color:** the active model's theme color from 7.1, falling back to agy blue for unknown models.
- **Constraints:** no extra horizontal overflow (the bar counts toward the wrap width); agy's replies, `[system]` lines and tool output keep their current look, so the contrast comes from your messages only. Applies to resumed history as well as live turns.

---

## Batch 8 — Productivity Commands, `@` Mentions, Focus View & Live Sync

High-frequency workflow commands, workspace `@` file/folder mentions, readable chat verbosity controls with file icons, live subagent status, remote control, and resumed-session sync.

### 8.1 `@` file & folder mentions *(user request, 2026-12-06; deferred in `PROJECT_SCOPE.md`)*
- **Inline picker:** typing `@` in `PromptInput.tsx` opens a height-aware, fuzzy-filtered dropdown of workspace files and folders (rooted at `workspaceRoot`, respecting `.gitignore` and skipping `.git/` and `node_modules/`).
- **Keyboard flow:** `↑`/`↓` to navigate, `Tab` or `Enter` to insert the selected relative file or folder path (folders keep a trailing `/` so you can drill in), `Esc` to dismiss without altering text.
- **ACP transport (verify-first):** `agy 1.5.25` advertises `promptCapabilities.embeddedContext: true`. Before writing the implementation plan, verify live on `agy acp` whether `@path` works best as plain path text or ACP `resource` / `resource_link` content blocks (for both files and folders), keeping zero extra wrapper text in prompts.

### 8.2 Local productivity commands (`/init`, `/copy`, `/permissions`, `/plan`) *(user request, 2026-12-06)*
- **`/init`:** initializes or updates `AGENTS.md` in the workspace root by sending an explicit, user-triggered prompt to the active session asking `agy` to inspect the repository (structure, scripts, conventions, tests) and write/update `AGENTS.md`.
  - If `AGENTS.md` already exists, ask for confirmation before sending the turn so existing instructions aren't overwritten by accident.
  - Because this is an explicit user-invoked command (matching Claude Code's `/init`), it spends one normal agent turn; regular prompts remain zero-overhead.
- **`/copy`:** copies the last assistant response (or lets the user pick a fenced code block / recent assistant reply if multiple exist) to the system clipboard using `wl-copy` on Wayland or `xclip -selection clipboard` on X11 (mirroring `src/input/clipboard.ts`). Shows a transient status-bar confirmation (`Copied to clipboard`).
- **`/permissions`:** opens the ACP permission-mode picker (aliasing `/mode` and matching `ModeBar`: `default`, `accept-edits`, `auto`, `plan`). Fine-grained per-tool allow/deny rule editing is not exposed over ACP and is tracked in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).
- **`/plan`:**
  - Verified on `agy 1.5.25`: `agy acp` both advertises `/plan` in `available_commands_update` *and* exposes `plan` as an ACP session mode.
  - With **no arguments** (`/plan`), switch the active session into ACP `plan` mode via `session/set_config_option` (updating `ModeBar` to `▸▸ plan mode on`, zero tokens).
  - With **arguments** (`/plan <task>`), forward to `agy`'s advertised `/plan` command so the prompt runs in planning flow.
- Note: `/memory` is intentionally not implemented here and is tracked in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).

### 8.3 Chat visibility, file-type icons & `/focus` *(user request, 2026-12-06)*
- **File-type icons on edited/touched files:** in `ChatStream.tsx`, tool calls that edit, create, or reference files (and `file://` links where appropriate) render an extension-specific icon before the filename (e.g., `.py` Python, `.md` Markdown, `.ts`/`.tsx` TypeScript, `.js`/`.jsx` JavaScript, `.json`, `.sh`, `.rs`, `.go`, `.css`, `.html`, `.yml`/`.yaml`, plus a generic file/folder icon fallback).
  - Default to Nerd Font glyphs with a clean Unicode/ASCII fallback mode (e.g. configurable `fileIcons: "nerd" | "unicode" | "off"` in `config.json` / `/config` so terminals without Nerd Fonts never show tofu boxes).
- **`/focus` (chat detail toggle):** toggles the chat transcript between two verbosity modes (persisted in `config.json` and also toggleable via `/focus`):
  - **Focused (less detailed):** collapses `ThoughtBlock` reasoning lines into a single dimmed summary (or hides them once the turn finishes), renders routine tool calls as compact single-line pills with file-type icons and status, and keeps user prompts and final assistant answers prominent.
  - **Detailed (more detailed):** shows full `ThoughtBlock` reasoning, expanded tool-call details (file paths with icons, command/input summary, diff/output summary), and expanded subagent activity.

### 8.4 Live subagent visibility *(user request, 2026-12-06)*
- **Verify-first on `agy 1.5.25`:** probe a live turn that invokes a subagent (`invoke_subagent`, `run_workflow`, or `swarm`) over `agy acp` and record the exact `tool_call` / `tool_call_update` payloads (`name`, `title`, `status`, `rawInput` fields like `Role`/`TypeName`, and any `_meta` fields).
- **UI:** while one or more subagent tool calls are `in_progress` or `pending` in the active session, render a compact live strip (e.g. directly above the prompt box or pinned at the bottom of the chat viewport) listing currently working subagents (role/name + live indicator), disappearing cleanly when none are running.
- In Detailed view (`/focus`), subagent tool calls also show their role and status clearly in the transcript. Uses ACP `tool_call` / `tool_call_update` events only — never reads agy's internal files.

### 8.5 Remote-control support (`/remote-control`) *(user request, 2026-12-06)*
- **Verified on `agy 1.5.25`:** `agy acp` does **not** accept `--remote-control`, but the `agy` CLI provides a first-party `agy remote-control` subcommand:
  - `agy remote-control start [--name <name>] [--session]` — register and start the remote-control daemon
  - `agy remote-control status` — show daemon status
  - `agy remote-control stop` — stop and unregister the daemon
- **Implementation:** add a policy-safe wrapper (similar to `src/acp/quota.ts`, with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, bounded timeout/output, no private file access) exposed via `/remote-control [start|status|stop]` (with optional `--name` / `--session` flags).
- Show current remote-control state (connected / stopped) in the `/config` Status tab (5.4) and optionally a compact indicator in `StatusLine` when active.

### 8.6 Resumed `agy` session sync *(bug report, 2026-12-06)*
- **Symptom:** resuming a session that was started in native `agy` loads its history, but if you continue chatting in that same session in native `agy`, the new messages and replies do not appear in Supergravity.
- **Root causes found:**
  1. `agy acp` does not live-stream turns made in a separate native `agy` TUI process over ACP.
  2. In `src/acp/client.ts` (`loadSessionInternal`), calling `loadSession` on an already-open session (`isExisting === true`) adds it to `rehydratingSessions`, which silently drops all `REPLAY_CONTENT_UPDATES` (`agent_message_chunk`, `user_message_chunk`, `tool_call`, etc.). That suppression was intended only for crash recovery so existing entries aren't duplicated — it prevents an explicit reload from pulling newer messages.
- **Fix & verification:**
  1. **Verify live on `agy 1.5.25`:** confirm whether `session/load` (or `session/close` followed by `session/load`) replays newly persisted turns written by another `agy` process.
  2. Keep `rehydratingSessions` replay-suppression **only** for crash recovery; add an explicit reload path (e.g. `/reload` and re-selecting an already-open session via `/resume`) that resets the local transcript for that session and replays the latest history from `agy acp`.
  3. Surface a clear one-line note in `/resume` / `/help` that turns made in a separate native `agy` window require `/reload` (or re-resuming) to appear in Supergravity.
