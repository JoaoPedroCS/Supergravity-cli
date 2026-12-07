# Supergravity — Consolidated Roadmap

Single source of truth for upcoming work, reconciling the previous `Next_Improvements.md`, `Look_And_Feel.md`, and `BUGS_OPEN.md` against what shipped in Batches 1–4. Current implemented behavior stays in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); completed history stays in [BUGS_FIXED.md](./BUGS_FIXED.md); intentionally unsupported commands are tracked in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).

---

## Policy & Product Guardrails (apply to every batch)

- **Google `agy` policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Account quota uses **only** the first-party `agy usage --json` subcommand (agy 1.5.22+) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, 30 s timeout, 1 MiB cap, single in-flight probe, 5-min background / 1-min post-turn cadence, and `/quota off` opt-out.
  - Remote control uses **only** the first-party `agy remote-control` subcommand (`start`, `status`, `stop`) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` — never reading agy tokens, daemon state files, or `~/.gemini/antigravity*`.
  - **Never** read agy OAuth tokens, OS keyring entries, or `~/.gemini/antigravity*` internal conversation/credential files. (`#57` remains permanently excluded.)
  - **Stats tab** records Supergravity's own turn/token/model activity locally in `$XDG_STATE_HOME/supergravity/stats.jsonl` (mode `0o600`, append-only) from ACP responses — never reading agy's private files.
  - **`/context` breakdown** displays only real figures exposed by agy via ACP or documented CLI output; never invents categories or reads agy internal files.
- **Quota direction:** Always display **% used** (`100 - remaining%`), including in the StatusLine ring and the Usage tab.
- **CLI binaries:** Keep `sgy` (primary) and `supergravity-cli` (long alias) to avoid clashing with the unrelated `supergravity` npm package.

---

## Already Done (Shipped in Batches 3, 4, 5A and 5B)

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
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-5a--effort-model-picker--overflow-fix-67bfa53f740b92):
- **5.1 `/effort` alias & horizontal effort picker:** `/effort` and `/thought` open `<EffortPicker />` with shared painted `<EffortBar />` (`←`/`→`, Claude palette vs. Gemini blue-to-gold), model-aware supported levels, sourced Gemini/Claude descriptions with default markers, fixed-effort Orchestrator guidance pointing to `/model`, session-only `Enter` apply, and explicit `s` save of `defaultEffort` to `config.json` (applied at startup when supported by the initial session's model). *(Note: measured per-level token multipliers from `stats.jsonl` remain deferred to Batch 5B's Stats work in 5.4.)*
- **5.2 Windowed `/model` picker, inline effort & mid-session guard:** `<ModelPicker />` renders a height-aware windowed model list (`↑`/`↓`, condensed chrome on 12–16 row terminals) with official model use-cases, inline `<EffortBar />` (`←`/`→`), and inline cache-invalidation confirmation when switching models in a session with history. Verified `agy v1.5.25` ACP exposes 8 base models in `configOptions[id="model"]` (including 3 Orchestrator presets) and omits `thought_level` for Orchestrator without Planner/Executor sub-controls. `<ConfigPicker />` (`/mode`, `/color`) gained the same height-aware windowing and short-terminal chrome, closing `BUGS_OPEN.md` #2.

### Batch 5B — `/context` Pop-up, Tabbed `/config` Window, `/compact` Feedback & Orchestrator Presets
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-5b--context-pop-up-tabbed-config-window-compact-feedback--orchestrator-presets-b6c8027278be15):
- **5.3 `/context` pop-up:** Esc-closable `ContextPanel` with occupancy grid (`e93da05`).
- **5.4 Tabbed settings window:** `SettingsModal` for `/config`, `/usage` and `/quota` with Status / Config / Usage / Stats tabs, `stickyHeader`, auto-compact override forwarded as `AGY_CLI_AUTO_COMPACT_OVERRIDE`, policy-safe `stats.jsonl` store and measured effort multiplier (`b6c8027`, `baf69f1`, `f26aa33`, `5581cbc`).
- **5.5 `/compact` feedback:** `Conversation compacted · context X% → Y%` line and hints (`9de0b26`).
- **5.6 Orchestrator sub-view:** grouped presets with read-only Planner/Executor breakdown in `/model` (`278be15`).

