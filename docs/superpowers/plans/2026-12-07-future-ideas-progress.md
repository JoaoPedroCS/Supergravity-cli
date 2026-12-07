# Future Ideas Implementation Progress

**Status:** Paused before Task 7 (per user request).  
**Branch:** `master` (6 commits ahead of `origin/master` `1be56cd`; **not pushed**).  
**SDD Workspace / Ledger:** `.superpowers/sdd/2026-12-07-future-ideas/progress.md` (kept intact for resuming).

## Completed Batches & Tasks

### Batch 8A — Account commands without a session (Idea 4)
- **Task 1 (`be567bf`):** `feat: support session-less account slash commands and SettingsModal`
  - Added `SESSIONLESS_LOCAL_COMMANDS`, `isSessionlessSlashCommand`, `SessionlessSlashContext`, and `dispatchSessionlessSlash` to `src/ui/app/slash-dispatch.ts`.
  - Updated `src/ui/SettingsModal.tsx`, `src/ui/settings/StatusTab.tsx`, and `src/ui/app/OverlayHost.tsx` so `session: SessionState | null` renders global tabs (`Config`, `Usage`, `Stats`) and shows `"no session"` for session-specific rows.
  - Verified: `npm run typecheck` (0 errors), `tests/ui/slash-routing.test.ts` + `tests/ui/pickers-and-modals.test.tsx` (48/48 passed), task review Approved.
- **Task 2 (`96d9817`):** `feat: allow account commands from Agents view and empty session screen`
  - Wired `dispatchSessionlessSlash` into `src/ui/App.tsx` (when `!activeSessionId || !activeSession`, plus overlay rendering on the empty session screen) and `src/ui/app/use-agents-draft.ts` / `src/ui/app/SessionsOverlay.tsx` / `src/ui/app/OverlayHost.tsx`.
  - Verified: `npm run typecheck` (0 errors), `npm test` (20/20 files, 433/433 passed, `server.invariantErrors` empty), task review Approved.

### Batch 8B — Model art in 3 sizes + `headerSize` setting (Ideas 2 & 5)
- **Task 3 (`58edc49`):** `feat: generate 3-size model art frames with truecolor and ansi256 fallbacks`
  - Promoted the 8-model 64×18 pixel renderer into `scripts/generate-mascot.ts` with 4-phase brightness-pulse frames (`truecolor` + `ansi256`) and generated `src/mascot/model-art.generated.ts` via `npm run generate:mascot`.
  - Verified: `npm run typecheck` (0 errors), `tests/ui/chrome-and-layout.test.tsx` (48/48) & `npm test` (20/20 files, 435/435), task review Approved.
- **Task 4 (`dc94d6c`):** `feat: add ModelArt component for small, normal and big model art`
  - Created `src/mascot/ModelArt.tsx` supporting `small` (4×2), `normal` (8×3), and `big` (64×9) sizes, narrow-terminal fallbacks (`< 64` → Normal, `< 40` → plain symbol), `NO_COLOR=1` static rendering, `AnimationClock` pulse during active turns, and click-flicker burst.
  - Verified: `npm run typecheck` (0 errors), `tests/ui/chrome-and-layout.test.tsx` (54/54 passed), task review Approved.
- **Task 5 (`1522247`):** `feat: add headerSize full/small setting to config and layout budget`
  - Added `HeaderSize = "full" | "small"` (default `"full"`) to `src/store/local-config.ts` (atomic `0600`), `src/ui/app/use-local-config.ts`, `src/ui/settings/ConfigTab.tsx`, `src/ui/settings/use-config-tab.ts`, `src/ui/SettingsModal.tsx`, `src/ui/app/OverlayHost.tsx`, and `src/ui/app/use-layout-budget.ts`.
  - Verified: `npm run typecheck` (0 errors), 156/156 across `persistence.test.ts`, `chrome-and-layout.test.tsx`, `pickers-and-modals.test.tsx`, `quota.test.ts`, and `cli-process.test.ts`, task review Approved.
- **Task 6 (`07b984e`):** `feat: replace genie in header and welcome screen with 3-size ModelArt`
  - Replaced `<Mascot />` in `src/ui/Header.tsx` with `<ModelArt size="normal" />` (full header drops from 15 rows to 7) and `<ModelArt size="small" />` (compact mode).
  - Replaced `<Mascot variant="full" />` in `src/ui/Welcome.tsx` (where the empty-session welcome screen lives) with `<ModelArt size="big" />`.
  - Wired `headerSize: localConfig.headerSize`, `onChangeHeaderSize: config.changeHeaderSize`, `modelId`, `effort`, and `columns` in `src/ui/App.tsx`.
  - Verified: `npm run typecheck` (0 errors), `npm test` (20/20 files, 448/448 passed), task review Approved.

## Rulings Recorded
1. **Task 2:** Modified `src/ui/app/OverlayHost.tsx` (+5 lines) alongside `SessionsOverlay.tsx` so `SessionsOverlay` receives `onSessionlessSlash` through `OverlayHandlers`.
2. **Task 5:** Amended `1522247` with +2 lines each in `tests/acp/quota.test.ts` and `tests/e2e/cli-process.test.ts` (`headerSize: "full"` / `setHeaderSize`) so `npm run typecheck` passes with 0 errors.
3. **Task 6:** Updated `src/ui/Welcome.tsx` instead of `src/ui/ChatStream.tsx` because the empty-session welcome screen had already been extracted into `Welcome.tsx`.

## Remaining Work
- **Batch 8C — Task 7:** Replace floating mascot in `src/ui/SessionSwitcher.tsx` with a compact Agents header bar (`AGENTS_HEADER_ROWS = 5`).
- **Batch 8D — Task 8:** Capture live `agy acp` (1.5.25) checklist and `/swarm` payloads into `tests/fixtures/acp/task-steps-live.json` and `tests/fixtures/acp/swarm-live.json`.
- **Batch 8D — Task 9:** Extend `TaskStep`, `src/store/task-steps.ts`, `src/store/session-updates.ts`, `src/ui/ActivityDock.tsx`, and `src/ui/SubagentStrip.tsx` from captured fixtures.
- **Task 10:** Update `docs/PROJECT_SCOPE.md`, `docs/ROADMAP.md`, and `docs/FUTURE_IDEAS.md`.
- **Final Whole-Branch Review & Push:** Review `1be56cd..HEAD`, fix any Critical/Important findings, run `npm run typecheck && npm test && npm run build`, clean up `.superpowers/sdd/2026-12-07-future-ideas/`, and `git push origin master`.
