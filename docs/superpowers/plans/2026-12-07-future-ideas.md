# Supergravity Future Ideas Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` with `Model: "inherit"` subagents to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Work directly on `master` (never create branches or worktrees, and never add `Co-Authored-By` trailers).

**Goal:** Ship all 5 items in `docs/FUTURE_IDEAS.md` in 4 independently testable batches: session-less account commands (Idea 4), 3-size model art + `headerSize` setting (Ideas 2 & 5), Agents view header (Idea 3), and full Gemini task-checklist + `/swarm` compatibility (Idea 1).

**Architecture:** Start with zero-dependency local features (session-less commands, then 3-size model art + `headerSize`, then the Agents view header built on the Normal tile) before running the live `agy acp` capture required to implement Idea 1 from real fixtures. Keep `ui → store/acp → domain/util` layering and keep every `src/` file under 1000 lines.

**Tech Stack:** TypeScript 7 (ESM), React 19, Ink 8, Vitest 5, `pngjs` (build-time sprite generation), unmodified `agy acp` (1.5.25+).

**Spec:** [docs/FUTURE_IDEAS.md](file:///home/joao/Projects/Anti-friction/docs/FUTURE_IDEAS.md), [docs/PROJECT_SCOPE.md](file:///home/joao/Projects/Anti-friction/docs/PROJECT_SCOPE.md), [AGENTS.md](file:///home/joao/Projects/Anti-friction/AGENTS.md)

## Global Constraints
- `clientCapabilities: {}` (never add capabilities).
- Never add wrapper text to prompts, `ask_question` answers, or picker changes.
- Text starting with `/` reaches `agy` only if `agy` advertised that command; otherwise handle locally or show `"Unknown command"`.
- Never delete `agy` disk history; never serialize sessions behind a global lock.
- State-dir files (`config.json`, etc.) are written atomically with mode `0600`.
- Permission modal never truncates what is being approved.
- Every `src/` file stays under 1000 lines; `npm run typecheck` and `npm test` must pass with 0 errors before every commit.
- Tests go into the existing 20 test files in `tests/{acp,store,input,ui,e2e}` (no new test file per component), never `vi.mock("ink")`, and every `FakeAgyServer` test asserts `server.invariantErrors` is empty.

## Review Focus
1. **Session-less agy commands:** Typing an agy-advertised command (e.g. `/compact`) or session-only local command (e.g. `/fork`) in the Agents view or "No active session" screen must show the hint/error and never forward to `agy` or crash. (Pinned in Task 1 & Task 2)
2. **Unknown/future model IDs:** Passing an unrecognized `modelId` to `ModelArt` must render a safe fallback tile in `AGY_DEFAULT_BLUE` without throwing or breaking row budgets. (Pinned in Task 4)
3. **`NO_COLOR` / non-TTY / narrow terminals:** Under `NO_COLOR=1` or non-TTY, `ModelArt` is static; when terminal width cannot fit Big (64 cols), it falls back to Normal (8×3), and on very narrow terminals (`< 40` cols) to a plain symbol (`Ne`). (Pinned in Task 4 & Task 6)
4. **`headerSize: "small"` + permission modal / scrollback:** Forcing the small header must never reserve stale full-header rows or truncate a permission modal. (Pinned in Task 5)
5. **Malformed checklist payloads & 20+ steps on narrow terminals:** Unknown status strings degrade safely without throwing, and large checklists stay bounded inside `dockMaxRows` so chat keeps `DOCK_MIN_CHAT_ROWS`. (Pinned in Task 9)

---

## Batch 8A — Account commands without a session (Idea 4)

### Task 1: Add `needsSession` metadata to slash dispatch and support session-less `SettingsModal`

**Files:**
- Modify: `src/ui/app/slash-dispatch.ts:27-65,333-390`
- Modify: `src/ui/SettingsModal.tsx:25-120`
- Modify: `src/ui/settings/StatusTab.tsx:23-105`
- Modify: `src/ui/app/OverlayHost.tsx:50-180`
- Test: `tests/ui/slash-routing.test.ts`
- Test: `tests/ui/pickers-and-modals.test.tsx`

**Interfaces:**
- Produces in `src/ui/app/slash-dispatch.ts`:
  - `export interface SlashCommandEntry { handler: SlashHandler; needsSession: boolean; }` (or `SESSIONLESS_LOCAL_COMMANDS: ReadonlySet<string>` containing `"resume"`, `"usage"`, `"quota"`, `"config"`, `"help"`, `"logout"`, `"remote-control"`, `"new"`, `"clear"` — specifically `/usage`, `/quota`, `/config`, `/help`, `/resume`, `/logout` with `needsSession: false`; session-scoped commands like `/rename`, `/fork`, `/reload`, `/context`, `/copy`, `/plan`, `/init`, `/add-dir`, `/color`, `/focus`, `/model`, `/mode`, `/thought` keep `needsSession: true`).
  - `export function isSessionlessSlashCommand(name: string): boolean`
  - `export type SessionlessSlashContext = Omit<SlashContext, "session"> & { session: SessionState | null }`
  - `export function dispatchSessionlessSlash(ctx: SessionlessSlashContext, slash: ParsedSlashCommand): "handled" | "needs_session" | "unknown"`
- Produces in `src/ui/SettingsModal.tsx`: `SettingsModalProps["session"]` becomes `SessionState | null`.

- [x] **Step 1: Write failing tests**
  - In `tests/ui/slash-routing.test.ts`: test `dispatchSessionlessSlash` returns `"handled"` for `/usage`, `/quota`, `/quota off`, `/config`, `/resume`, and `/help` when `session` is `null`; returns `"needs_session"` for `/fork` and `/compact`; returns `"unknown"` for `/doesnotexist`.
  - In `tests/ui/pickers-and-modals.test.tsx`: render `<SettingsModal session={null} initialTab="status" ... />` and assert global rows (app version, agy version, tier, workspace) render while session rows display `"no session"`, and switching to Config/Usage/Stats tabs works without throwing.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/slash-routing.test.ts tests/ui/pickers-and-modals.test.tsx`
  - Expected: FAIL (`dispatchSessionlessSlash` not exported; `SettingsModal` crashes reading `session.sessionId`).
- [x] **Step 3: Implement session-less dispatch and nullable `session` in Settings**
  - Update `src/ui/app/slash-dispatch.ts` with `SESSIONLESS_LOCAL_COMMANDS`, `isSessionlessSlashCommand`, and `dispatchSessionlessSlash` (for `/help` with `session === null`, show help via a transient/overlay or `showStatusNotice`/help modal; reuse `formatHelpText([])` in a clean `"help"` overlay or status output so `/help` works with no session).
  - Update `src/ui/SettingsModal.tsx`, `src/ui/settings/StatusTab.tsx`, and `src/ui/app/OverlayHost.tsx` so `session: SessionState | null` renders `"no session"` for session-specific rows and keeps all global tabs (`Config`, `Usage`, `Stats`) functional.
- [x] **Step 4: Run tests and typecheck**
  - Run: `npm run typecheck && npx vitest run tests/ui/slash-routing.test.ts tests/ui/pickers-and-modals.test.tsx`
  - Expected: PASS, 0 type errors.
- [x] **Step 5: Commit**
  - `git add src/ui/app/slash-dispatch.ts src/ui/SettingsModal.tsx src/ui/settings/StatusTab.tsx src/ui/app/OverlayHost.tsx tests/ui/slash-routing.test.ts tests/ui/pickers-and-modals.test.tsx && git commit -m "feat: support session-less account slash commands and SettingsModal"`

### Task 2: Wire session-less commands into `App.tsx` ("No active session") and `use-agents-draft.ts`

**Files:**
- Modify: `src/ui/App.tsx:375-435,640-670`
- Modify: `src/ui/app/use-agents-draft.ts:10-98`
- Modify: `src/ui/app/SessionsOverlay.tsx`
- Test: `tests/ui/session-switcher.test.tsx`
- Test: `tests/e2e/tui-acp.test.tsx`

**Interfaces:**
- Consumes: `dispatchSessionlessSlash`, `isSessionlessSlashCommand` from `src/ui/app/slash-dispatch.ts`.
- Produces: `AgentsDraftDeps["onSessionlessSlash"]?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown"`.

- [x] **Step 1: Write failing tests**
  - In `tests/ui/session-switcher.test.tsx`: submitting `/usage` or `/config` in Agents draft calls `onSessionlessSlash` and clears the draft; submitting `/compact` or `/fork` keeps `SLASH_DRAFT_HINT` (`"Slash commands run inside a session"`).
  - In `tests/e2e/tui-acp.test.tsx`: with no active session, typing `/config` opens the Settings modal on the Config tab; typing `/usage` opens Usage; typing `/compact` shows `"No active session"` and sends no `session/prompt` to `FakeAgyServer` (`server.invariantErrors` is empty).
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/session-switcher.test.tsx tests/e2e/tui-acp.test.tsx`
  - Expected: FAIL.
- [x] **Step 3: Wire `dispatchSessionlessSlash` in `App.tsx` and `use-agents-draft.ts`**
  - In `App.tsx` `handleSubmitPrompt`: when `!activeSessionId || !activeSession`, route `slash` through `dispatchSessionlessSlash` before falling back to `setBannerError("No active session")`.
  - In `use-agents-draft.ts`: when `text.trimStart().startsWith("/")`, parse with `parseSlashCommand` and invoke `onSessionlessSlash`; if `"handled"`, clear draft and hint; otherwise set `SLASH_DRAFT_HINT`.
- [x] **Step 4: Run tests and typecheck**
  - Run: `npm run typecheck && npx vitest run tests/ui/session-switcher.test.tsx tests/e2e/tui-acp.test.tsx`
  - Expected: PASS.
- [x] **Step 5: Commit**
  - `git add src/ui/App.tsx src/ui/app/use-agents-draft.ts src/ui/app/SessionsOverlay.tsx tests/ui/session-switcher.test.tsx tests/e2e/tui-acp.test.tsx && git commit -m "feat: allow account commands from Agents view and empty session screen"`

---

## Batch 8B — Model art in 3 sizes + `headerSize` setting (Ideas 2 & 5)

### Task 3: Generate production 3-size model art data (`src/mascot/model-art.generated.ts`)

**Files:**
- Modify: `scripts/generate-mascot.ts` (promote the 8-model 64×18 pixel renderer from `scripts/generate-model-art-previews.ts` into the build-time generator, emitting both `truecolor` and `ansi256` static + 4-phase pulse frames for every active model)
- Create: `src/mascot/model-art.generated.ts` (generated by `npm run generate:mascot`)
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Produces in `src/mascot/model-art.generated.ts`:
  - `export type ModelArtKey = "neon" | "carbon" | "hydrogen" | "orch-neon" | "orch-carbon" | "orch-argon" | "opus" | "sonnet" | "default";`
  - `export const MODEL_BIG_COLS = 64;`
  - `export const MODEL_BIG_ROWS = 9;`
  - `export const MODEL_NORMAL_COLS = 8;`
  - `export const MODEL_NORMAL_ROWS = 3;`
  - `export const MODEL_SMALL_COLS = 4;`
  - `export const MODEL_SMALL_ROWS = 2;`
  - `export interface ModelBigSprites { static: { truecolor: string; ansi256: string }; pulse: { truecolor: string[]; ansi256: string[] }; }`
  - `export const MODEL_BIG_ART: Record<ModelArtKey, ModelBigSprites>;`
  - `export function resolveModelArtKey(modelId: string): ModelArtKey;`

- [x] **Step 1: Write failing test**
  - In `tests/ui/chrome-and-layout.test.tsx`: assert `resolveModelArtKey` maps all 8 active `agy acp` model IDs (including effort suffixes like `gemini-4-neon-high`) to their expected `ModelArtKey`, maps unknown IDs to `"default"`, and every entry in `MODEL_BIG_ART` has 9 lines (stripping ANSI) and 4 pulse frames for both `truecolor` and `ansi256`.
- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ui/chrome-and-layout.test.tsx`
  - Expected: FAIL (`model-art.generated.ts` does not exist).
- [x] **Step 3: Extend `scripts/generate-mascot.ts` and run `npm run generate:mascot`**
  - Add brightness-pulse frame generator (4 phases modulating RGB brightness around the base frame so active turns glow like an excited gas tube).
  - Emit `src/mascot/model-art.generated.ts` alongside `sprites.generated.ts` (keeping `sprites.generated.ts` intact until Task 6 swaps/retires the genie).
- [x] **Step 4: Run generator, typecheck, and test**
  - Run: `npm run generate:mascot && npm run typecheck && npx vitest run tests/ui/chrome-and-layout.test.tsx`
  - Expected: PASS.
- [x] **Step 5: Commit**
  - `git add scripts/generate-mascot.ts src/mascot/model-art.generated.ts tests/ui/chrome-and-layout.test.tsx && git commit -m "feat: generate 3-size model art frames with truecolor and ansi256 fallbacks"`

### Task 4: Build `<ModelArt />` component (Small 4×2, Normal 8×3, Big 64×9) with pulse, click flicker, and fallbacks

**Files:**
- Create: `src/mascot/ModelArt.tsx`
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Consumes: `MODEL_BIG_ART`, `MODEL_BIG_COLS`, `MODEL_NORMAL_COLS`, `resolveModelArtKey` from `src/mascot/model-art.generated.ts`; `useTheme` from `src/ui/theme.js`; `useAnimationTick`, `sharedAnimationClock` from `src/ui/animation-clock.js`; `getAbsoluteBoxRect`, `isClickInsideRect` from `src/mascot/Mascot.js`.
- Produces in `src/mascot/ModelArt.tsx`:
  - `export type ModelArtSize = "small" | "normal" | "big";`
  - `export interface ModelArtProps { modelId: string; effort?: string; state: MascotState; size: ModelArtSize; columns?: number; mouseEnabled?: boolean; clock?: AnimationClock; }`
  - `export function ModelArt(props: ModelArtProps): React.JSX.Element`
  - `export function resolveModelTileSpec(modelId: string): { small: { top: string; bottom: string }; normal: { top: string; symbol: string; name: string }; symbolOnly: string; accentHex: string; secondaryHex?: string; bgHex: string }`

- [x] **Step 1: Write failing tests**
  - In `tests/ui/chrome-and-layout.test.tsx`:
    - `size="small"` renders a 2-row, 4-col element tile (`10` / `Ne` for `gemini-4-neon`, `OR` / `Ne` for `gemini-pro-orchestrator-neon`, `5.5` / `Op` for `claude-opus-5-5`).
    - `size="normal"` renders a 3-row, 8-col periodic tile (`10` / `Ne` / `Neon`, `1` / `H` / `Hydrogen`, etc.).
    - `size="big"` renders the 9-row Big logo when `columns >= 64`, falls back to the Normal tile when `columns < 64`, and falls back to plain symbol (`Ne`) when `columns < 40`.
    - Unknown `modelId: "future-model-9"` renders a safe fallback without throwing.
    - Under `NO_COLOR=1` (`colorMode: "none"`), renders static output with no animation subscription.
    - During `state="working"` with `high`/`xhigh` effort, advances through pulse frames via `AnimationClock`; clicking inside bounds triggers a brief flicker burst.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/chrome-and-layout.test.tsx`
  - Expected: FAIL (`ModelArt.tsx` not found).
- [x] **Step 3: Implement `src/mascot/ModelArt.tsx`**
  - Render Small & Normal as crisp Ink `<Text>` on tinted backgrounds (never pixel art, so letters stay sharp).
  - Render Big from `MODEL_BIG_ART[key]` using `truecolor` or `ansi256` based on `supportsTruecolor()`.
  - Subscribe to `useAnimationTick` only when active (`thinking`/`working`) or click-flicker burst is active and `clock.isEnabled()`.
- [x] **Step 4: Run tests and typecheck**
  - Run: `npm run typecheck && npx vitest run tests/ui/chrome-and-layout.test.tsx`
  - Expected: PASS.
- [x] **Step 5: Commit**
  - `git add src/mascot/ModelArt.tsx tests/ui/chrome-and-layout.test.tsx && git commit -m "feat: add ModelArt component for small, normal and big model art"`

### Task 5: Add `headerSize: "full" | "small"` to `config.json`, Config tab, and `useLayoutBudget`

**Files:**
- Modify: `src/store/local-config.ts:9-138`
- Modify: `src/ui/app/use-local-config.ts:12-160`
- Modify: `src/ui/settings/ConfigTab.tsx`
- Modify: `src/ui/settings/use-config-tab.ts:22-160`
- Modify: `src/ui/SettingsModal.tsx`
- Modify: `src/ui/app/OverlayHost.tsx`
- Modify: `src/ui/app/use-layout-budget.ts:41-157`
- Test: `tests/store/persistence.test.ts`
- Test: `tests/ui/chrome-and-layout.test.tsx`
- Test: `tests/ui/pickers-and-modals.test.tsx`

**Interfaces:**
- Produces in `src/store/local-config.ts`:
  - `export type HeaderSize = "full" | "small";`
  - `LocalConfig["headerSize"]: HeaderSize` (default `"full"`).
  - `LocalConfigStore["setHeaderSize"](size: HeaderSize): LocalConfig`.
- Produces in `src/ui/app/use-layout-budget.ts`:
  - `LayoutBudgetInput["headerSize"]?: HeaderSize;` — when `"small"`, `compactHeader` is always `true`.

- [x] **Step 1: Write failing tests**
  - In `tests/store/persistence.test.ts`: `loadLocalConfig` defaults `headerSize` to `"full"`, persists `"small"` atomically with mode `0600`, and ignores invalid values.
  - In `tests/ui/chrome-and-layout.test.tsx`: `useLayoutBudget` with `headerSize: "small"` returns `compactHeader: true` even on tall terminals (40 rows), and still reserves exact permission modal rows without truncating details when `pendingPermission` is set.
  - In `tests/ui/pickers-and-modals.test.tsx`: Config tab lists `"Header size"` (`full` / `small`) and pressing Enter toggles it via `onChangeHeaderSize`.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/store/persistence.test.ts tests/ui/chrome-and-layout.test.tsx tests/ui/pickers-and-modals.test.tsx`
  - Expected: FAIL.
- [x] **Step 3: Implement `headerSize` across config store, Config tab, and layout budget**
  - Wire `headerSize` in `local-config.ts`, `use-local-config.ts`, `ConfigTab.tsx`, `use-config-tab.ts`, `SettingsModal.tsx`, `OverlayHost.tsx`, and `use-layout-budget.ts`.
- [x] **Step 4: Run tests and typecheck**
  - Run: `npm run typecheck && npx vitest run tests/store/persistence.test.ts tests/ui/chrome-and-layout.test.tsx tests/ui/pickers-and-modals.test.tsx`
  - Expected: PASS.
- [x] **Step 5: Commit**
  - `git add src/store/local-config.ts src/ui/app/use-local-config.ts src/ui/settings/ConfigTab.tsx src/ui/settings/use-config-tab.ts src/ui/SettingsModal.tsx src/ui/app/OverlayHost.tsx src/ui/app/use-layout-budget.ts tests/store/persistence.test.ts tests/ui/chrome-and-layout.test.tsx tests/ui/pickers-and-modals.test.tsx && git commit -m "feat: add headerSize full/small setting to config and layout budget"`

### Task 6: Wire 3-size `<ModelArt />` into `<Header />` and empty-session welcome screen

**Files:**
- Modify: `src/ui/Header.tsx:1-214` (Normal 8×3 tile on the left of full header; Small 4×2 tile on the left of compact header; update `computeFullHeaderRows` to use `MODEL_NORMAL_ROWS` instead of `MASCOT_SMALL_ROWS` so the full header drops from 15 rows to 7 rows)
- Modify: `src/ui/ChatStream.tsx` (render `<ModelArt size="big" />` centered in empty-session welcome screen instead of the 34×24 genie)
- Modify: `src/ui/App.tsx` (pass `headerSize: localConfig.headerSize` into `useLayoutBudget`, `modelId` & `effort` into `<Header />` and `<ChatStream />`)
- Test: `tests/ui/chrome-and-layout.test.tsx`
- Test: `tests/e2e/tui-acp.test.tsx`

**Interfaces:**
- Consumes: `<ModelArt />`, `MODEL_NORMAL_ROWS`, `MODEL_BIG_ROWS`, `HeaderSize`.

- [x] **Step 1: Write failing tests**
  - In `tests/ui/chrome-and-layout.test.tsx`:
    - Full `<Header />` renders the Normal element tile (`10` / `Ne` / `Neon`) on the left and `computeFullHeaderRows(true, false)` equals `7`.
    - Compact `<Header compact />` renders the Small 4×2 tile (`10` / `Ne`) on the left within `HEADER_COMPACT_ROWS` (4 rows).
    - Switching `session.modelId` from `gemini-4-neon` to `gemini-4-carbon` updates the rendered tile immediately (`Ne` → `C`).
  - In `tests/e2e/tui-acp.test.tsx`: empty session renders the Big model art; switching model via `/model` updates the art; `server.invariantErrors` is empty.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/chrome-and-layout.test.tsx tests/e2e/tui-acp.test.tsx`
  - Expected: FAIL.
- [x] **Step 3: Wire `<ModelArt />` into `Header.tsx`, `ChatStream.tsx`, and `App.tsx`**
  - Replace `<Mascot variant="small" />` in `Header.tsx` with `<ModelArt size="normal" />` (and `<ModelArt size="small" />` in `compact` mode when width permits).
  - Replace `<Mascot variant="full" />` in `ChatStream.tsx` with `<ModelArt size="big" />`.
- [x] **Step 4: Run full test suite and typecheck**
  - Run: `npm run typecheck && npm test`
  - Expected: PASS across all 20 test files.
- [x] **Step 5: Commit**
  - `git add src/ui/Header.tsx src/ui/ChatStream.tsx src/ui/App.tsx tests/ui/chrome-and-layout.test.tsx tests/e2e/tui-acp.test.tsx && git commit -m "feat: replace genie in header and welcome screen with 3-size ModelArt"`

---

## Batch 8C — Header for the Agents view (Idea 3)

### Task 7: Replace floating mascot in `SessionSwitcher.tsx` with a compact Agents header bar

**Files:**
- Modify: `src/ui/SessionSwitcher.tsx:1-465`
- Modify: `src/ui/app/SessionsOverlay.tsx`
- Modify: `src/ui/app/OverlayHost.tsx`
- Test: `tests/ui/session-switcher.test.tsx`

**Interfaces:**
- Consumes: `<ModelArt size="normal" />` from `src/mascot/ModelArt.js`, `formatQuotaSummaryLine` from `src/ui/quota-format.js`, `AccountTier` / `AgentInfo` from `src/acp/agent-info.js`.
- Produces in `src/ui/SessionSwitcher.tsx`:
  - `SessionSwitcherProps` adds `workspaceRoot?: string`, `agyVersion?: string`, `accountTier?: AccountTier | null`, `modelId?: string`, `effort?: string`.
  - Exports `AGENTS_HEADER_ROWS = 5` (3 content rows + top/bottom border) and `formatAgentsSessionCounts(badges: readonly BadgeSummary[]): string` (e.g. `"3 sessions · 1 working · 1 needs input"`).

- [x] **Step 1: Write failing tests**
  - In `tests/ui/session-switcher.test.tsx`:
    - Agents view renders the header bar with Normal model tile, title, workspace path, `agyVersion` + `accountTier`, session counts, and `formatQuotaSummaryLine` output.
    - On narrow terminals (`columns: 45`), the header bar hides the tile cleanly and truncates without wrapping or clipping the pinned prompt/footer.
    - No floating genie is rendered above the list; the list budget uses the exact `AGENTS_HEADER_ROWS` constant so tall and short (14-row) terminals keep the selected row and footer visible.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/session-switcher.test.tsx`
  - Expected: FAIL.
- [x] **Step 3: Implement Agents view header bar in `SessionSwitcher.tsx` and wire props in `SessionsOverlay.tsx` / `OverlayHost.tsx`**
  - Replace the floating `<Mascot />` block and `selectAgentsMascotVariant` with a bordered 3-line header shell containing `<ModelArt size="normal" />` on the left (when `effectiveColumns >= 56`) and title/workspace/agy version+tier, session counts, and quota line on the right.
- [x] **Step 4: Run tests and typecheck**
  - Run: `npm run typecheck && npx vitest run tests/ui/session-switcher.test.tsx`
  - Expected: PASS.
- [x] **Step 5: Commit**
  - `git add src/ui/SessionSwitcher.tsx src/ui/app/SessionsOverlay.tsx src/ui/app/OverlayHost.tsx tests/ui/session-switcher.test.tsx && git commit -m "feat: add header bar with Normal model tile to Agents view"`

---

## Batch 8D — Full Gemini task-checklist & `/swarm` compatibility (Idea 1)

### Task 8: Capture real `agy acp` checklist and `/swarm` payloads into test fixtures

**Files:**
- Create: `tests/fixtures/acp/task-steps-live.json`
- Create: `tests/fixtures/acp/swarm-live.json`

**Interfaces:**
- Produces: Redacted JSON fixtures recording the exact `session/update` frames from live `agy acp` for:
  1. Multi-step `update_steps` run with `pending`, `in_progress`, `done`/`completed`, `failed`, `skipped`/`cancelled` states and replay via `session/load`.
  2. Real `/swarm` run showing exact tool/subagent payload fields and completion transitions.

- [x] **Step 1: Run a read-only probe against local `agy acp`**
  - Capture a multi-step prompt that updates, completes, and skips/fails steps, then calls `session/load` on the same session ID to verify replay payload shape.
  - Capture a small `/swarm` run (2 workers) to inspect exact `tool_call` / `tool_call_update` shapes.
- [x] **Step 2: Redact and save fixtures**
  - Save sanitized NDJSON/JSON arrays to `tests/fixtures/acp/task-steps-live.json` and `tests/fixtures/acp/swarm-live.json` (matching the format of `tests/fixtures/acp/tool-calls-1.5.25.json`).
- [x] **Step 3: Commit fixtures**
  - `git add tests/fixtures/acp/task-steps-live.json tests/fixtures/acp/swarm-live.json && git commit -m "test: capture live agy acp task-steps and swarm fixtures"`

### Task 9: Extend `TaskStep`, `task-steps.ts`, `ActivityDock`, and `SubagentStrip` from captured fixtures

**Files:**
- Modify: `src/types/acp.ts:68-88`
- Modify: `src/store/task-steps.ts:1-62`
- Modify: `src/store/session-updates.ts`
- Modify: `src/ui/ActivityDock.tsx`
- Modify: `src/ui/SubagentStrip.tsx`
- Test: `tests/store/acp-fixtures.test.ts`
- Test: `tests/store/session-store.test.ts`
- Test: `tests/ui/chrome-and-layout.test.tsx`

**Interfaces:**
- Consumes: Captured fixtures from Task 8.
- Produces in `src/types/acp.ts`:
  - `TaskStep["status"]`: `"pending" | "in_progress" | "done" | "failed" | "skipped" | "cancelled"` (exact union verified against `task-steps-live.json`).
  - Optional fields captured in Task 8 (e.g. `id?: string`, `description?: string`).
- Produces in `src/ui/SubagentStrip.tsx`:
  - Swarm checklist section showing header (`swarm <done>/<total> done`) and one row per agent, keeping finished agents visible with live status.

- [x] **Step 1: Write failing tests**
  - In `tests/store/acp-fixtures.test.ts`: feed `task-steps-live.json` and `swarm-live.json` through `SessionStore` and assert every captured status maps accurately, replay on `session/load` restores checklist blocks, and unknown status strings safely fall back to `"pending"`.
  - In `tests/ui/chrome-and-layout.test.tsx`:
    - Render `ActivityDock` with 25 steps on a 50×16 terminal and assert it caps rows within `dockMaxRows` and preserves `DOCK_MIN_CHAT_ROWS`.
    - Render `SubagentStrip` with a finished + running swarm and assert `"swarm 1/2 done"` and both agents stay visible.
- [x] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/store/acp-fixtures.test.ts tests/store/session-store.test.ts tests/ui/chrome-and-layout.test.tsx`
  - Expected: FAIL.
- [x] **Step 3: Implement status mapping, replay handling, and swarm checklist UI**
  - Update `mapStatus` and `parseStepList` in `src/store/task-steps.ts` to match the captured payloads.
  - Update `ActivityDock.tsx` (status icons/colors for `failed`/`skipped`/`cancelled`, windowed overflow for 20+ steps) and `SubagentStrip.tsx` (swarm section retaining finished agents).
- [x] **Step 4: Run full test suite and typecheck**
  - Run: `npm run typecheck && npm test`
  - Expected: PASS across all 20 test files.
- [x] **Step 5: Commit**
  - `git add src/types/acp.ts src/store/task-steps.ts src/store/session-updates.ts src/ui/ActivityDock.tsx src/ui/SubagentStrip.tsx tests/store/acp-fixtures.test.ts tests/store/session-store.test.ts tests/ui/chrome-and-layout.test.tsx && git commit -m "feat: full Gemini task-checklist statuses and swarm checklist section"`

---

## Final Documentation Sync

### Task 10: Update `docs/PROJECT_SCOPE.md`, `docs/ROADMAP.md`, and `docs/FUTURE_IDEAS.md`

**Files:**
- Modify: `docs/PROJECT_SCOPE.md` (document session-less account commands, 3-size model art, `headerSize` config key, Agents view header, and extended checklist/swarm rendering)
- Modify: `docs/ROADMAP.md` (add Batches 8A–8D to Shipped table with their commit ranges)
- Modify: `docs/FUTURE_IDEAS.md` (remove shipped ideas)

- [x] **Step 1: Update the 3 docs to match shipped behavior**
- [x] **Step 2: Run `npm run typecheck && npm test && npm run build`**
  - Expected: 0 errors, all tests passing, clean `dist/` build.
- [x] **Step 3: Commit**
  - `git add docs/PROJECT_SCOPE.md docs/ROADMAP.md docs/FUTURE_IDEAS.md && git commit -m "docs: record shipped model art, header, session-less commands and checklists"`