---

### Refactor R — behavior-preserving restructuring (`555bd73`..`44cea35`)
- Shared guards/semver/atomic-file helpers, `src/domain/models.ts`, single usage normalization and token formatting.
- Auto-compact override parsed once at launch (`1841624`); append-only `stats.jsonl` (`4f76e33`).
- One ACP session-config parser, `SESSION_UPDATE_HANDLERS` table, transcript `blocks` as the single ordered source.
- `App.tsx` split into `src/ui/app/*` (single `Overlay`, slash handler table), shared `fitLayout`, per-tab `src/ui/settings/*`, bounded `runAgyCommand` and the `client.ts` split.
- Final-review fixes: stats append after a truncated line, legacy import only on ENOENT, original spawn-error text restored (`a507276`, `fce60e2`).
- Every `src` file is under 1000 lines. Details in [REFACTOR_PLAN.md](./REFACTOR_PLAN.md).

---

## Remaining Work: Two Batches

Everything not yet shipped is grouped into **two batches**. Items are grouped by the code they share, so each shared piece is built once:

| Shared piece | Built in | Used by |
|---|---|---|
| Slash-command handler table, session-update handler table, transcript `blocks`, `fitLayout`, `runAgyCommand` | Refactor R (before Batch 6) | everything after it |
| Session lifecycle in `client.ts` / `session-store.ts` (load, reload, fork, resume, close) | 6.1 | Agents view, `/reload`, `/fork`, `/add-dir`, input-loss fix |
| `runAgyCommand` (bounded agy subprocess, as in `quota.ts`) | Refactor R → 6.2 | quota, `/remote-control` |
| `session/new` + `initialize` metadata (tier, version, auth methods, window size) | 6.2 | Status tab, Usage tab, Agents view |
| One parsed tool-call model (`name`, `kind`, `toolSummary`, `locations`, `exit_code`, `steps`, subagent role) | 6.3 | tool lines, file icons, `/focus`, task checklist, subagent strip |
| One pinned "activity dock" above the prompt | 6.3 | task checklist and subagent strip |
| One windowed dropdown component | 7.1 | slash menu (grouped) and `@` mentions |
| Theme tokens per model (accent, intensity by effort, `NO_COLOR` fallback) | 7.2 | effort slider, user-message accent, pickers, header |
| One shared animation clock (single timer, stops when nothing animates) | 7.3 | effort shimmer, thinking animation, mascot |

**Why this order:**
- Refactor R runs first, on its own, so both batches build on its tables instead of adding branches.
- Batch 6 changes data and behavior on top of the refactor.
- Batch 7 is input and look. The theme comes last, so it is applied once across finished views instead of restyling them twice.

**Existing plans:**
- [REFACTOR_PLAN.md](./REFACTOR_PLAN.md) is done (prerequisite step, complete through `44cea35`).
- **Next:** [BATCH_6_PLAN.md](./BATCH_6_PLAN.md) covers all of Batch 6 (6.1–6.3, Tasks 1–15), written against the post-refactor module layout. In progress: Tasks 1–3 done (`b058490`..`ab8773f`); next is Task 4.
- Batch 7 gets its own plan when Batch 6 is done.

## Batch 6 — Sessions, Account Info & Live Activity

### 6.1 Session lifecycle & Agents view
All of these change how sessions are opened, reloaded, copied and closed in `client.ts` / `session-store.ts`, so they ship together.

#### Fix: input lost when `sendPrompt` throws *(was `BUGS_OPEN.md` #1)*
- Clear the prompt draft and its image chips only after `sendPrompt` succeeds; restore them on error (`src/acp/client.ts`, `src/ui/App.tsx`).

