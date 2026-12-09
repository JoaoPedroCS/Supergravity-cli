# Batch 10 Plan — Defaults, footer and color polish

Decided with the user on 2026-12-08. One batch only: the items left out (T5 `/color` palette, T10 hide-hints setting, restore Agents view sessions on `←`) are in `FUTURE_IDEAS.md`.

Rules: one commit per task, TDD with a failing test first, and run `npm test` and `npm run typecheck` before each commit. Tests go in the existing file for their area (see `AGENTS.md`). When the batch is done, update `PROJECT_SCOPE.md` and `ROADMAP.md` and delete this file.

## Defaults

- [ ] **T0: Saved new-session defaults in `/config` (model, mode, effort).** Today there is no way to choose the model new sessions open with. `src/ui/app/use-new-session-defaults.ts` holds memory-only defaults, and nothing calls `setDefaults`, so every new session takes agy's own model from `session/new`. Add `defaultModel?: string` and `defaultMode` (default `auto`, see T6) to `LocalConfig` next to `defaultEffort`, with Config tab rows that list the models and modes agy advertised, each mode with agy's description (the user could not tell what the dim `default` mode means) (plus `agy default` for the model). Feed them into the existing new-session path (`src/ui/new-session.ts`), which already applies `session/set_model` and `session/set_config_option` and warns on failure. Replace or drop the memory-only hook. Test: set `defaultModel` to B, and `/new` sends `session/set_model` B.

## Polish and fixes

- [ ] **T1: Hide the empty effort comparison.** `src/store/local-stats.ts:614` builds `≈N× vs <default> · your last N turns`. Return nothing when there is no usable ratio (no turns, or a ratio of 0 or NaN), and render nothing in the effort picker.
- [ ] **T2: Remove the quota ring.** Drop `formatQuotaRing` (`src/ui/quota-format.ts`) and every `◔/◑/◕/●` glyph from the status line, the Agents view quota strip and the settings tabs.
- [ ] **T3: Usage color gradient with fixed colors.** Every usage or quota bar and percentage (status line, Agents view strip, `/usage` and its tabs) uses one shared scale, independent of the model theme: blue at 0% → green → yellow → red at 100%. Truecolor interpolates the colors. In 16-color terminals it uses 4 steps (blue, green, yellow, red). Headers on `/usage` use neutral colors and no longer take the model theme (this closes the "Fixed colors for `/usage`" idea).
- [ ] **T4: Agents view draft bar uses the new-session defaults.** `src/ui/app/SessionsOverlay.tsx:249` falls back to the current session's model (`modelId` prop, then `fallbackSession`) and mode (`fallbackSession.modeId`). The draft bar must show the same model, color and mode that `+ New session` really creates: the T0 defaults (or agy's own model when none is set), never the current session's. Confirmed by the user on 2026-12-08 (and a fresh launch or `/new` opens a Neon `Current chat` in `default` mode): with the current session on Hydrogen, the draft shows "New chat with Gemini 4 Hydrogen", but Enter creates a Neon session (agy's own default). Only the preview is wrong; after T0 both follow the saved default. Test: current session on model A, default model B, the draft shows B, and Enter creates a session on B (assert on the `session/new` and `session/set_model` frames).

- [ ] **T6: Default mode applied to new sessions.** Part of T0: startup, `/new` and Agents view `+ New session` apply `defaultMode` after `session/new`, only when it differs from agy's mode. No prompt text is added.
- [ ] **T7: Resume restores the original model, effort and mode.** Today a resumed session comes back with the new-session defaults. Save `modelId`, `thoughtLevel` and `modeId` per session in `sessions.json` (`SessionLocalMeta`, `src/store/local-session-meta.ts`) when they change. After `/resume` or `session/load`, re-apply them with `session/set_model` or `session/set_config_option`, but only the ones that differ from what agy reports. Skip a model that is no longer offered.
- [ ] **T8: Effort moves to the header.** The chat `<Header />` shows `Effort: <level>` next to the model (the Agents view header already does). With the header off (`stickyHeader: false`), the effort is drawn into the top border of the prompt box on the right: `╭────────────── xhigh ─╮`, in the effort color.
- [ ] **T9: One-line footer.** Merge `ModeBar` and `StatusLine` into one row:
  - Left: `<mode>` and, on wide terminals only, `(shift+tab to cycle)`, then `· ? for shortcuts`. While a turn runs, `Esc to interrupt` takes the place of `? for shortcuts`.
  - Right: usage, then `Ctx: …`.
  - Effort is no longer in the footer (see T8).
  - Narrow terminals drop items in this order: the cycle hint first, then usage, then `?`. Mode and ctx always stay. (A setting to hide hints is in `FUTURE_IDEAS.md`.)
  - Fix the row budget in `use-layout-budget.ts` (one footer row fewer).
  - Seen by the user on 2026-12-08: today's 2-row footer drops usage, then the cycle hint, then `shortcuts` (keeping `?`), which works down to about 60 columns. At about 30 columns it breaks: the mode label vanishes (`▸   ·   medium`) and the left text overlaps the right (`defCtx: 0 / 400K`). The one-line footer must never overlap or cut a word in half. At the narrowest width it shows only `<mode>` and `Ctx`, and truncates the mode label with `…` when even that doesn't fit. Test at 30, 60, 80 and 120 columns.
- [ ] **T11: Context color levels.** `Ctx:` uses a brighter base color than the other footer text. Its color steps up past 1/4 and past 1/2 of the auto-compact window, and turns near red from 90% of the auto-compact threshold.

- [ ] **T12: Ctrl+Shift+C does not copy.** Confirmed by the user on 2026-12-08 in Konsole and Zed (Wayland, `wl-copy` installed): after a Shift+mouse selection in the chat, or a Shift+Arrow selection in the prompt, Ctrl+Shift+C copies nothing. The selection vanishes and the prompt text disappears, which looks like a Ctrl+C clear. Investigate first with `--debug` and the raw stdin bytes:
  - Does the terminal send Ctrl+Shift+C as plain `\x03` (legacy encoding, no Shift bit)? Then `use-ctrl-c-exit.ts:47` treats it as Ctrl+C and `isCtrlShiftC` (`prompt-editing.ts:366`) never matches.
  - Does an enabled keyboard protocol (Kitty CSI-u / modifyOtherKeys) make the terminal forward the key to the app instead of doing its own copy?
  - Fix so that: a prompt selection is copied through `writeClipboardText` (`src/input/clipboard.ts`), and the terminal's own selection is not destroyed (leave the key to the terminal when the app has nothing selected, if the protocol allows it). Never clear the prompt on Ctrl+Shift+C. If plain `\x03` can't be told apart, document the limit and offer another copy key.

## Manual checks for the user (after the batch)
- Konsole and Zed: shift-select chat text, and select prompt text with Shift+Arrow, then Ctrl+Shift+C. Both must paste elsewhere, and the prompt must not be cleared.
- The gradient in truecolor and in a 16-color terminal.
- The footer at about 60, 80 and 120 columns, with the header on and off.
- Resume an old Neon session while the default is Hydrogen: it must come back as Neon, with its old effort and mode.
- `/config`: set the default model to Hydrogen. `/new` opens Hydrogen.
- Agents view: current session on Hydrogen, default on Neon. The draft bar shows Neon, and Enter creates Neon.
