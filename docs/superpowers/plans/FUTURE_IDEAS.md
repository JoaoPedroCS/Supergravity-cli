# Supergravity — Future Ideas

Ideas to implement later. Not scheduled yet: when one is picked up, move it into `ROADMAP.md` (or a batch plan) and remove it here. Bugs go in `BUGS_OPEN.md`; scope and decisions live in `PROJECT_SCOPE.md`. Every idea must respect the invariants in `AGENTS.md` (no added capabilities, no prompt overhead, policy-safe quota).

## Ideas

### 1. Full compatibility with Gemini's task checklists
- **Goal:** whatever checklist agy/Gemini sends (tasks done, in progress and pending) renders correctly and live in Supergravity, in every state and every flow.
- **How agy sends it today (verified once, agy 1.5.25, `tests/fixtures/acp/tool-calls-1.5.25.json`):** not the standard ACP `plan` update but an ordinary tool call named `update_steps`, `kind: "other"`, `title: "Run update_steps"`, with the full list in both `args.steps` and `rawInput.steps` as `[{ title, status }]`. The `tool_call_update` repeats the same list with `status: "completed"`.
- **Already shipped (Batch 6.3):** `src/store/task-steps.ts` parses `update_steps` and the ACP `plan` update into `TaskStep[]`. `src/ui/TaskChecklist.tsx` renders them in the pinned activity dock while the turn runs, and freezes them into the transcript as a `steps` block when it ends. The Agents view shows `done/total` progress. `update_steps` pills are hidden from the chat.
- **Gaps to verify live first (one capture is not enough):**
  - The exact status string agy uses for finished steps. The code guesses `done` / `completed`; anything else (e.g. `complete`, `finished`) falls back to "pending" without warning.
  - Other statuses such as cancelled, failed, skipped or blocked. Today they all render as pending.
  - Whether later `update_steps` calls resend the whole list or only the changed steps. The code assumes the whole list and replaces it on every call.
  - Whether steps carry extra fields (ids, descriptions, sub-steps or nesting) that should be shown.
  - How checklists replay on `session/load` / `/reload` / `/resume`, and whether old turns freeze correctly.
  - Several checklists in one turn, a checklist that spans turns, and checklists sent by subagents.
  - Long checklists (20+ steps) and step titles that wrap on narrow terminals. Related open bug: at `maxRows` 2-3 steps are hidden without a marker (`BUGS_OPEN.md`).
- **`/swarm` view in the checklist:**
  - **Goal:** when agy runs `/swarm` (its advertised built-in that spawns several agents in parallel), the dock shows the swarm as part of the checklist: one row per swarm agent with its role/task and live status (pending, working, done, failed), and progress such as `swarm 2/5 done`. The frozen copy shows the same in the transcript when the turn ends.
  - **Known so far:** subagents arrive as `invoke_subagent` tool calls (`args.Role`, `args.TypeName`) and render as `◇ <role> · working` lines in `src/ui/SubagentStrip.tsx`, separate from the checklist. A tool named `swarm` is already in the subagent name list in `src/store/tool-call-model.ts`, but no real `/swarm` run has been captured (`tests/fixtures/acp/subagent-tool-calls.json`: "run_workflow and swarm were not observed").
  - **Verify live first:** run `/swarm <task>` on a real `agy acp` and record what it sends: whether it is one `swarm` tool call, many `invoke_subagent` calls, `update_steps` checklists per agent, or something else. Also record how per-agent progress, results and failures show up, and whether swarm agents send their own checklists.
  - **Then:** group the swarm's agents under one checklist section (a header row plus an indented agent row each), reuse the dock's windowing and overflow marker, and keep finished agents visible (marked done) instead of dropping them as the subagent strip does today.
- **Approach:** record new probe fixtures from a real `agy acp` run with a multi-step task that completes, fails and cancels steps. Then extend `mapStatus`/`TaskStep` and the renderer to cover what is actually sent, with tests on the captured payloads. Re-check on each agy update (watch list in `ROADMAP.md`).
- **Invariants:** display only. Nothing is sent back to agy and no prompt text is added.

### 2. Retire the mascot for now; one symbol per model
- **Goal:** replace the genie mascot with a visual identity per model, e.g. a red neon-sign "neon" logo for Gemini 4 Neon (reference image from the user), with matching art for Hydrogen, Argon, Carbon, the Orchestrator presets and third-party models.
- **Two sizes, because space varies:**
  - **Logo (Welcome screen, where the full mascot is today):** half-block pixel art, generated from a PNG with the existing `scripts/generate-mascot.ts` pipeline (truecolor plus ansi256 fallback).
  - **Glyph (header, status line, session pills, model picker):** one or two cells, a Unicode symbol in the model's theme color from `src/ui/theme.ts` (Neon is already `#FF2E4D`).