#### Reworked Agents view (`←`) *(was 6.1)*
- `←` shows **open sessions only**, grouped by state (`Needs input` / `Needs approval`, `Working`, `Idle` / `Done`). Past sessions are no longer listed here; `/resume` stays the dedicated way to bring a past session back into the view.
- `Ctrl+X` cancels/closes a session and removes it from the view.
- `+ New Session` stays, plus typing a prompt directly inside the Agents view and pressing Enter starts a new session with that prompt and opens it.
- Quota usage (`% used`) is visible right inside the Agents view without creating or opening a session.
- Choosing a default model & effort in the Agents view applies to every new session until Supergravity restarts.
- **Mascot rule:** big genie only on a new, blank session; in the Agents view when sessions are open, only the small genie in the top bar.

#### Colored session labels (`/color`) *(was 6.2)*
- Render a session's chosen color as a **background pill/label** behind its name characters (with readable contrasting foreground text) in both the header and the Agents view, instead of a trailing colored dot.

#### Resumed `agy` session sync & `/reload` *(was 8.6)*
- **Symptom:** resuming a session that was started in native `agy` loads its history, but if you continue chatting in that same session in native `agy`, the new messages and replies do not appear in Supergravity.
- **Root causes found:**
  1. `agy acp` does not live-stream turns made in a separate native `agy` TUI process over ACP.
  2. In `src/acp/client.ts` (`loadSessionInternal`), calling `loadSession` on an already-open session (`isExisting === true`) adds it to `rehydratingSessions`, which silently drops all `REPLAY_CONTENT_UPDATES` (`agent_message_chunk`, `user_message_chunk`, `tool_call`, etc.). That suppression was intended only for crash recovery so existing entries aren't duplicated — it prevents an explicit reload from pulling newer messages.
- **Fix & verification:**
  1. **Verify live on `agy 1.5.25`:** confirm whether `session/load` (or `session/close` followed by `session/load`) replays newly persisted turns written by another `agy` process.
  2. Keep `rehydratingSessions` replay-suppression **only** for crash recovery; add an explicit reload path (e.g. `/reload` and re-selecting an already-open session via `/resume`) that resets the local transcript for that session and replays the latest history from `agy acp`.
  3. Surface a clear one-line note in `/resume` / `/help` that turns made in a separate native `agy` window require `/reload` (or re-resuming) to appear in Supergravity.

#### `/fork`, `/add-dir` & `session/resume` *(was 8.9)*
- **Live-verified:** `initialize` advertises `sessionCapabilities.fork`, `.resume` and `.additionalDirectories`. Supergravity uses none of them.
- **`/fork`:**
  - Calls `session/fork` to copy the whole current conversation into a new session, titled `<title> (fork)`, and switches to it. The original stays untouched.
  - This is a full copy, not `/rewind`: ACP has no documented fork point (see the Watch List).
  - Uses only the documented request shape. Before implementing, confirm the exact params against the ACP spec / SDK types.
- **SDK facts (`@agentclientprotocol/sdk` 2.12.1, 2026-12-06):**
  - `session/fork` is **unstable** in ACP: `{ sessionId, cwd, mcpServers?, additionalDirectories? }` → `{ sessionId, modes?, configOptions? }`. agy 1.5.25 advertises `sessionCapabilities.fork`.
  - `additionalDirectories` exists **only** on `session/new`, `session/load`, `session/resume` and `session/fork`; there is no mid-session method. `/add-dir` therefore re-attaches the **same** session with `session/resume { sessionId, cwd, mcpServers: [], additionalDirectories }` (no history replay), keeping its id and transcript.
  - `session/resume` is stable: `{ sessionId, cwd, additionalDirectories?, mcpServers? }`, returns `{ modes?, configOptions? }` and replays no messages.
- **`/add-dir <path>`:**
  - Adds an extra working folder to the session through the documented `additionalDirectories` session parameter, like Claude Code's `/add-dir`.
  - Show the extra folders in the header and the Status tab.
  - **Verify first** whether agy accepts the field only on `session/new` / `session/load` or also mid-session, and whether it persists on resume.
  - If it works only at creation, `/add-dir` starts a new session with the folder added, and must say so.
- **`session/resume` (verify-first):** test whether `resume` reopens a past session faster than `session/load` (no full replay), and whether it helps the sync bug above. Adopt it only if it is behaviorally equivalent.

