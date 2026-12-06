# Supergravity — Consolidated Roadmap

Single source of truth for upcoming work, reconciling the previous `Next_Improvements.md`, `Look_And_Feel.md`, and `BUGS_OPEN.md` against what shipped in Batches 1–3. Current implemented behavior stays in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); completed history stays in [BUGS_FIXED.md](./BUGS_FIXED.md).

---

## Policy & Product Guardrails (apply to every batch)

- **Google `agy` policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Account quota uses **only** the first-party `agy usage --json` subcommand (agy 1.5.22+) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, 30 s timeout, 1 MiB cap, single in-flight probe, 5-min background / 1-min post-turn cadence, and `/quota off` opt-out.
  - **Never** read agy OAuth tokens, OS keyring entries, or `~/.gemini/antigravity*` internal conversation/credential files. (`#57` remains permanently excluded.)
  - **Stats tab** records Supergravity's own turn/token/model activity locally in `$XDG_STATE_HOME/supergravity/stats.json` (mode `0o600`, atomic write) from ACP responses — never reading agy's private files.
  - **`/context` breakdown** displays only real figures exposed by agy via ACP or documented CLI output; never invents categories or reads agy internal files.
- **Quota direction:** Always display **% used** (`100 - remaining%`), including in the StatusLine ring and the Usage tab.
- **CLI binaries:** Keep `sgy` (primary) and `supergravity-cli` (long alias) to avoid clashing with the unrelated `supergravity` npm package.

---

## Already Done (Shipped in Batch 3)

Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-3--rename-quota-used--mode-bar-b301660b385ff8):
- **Rename to Supergravity:** npm `supergravity-cli`, binaries `sgy` + `supergravity-cli`, UI title `Supergravity`, state dir `$XDG_STATE_HOME/supergravity/` with one-time non-destructive migration from `anti-friction/`, `SUPERGRAVITY_DEBUG=1` (with `ANTI_FRICTION_DEBUG=1` fallback), README & docs. *(Outside git: rename GitHub repo `JoaoPedroCS/Anti-friction` → `Supergravity-cli` and update `git remote set-url origin`.)*
- **Account quota core:** Policy-safe `agy usage --json` prober showing `% used` for both Gemini and Claude/GPT models in `/quota`, `/usage`, and `StatusLine`.
- **Permissions mode bar:** `<ModeBar />` directly below the prompt box with `Shift+Tab` cycling.

---

## Batch 4 — Speed, Open Bugs & Clean Status Bar *(Next — Plan: [BATCH_4_PLAN.md](./BATCH_4_PLAN.md))*

Foundational responsiveness, bug cleanup, and uncluttered bottom chrome before building new panels.

### 4.1 Faster and more responsive *(Look & Feel #1 + Quota feedback)*
- Speed up startup, typing, scrolling, streaming, and session switching without risking lost messages, sessions, or in-flight turns:
  - Parallelize startup subprocess checks (`checkAgyAvailability` + `resolveWorkspaceRoot`).
  - Start `QuotaManager` in parallel with `client.start()` + `createSession()` and hydrate from a `0o600` local cache (`quota-cache.json`) so the very first `/usage` and `StatusLine` after launch feel instant.
  - Fix render hot paths (memoize `linkOptions` in `ChatStream` so `React.memo(TranscriptEntryView)` stops re-rendering the entire transcript on every streaming chunk; skip scheduling badge timers when badges did not change).

### 4.2 Cleaner status bar under the prompt box *(Next Improvements #10)*
- Drop the `"Turn: … in / … out / … thought"` field.
- Keep concise shortcuts (or transient notice) on the left and compact info on the right.
- **Context:** keep it, shown as a `%` of the **auto-compact window (`400K`)** rather than the full model context window (`effectiveWindow = Math.min(size, 400_000)`; verified on `agy v1.5.25` that `usage_update` reports full model size `1048576` with no separate auto-compact field).
- **Quota:** show a small circular progress ring (`○ ◔ ◑ ◕ ●`) with `% used` for the **active model's pool only** (Gemini when a Gemini/Orchestrator model is active, Claude/GPT when a Claude/GPT model is active), keeping yellow at `>= 80%`, red at `>= 95%`, and dim when stale (`> 10 min`).

