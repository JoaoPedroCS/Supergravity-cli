# Batch 10 Implementation Plan — Defaults, footer and color polish

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Saved new-session defaults (model, effort, mode) that every creation path and the Agents view preview obey, per-session settings restored on resume, a one-line footer, effort moved to the header, fixed usage/context colors, and a Ctrl+Shift+C that never clears the prompt.

**Architecture:** `config.json` becomes the only source of new-session defaults (`newSessionDefaultsFromConfig`), applied by one function (`applySessionSettings` in `src/ui/new-session.ts`) that also restores saved per-session settings from `sessions.json` after `/resume`. `ModeBar` + `StatusLine` merge into `src/ui/Footer.tsx`, whose width logic is a pure `planFooter()`. Colors for usage and context come from one new module, `src/ui/usage-color.ts`, independent of the model theme.

**Tech Stack:** React 19, Ink 8, TypeScript 7 (ESM), vitest, the JSON-RPC fake agy (`tests/helpers/fake-agy.ts`).

**Spec:** this file. It replaces the 2026-12-08 task list (same IDs T0–T12; T5 and T10 stay in `FUTURE_IDEAS.md`). Decisions confirmed by the user on 2026-12-08 are kept inline.

## Global Constraints

- One commit per task on `master`, no `Co-Authored-By` or other AI attribution. Never create branches or worktrees.
- TDD: failing test first. Before each commit: `npm test` and `npm run typecheck` (0 errors).
- Tests go in the existing file for their area (no new test files). Tests that use `FakeAgyServer` assert `server.invariantErrors` is empty. Never `vi.mock("ink")`. Don't test colors, ANSI details or exact copy: test levels, steps, which segments show, and JSON-RPC frames.
- No prompt overhead: defaults and restores use only `session/set_model` and `session/set_config_option`.
- Every `src` file stays under 1000 lines. `src/acp/client.ts` is at 993 lines: this plan adds nothing to it.
- Layering: `ui → store/acp → domain/util`.
- When the batch is done: update `PROJECT_SCOPE.md` and `ROADMAP.md`, delete this file (Task 11).

## Review Focus

1. **Saved default model no longer offered by agy** (account change, model retired): new sessions open on agy's model with one warning banner, no crash, no retry loop. Test in Task 4.
2. **Saved default mode not advertised** (`auto` is the default, and the fake agy only offers `default`/`plan`): nothing is sent, no warning. Test in Task 4.
3. **Agy replays `config_option_update` during `session/load`**: the replayed values must not overwrite the saved settings before the restore reads them. Test in Task 6.
4. **Footer at 30 columns with a long mode label and a notice** (`Press Ctrl+C again to exit`): never overlaps, never wraps to a second row. Test in Task 9.
5. **Ctrl+C with a prompt selection on a legacy terminal** (Ctrl+Shift+C arrives as `\x03`): copies, keeps the prompt, does not arm exit. A second plain Ctrl+C with no selection still clears. Test in Task 11.

---

### Task 1: Hide the empty effort comparison (T1)

**Files:**
- Modify: `src/store/local-stats.ts:599-615` (the effort-multiplier function ending in `formatted: ...`)
- Test: `tests/store/local-stats.test.ts`

