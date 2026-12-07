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

## 2. Replace the genie with model art in 3 sizes
- **Goal:** the mascot shows which model is running. Each Gemini model is shown as its periodic-table element, in the model's theme color from `src/ui/theme.ts`.

  | Model | Element | Color |
  |---|---|---|
  | Gemini 4 Hydrogen | 1 · H · Hydrogen | `#EEF3FF` |
  | Gemini 4 Carbon | 6 · C · Carbon | `#7A8491` |
  | Gemini 4 Neon | 10 · Ne · Neon | `#FF2E4D` |
  | Gemini 4 Argon | 18 · Ar · Argon | `#A970FF` |
- **The 3 sizes:**

  | Size | Where | What | Replaces |
  |---|---|---|---|
  | Small | The little header (idea 5, later) | A small element tile, e.g. only `Ne` on a colored square, about 4×2 cells | Nothing; the compact header has no mascot today |
  | Normal | The normal session header | The full element tile, about 7×3 cells | The small 18×13 genie |
  | Big | The middle of a new, empty session | A large logo, different per model | The full 34×24 genie |
- **Small and normal tiles:**
  - The normal tile is about the size of Clawd in Claude Code's header (9×3 cells), but a little narrower: a terminal cell is about twice as tall as it is wide, so a square needs fewer columns.
  - It shows the atomic number, the symbol and the name on a dark fill, like a periodic-table square.
  - Both tiles are drawn as text on a background color, not pixel art, so the letters stay sharp.
  - The tile sits on the left with the session info on the right, like Claude Code's header:
    ```
     10      Supergravity · Gemini 4 Neon · high
     Ne      default mode · ~/Projects/Anti-friction
     Neon    Ctx 12% · ◔ 34% used
    ```
  - Models that aren't elements (Claude, GPT, the Orchestrator presets) need an equivalent tile in the same style. One option is an abbreviation, like `Op` in Opus orange.
- **Big logo:** it makes the active model obvious before the first prompt.
  - **Neon (decided):** the pixel-art "NEON" word logo, because the name fits.
    - The previews are `Mascot-look/neon-pixel-preview.{png,ansi}` (pixel-art capitals) and `Mascot-look/neon-preview.{png,ansi}` (a downscaled photo). View them with `cat`.
    - The pixel version is readable at 32×5 cells, good at 48×7, shows the tube outline at 64×9 and full detail at 96×14.
    - The photo version is readable only from 32×9, and its glow is lost. Bold, straight letters survive downscaling; cursive does not.
    - 64×9 fits well: less than half the height of today's genie.
  - **Other models (not decided):** each gets something of its own. These are possibilities only:
    - Orchestrator: two images side by side, Planner and Executor, to show the split.
    - Claude: a Clawd-like mascot. Clawd and the Anthropic logo are Anthropic's art and trademarks, so we would use them only with permission. Otherwise it would be an original design.
    - Other Gemini models: a word logo or a large element tile.
  - **Approach:**
    - Hand-draw each logo at its target pixel size and paint the glow in, rather than downscaling a photo.
    - Generate it with `scripts/generate-mascot.ts` (truecolor plus an ansi256 fallback).
    - If it doesn't fit, fall back to the normal tile, or show nothing.
- **Keep it alive like the genie:**
  - While a turn runs, the art glows like an excited gas tube. The brightness pulses through the shared `AnimationClock`, and `high`/`xhigh` effort makes it stronger.
  - A click makes it flicker.
  - It changes as soon as the model is switched.
  - Under `NO_COLOR` or without a TTY, it is static.
- **Fallbacks:**
  - Without truecolor, use the nearest ansi256 or ansi16 color.
  - On very narrow or short terminals, show only the symbol (`Ne`) in the model color.
- **Open questions:**
  - The big logo for every model except Neon.
  - The tile for models that aren't elements.
  - Whether to keep the genie behind a config flag or delete it. The sprite generator stays either way, for the big logos.

## 3. A header for the Agents view
- **Goal:** replace the floating mascot in `SessionSwitcher.tsx` with a header bar.
- **Contents:** the title, workspace, agy version and plan tier, session counts, and the quota line (`formatQuotaSummaryLine`).
- **Approach:**
  - Reuse `<Header />`'s compact mode or a shared header shell.
  - Keep the layout budget and the narrow-terminal fallbacks in sync.
  - Pairs with idea 2: the Agents view can show the normal element tile.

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
  - The small header carries the small element tile from idea 2.
  - Update `PROJECT_SCOPE.md` when it ships.
