# Supergravity — Future Ideas

These ideas are not scheduled. When you pick one up, move it into [ROADMAP.md](./ROADMAP.md) and delete it here. Every idea must keep the invariants in `AGENTS.md`.

## 1. Full Gemini task-checklist compatibility
- **Goal:** every checklist agy sends renders correctly and live, in every state and flow.
- **Today:**
  - `src/store/task-steps.ts` parses `update_steps` (and ACP `plan`) into `TaskStep[]`.
  - The checklist renders in the dock and freezes into the transcript at the end of a turn.
  - The format was captured once, in `tests/fixtures/acp/tool-calls-1.5.25.json`: `args.steps` and `rawInput.steps` as `[{ title, status }]`.
- **Verify live first:**
  - The real "finished" status string. The code guesses `done`/`completed`; anything else shows as pending.
  - Cancelled, failed, skipped or blocked steps. All of them show as pending today.
  - Whether each update resends the whole list. The code assumes it does.
  - Extra fields: ids, descriptions, nesting.
  - Replay on `session/load`, `/reload` and `/resume`.
  - Several checklists per turn, checklists that span turns, checklists from subagents, and lists of 20+ steps on narrow terminals.
- **`/swarm`:**
  - Goal: show swarm agents as one checklist section, with a header row, one row per agent, live status and progress such as `swarm 2/5 done`. Keep finished agents visible.
  - No real `/swarm` run has been captured yet. Today subagents arrive as `invoke_subagent` calls and render in `SubagentStrip.tsx`, which drops finished agents.
  - Capture a real run before building.
- **Approach:**
  1. Record fixtures from a real multi-step run that completes, fails and cancels steps.
  2. Extend `mapStatus`, `TaskStep` and the renderer to match, with tests on the captured payloads.

## 2. Replace the mascot with a symbol per model
- **Goal:** each model gets its own visual identity, such as a red neon-sign "NEON" for Gemini 4 Neon, with art for the other models and the presets.
- **Sizes:**
  - Logo on the welcome screen: half-block pixel art from a PNG, made with `scripts/generate-mascot.ts`.
  - Glyph in the header, status line, pills and model picker: 1–2 cells in the model's theme color.
- **Feasibility (2026-12-07):** previews are in `Mascot-look/neon-*preview.{png,ansi}`; view them with `cat`.
  - A downscaled photo is readable only from 32×9 cells, and its glow is lost.
  - Blocky pixel-art capitals hold up much better: readable at 32×5, with the tube outline visible at 64×9.
  - 64×9 is a good welcome-logo size: under half the height of today's 34×24 genie.
  - For scale, Claude Code's Clawd is about 9×3 cells.
- **Recommendation:**
  - Hand-draw each logo at its target pixel size and paint the glow in.
  - Use only the glyph below about 40 columns, on short terminals, under `NO_COLOR` and in ansi16.
  - Use original art only.
- **Open questions:**
  - The glyph for each model.
  - Whether third-party models get a logo or only a glyph.
  - Whether the logo animates, for example flickering while thinking.
  - Whether to delete the mascot or keep it behind a flag.

## 3. A header for the Agents view
- **Goal:** replace the floating mascot in `SessionSwitcher.tsx` with a header bar.
- **Contents:** the title, workspace, agy version and plan tier, session counts, and the quota line (`formatQuotaSummaryLine`).
- **Approach:**
  - Reuse `<Header />`'s compact mode or a shared header shell.
  - Keep the layout budget and the narrow-terminal fallbacks in sync.
  - Pairs with idea 2.

## 4. Account commands without a session
- **Goal:** `/usage`, `/quota`, `/config`, `/help` and similar commands work from the Agents view and the "No active session" screen.
- **Today:** `handleSubmitPrompt` in `App.tsx` requires a session for every slash command except `/resume`, and `SettingsModal` takes a `session`.
- **Approach:**
  - Add a `needsSession` flag to the slash-dispatch table.
  - Let the Settings modal render with no session: global rows stay, and session rows show "no session".
  - Allow these commands from `use-agents-draft.ts`.
  - Commands advertised by agy still need a session.

## 5. A small-header setting
- **Goal:** an option that always uses the compact header, to free chat rows.
- **Today:** `<Header />` has a 4-row compact mode, but `use-layout-budget.ts` uses it only when space is short. The full header is 7 or more rows, or 13 or more with the mascot.
- **Approach:**
  - Add `headerSize: full | small` to `config.json` and a row in the Config tab.
  - With `small`, the layout budget forces the compact header.
  - A single-line variant could be a third value.
  - Update `PROJECT_SCOPE.md` when it ships.