- [ ] **Step 1: Write the failing test** `"returns null when the selected level averages 0 tokens"`: 5+ turns at `high` with 0 tokens each and 5+ at `medium` with non-zero tokens on the same base model → the function returns `null`.
- [ ] **Step 2: Run** `npx vitest run tests/store/local-stats.test.ts` → FAIL (returns `≈0× …`).
- [ ] **Step 3: Implement:** return `null` unless `Number.isFinite(ratio) && ratio > 0`. `EffortPicker.tsx:690` already renders nothing for `null`; no UI change.
- [ ] **Step 4: Run** the test file → PASS. Then `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `fix(stats): hide the effort comparison when there is no usable ratio`

### Task 2: Remove the quota ring (T2)

**Files:**
- Modify: `src/ui/quota-format.ts` (delete `formatQuotaRing`; drop the ring prefix in `formatStatusLineQuota`, `formatQuotaSummaryLine`, `formatAgentsGeminiQuotaLine`), `src/ui/settings/UsageTab.tsx:43` (`formatBucketSummary`)
- Test: `tests/ui/chrome-and-layout.test.tsx` or wherever `formatStatusLineQuota` / `formatAgentsGeminiQuotaLine` are already asserted (`grep -rn formatQuotaRing tests`)

- [ ] **Step 1: Update the existing quota-format tests** so the expected text has no ring: `formatStatusLineQuota(...)` → `"Gem 42%"`, `formatAgentsGeminiQuotaLine(...)` → `"Gemini · Session 10% · Weekly 30%"`, and a `/usage` render frame matches `not.toMatch(/[○◔◑◕●]/)`.
- [ ] **Step 2: Run** them → FAIL.
- [ ] **Step 3: Implement** the removal. No `◔/◑/◕/●/○` glyph remains in `src/` (`grep -rn "[◔◑◕]" src` is empty).
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ui): remove the quota ring glyphs`

### Task 3: Fixed usage color gradient (T3)

**Files:**
- Create: `src/ui/usage-color.ts`
- Modify: `src/ui/quota-format.ts` (return the percent instead of a color), `src/ui/StatusLine.tsx` (quota segment), `src/ui/SessionSwitcher.tsx` (Agents quota strip), `src/ui/settings/UsageTab.tsx` (bars and `% used`), `src/ui/SettingsModal.tsx` + `src/ui/settings/*.tsx` (headers neutral)
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Produces: `usageColor(percent: number, colorMode: ColorMode): string | undefined` in `src/ui/usage-color.ts`. Stops: 0% `#3b82f6` (blue) → 33% `#22c55e` (green) → 66% `#eab308` (yellow) → 100% `#ef4444` (red). `truecolor` interpolates RGB linearly between the two surrounding stops and returns `#rrggbb`. `ansi16` returns 4 steps: `<25` `"blue"`, `<50` `"green"`, `<75` `"yellow"`, else `"red"`. `none` returns `undefined`. Input is clamped to 0–100; NaN counts as 0.
- Produces: `formatStatusLineQuota`, `formatQuotaSummaryLine`, `formatAgentsGeminiQuotaLine` return `{ text: string; percent: number; dim: boolean }` (`percent` = the max shown); the `color` field is removed. Renderers call `usageColor(result.percent, useTheme().colorMode)`. The `Quota off · /quota on` line has `percent: 0` and stays dim.