### 6.2 Account, agy & remote-control info
All of these read agy metadata or run first-party agy subcommands, and they all show up in the Status tab (5.4) built in Batch 5B.

#### Account tier, agy version & login method *(was 8.10)*
- **Live-verified:**
  - The `session/new` response carries `_meta.antigravity.tier = { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri }`.
  - `initialize` returns `agentInfo.version` (`"1.5.25"`), `authMethods` (Google, Gemini Enterprise, API key, Agent Platform) and `agentCapabilities.auth.logout`.
- **Use them:**
  - Show the plan name (`Google AI Pro`) in the Status tab (5.4), next to the quota in the Usage tab, and optionally in the Agents view (6.2).
  - Take the agy version shown in Status from `agentInfo.version` instead of a separate `agy --version` (the startup version gate stays as is).
  - Optional `/logout` through the documented ACP logout method (confirm prompt first), only after verifying its exact request shape.
- **Never use** `_meta.antigravity.systemPrompt.append` (it would add prompt text, against the zero-overhead rule), and don't build on the undocumented `_meta.antigravity.autoReview` flag.

#### Remote-control support (`/remote-control`) *(was 8.5)*
- Runs through the shared `runAgyCommand` from Refactor R (same bounds as the quota probe).
- **Verified on `agy 1.5.25`:** `agy acp` does **not** accept `--remote-control`, but the `agy` CLI provides a first-party `agy remote-control` subcommand:
  - `agy remote-control start [--name <name>] [--session]` — register and start the remote-control daemon
  - `agy remote-control status` — show daemon status
  - `agy remote-control stop` — stop and unregister the daemon
- **Implementation:** add a policy-safe wrapper (similar to `src/acp/quota.ts`, with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, bounded timeout/output, no private file access) exposed via `/remote-control [start|status|stop]` (with optional `--name` / `--session` flags).
- Show current remote-control state (connected / stopped) in the `/config` Status tab (5.4) and optionally a compact indicator in `StatusLine` when active.

#### Clearer context-window labels *(was 8.12)*
- `usage_update.size` reports the model's full window (`1,048,576` tokens for Gemini 4 Neon), while the status bar `Ctx:` %, `/context` and `/usage` measure against the 400K auto-compact threshold (or the configured value from 5.4).
- Label both, e.g. `Ctx 31% of auto-compact (400K) · model window 1M`, so the two numbers never look contradictory.

### 6.3 Live activity from tool calls
- **Shared base:**
  - One pure `parseToolCall(update)` in the store's session-update handler table (Refactor R) turns every `tool_call` / `tool_call_update` into a typed model. All four items below read that model, so the fields are parsed once.
  - One **activity dock** pinned above the prompt hosts the task checklist and the subagent strip.

#### Richer tool-call lines *(was 8.8)*
- **Live-verified on `agy 1.5.25`:** every `tool_call` / `tool_call_update` carries fields Supergravity ignores today:
  - `name` plus `args`, including `args.toolSummary`, a plain-language description such as `"List files in workspace"` for `run_command`.
  - `kind`: `execute`, `edit` or `other`.
  - `locations: [{ path }]`: the files touched.
  - `rawOutput.exit_code` on commands.
  - Diff content `{ type: "diff", path, newText }` on edits.
- **Use them:**
  - Show `toolSummary` as the main label, with the raw command dimmed after it (or only in Detailed `/focus` view, below).
  - Mark a non-zero `exit_code` in red with the code (`✗ exit 1`).
  - Take file paths from `locations` / diff `path` for the file-type icons below, shown relative to the workspace.
  - Choose an icon or verb by `kind` (`$` run, `✎` edit), falling back to today's title when a field is missing.
- Read-only rendering of data agy already sends; nothing is sent back.

#### Live task checklist (`update_steps`) *(was 8.7)*
- **Goal:** like Claude Code's task list, show agy's multi-step plan as a live checklist under the current turn, with a progress header (`6/8 steps · Working...`).
  - `✓` completed (green), `●` in progress (accent/theme color, bold), `○` pending (dim).
  - Older completed steps collapse into `⋮ N earlier`.
