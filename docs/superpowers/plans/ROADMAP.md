# Supergravity — Consolidated Roadmap

Single source of truth for upcoming work, reconciling the previous `Next_Improvements.md`, `Look_And_Feel.md`, and `BUGS_OPEN.md` against what shipped in Batches 1–4. Current implemented behavior stays in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); completed history stays in [BUGS_FIXED.md](./BUGS_FIXED.md); intentionally unsupported commands are tracked in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).

---

## Policy & Product Guardrails (apply to every batch)

- **Google `agy` policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Account quota uses **only** the first-party `agy usage --json` subcommand (agy 1.5.22+) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, 30 s timeout, 1 MiB cap, single in-flight probe, 5-min background / 1-min post-turn cadence, and `/quota off` opt-out.
  - Remote control uses **only** the first-party `agy remote-control` subcommand (`start`, `status`, `stop`) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` — never reading agy tokens, daemon state files, or `~/.gemini/antigravity*`.
  - **Never** read agy OAuth tokens, OS keyring entries, or `~/.gemini/antigravity*` internal conversation/credential files (see [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md)).
  - **Stats tab** records Supergravity's own turn/token/model activity locally in `$XDG_STATE_HOME/supergravity/stats.jsonl` (mode `0o600`, append-only) from ACP responses — never reading agy's private files.
  - **`/context` breakdown** displays only real figures exposed by agy via ACP or documented CLI output; never invents categories or reads agy internal files.
- **Quota direction:** Always display **% used** (`100 - remaining%`), including in the StatusLine ring and the Usage tab.
- **CLI binaries:** Keep `sgy` (primary) and `supergravity-cli` (long alias) to avoid clashing with the unrelated `supergravity` npm package.

---

## Already Done (Shipped in Batches 3, 4, 5A, 5B, 6 and 7)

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

### Batch 7 — Prompt, Commands & Visual Identity (`a6d6654`..`252baed`)
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-7--prompt-commands--visual-identity-a6d6654252baed). Behavior is in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md).
- **7.1 Prompt & commands:** shared windowed fuzzy `<PromptDropdown />`, grouped slash menu (**Supergravity** / **agy** / **Skills** per B7-D2), inline `@` file & folder mentions (plain `@path` per B7-D1), `/permissions`, hybrid `/plan`, `/copy` (`wl-copy`/`xclip` + `<CopyPicker />`), and `/init` (`AGENTS.md` + `<InitConfirm />`).
- **7.2 Model theme engine & slider:** per-model dynamic theme (`src/ui/theme.ts`) with effort-intensity scaling and `NO_COLOR`/fallback modes applied across all UI views, continuous `<EffortBar />` slider with lowercase `xhigh` labels, and highlighted user messages with a left accent bar.
- **7.3 Animations:** single shared auto-stopping `AnimationClock` (`src/ui/animation-clock.ts`) driving `high`/`xhigh` `<EffortShimmer />`, themed `<ThinkingIndicator />`, and flowing-gas genie mascot animations while working and on click.
- **7.4 Batch 6 cleanup:** resolved all 10 parked Batch 6 review items (`85b6018`, `252baed`).
- **Done, plan deleted.** Every Batch 7 task shipped; `BATCH_7_PLAN.md` was removed once complete. No batch is scheduled; pick new work from [BUGS_OPEN.md](./BUGS_OPEN.md) or [FUTURE_IDEAS.md](./FUTURE_IDEAS.md).

---

## Watch List (waiting on agy ACP, not in any batch)
Re-check on every agy update with the ACP probe (`initialize` → `session/new` → a short multi-step prompt, reading `available_commands_update`, `sessionCapabilities` and every `session/update`). Commands and features excluded for policy or privacy reasons live only in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).

#### External-turn sync (from Batch 6 probe)
- **Goal:** pick up turns made in another agy window without restarting Supergravity.
- **Blocked by agy 1.5.25:** a running `agy acp` process caches each conversation in memory, so `session/load`, `session/close` then `session/load` and `session/resume` do not see turns written by another process; only a fresh agy process does.
- **Possible path:** a fresh agy process per session, e.g. restart that session's process in `--isolated` mode. Restarting the shared process would disturb every session. Re-check on each agy update.

#### Other signals to watch
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **Standard ACP `plan` update:** agy 1.5.25 sends `update_steps` tool calls instead. The Batch 6 checklist already accepts both.
