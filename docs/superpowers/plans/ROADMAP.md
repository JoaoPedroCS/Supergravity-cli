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

## Already Done (Shipped in Batches 3, 4, 5A, 5B and 6)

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

### Batch 6 — Sessions, Account Info & Live Activity (`b058490`..`d6a44e7`)
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-6--sessions-account-info--live-activity-b058490d6a44e7). Behavior is in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md).
- **6.1 Sessions:** prompt draft restored when `sendPrompt` fails; colored session pills; Agents view (`←`) grouped by state with a `% used` line and in-memory new-session model/effort defaults; typing a prompt there starts a session; `/resume` picker; `/reload`, `/fork`, `/add-dir` (`session/fork`, `session/resume` with `additionalDirectories`).
- **6.2 Account info:** plan tier, agy version and login methods in Status/Usage, `/logout`, `/remote-control start|status|stop` with a `⇄ remote` status segment, clearer context-window labels.
- **6.3 Live activity:** typed tool-call model (summaries, exit codes, relative paths), pinned activity dock with a live `update_steps` checklist and a subagent strip, file-type icons (`unicode` default per B6-D1) and `/focus`.

---

### Refactor R — behavior-preserving restructuring (`555bd73`..`44cea35`)
- Shared guards/semver/atomic-file helpers, `src/domain/models.ts`, single usage normalization and token formatting.
- Auto-compact override parsed once at launch (`1841624`); append-only `stats.jsonl` (`4f76e33`).
- One ACP session-config parser, `SESSION_UPDATE_HANDLERS` table, transcript `blocks` as the single ordered source.
- `App.tsx` split into `src/ui/app/*` (single `Overlay`, slash handler table), shared `fitLayout`, per-tab `src/ui/settings/*`, bounded `runAgyCommand` and the `client.ts` split.
- Final-review fixes: stats append after a truncated line, legacy import only on ENOENT, original spawn-error text restored (`a507276`, `fce60e2`).
- Every `src` file is under 1000 lines.
- **Done, plan deleted.** Tasks R1–R13 all shipped; `REFACTOR_PLAN.md` was removed once complete. Read it with `git show 573cc22:docs/superpowers/plans/REFACTOR_PLAN.md`.

---

## Remaining Work: Batch 7

Everything not yet shipped is Batch 7. Items are grouped by the code they share, so each shared piece is built once:

| Shared piece | Built in | Used by |
|---|---|---|
| Slash-command handler table, session-update handler table, transcript `blocks`, `fitLayout`, `runAgyCommand` | Refactor R | everything after it |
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
- Batch 7 is input and look. The theme comes last, so it is applied once across finished views instead of restyling them twice.

**Existing plans:**
- Refactor R is done (prerequisite step, complete through `44cea35`; plan deleted, see [Refactor R](#refactor-r--behavior-preserving-restructuring-555bd7344cea35)).
- Batch 7 gets its own plan when it starts.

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

#### External-turn sync (new, from Batch 6 probe)
- **Goal:** pick up turns made in another agy window without restarting Supergravity.
- **Blocked by agy 1.5.25:** a running `agy acp` process caches each conversation in memory, so `session/load`, `session/close` then `session/load` and `session/resume` do not see turns written by another process; only a fresh agy process does.
- **Possible path:** a fresh agy process per session, e.g. restart that session's process in `--isolated` mode. Restarting the shared process would disturb every session. Re-check on each agy update.

#### Other signals to watch
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **Standard ACP `plan` update:** agy 1.5.25 sends `update_steps` tool calls instead. The Batch 6 checklist already accepts both.
- **Never build on:** `_meta.antigravity.systemPrompt.append` (prompt overhead) or the undocumented `_meta.antigravity.autoReview`.