- **ACP transport (live-verified on `agy 1.5.25`, 2026-12-06):** agy does **not** send the ACP `plan` update. It reports the checklist as an `update_steps` tool call, sent again on every step change with the **whole** list:
  ```json
  {"sessionUpdate":"tool_call","name":"update_steps","kind":"other","title":"Run update_steps",
   "args":{"steps":[{"title":"List files in folder","status":"done"},
                    {"title":"Count lines in .txt files","status":"in_progress"},
                    {"title":"Create summary.txt with counts","status":"pending"}]}}
  ```
  - Step `status` values seen: `pending`, `in_progress`, `done`. The same list is also in `rawInput.steps`. Read `args.steps`, falling back to `rawInput.steps`.
  - Today these show up as plain `Run update_steps` tool lines. Once the checklist exists, hide those lines from the transcript.
  - Also handle the standard ACP `plan` update (`entries: [{ content, priority, status }]`, `completed` = `done`) in case a later agy version switches to it.
  - Unknown status values render as pending. A malformed payload falls back to today's plain tool line, never a crash.
- **Rendering rules:**
  - Keep one checklist per session in `session-store.ts`, replaced on every `update_steps` and never appended. Show it pinned above the prompt while the turn runs (sharing the slot with the subagent strip below), and freeze it into the transcript when the turn ends. Resumed history replays the last checklist of each turn the same way.
  - Height-aware: window the list on short terminals and never overflow.
  - The Agents view (6.2) may show `n/m` progress per session.
  - Display only; never send anything back to agy (zero prompt overhead, `clientCapabilities: {}` unchanged).

#### Live subagent visibility *(was 8.4)*
- **Verify-first on `agy 1.5.25`:** probe a live turn that invokes a subagent (`invoke_subagent`, `run_workflow`, or `swarm`) over `agy acp` and record the exact `tool_call` / `tool_call_update` payloads (`name`, `title`, `status`, `rawInput` fields like `Role`/`TypeName`, and any `_meta` fields).
- **UI:** while one or more subagent tool calls are `in_progress` or `pending` in the active session, render a compact live strip (e.g. directly above the prompt box or pinned at the bottom of the chat viewport) listing currently working subagents (role/name + live indicator), disappearing cleanly when none are running.
- In Detailed view (`/focus`), subagent tool calls also show their role and status clearly in the transcript. Uses ACP `tool_call` / `tool_call_update` events only — never reads agy's internal files.

#### File-type icons & `/focus` *(was 8.3)*
- **File-type icons on edited/touched files:** in `ChatStream.tsx`, tool calls that edit, create, or reference files (and `file://` links where appropriate) render an extension-specific icon before the filename (e.g., `.py` Python, `.md` Markdown, `.ts`/`.tsx` TypeScript, `.js`/`.jsx` JavaScript, `.json`, `.sh`, `.rs`, `.go`, `.css`, `.html`, `.yml`/`.yaml`, plus a generic file/folder icon fallback).
  - Default to plain Unicode glyphs (decided 2026-12-06), with Nerd Font glyphs as an opt-in mode (e.g. configurable `fileIcons: "nerd" | "unicode" | "off"` in `config.json` / `/config` so terminals without Nerd Fonts never show tofu boxes).
- **`/focus` (chat detail toggle):** toggles the chat transcript between two verbosity modes (persisted in `config.json` and also toggleable via `/focus`):
  - **Focused (less detailed):** collapses `ThoughtBlock` reasoning lines into a single dimmed summary (or hides them once the turn finishes), renders routine tool calls as compact single-line pills with file-type icons and status, and keeps user prompts and final assistant answers prominent.
  - **Detailed (more detailed):** shows full `ThoughtBlock` reasoning, expanded tool-call details (file paths with icons, command/input summary, diff/output summary), and expanded subagent activity.

---

## Batch 7 — Prompt, Commands & Visual Identity

### 7.1 Prompt & commands
- **Shared base:** one windowed, fuzzy-filtered dropdown component under `PromptInput.tsx`, used by both the slash menu and `@` mentions. New commands register in the slash handler table from 6.1.