- **Feasibility test (2026-12-07):** the reference image was downscaled to terminal half-blocks (`Mascot-look/neon-preview.png`, `Mascot-look/neon-preview.ansi`; view with `cat`):
  - 16×5 and 24×7 cells: unreadable or barely readable. Too small for a word.
  - 32×9: readable. 48×14 and 64×18: clearly "neon".
  - The soft glow mostly disappears, because it averages to dark red at that resolution. It would need to be painted in by hand as a dim halo row around the tube.
  - For comparison, the full mascot is 34×24 cells and the small one 18×13, so a 32×9 or 48×14 word logo takes fewer rows than today's mascot.
- **Second test, a pixel-art "NEON" from the user** (blocky capitals with an outlined tube, native about 196×55 px; `Mascot-look/neon-pixel-preview.png` / `.ansi`): much better than the photo.
  - 32×5 cells: blocky but readable.
  - 48×7: good.
  - 64×9: the tube outline shows.
  - 96×14: full detail.
  - Bold, straight letterforms survive downscaling where cursive does not. 64×9 is a strong candidate for the Welcome logo, at well under half the height of the current 34×24 mascot.
- **Size reference:** Claude Code's Clawd is about 9×3 cells, single color, using quadrant blocks (`▐▛███▜▌`). This is the scale for a compact header logo.
- **Recommendation:** draw each logo by hand at its target pixel size (e.g. 64×18 px → 32×9 cells) rather than downscaling a photo. Hand-drawn pixel art stays crisp and can fake the glow. Keep a glyph-only fallback below about 40 columns, on short terminals, with `NO_COLOR` and with the ansi16 color modes.
- **Open questions:** the glyph for each model; whether third-party models (Claude, GPT) get a logo or only a glyph; whether the logo animates (a neon flicker while thinking would replace the mascot's states); and whether to delete the mascot or keep it behind a config flag.
- **Assets:** use original artwork. Don't ship a downscaled stock photo or a third-party logo.


### 3. Agents view: a header instead of the floating mascot
- **Goal:** the Agents view (`src/ui/SessionSwitcher.tsx`, opened with `←` / the Sessions overlay) shows a proper header bar like the session `<Header />`, instead of the mascot that `selectAgentsMascotVariant` places there today.
- **What the header could carry:** the brand title, workspace path, agy version / plan tier, open-session count with a running/needs-input breakdown, and the quota summary that already lives in the Agents view (`formatQuotaSummaryLine`).
- **Notes:** reuse `<Header />`'s compact mode or factor out a shared header shell rather than duplicating it. Fits with idea 2 (retiring the mascot): the Agents view would then need no mascot at all. Keep the height budget in `use-layout-budget.ts` / the Agents view's own layout in sync, and keep the narrow and short terminal fallbacks.

### 4. Account commands without an open session
- **Goal:** `/usage`, `/quota`, `/config`, `/help` and other commands that do not need a session work from the Agents view and the "No active session" screen, instead of failing with "No active session".
- **Today:** `handleSubmitPrompt` in `src/ui/App.tsx` checks for an active session before dispatching any slash command except `/resume`, and `SettingsModal` takes a `session` for its Usage and Status tabs.
- **Approach:** give each entry in the slash-dispatch table a `needsSession` flag and dispatch session-free commands without one. Let the Settings modal render without a session: account quota, plan tier, agy version and config are global, while session tokens, context window and session-specific Status rows show "no session". Also allow these commands from the Agents view's prompt (`use-agents-draft.ts`).
- **Invariants:** nothing new is sent to agy; quota stays on `agy usage --json`. Commands agy advertises still need a session, since they are per-session ACP commands.

### 5. Small header option in the config
- **Goal:** a setting that keeps the session header small all the time, showing only the essentials, for users who want more chat rows on any terminal size.
- **Today:** `<Header />` (`src/ui/Header.tsx`) already has a 4-row `compact` mode (title + status, then model · mode · thinking, no mascot), but `use-layout-budget.ts` only picks it when the full header would leave fewer than `MIN_CHAT_ROWS` chat rows. The full header is 7+ rows (13+ with the small mascot) and adds the CWD, `+N dirs` and the key hints line.
- **Approach:** add a `headerSize` field to `config.json` (`src/store/local-config.ts`), e.g. `full` (default, current auto behavior) / `small`, shown as a "Session header size" row in the Config tab next to `stickyHeader`. With `small`, `use-layout-budget.ts` forces the compact header and frees the rows for the chat. Decide what counts as essential: probably title, status, model and effort, with mode and CWD only if they fit on the line. Consider an even smaller single-line variant (no border) as a third value.
- **Notes:** works with both `stickyHeader` placements (pinned and scroll with chat). Ties in with idea 2: a small header could carry the model glyph instead of the mascot. Update `PROJECT_SCOPE.md` (Config tab and header rules) when it ships.
- **Invariants:** local display setting only; nothing is sent to agy.