### 4.3 Open bugs cleanup *(BUGS_OPEN #1–#14)*
- Fix image attachment bugs (#1 late clipboard generation guard, #2 empty bracketed paste as Ctrl+V attempt, #3 `sendPrompt` capability check after `waitForRecovery()`, #4 check `imagesSupported` before reading + magic-byte MIME verification, #5 parse slash commands against `displayText` / warn on slash+image, #6 pass image props to no-session `PromptInput`, #7 preserve resumed image user chunks, #8 elide base64 payloads in `--debug` logs, #14 deduplicate `IMAGES_UNSUPPORTED_MESSAGE` & fix `PromptImage` JSDoc).
- Fix input/UI/store bugs (#9 Forward Delete vs Backspace, #10 Ctrl+C behind modals + clearing AskQuestion "Other", #11 remove `COLORTERM` heuristic from `supportsHyperlinks()`, #12 read-merge-write `sessions.json` across concurrent instances, #13 reset `loadingPast` on failed `closeSession`).
- *(`BUGS_OPEN` #15 `ConfigPicker` short-terminal overflow is resolved directly by Batch 5's picker overhaul.)*

---

## Batch 5 — Pickers, `/context` Pop-up & Tabbed `/config` Window

All interactive overlay panels and model/effort configuration surfaces, built with height-aware layout (solving `BUGS_OPEN` #15).

### 5.1 `/effort` alias & horizontal effort picker *(Next Improvements #3, #4)*
- `/effort` works identically to `/thought`; both open the same picker.
- **Layout:** horizontal bar, `←`/`→` to move, Enter to apply, Esc to cancel. Painted track from the first level up to the chosen level.
- **Colors:** each level has its own color (animated if feasible): Claude Code's standard effort colors on Claude models; blue-to-gold genie transition on Gemini models.
- **Context & gating:** shows the active model name (e.g. `"Gemini 4 Neon"`). Shows only the levels offered by the current model. If the active model's effort cannot be changed (e.g. Orchestrator), say so clearly and point to `/model`.
- **Per-session vs saved default:** picking an effort changes only the current session; saving as the default for future launches requires an explicit user choice.
- **Sourced descriptions under the bar** (mark default level; never invent multipliers — show only officially published figures):

| Level | agy's description (Antigravity docs) | Claude's use case (Claude docs) |
|---|---|---|
| `low` | Faster responses, lighter reasoning: quick lookups, syntax checks, straightforward edits | Quick exchanges you review each time: brainstorming, first sketch, small change like a rename |
| `medium` | Balanced speed and reasoning for everyday software work | Day-to-day work with a clear scope, like a new feature. **Default on Opus 5.5** |
| `high` | Deeper reasoning: complex architecture, subtle bugs, multi-file refactors | Work where verification matters or edge cases are likely, like fixing a bug. **Default on Sonnet 5.5 (API)** |
| `xhigh` ("Extra") | Extra-high reasoning, only on models that offer it | Deeper reasoning at higher token spend; long-running agentic and coding work |
| `max` | Highest reasoning budget, only on models that offer it | Hardest problems; diminishing returns and prone to overthinking |

- **Defaults:** agy Gemini 4 Neon defaults to `medium`; Claude Opus 5.5 and Haiku 5.5 default to `medium`, other Claude models to `high`.
- **Official sources:** [agy /effort](https://antigravity.google/docs/cli/commands/effort/) · [Antigravity models](https://antigravity.google/docs/models) · [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) · [Claude Code model config](https://code.claude.com/docs/en/model-config)

### 5.2 Model picker (`/model`) & mid-session switch confirmation *(Next Improvements #5, #6)*
- Vertical model list (`↑`/`↓`) with height-aware windowing/scrolling (fixes `BUGS_OPEN` #15) and an inline horizontal effort row underneath (`←`/`→`, matching 5.1).
- Show a short use-case line per model taken from official docs only (blank if none published). Omit agy's search bar and context line.
- **Verified `agy v1.5.25` ACP note:** `session/new` returns 8 clean base models in `configOptions[id="model"]` (including 3 Orchestrator presets: `Orchestrator (Neon)`, `Orchestrator (Carbon)`, `Orchestrator (Argon)`) vs 20 expanded model×effort entries in `availableModels`. Before planning Batch 5, verify whether selecting an Orchestrator preset over ACP exposes Planner/Executor sub-model/effort config options; if agy exposes them, support Tab-cycled Planner model/effort + Executor model/effort fields (otherwise show the ACP-exposed Orchestrator presets cleanly without faking unsupported controls).
  - Source: [Antigravity models](https://antigravity.google/docs/models)
- **Mid-session switch confirmation:** switching model inside a session that already has history asks for confirmation first, warning that the next reply re-reads the conversation uncached and may consume significantly more quota. No confirmation in an empty session or in the Agents view.
  - Sources: [Claude Code prompt caching](https://code.claude.com/docs/en/prompt-caching) · [Gemini caching](https://ai.google.dev/gemini-api/docs/caching) · [Antigravity models](https://antigravity.google/docs/models)

### 5.3 `/context` pop-up window *(Next Improvements #9)*
- Opens an Esc-closable pop-up panel instead of appending a `[system]` message to the chat transcript.
- Claude Code-style occupancy grid with model name, tokens used / window size (`%`), free space, and category breakdown beside it **only if** agy officially exposes real category numbers (verify `agy -p "/context"` / ACP capabilities before Batch 5 planning; never invent categories).
- Note: Supergravity does not emit per-turn `[system]` context lines in the chat, so moving `/context` and `/usage` into pop-up panels keeps the transcript completely clean.

### 5.4 Tabbed settings window (`/config`, `/usage`, `/quota`) *(Look & Feel #6 + Quota panel feedback)*
- One Esc-closable modal window with `←`/`→` tab switching across four tabs:
  - **Status:** version, session name & ID, cwd, login/agy status, active model & effort, mode.
  - **Config:** Supergravity's own local settings (`config.json`) in a searchable list, including:
    - Quota polling toggle (`/quota on|off`).
    - Saved default effort.
    - **Session header placement (`stickyHeader`):** choose between **pinned** at the top above the chat (current behavior) or **scroll with chat** (rendered at the top of the scrollable transcript so the mascot/path/model header scrolls up behind the conversation text and gives the full terminal height to messages).
  - **Usage:** full Gemini + Claude/GPT `% used` quota view with refresh (`r`), replacing chat-spam `[system]` messages for `/usage` and `/quota`.
  - **Stats:** year activity heatmap, favorite model, total tokens, sessions, active days, streaks, input/output/cache tokens, and a "tokens per day" chart per model (All time / 7d / 30d), powered by Supergravity's own policy-safe `$XDG_STATE_HOME/supergravity/stats.json`.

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