- [ ] **Step 1: Write the failing tests** in `describe("usageColor")`: `usageColor(0,"truecolor") === "#3b82f6"`, `usageColor(100,"truecolor") === "#ef4444"`, `usageColor(50,"truecolor")` is neither stop and differs from `usageColor(51,"truecolor")`; ansi16 at 0/30/60/100 gives 4 distinct values; `usageColor(50,"none")` is `undefined`; `usageColor(NaN,"ansi16") === usageColor(0,"ansi16")`. Update the quota-format tests to expect `percent` instead of `color`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `usage-color.ts` and switch every quota bar and percentage (status line, Agents strip, `/usage` bars and `% used`) to it. `severityColor` stays only for `ContextPanel`. In `SettingsModal.tsx` and `settings/*.tsx`, headings, tab labels and range labels drop `accent` and use `bold` with the default color; the modal border uses `"gray"`. Selection highlight in the Config list keeps `accent` (not a header).
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ui): fixed blue-to-red usage gradient and neutral /usage headers`

### Task 4: Saved new-session defaults in `/config`, applied everywhere (T0 + T6)

**Files:**
- Modify: `src/store/local-config.ts`, `src/ui/app/use-local-config.ts`, `src/ui/settings/ConfigTab.tsx`, `src/ui/settings/use-config-tab.ts`, `src/ui/SettingsModal.tsx` (pass the catalog), `src/ui/new-session.ts`, `src/cli.ts:309-322`, `src/ui/App.tsx`, `src/ui/app/OverlayHost.tsx`, `src/ui/app/SessionsOverlay.tsx`, `src/ui/app/slash-dispatch.ts`
- Delete: `src/ui/app/use-new-session-defaults.ts` (and the `onChangeNewSessionDefaults` prop chain in `OverlayHost`/`SessionsOverlay`)
- Test: `tests/store/persistence.test.ts` (`describe("local-config")`), `tests/ui/pickers-and-modals.test.tsx` (`describe("<SettingsModal />")`), `tests/e2e/tui-acp.test.tsx`

**Interfaces:**
- Produces in `local-config.ts`: `LocalConfig.defaultModel?: string` (any non-empty string), `LocalConfig.defaultMode: string` (non-empty string, default `"auto"`); store methods `setDefaultModel(modelId: string | undefined): LocalConfig`, `setDefaultMode(modeId: string): LocalConfig`.
- Produces in `use-local-config.ts`: `changeDefaultModel(modelId: string | undefined): void`, `changeDefaultMode(modeId: string): void`.
- Produces in `new-session.ts`:
  - `newSessionDefaultsFromConfig(config: Pick<LocalConfig, "defaultModel" | "defaultEffort" | "defaultMode">): NewSessionDefaults` → `{ modelId: defaultModel, effort: defaultEffort, modeId: defaultMode }` (undefined keys omitted).
  - `applySessionSettings(client, store, sessionId: string, target: NewSessionDefaults, opts: { missingModel: "warn" | "skip" }): Promise<string[]>`: the body of today's `createSessionWithDefaults` after `createSession`, extracted. Model first (only if it differs and is in `availableModels`), then effort (only if listed for the target model and not Orchestrator), then mode (only if it differs **and** is in `availableModes`; an unlisted mode is skipped silently). Returns warnings. `createSessionWithDefaults` calls it with `missingModel: "warn"`.
- Config tab rows (`ConfigSettingRow.id` gains `"model"` and `"mode"`), placed first, before `"effort"`. `buildConfigRows(localConfig, launchAutoCompact, catalog: { models: readonly AvailableModel[]; modes: readonly AvailableMode[] })`, catalog from the modal's active session:
  - `Default model`: value = the model's `name` or `agy default`; Enter/Space cycles `[undefined, ...models.map(m => m.modelId)]`; note `Model for new sessions`.
  - `Default mode`: value = the mode's `name` (or its id); Enter/Space cycles `modes`; note = agy's `description` of the current value, falling back to `Permission mode for new sessions`.
  - `Default effort` note becomes `Reasoning effort for new sessions`.
  - With an empty catalog the rows still show their value; Enter does nothing.
- Callbacks: `ConfigTabCallbacks` gains `onChangeDefaultModel(modelId: string | undefined)` and `onChangeDefaultMode(modeId: string)`.

- [ ] **Step 1: Write the failing tests:**
  - persistence: `"saves defaultModel and defaultMode, defaulting the mode to auto"`: a fresh store → `get().defaultMode === "auto"`, `defaultModel` undefined; `setDefaultModel("claude-opus-5-5")` then reload from the file → `defaultModel === "claude-opus-5-5"`; `setDefaultModel(undefined)` removes the key; `setDefaultMode("")` keeps the previous value.
  - SettingsModal: Config tab over a session with the fake models → the frame shows `Default model` with `agy default`; Enter on it → `onChangeDefaultModel` called with the first model id. The `Default mode` row shows the mode's description when the session's mode has one.
  - e2e `"/new applies the saved default model"`: `mountRealApp` with a `createLocalConfigStore(tmp)` whose `setDefaultModel("claude-opus-5-5")` ran; type `/new` + Enter → `server.requests` has a `session/set_model` with `modelId: "claude-opus-5-5"` and the new session's id.
  - e2e `"a default model agy no longer offers warns once"` (Review Focus 1): default `"gone-model"` → no `session/set_model`, the frame shows `isn't available`.
  - e2e `"an unadvertised default mode sends nothing"` (Review Focus 2): default mode `auto` (fake agy offers `default`/`plan`) → `/new` sends no `session/set_config_option` with `configId: "mode"`.