#### `@` file & folder mentions *(was 8.1)*
- **Inline picker:** typing `@` in `PromptInput.tsx` opens a height-aware, fuzzy-filtered dropdown of workspace files and folders (rooted at `workspaceRoot`, respecting `.gitignore` and skipping `.git/` and `node_modules/`).
- **Keyboard flow:** `↑`/`↓` to navigate, `Tab` or `Enter` to insert the selected relative file or folder path (folders keep a trailing `/` so you can drill in), `Esc` to dismiss without altering text.
- **ACP transport (verify-first):** `agy 1.5.25` advertises `promptCapabilities.embeddedContext: true`. Before writing the implementation plan, verify live on `agy acp` whether `@path` works best as plain path text or ACP `resource` / `resource_link` content blocks (for both files and folders), keeping zero extra wrapper text in prompts.

#### Local productivity commands (`/init`, `/copy`, `/permissions`, `/plan`) *(was 8.2)*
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

#### Grouped slash menu: Supergravity / agy / Skills *(was 8.11)*
- agy advertises its own commands (`goal`, `compact`, `schedule`, `browser`, `plan`, `grill-me`, `teamwork`, `learn`, `boost`, `swarm`) **and** every skill it discovers, including the user's `~/.claude/skills` (e.g. `deslop`, `thermo-nuclear-code-quality-review`), in one flat `available_commands_update` list of about 30 entries.
- In the slash menu, show three labeled groups: **Supergravity** (local), **agy** (built-in commands) and **Skills**. Truncate long skill descriptions to one line.
- The built-in vs. skill split must come from data agy sends. If ACP carries no field that tells them apart, keep a small list of known built-in names and treat everything else as a skill. Never hide an advertised command.

