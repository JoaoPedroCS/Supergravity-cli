# Supergravity — Consolidated Roadmap

Single source of truth for upcoming work, reconciling the previous `Next_Improvements.md`, `Look_And_Feel.md`, and `BUGS_OPEN.md` against what shipped in Batches 1–4. Current implemented behavior stays in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); completed history stays in [BUGS_FIXED.md](./BUGS_FIXED.md).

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

## Already Done (Shipped in Batches 3 and 4)

### Batch 3
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-3--rename-quota-used--mode-bar-b301660b385ff8):
- **Rename to Supergravity:** npm `supergravity-cli`, GitHub repo `JoaoPedroCS/Supergravity-cli`, binaries `sgy` + `supergravity-cli`, UI title `Supergravity`, state dir `$XDG_STATE_HOME/supergravity/` with one-time non-destructive migration from `anti-friction/`, `SUPERGRAVITY_DEBUG=1` (with `ANTI_FRICTION_DEBUG=1` fallback), README & docs.
- **Account quota core:** Policy-safe `agy usage --json` prober showing `% used` for both Gemini and Claude/GPT models in `/quota`, `/usage`, and `StatusLine`.
- **Permissions mode bar:** `<ModeBar />` directly below the prompt box with `Shift+Tab` cycling.

### Batch 4 — Speed, Clean Status Bar & Open Bugs
Recorded with commits in [BUGS_FIXED.md](./BUGS_FIXED.md#batch-4--speed-clean-status-bar--open-bugs-f0ad599bcdab63):
- **4.1 Faster startup and rendering:** parallel startup checks, quota probe in parallel with agy startup and hydrated from `quota-cache.json`, `ChatStream` memoization fix, no needless badge timers.
- **4.2 / 4.3 Clean status bar:** no `Turn:` field, active-pool circular quota ring with `% used`, context `%` against the 400K auto-compact window (also shown in `/context` and `/usage`).
- **Open bugs cleanup:** images (late clipboard, empty paste, post-recovery capability check, magic-byte MIME, fail-fast, resume, debug redaction, slash+image), Forward Delete, Ctrl+C behind overlays, hyperlink detection, `sessions.json` merge, failed-close recovery. Still open: input loss when `sendPrompt` throws (`BUGS_OPEN.md` #1) and `ConfigPicker` overflow (`BUGS_OPEN.md` #2, solved by Batch 5).

---

## Batch 5 — Pickers, `/context` Pop-up & Tabbed `/config` Window

All interactive overlay panels and model/effort configuration surfaces, built with height-aware layout (solving `BUGS_OPEN` #2).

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

- **Token-use indicator per level:** show how much each level changes token spend, from two labeled sources only:
  - **Official wording**, always shown when published. Claude API docs: `low` "Significant token savings with some capability reduction", `medium` "moderate token savings", `high` "Spends as many tokens as the task needs", `max` "no constraints on token spending". agy publishes no token wording per level.
  - **Measured multiplier from your own sessions**, e.g. `≈1.9× vs medium · your last 12 turns`. It is computed from Supergravity's own `stats.json` (see 5.4), so every turn record must store the effort level alongside the model and its ACP-reported tokens. Compare the same model only. Show it only once both levels have ≥ 5 recorded turns; otherwise show `not enough data yet`. Always label it as measured, never as official.
  - **Why it's measured locally:** research on 2026-12-06 found **no official numeric multiplier** in the Claude effort docs, the Claude Code model-config docs, the agy `/effort` docs, or the Antigravity models page. Claude Code's `/model` slider shows level names only. The `2–3×` / `5–8×` figures online come from third-party blogs and disagree with each other, so we never show them. If Anthropic or Google publish figures later, show them as the official value next to the measured one.
- **Defaults:** agy Gemini 4 Neon defaults to `medium`; Claude Opus 5.5 and Haiku 5.5 default to `medium`, other Claude models to `high`.
- **Official sources:** [agy /effort](https://antigravity.google/docs/cli/commands/effort/) · [Antigravity models](https://antigravity.google/docs/models) · [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) · [Claude Code model config](https://code.claude.com/docs/en/model-config)

### 5.2 Model picker (`/model`) & mid-session switch confirmation *(Next Improvements #5, #6)*
- Vertical model list (`↑`/`↓`) with height-aware windowing/scrolling (fixes `BUGS_OPEN` #2) and an inline horizontal effort row underneath (`←`/`→`, matching 5.1).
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
  - **Stats:** year activity heatmap, favorite model, total tokens, sessions, active days, streaks, input/output/cache tokens, and a "tokens per day" chart per model (All time / 7d / 30d), powered by Supergravity's own policy-safe `$XDG_STATE_HOME/supergravity/stats.json`. Each turn record stores model, effort and ACP-reported tokens, which also feeds the measured effort multiplier in 5.1.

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