- [ ] **Step 2: Run** `npx vitest run tests/store/persistence.test.ts tests/ui/pickers-and-modals.test.tsx tests/e2e/tui-acp.test.tsx` → FAIL.
- [ ] **Step 3: Implement** the config fields and rows, `newSessionDefaultsFromConfig`, `applySessionSettings`. Wire `App.tsx`: `const newSessionDefaults = useMemo(() => newSessionDefaultsFromConfig(localConfig), [localConfig.defaultModel, localConfig.defaultEffort, localConfig.defaultMode])`, passed where `newSessionDefaults.defaults` was. `cli.ts`: replace the inline `savedDefault` block with `await createSessionWithDefaults(client, store, workspaceRoot, newSessionDefaultsFromConfig(localConfigStore.get()))` (warnings dropped, as today). In `SessionsOverlay`, the `+ New session` ModelPicker `onSelect` creates with `{ ...newSessionDefaults, modelId: selectedModelId, effort: selectedEffort }` so the default mode still applies.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(config): saved default model and mode for new sessions`

### Task 5: Agents view draft previews the real new-session defaults (T4)

Confirmed by the user on 2026-12-08: with the current session on Hydrogen, the draft says "New chat with Gemini 4 Hydrogen" but Enter creates Neon (agy's own default). Only the preview is wrong.

**Files:**
- Modify: `src/store/session-store.ts` (baseline), `src/ui/new-session.ts`, `src/ui/app/SessionsOverlay.tsx:248-262,376-377`, `src/ui/App.tsx:741-747` (Agents preview theme)
- Test: `tests/ui/session-switcher.test.tsx` or `tests/e2e/tui-acp.test.tsx` (real App over fake agy)

**Interfaces:**
- Produces in `local-session-meta.ts`: `export interface SessionSettings { modelId?: string; thoughtLevel?: string; modeId?: string }` (Task 6 reuses it).
- Produces in `SessionStore`: `getAgyNewSessionBaseline(): SessionSettings | null`. `upsertSession` records it when the session is new to the store **and** has a non-empty `modelId` (only `session/new` upserts with metadata; load and fork upsert an empty state first). Comment that rule in the code.
- Produces in `new-session.ts`: `resolveNewSessionPreview(defaults: NewSessionDefaults, baseline: SessionSettings | null, catalog: SessionState | null): { modelId: string; effort?: string; modeId: string }`: model = `defaults.modelId` if in `catalog.availableModels`, else `baseline.modelId`, else `catalog.modelId`, else `""`; effort = `defaults.effort ?? baseline.thoughtLevel`; mode = `defaults.modeId` if in `catalog.availableModes`, else `baseline.modeId ?? "default"`. Never the current session's model or mode unless it is the catalog fallback with no baseline.

- [ ] **Step 1: Write the failing e2e tests:**
  - `"the Agents draft previews agy's model when no default is set"`: initial session created on Neon (the baseline), then `set_model` to `claude-opus-5-5`; no `defaultModel`. Open the Agents view → the draft line says `New chat with Gemini 4 Neon`. Type `hi` + Enter → a `session/new` and no `session/set_model` for the new session.
  - `"the Agents draft previews and creates the saved default"`: same, with `defaultModel` `claude-opus-5-5` and the current session moved back to Neon → the draft says `Claude Opus 5.5`; Enter sends `session/set_model` `claude-opus-5-5` for the new session.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the baseline, `resolveNewSessionPreview`, and use it for `defaultModelId/defaultEffort/defaultModeId` in `SessionsOverlay`, for the `modelId/effort` props passed to `SessionSwitcher`, and for `previewModelId/previewEffort` in `App.tsx` when nothing is hovered.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `fix(agents): draft bar previews the saved new-session defaults`

### Task 6: Resume restores the session's model, effort and mode (T7)

**Files:**
- Modify: `src/store/local-session-meta.ts` (fields + `setSessionSettings`), `src/store/session-store.ts` (persist on change), `src/ui/new-session.ts` (`restoreSessionSettings`), `src/ui/app/SessionsOverlay.tsx:283-296` (`handleResumeSession`)
- Test: `tests/store/persistence.test.ts` (`describe("local-session-meta")`), `tests/store/session-store.test.ts`, `tests/e2e/tui-acp.test.tsx`

**Interfaces:**
- Consumes: `SessionSettings` (Task 5), `applySessionSettings` (Task 4).
- Produces: `SessionLocalMeta` gains `modelId?`, `thoughtLevel?`, `modeId?` (non-empty strings, parsed in `loadSessionMeta`); `LocalSessionMetaStore.setSessionSettings(sessionId: string, settings: SessionSettings): SessionLocalMetaMap` (merges, omits empty values).
- Produces: `SessionStore` persists `{ modelId, thoughtLevel, modeId }` through `setSessionSettings` when, for an existing session, `applyConfig` or a `current_mode_update` / `config_option_update` handler changes any of the three, and when `upsertSession` records a brand-new session with a non-empty `modelId`. `finishLoad` never persists.
- Produces: `restoreSessionSettings(client, store, sessionId: string, saved: SessionSettings | undefined): Promise<string[]>` → `applySessionSettings(..., { modelId: saved.modelId, effort: saved.thoughtLevel, modeId: saved.modeId }, { missingModel: "skip" })`; no-op without `saved`.
- `handleResumeSession` reads `const saved = store.getSessionLocalMeta(sessionId)` **before** `client.loadSession`, then awaits `restoreSessionSettings` before `setActiveSession`; the first warning goes to `onError`.

- [ ] **Step 1: Write the failing tests:**
  - persistence: `setSessionSettings("s1", { modelId: "m", thoughtLevel: "low", modeId: "plan" })` round-trips through `loadSessionMeta`; non-string values in the file are dropped.
  - session-store: `applyConfig(id, { modelId: "claude-opus-5-5" })` writes to the meta store; `finishLoad` with different metadata does not.
  - e2e `"resume restores the saved model, effort and mode"`: meta `{ old: { modelId: "claude-opus-5-5", thoughtLevel: "low", modeId: "plan" } }`, fake `session/load` reports Neon/medium/default and emits a `config_option_update` with Neon during the load (Review Focus 3); call the resume path → frames `session/set_model` `claude-opus-5-5`, `session/set_config_option` `thought_level`=`low`, `mode`=`plan`, in that order.
  - e2e `"resume skips a model agy no longer offers"`: saved model `gone-model` → no `session/set_model`, no banner.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(sessions): resume restores the session's own model, effort and mode`