### 7.2 Model theme engine
- **Shared base:** one `theme` module that maps the active model, plus its effort, to color tokens (accent, dim and intensity), with a `NO_COLOR` / no-truecolor fallback. Every view reads tokens from it instead of hard-coded colors (today's fixed cyan and the per-level effort palette).

#### Per-model dynamic theme & effort intensity *(was 7.1)*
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

#### Continuous effort slider & `xhigh` label *(was 5.7)*
- **Problem today:** `<EffortBar />` (used in `/effort` and inline in `/model`) draws each level as `● Label` joined by short, broken `——` segments, with a different hard-coded color per level (`effort-catalog.ts`). It reads as a list of colored words, not as a slider.
- **New look:** one **unbroken horizontal track** with a dot for each level. The level names sit **centered under** their dots (`low  medium  high  xhigh`), and `◂` / `▸` arrows at the ends show that `←`/`→` moves along the track.
  - **Filled part** (from the first level up to and including the selected one): a solid line and filled dots `●` in a single accent color.
  - **Selected level:** a highlighted dot and a bold label in the accent color.
  - **Rest of the track:** a dim line and hollow dots `○`.
  - The model's level description and `(current)` marker go on one line under the track.
- **Color:** the accent is the active model's theme color from 7.2, so the bar matches the session theme. Until the theme engine lands, use a single fallback accent instead of today's per-level palette. Higher levels may get a brighter shade of that color (7.2 "effort intensity").
- **Rename `Extra` → `xhigh`:** wherever a model offers the `xhigh` level, label it `xhigh` (matching agy's level id and Claude Code), not `Extra`. Applies to the effort picker, the `/model` inline bar, the Orchestrator sub-view (5.6) and the descriptions in `effort-catalog.ts`. Keep the other labels lowercase to match (`low`, `medium`, `high`).
- **Layout:** the track width adapts to the available width, and only the levels the model supports are shown. On narrow terminals it falls back to a compact single-line form with no overflow.

#### Highlighted user messages *(was 7.4)*
- Make your own messages stand out from agy's replies, like messaging apps do. Today a user entry is only a bold green `>` followed by plain text (`ChatStream.tsx`, `entry.role === "user"`).
- **Left accent bar:** a solid vertical bar (`▌` or an Ink left-only border) in the highlight color, running down **every wrapped line** of the message, including image chips and multi-line pastes. It replaces the `>` marker.
- **Text emphasis:** brighter or bold message text, optionally with a subtle background tint behind the message block. The tint must stay readable in both light and dark terminals, and no tint when color is unsupported or `NO_COLOR` is set.
- **Color:** the active model's theme color from 7.2, falling back to agy blue for unknown models.
- **Constraints:** no extra horizontal overflow (the bar counts toward the wrap width); agy's replies, `[system]` lines and tool output keep their current look, so the contrast comes from your messages only. Applies to resumed history as well as live turns.

### 7.3 Animations
- **Shared base:** one animation clock (a single timer, throttled to Ink's render rate) that every animated element subscribes to. It stops when nothing visible animates, and everything is static with `NO_COLOR`, unsupported color or no TTY.

#### Animated high-effort colors *(was 7.5)*
- Like Claude Code's high-effort / "ultrathink" shimmer: when the selected or active effort is **`high`** or **`xhigh`**, its label and the filled part of the effort track (the effort slider in 7.2) get a subtle animated color sweep (a shimmer or gradient cycling through the model's theme color family). `xhigh` gets the stronger animation of the two.
- **Where:** the `/effort` picker, the inline effort bar in `/model`, and the effort shown in the `StatusLine` / mode bar for the active session.
- **Constraints:** reuse a single shared animation timer (no timer per component) and keep within Ink's render throttle. The animation stops whenever the bar isn't visible. Show static colors when `NO_COLOR` is set, color is unsupported, or the terminal is not a TTY.

#### Themed thinking animations *(was 7.3)*
- Replace the static `"◆ Thinking..."` line with subtle, lively thinking animations tinted with the active model's theme color.

#### Animated genie mascot *(was 7.2)*
- Animate the pixel genie with flowing gas animations **while working** and **when clicked** (using existing SGR mouse click coordinates when mouse reporting is enabled).

---

## Watch List (blocked on agy, not in any batch)
Re-check on every agy update with the ACP probe (`initialize` → `session/new` → a short multi-step prompt, reading `available_commands_update`, `sessionCapabilities` and every `session/update`).

#### `/rewind` *(was 5.5)*
**`/rewind` (verify-first, blocked on agy):**
- **Goal:** like Claude Code's rewind. `/rewind` (and `Esc Esc` on an empty prompt) opens a picker of your previous messages in this session. Choosing one returns the conversation to just before that message and puts its text back in the prompt for editing.
- **What agy exposes today (1.5.25):**
  - agy's own TUI has `/rewind`, but it is **not** advertised over ACP, so Supergravity must not send it (slash-command invariant).
  - ACP offers `session/fork`, which was live-tested: it copies the **whole** conversation into a new session and has no documented "fork at turn N" parameter.
  - The binary has internal names such as `forkAtStepIndex`, but they are undocumented, so we don't guess at them.
- **Implementation rule:** build only on a documented ACP path, either agy advertising `rewind` or `session/fork` gaining a documented fork point. Rewind = fork at the chosen turn, then switch to the new session. The original session stays untouched in agy's history (never delete agy history), and the fork appears as a new session titled `<title> (rewind)`.
- **Files:** a conversation rewind does **not** undo file edits. Say so in the picker. Restore files only if agy exposes file revert over ACP; Supergravity never rewrites workspace files itself.
- **New finding (SDK 2.12.1, 2026-12-06):** the unstable ACP draft adds `session/fork { cursorId }` to fork *before* a cursor, which is exactly a rewind point. But cursors arrive only through `cursor_update`, which agents send **only when the client advertises the `session.cursors` capability**. Supergravity keeps `clientCapabilities: {}` (invariant), so this path stays closed unless that invariant is deliberately changed.
- **Until then:** re-check on every agy update with the ACP probe (`initialize` → `session/new` → read `available_commands_update` and `sessionCapabilities`). Keep this item out of any batch plan until the probe shows support.

#### Other signals to watch
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **Standard ACP `plan` update:** agy 1.5.25 sends `update_steps` tool calls instead. The checklist in 6.3 already accepts both.
- **Never build on:** `_meta.antigravity.systemPrompt.append` (prompt overhead) or the undocumented `_meta.antigravity.autoReview`.