### Task 7: Effort moves to the header (T8)

**Files:**
- Modify: `src/ui/Header.tsx:164-169,204-207`, `src/ui/PromptInput.tsx:844-850`, `src/ui/App.tsx` (pass the label)
- Test: `tests/ui/chrome-and-layout.test.tsx`, `tests/ui/prompt-input.test.tsx`

**Interfaces:**
- Header model row (full and compact): `Model: <name> · Effort: <level>` when `session.thoughtLevel` is non-empty (same copy as the Agents view header).
- Produces: `PromptInputProps.borderLabel?: { text: string; color?: string }`. When set, the box uses `borderTop={false}` and renders its own top row `╭` + `─`×n + ` <text> ` + `─╮` with total width = the box width; the label takes `color`, the rest the border color. When `columns < text.length + 6` the label is dropped and the plain top border is drawn. Row count is unchanged.
- `App.tsx` passes `borderLabel={{ text: thoughtLevel, color: theme accent }}` only when `!localConfig.stickyHeader` and `thoughtLevel` is non-empty.

- [ ] **Step 1: Write the failing tests:** header frame contains `Effort: high` next to the model; `<PromptInput borderLabel={{ text: "xhigh" }} />` at 40 columns → the first line of the box ends with ` xhigh ─╮` and has the same width as the bottom border; at 8 columns no `xhigh` appears.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ui): show effort in the header, or on the prompt border when the header scrolls`

### Task 8: One-line footer (T9)

Seen by the user on 2026-12-08: the 2-row footer breaks at about 30 columns (`▸   ·   medium`, `defCtx: 0 / 400K`).

**Files:**
- Create: `src/ui/Footer.tsx` (component + `planFooter` + `formatModeDisplay` and `formatStatusLineContext` moved here)
- Delete: `src/ui/ModeBar.tsx`, `src/ui/StatusLine.tsx`
- Modify: `src/ui/App.tsx:904-921`, `src/ui/SessionSwitcher.tsx:10` (import), `src/ui/app/use-layout-budget.ts:6-9` (`BOTTOM_CHROME_ROWS = 4`, remove `BOTTOM_CHROME_ROWS_OVERLAY` and its use), tests importing the deleted files
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Produces: `planFooter(input: { columns: number; modeText: string; canCycle: boolean; hintText: string; remoteText: string | null; usageText: string | null; ctxText: string }): { modeText: string; showCycle: boolean; showHint: boolean; showRemote: boolean; showUsage: boolean }`.
  - Left = `modeText` + (`showCycle` ? ` (shift+tab to cycle)`) + (`showHint` ? ` · ${hintText}`). Right = shown of [`remoteText`, `usageText`, `ctxText`] joined by ` · `. Fits when `len(left) + 2 + len(right) <= columns - 2` (width via `string-width`).
  - Drop order until it fits: cycle hint, remote, usage, hint. Mode and ctx always stay; if they still don't fit, `modeText` is cut to `columns - 4 - len(ctxText)` cells ending in `…` (minimum `…` alone).
- `hintText` = the notice (`exitNotice ?? statusNotice`) if any, else `Esc to interrupt` while a turn runs, else `? for shortcuts`.
- `<Footer />` renders exactly one row, always (also while an overlay is open), with `justifyContent="space-between"`, and never wraps. Ctx keeps its current color rule (Task 9 changes it).

- [ ] **Step 1: Write the failing tests** with `modeText "▸▸ accept-edits"`, `hintText "? for shortcuts"`, `usageText "Gem 42%"`, `ctxText "Ctx: 12k / 400K"`, `canCycle: true`, no remote:
  - 120 cols → all shown; 80 → `showCycle: false`, rest true; 60 → `showCycle: false, showUsage: false, showHint: true`; 30 → only mode + ctx, `modeText === "▸▸ accept-…"`.
  - Review Focus 4: real `<App />` (`renderTty`) at 30×20 after one Ctrl+C on an empty prompt → the last frame line contains `Ctx:`, starts with the mode prefix, is ≤ 30 cells, and the frame has no second footer row (the line above it is the prompt border `╰`).
  - Update the `useLayoutBudget` grid test expectations for one footer row fewer.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `Footer.tsx`, wire it in `App.tsx`, delete the old components, fix imports.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ui): merge mode bar and status line into a one-line footer`

### Task 9: Context color levels (T11)

**Files:**
- Modify: `src/ui/usage-color.ts`, `src/ui/Footer.tsx` (`formatStatusLineContext` returns the level)
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Produces: `contextLevel(percent: number): 0 | 1 | 2 | 3` (percent of the auto-compact window): `≤25` → 0, `≤50` → 1, `<90` → 2, `≥90` → 3.
- Produces: `contextLevelColor(level: 0|1|2|3, colorMode: ColorMode): string | undefined`: 0 → `undefined` rendered **not dim** (brighter than the dim footer text), 1 → `#fde047` / `"yellow"`, 2 → `#fb923c` / `"yellowBright"`, 3 → `#f87171` / `"red"`; `none` → `undefined`.
- `formatStatusLineContext` returns `{ text: string; level: 0|1|2|3 }` (no `color`).

- [ ] **Step 1: Write the failing tests:** `contextLevel` at 0, 25, 26, 50, 51, 89, 90, 100 → 0,0,1,1,2,2,3,3; `formatStatusLineContext({ used: 380_000, size: 1_048_576 }, null).level === 3`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**; the footer renders Ctx with `contextLevelColor` and `dimColor={false}`.
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ui): context usage color steps toward auto-compact`

### Task 10: Ctrl+Shift+C copies and never clears the prompt (T12)

Confirmed by the user on 2026-12-08 in Konsole and Zed (Wayland, `wl-copy`): after a Shift+mouse selection in the chat or a Shift+Arrow selection in the prompt, Ctrl+Shift+C copies nothing and the prompt is cleared.

Root cause found while planning: Ink 8's kitty keyboard protocol is opt-in and `INK_RENDER_OPTIONS` (`src/cli.ts:72`) doesn't enable it, so terminals that forward Ctrl+Shift+C send legacy `\x03`. Ink parses that as `ctrl + "c"` without shift, so `use-ctrl-c-exit.ts:47` clears the prompt and `isCtrlShiftC` never matches. The fix works on both paths and needs no live probe.

**Files:**
- Modify: `src/cli.ts:72-76`, `src/ui/PromptInput.tsx` (handle method), `src/ui/app/use-ctrl-c-exit.ts:46-58`
- Test: `tests/ui/terminal-and-exit.test.tsx` (`describe("useCtrlCExit draft guard")`), `tests/ui/prompt-input.test.tsx`

**Interfaces:**
- Produces: `PromptInputHandle.copySelection(): boolean`: copies the selected text through the existing `copySelectedTextRef` path (`onCopySelection` or `writeClipboardText`) and returns `true`; returns `false` with no selection.
- `useCtrlCExit`: on Ctrl+C (`\x03`), when no overlay/ask is open, `promptRef.current?.copySelection()` returning `true` → disarm and return (no clear, no exit notice). Only then does today's clear/arm logic run.
- `INK_RENDER_OPTIONS.kittyKeyboard = { mode: "auto", flags: ["disambiguateEscapeCodes"] }`: terminals that support it send Ctrl+Shift+C as `\x1b[99;6u`, which `isCtrlShiftC` already handles. With no selection that is a no-op (never clears). Ink pops the protocol on unmount, which `restoreTerminal` already calls on every exit path.
- Limit to document: with legacy encoding, Ctrl+Shift+C and Ctrl+C are the same byte, so with **no** app selection it still clears the draft. The terminal's own Shift+mouse selection is copied only if the terminal handles Ctrl+Shift+C itself.

- [ ] **Step 1: Write the failing tests** (Review Focus 5): prompt `hello world`, Shift+Left ×5 selects `world`, write `\x03` → the clipboard spy got `world`, the frame still shows `hello world`, no `Press Ctrl+C again to exit`; write `\x03` again with the selection cleared (Right arrow first) → the prompt is cleared. `\x1b[99;6u` with no selection → the prompt is unchanged and no notice.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm test && npm run typecheck`. Then `npm run build && npm start` in this terminal: Shift+Tab, Ctrl+Enter, Esc, Ctrl+C twice (exit 130) still work with the kitty flag on.
- [ ] **Step 5: Commit** `fix(input): Ctrl+Shift+C copies the prompt selection and never clears the prompt`

### Task 11: Docs and cleanup

**Files:**
- Modify: `docs/PROJECT_SCOPE.md` (status line/mode bar section → one-line footer; quota ring lines; `/config` rows; `/model` "`s` saves defaultEffort"; Agents view draft preview; resume restore; Ctrl+Shift+C limit; usage gradient), `docs/ROADMAP.md` (Batch 10 shipped, with commits), `docs/FUTURE_IDEAS.md` (drop "Fixed colors for `/usage`")
- Delete: `docs/BATCH_10_PLAN.md`
- Update memory: `project-status.md` (Batch 10 shipped)

- [ ] **Step 1:** Verify each task above is committed (`git log --oneline`) and `npm test && npm run typecheck` pass.
- [ ] **Step 2:** Update the docs; delete this plan.
- [ ] **Step 3: Commit** `docs: record Batch 10 in PROJECT_SCOPE and ROADMAP`

## Manual checks for the user (after the batch)

- Konsole and Zed: select prompt text with Shift+Arrow, then Ctrl+Shift+C → it pastes elsewhere and the prompt stays. Shift-select chat text, then Ctrl+Shift+C → report whether it copies (this depends on the terminal).
- The gradient in truecolor and in a 16-color terminal.
- The footer at about 30, 60, 80 and 120 columns, with the header on and off (effort on the prompt border when off).
- Resume an old Neon session while the default is Hydrogen: it comes back as Neon, with its old effort and mode.
- `/config`: set the default model to Hydrogen. `/new` opens Hydrogen.
- Agents view: current session on Hydrogen, default on Neon. The draft bar shows Neon, and Enter creates Neon.
