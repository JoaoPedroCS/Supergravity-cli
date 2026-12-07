# Refactor R — Code-Quality Restructuring (between Batch 5B and Batch 6)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the two thermo-nuclear reviews (Batch 5B review of `cc0673c..e93da05` and the whole-repo review of `src/`) into behavior-preserving restructurings. The work deletes duplicated parsers, writers and layout engines, gives each concept one canonical home, and brings every source file under 1000 lines before Batch 6 and Batch 7 build on them.

**Architecture:** Three layers, each owning its own concerns:
- **`src/util/` + `src/domain/`:** pure helpers and the model/effort domain.
- **`src/acp/` + `src/store/`:** ACP transport and session state. The client only does transport; the store owns every `SessionState` shape through pure update handlers.
- **`src/ui/`:** rendering. `App.tsx` becomes a thin shell over one `Overlay` state value, a slash-command handler table and layout hooks.

Persistence goes through one atomic-file module. Stats become an append-only `stats.jsonl`. Height fitting goes through one `fitLayout` helper.

**Tech Stack:** Node 24+, TypeScript 7 (ESM), React 19, Ink 8, Vitest + `ink-testing-library`.

**Spec:** The two reviews in this session's history, summarized task by task below, plus `docs/superpowers/plans/PROJECT_SCOPE.md` (current behavior to preserve) and `AGENTS.md` (invariants).

**Prerequisite:** Batch 5B (`BATCH_5B_PLAN.md`, Tasks 4–7) is fully committed on `master`. Run this plan **before** Batch 6 and Batch 7; it is its own step, not part of either batch. `BATCH_6_PLAN.md` already targets the layout this plan produces; Task R13 only checks the names.

## Global Constraints

- **Behavior-preserving by default:** every task keeps current user-visible behavior, and the existing tests are the contract. Only two tasks change behavior on purpose, and they say so:
  - **R4:** the auto-compact display uses the launch-time value.
  - **R5:** stats move from `stats.json` to `stats.jsonl`.
- **Moving tests:** when a test file moves with its code, keep every assertion. Only import paths and fixture builders may change.
- **Policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Never read agy OAuth tokens, OS keyring entries, or `~/.gemini/antigravity*`.
  - Quota still uses only `agy usage --json` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `BROWSER=false`, a 30 s timeout and a 1 MiB cap.
- **Persistence:** every state file stays `0o600` inside a `0o700` `$XDG_STATE_HOME/supergravity/` directory. Whole-file writes stay temp + `O_EXCL` + rename. The debug log is unchanged.
- **Invariants from `AGENTS.md` stay intact:** no added capabilities, no prompt overhead, slash commands forwarded only when advertised, parallel sessions, no history deletion, crash recovery never reloads closed sessions, terminal restore on every exit path, exit codes 130/143, permission modal never truncates.
- **File size:** after each task, no file it touched may be ≥ 1000 lines. The targets after this plan:
  - `App.tsx` < 600
  - `session-store.ts` < 700
  - `client.ts` < 900
  - `SettingsModal.tsx` < 400
- **Imports:** dependencies point `ui → store/acp → domain/util`. Nothing in `src/acp/` or `src/store/` imports from `src/ui/`. Re-export shims are deleted, not kept "for compatibility". Tests import from the canonical module.
- **Decision D1 (requires your OK before R5 runs):** move local stats from read-merge-write `stats.json` to append-only `stats.jsonl`. This fixes lost turns when two processes write at once, and it removes the full-file rewrite on every turn. If declined, skip R5 Steps 3–4 and keep `stats.json`.
- **Git & TDD:**
  - Work directly on `master` (never create branches or worktrees).
  - One commit per task, no `Co-Authored-By` or AI attribution.
  - Write failing tests first for every new module.
  - Run full `npm test` and `npx tsc --noEmit` before each commit.
  - In real-render tests, wait about 100 ms before asserting on stdout.

## Review Focus

1. **Crash recovery after the store/client split (R6, R7):** an unexpected `agy acp` exit mid-turn must still interrupt in-flight sessions, reload only non-closed sessions, and never duplicate replayed entries. (Pinned in R6.)
2. **`/model` to an Orchestrator preset after `parseSessionConfig` (R6):** a `config_option_update` with a `model` option and no `thought_level` must still clear `thoughtLevel` and `availableThoughtLevels`. A `setModel` must still update only `modelId`. (Pinned in R6.)
3. **Concurrent stats writers (R5):** two `LocalStatsStore` instances appending to the same file must both keep every turn, and a truncated last line must be skipped, not fatal. (Pinned in R5.)
4. **Auto-compact edited mid-run (R4):** after saving a new threshold in `/config`, the `Ctx:` %, the `/context` panel and the `/usage` tab keep using the launch value and show `Applies on next launch` until restart. (Pinned in R4.)
5. **Overlay mutual exclusion and Ctrl+C after the `App` split (R9):** opening any overlay closes the previous one. A permission request arriving while an overlay is open behaves as today. Ctrl+C on an open overlay never clears the draft. (Pinned in R9.)

---

### Task R1: Shared helpers — guards, errors, semver, atomic files

**Review sources:**
- Whole repo #7: 4 copies of the atomic writer, 6 of `isRecord`, 3 error formatters.
- Whole repo #10: `quota.ts` imports `compareSemver` from `client.ts`.

**Files:**
- Create: `src/util/guards.ts`, `src/util/semver.ts`, `src/store/atomic-file.ts`
- Modify: `src/acp/client.ts`, `src/acp/quota.ts`, `src/store/session-store.ts`, `src/store/local-config.ts`, `src/store/local-session-meta.ts`, `src/store/local-stats.ts`, `src/ui/permission-details.ts`, `src/ui/App.tsx`, `src/cli.ts`
- Test: `tests/util/guards.test.ts`, `tests/util/semver.test.ts`, `tests/store/atomic-file.test.ts` (create)

**Interfaces:**
- Produces in `src/util/guards.ts`:
  - `export function isRecord(value: unknown): value is Record<string, unknown>`
  - `export function isFiniteNonNegative(value: unknown): value is number`
  - `export function errorMessage(error: unknown): string` — `Error.message`, then `{ message: string }`, then `String(error)`.
- Produces in `src/util/semver.ts`: `parseSemver`, `compareSemver`, `extractVersion`, moved unchanged from `client.ts`.
- Produces in `src/store/atomic-file.ts`:
  - `export function writeFileAtomic(filePath: string, data: string): void` — `mkdir -p` with `0o700`, then temp file `.${basename}.${pid}.${Date.now()}.${rand}.tmp`, `O_WRONLY|O_CREAT|O_EXCL` with `0o600`, then rename. On failure: close, unlink the temp file, rethrow.
  - `export function readJsonFile(filePath: string): unknown | undefined` — `undefined` on a missing, unreadable or non-JSON file.

- [ ] **Step 1: Write failing tests**
  - `writeFileAtomic` creates the file `0o600` in a fresh `0o700` dir.
  - It leaves no `.tmp` behind when rename fails (simulate with the target path being a directory).
  - It overwrites an existing file atomically.
  - `readJsonFile` returns `undefined` for a missing file, `""` content and `"{"` content.
  - `errorMessage` covers the 3 input shapes.
  - `compareSemver("1.5.22","1.5.3") > 0`.
- [ ] **Step 2: Run** `npx vitest run tests/util tests/store/atomic-file.test.ts` — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the three modules. Then replace:
  - the four inline atomic writers (`saveLocalConfig`, `saveSessionMeta`, `saveLocalStats`, `saveCachedQuotaSnapshot`);
  - every local `isRecord` / `isPlainObject`;
  - `formatErrorMessage` (client), `extractErrorMessage` (cli) and `formatError` (App) with `errorMessage`.

  `quota.ts` imports semver from `util/semver.ts`.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass. The existing permission tests in `local-config`, `local-session-meta`, `local-stats` and `quota` tests stay green unchanged.
- [ ] **Step 5: Commit** `refactor: extract shared guards, semver and atomic-file helpers`

---

### Task R2: Model & effort domain module

**Review source:** whole repo #6 (the model-family regexes disagree, `EFFORT_SUFFIX_RE` is duplicated, `EffortLevel` lives in the config store, and `acp` imports from `ui`).

**Files:**
- Create: `src/domain/models.ts`
- Modify: `src/store/local-config.ts`, `src/ui/effort-catalog.ts`, `src/ui/quota-format.ts`, `src/store/local-stats.ts`, `src/acp/client.ts`, and every importer of `EffortLevel` / `VALID_EFFORT_LEVELS` / `isValidEffortLevel`
- Test: `tests/domain/models.test.ts` (create); move the `extractModelThoughtLevels` cases from `tests/ui/effort-catalog.test.ts`

**Interfaces:**
- Produces in `src/domain/models.ts`:
  - `export type EffortLevel`, `VALID_EFFORT_LEVELS`, `isValidEffortLevel` (moved from `local-config.ts`; `local-config.ts` imports them and does not re-export).
  - `export function baseModelId(modelId: string): string` — trim, lowercase, strip one `-<effort>` suffix. It replaces both `EFFORT_SUFFIX_RE` copies.
  - `export function isClaudeModel(modelId: string): boolean` — `/claude|opus|sonnet|haiku|fable/i`, unchanged.
  - `export function isOrchestratorModel(modelId: string): boolean` — unchanged.
  - `export type QuotaPool = "gemini" | "third_party";`
  - `export function quotaPoolForModel(modelId: string): QuotaPool | null` — `/claude|opus|sonnet|haiku|fable|gpt/i` → `third_party`; `/gemini|orchestrator/i` → `gemini`; else `null`. This names the quota-specific rule that used to sit inline in `formatStatusLineQuota`.
  - `extractModelThoughtLevels`, moved from `effort-catalog.ts`. `client.ts` imports it from here, so `acp` no longer imports from `ui`.
- `effort-catalog.ts` keeps only UI copy: labels, descriptions, colors, use-cases, `getEffortLevelsForModel`.

- [ ] **Step 1: Write failing tests**
  - `baseModelId("Claude-Sonnet-5-5-HIGH") === "claude-sonnet-5-5"`.
  - `baseModelId("gemini-4-neon") === "gemini-4-neon"`.
  - `quotaPoolForModel("gpt-5")` → `"third_party"`, while `isClaudeModel("gpt-5") === false` (records the intentional difference).
  - `quotaPoolForModel("gemini-pro-orchestrator")` → `"gemini"`.
  - `quotaPoolForModel("llama")` → `null`.
- [ ] **Step 2: Run** `npx vitest run tests/domain` — Expected: FAIL.
- [ ] **Step 3: Implement** and repoint imports. `formatStatusLineQuota` uses `quotaPoolForModel`. `computeEffortMultiplier` and `getModelUseCase` use `baseModelId`.
- [ ] **Step 4: Verify** `grep -rn "from \"\.\./ui/" src/acp src/store` prints nothing. Then run `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor: move model and effort domain rules into src/domain/models.ts`

---

### Task R3: Token usage boundary & formatting home

**Review sources:**
- Batch 5B review #4: formatters in `slash-commands.ts` and `StatusLine.tsx`, dead `formatContextText`, the 95/80 color rule copied 3×.
- Whole repo #8: usage is normalized in three layers.
- In-progress `SettingsModal.tsx` adds a 4th color rule (`resolveQuotaThresholdColor`).

**Files:**
- Create: `src/acp/usage.ts`, `src/ui/token-format.ts`
- Modify: `src/acp/client.ts`, `src/store/session-store.ts`, `src/types/acp.ts`, `src/ui/slash-commands.ts`, `src/ui/StatusLine.tsx`, `src/ui/ContextPanel.tsx`, `src/ui/SettingsModal.tsx`, `src/ui/quota-format.ts`
- Test: `tests/acp/usage.test.ts`, `tests/ui/token-format.test.ts` (create). Move the `formatTokenCount` cases out of `chat-stream.test.tsx` and the `computeAutoCompactPercent` cases out of `layout.test.tsx` (into `tests/store/auto-compact.test.ts`).

**Interfaces:**
- Produces in `src/acp/usage.ts`:
  - `export function normalizeTurnUsage(raw: unknown): TurnUsage | null | undefined` — same as today's `normalizeUsage`, except negative or non-finite numbers are dropped.
  - `export function turnTotalTokens(usage: TurnUsage): number` — the reported `totalTokens` when it is finite and ≥ 0, else `input + output + thought`. This is the one place the fallback lives.
- `SessionUsageTotals.totalTokens` keeps summing `usage.totalTokens ?? 0`. No change to `/usage`.
- Produces in `src/ui/token-format.ts`:
  - `formatTokenCount` (moved from `StatusLine.tsx`), `formatExactTokens`, `formatContextPercent`, `formatCachedTokens` (moved from `slash-commands.ts`).
  - `export function severityColor(percent: number): "red" | "yellow" | undefined` — `>= 95` red, `>= 80` yellow.
  - `export function formatLastTurnLine(turnUsage: TurnUsage | null): string` and `export function formatSessionTotalsLine(totals: SessionUsageTotals): string` (moved from `ContextPanel.tsx`).
- Deletes:
  - `formatContextText` (no production caller since `/context` became a panel) and its tests;
  - `StatusLine`'s `AUTO_COMPACT_WINDOW_TOKENS` and `computeAutoCompactPercent` re-exports;
  - `ContextPanel.resolveThresholdColor` and `SettingsModal.resolveQuotaThresholdColor`;
  - the inline thresholds in `StatusLine` / `quota-format`.

- [ ] **Step 1: Write failing tests**
  - `normalizeTurnUsage({ inputTokens: -1, outputTokens: 5 })` → `{ outputTokens: 5 }`.
  - `normalizeTurnUsage("x")` → `null`; `normalizeTurnUsage(undefined)` → `undefined`.
  - `turnTotalTokens({ inputTokens: 10, outputTokens: 5, thoughtTokens: 2 })` → `17`.
  - `turnTotalTokens({ totalTokens: 40, inputTokens: 10 })` → `40`.
  - `severityColor(95)` → `"red"`, `severityColor(80)` → `"yellow"`, `severityColor(79)` → `undefined`.
- [ ] **Step 2: Run** `npx vitest run tests/acp/usage.test.ts tests/ui/token-format.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the modules, repoint every importer, and delete the copies listed above.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass. Rendered text in the `/context`, `/usage` and StatusLine tests is unchanged.
- [ ] **Step 5: Commit** `refactor: single usage normalization and token formatting module`

---

### Task R4: Parse the auto-compact override once; the UI shows the launch-time value

**Review source:** Batch 5B review #2 (raw string re-parsed in about 6 places, the live config value shown while agy uses the launch value, positional `undefined` for `now`) and #6 (`local-config` normalizes three times; default literal written 3×).

**Intentional behavior change:** after editing the threshold in `/config`, every percentage keeps using the window `agy acp` was launched with until restart. Today the UI switches immediately while agy does not.

**Files:**
- Modify: `src/store/auto-compact.ts`, `src/store/local-config.ts`, `src/acp/client.ts`, `src/cli.ts`, `src/ui/App.tsx`, `src/ui/StatusLine.tsx`, `src/ui/ContextPanel.tsx`, `src/ui/SettingsModal.tsx`, `src/ui/slash-commands.ts`
- Test: `tests/store/auto-compact.test.ts`, `tests/store/local-config.test.ts`, `tests/acp/client.test.ts`, `tests/cli-flags.test.ts`, `tests/ui/settings-modal.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `src/store/auto-compact.ts`:
  - `resolveAutoCompactWindow(modelWindowSize: number, override: ParsedAutoCompactOverride | null): { windowTokens; label; isOverride }`
  - `computeAutoCompactPercent(used: number, windowTokens: number): number` — `0` when `windowTokens <= 0`.
  - `parseAutoCompactOverride` is unchanged. `isValidAutoCompactOverride` is deleted.
- `AcpClientOptions.autoCompactOverride?: ParsedAutoCompactOverride` — the client uses `.normalized` for the env and never re-parses.
- `cli.ts` computes `const launchAutoCompact = parseAutoCompactOverride(localConfigStore.get().autoCompactOverride)` once. It passes that to `createClient` and to `<App launchAutoCompact={launchAutoCompact} />`.
- `<App />`, `StatusLine`, `ContextPanel` and `SettingsModal` take `launchAutoCompact: ParsedAutoCompactOverride | null` for every percentage. `SettingsModal`'s Config row shows `Applies on next launch` whenever `localConfig.autoCompactOverride !== launchAutoCompact?.normalized`.
- `formatUsageText(session: SessionState, options: { quotaState?: QuotaViewState | null; now?: number; autoCompact?: ParsedAutoCompactOverride | null }): string` (only if it still has a caller after 5B Task 4; otherwise delete it).
- `src/store/local-config.ts`:
  - One field table drives both normalization and the setters: `const FIELDS = { quotaEnabled: { default: true, parse: bool }, stickyHeader: { default: true, parse: bool }, defaultEffort: { parse: isValidEffortLevel }, autoCompactOverride: { parse: (v) => parseAutoCompactOverride(v)?.normalized } }`.
  - `normalizeLocalConfig(raw)` is called once, in `update`.
  - Defaults come from `normalizeLocalConfig({})`.
  - Setters become `update({ key: value })`, where `undefined` deletes the key and an invalid value keeps the previous one (today's setter behavior).

- [ ] **Step 1: Write failing tests**
  - `computeAutoCompactPercent(300_000, 600_000) === 50`.
  - `resolveAutoCompactWindow(200_000, parseAutoCompactOverride("600K"))` clamps to `200_000`.
  - `local-config`:
    - `setAutoCompactOverride("150%")` keeps the previous value;
    - `setDefaultEffort("bogus")` keeps the previous effort;
    - hand-edited JSON `{ "autoCompactOverride": "off" }` loads as absent.
  - Client: `env.AGY_CLI_AUTO_COMPACT_OVERRIDE === "600K"` when given a parsed `600K`.
  - **Review Focus 4 (`app-integration`):**
    - launch with `600K`, `usage_update { used: 300_000, size: 1_048_576 }` → StatusLine `Ctx: 50%`;
    - change it to `80%` via the Settings Config tab → StatusLine still `Ctx: 50%`, and the Config row shows `Applies on next launch`.
- [ ] **Step 2: Run** the listed test files — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the signatures above and delete every `localConfigStore?.get().autoCompactOverride` read in `App.tsx`.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(config): parse auto-compact once and display the launch-time window`

---

### Task R5: Stats as append-only `stats.jsonl`; the store emits raw turn facts

**Review source:** Batch 5B review #3 (stats logic in `SessionStore.completeTurn`, double `try/catch`, lost-update race, O(n) synchronous rewrite per turn, two-pass sanitize with 6 casts). **Requires Decision D1.**

**Intentional behavior change:** the file becomes `$XDG_STATE_HOME/supergravity/stats.jsonl`. On first load, an existing `stats.json` is imported once and left on disk untouched.

**Files:**
- Modify: `src/store/local-stats.ts`, `src/store/state-dir.ts`, `src/store/session-store.ts`, `src/cli.ts`
- Test: `tests/store/local-stats.test.ts`, `tests/store/state-dir.test.ts`, `tests/store/session-store.test.ts`, `tests/cli-flags.test.ts`

**Interfaces:**
- `src/store/session-store.ts`:
  - `export interface TurnCompletedEvent { ts: number; sessionId: string; modelId: string; effort: string; usage: TurnUsage }`
  - `SessionStoreOptions.onTurnCompleted?: (event: TurnCompletedEvent) => void` — called when `usage` is truthy, inside the store's single `try/catch`. The store no longer imports from `local-stats`.
- `src/store/local-stats.ts`:
  - `export function toTurnStatRecord(event: TurnCompletedEvent): TurnStatRecord` — uses `turnTotalTokens` (R3).
  - `sanitizeTurnRecord(raw: unknown): TurnStatRecord | null` — one pass with `isFiniteNonNegative` (R1), no `as number` casts.
  - `resolveStatsPath()` → `<stateDir>/stats.jsonl`. `resolveLegacyStatsPath()` → `<stateDir>/stats.json`.
  - `loadLocalStats(filePath)` reads one JSON record per line and skips malformed lines (including a truncated last line). If the `.jsonl` file is missing and the legacy `stats.json` exists, it imports the legacy array and writes it once via `writeFileAtomic` (R1).
  - `appendLocalStat(record, filePath)` does `mkdir 0o700`, then `fs.openSync(filePath, "a", 0o600)`, then a single `fs.writeSync` of `JSON.stringify(record) + "\n"`, then close. There is no read-before-write.
  - `createLocalStatsStore(filePath).recordTurn(event)` appends, pushes the record onto the in-memory array (new array reference for `useSyncExternalStore`), and notifies listeners.
  - `saveLocalStats` is deleted.
- `cli.ts` passes `onTurnCompleted: (event) => statsStore.recordTurn(event)` (no second `try/catch`).

- [ ] **Step 1: Write failing tests**
  - **Review Focus 3:**
    - two stores on one temp `stats.jsonl` each `recordTurn` 3 times, interleaved → a fresh `loadLocalStats` returns 6 records;
    - a file whose last line is `{"ts":1,` loads its valid lines only.
  - Legacy import: a `stats.json` array of 2 records and no `.jsonl` → `loadLocalStats` returns 2, creates `stats.jsonl` with mode `0o600`, and leaves `stats.json` byte-identical.
  - `session-store`: `onTurnCompleted` receives `{ sessionId, modelId, effort, usage }` with the raw usage, and a throwing callback does not break `completeTurn`.
- [ ] **Step 2: Run** `npx vitest run tests/store/local-stats.test.ts tests/store/session-store.test.ts tests/store/state-dir.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass. The `summarizeStats` and `computeEffortMultiplier` tests are unchanged.
- [ ] **Step 5: Commit** `refactor(stats): append-only stats.jsonl and raw turn events from the store`

---

### Task R6: One ACP session-config parser; the store owns `SessionState` shapes

**Review source:** whole repo #1 (config parsing duplicated in client and store, fake `config_option_update` from `setModel` / `setConfigOption`) and #2 (the client builds empty sessions and flushes turns itself).

**Files:**
- Create: `src/acp/session-config.ts`
- Modify: `src/acp/client.ts`, `src/store/session-store.ts`, `src/types/acp.ts`
- Test: `tests/acp/session-config.test.ts` (create), `tests/acp/client.test.ts`, `tests/store/session-store.test.ts`

**Interfaces:**
- `src/types/acp.ts` gains `export interface SessionMetadata { modelId; availableModels; modeId; availableModes; thoughtLevel; availableThoughtLevels; modelThoughtLevels? }`, moved from `client.ts`.
- `src/acp/session-config.ts`:
  - `export function parseSessionConfig(configOptions: unknown): Partial<SessionMetadata>` — one `flattenSelectOptions` and one category resolver (`category` or `id` ∈ `mode | model | thought_level | thoughtLevel`). A `model` option without `thought_level` sets `thoughtLevel: ""` and `availableThoughtLevels: []`.
  - `export function extractSessionMetadata(response: RawSessionSetupResponse, base?: Partial<SessionMetadata>): SessionMetadata` — moved from `client.ts`, built on `parseSessionConfig`.
- `src/store/session-store.ts`:
  - `export function createSessionState(sessionId: string, cwd: string, metadata?: Partial<SessionMetadata>): SessionState` — the single empty-session literal.
  - `applyConfig(sessionId: string, patch: Partial<SessionMetadata>): void` — the typed setter for local config changes.
  - `finishLoad(sessionId: string, metadata: SessionMetadata, options: { replayed: boolean }): void` — does today's post-`session/load` merge. When not replayed: flush a contentful active turn and set status `idle`. When replayed and status is `error`: set `idle` and clear `errorMessage`. Uses the store's own `flushActiveTurn`.
  - `applyConfigOptionsUpdate` uses `parseSessionConfig`, plus the scalar fallbacks (`configId`/`value`, `modeId`, `currentModeId`, `modelId`, `currentModelId`, `thoughtLevel`).
- `src/acp/client.ts`:
  - `createSession` → `store.upsertSession(createSessionState(id, cwd, extractSessionMetadata(response)))`.
  - `loadSessionInternal` → `createSessionState(...)` for new sessions and `store.finishLoad(...)` after the response.
  - `setModel` → `store.applyConfig(id, { modelId })`.
  - `setConfigOption` → `store.applyConfig(id, parseSessionConfig(response.configOptions))` when present, else `applyConfig` with the single key mapped through the same category resolver.
  - The client no longer calls `applySessionUpdate` with invented payloads.

- [ ] **Step 1: Write failing tests**
  - `parseSessionConfig` with grouped options (nested `options` arrays) flattens them.
  - **Review Focus 2:**
    - `[ { id: "model", type: "select", currentValue: "gemini-pro-orchestrator", options: [...] } ]` → `thoughtLevel: ""`, `availableThoughtLevels: []`;
    - `store.applyConfig(id, { modelId: "x" })` leaves `thoughtLevel` unchanged.
  - **Review Focus 1 (client tests):**
    - kill the mock child mid-turn → the in-flight session becomes `interrupted` with exactly one system notice;
    - recovery reloads only non-closed sessions;
    - replayed `agent_message_chunk`s during the reload do not duplicate entries.
  - Spy on `store.applySessionUpdate` during `setModel` / `setConfigOption`: never called.
- [ ] **Step 2: Run** `npx vitest run tests/acp tests/store/session-store.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the interfaces and delete the duplicated helpers in both files.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(acp): single session-config parser and store-owned session shapes`

---

### Task R7: Session-update handler table & ask-question helpers

**Review source:** whole repo #3 (the ~280-line `applySessionUpdate` if-chain) and #4 (`App.findPendingAskQuestions` duplicates the store's ask-question detection).

**Files:**
- Create: `src/store/session-updates.ts`, `src/store/ask-question.ts`
- Modify: `src/store/session-store.ts`, `src/ui/App.tsx`
- Test: `tests/store/session-updates.test.ts`, `tests/store/ask-question.test.ts` (create), `tests/store/session-store.test.ts`

**Interfaces:**
- `src/store/session-updates.ts`:
  - `export interface UpdateContext { nextEntryId(): string }`
  - `export type SessionUpdateHandler = (session: SessionState, update: Record<string, unknown>, ctx: UpdateContext) => SessionState | null` — `null` means no change.
  - `export const SESSION_UPDATE_HANDLERS: Readonly<Record<string, SessionUpdateHandler>>` with keys `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `available_commands_update`, `usage_update`, `current_mode_update`, `config_option_update`, `session_info_update`. The bodies move from today's branches. `prepareActiveTurn`, `flushActiveTurn`, `appendTurnBlock`, `mergeToolCallRecord` and `deriveInFlightStatus` move here as pure functions.
- `SessionStore.applySessionUpdate` becomes: unwrap, look up the handler, call it, then `commitSession` once when the result is non-null.
- `src/store/ask-question.ts`:
  - `isAskQuestionToolCall`
  - `findLastPendingAskQuestion(toolCalls)`
  - `findPendingAskQuestions(session: SessionState | null): AskQuestionItem[] | null` (moved from `App.tsx`)
  - `extractQuestions`

- [ ] **Step 1: Write failing tests** — one test per handler key, calling the pure handler directly: input session + update → expected session or `null`. Port today's branch-level cases from `session-store.test.ts`. Add `findPendingAskQuestions` cases moved from `app-integration.test.tsx`.
- [ ] **Step 2: Run** `npx vitest run tests/store` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the table and helpers. Delete the inline branches and `App.findPendingAskQuestions`.
- [ ] **Step 4: Verify** `wc -l src/store/session-store.ts` is < 700. Then run `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(store): session-update handler table and shared ask-question helpers`

---

### Task R8: Transcript `blocks` as the single ordered source

**Review source:** whole repo #5 (assistant content stored twice, two `ChatStream` render paths).

**Files:**
- Modify: `src/types/acp.ts`, `src/store/session-updates.ts`, `src/store/session-store.ts`, `src/ui/ChatStream.tsx`
- Create: `tests/helpers/entries.ts`
- Test: `tests/ui/chat-stream.test.tsx`, `tests/store/session-updates.test.ts`, plus every test that builds assistant `TranscriptEntry` literals

**Interfaces:**
- `TranscriptEntry`:
  - `blocks: TurnBlock[]` becomes required (`[]` for user and system entries).
  - `thought` is removed.
  - `text` stays: for assistant entries it is the concatenation of `text` blocks, maintained only by the `agent_message_chunk` handler. It is read for choice stripping, titles and Batch 8 `/copy`.
- `hasTurnContent(entry)` → `entry.text.length > 0 || entry.blocks.length > 0 || entry.toolCalls.length > 0`.
- `ChatStream.TranscriptEntryView` keeps only the blocks render path. The fallback branch (thought + text + tool list) is deleted.
- `tests/helpers/entries.ts`: `export function assistantEntry(partial: Partial<TranscriptEntry> & { text?: string; thought?: string }): TranscriptEntry` — builds `blocks` from `thought`/`text`/`toolCalls` in that order, so old fixtures port mechanically.

- [ ] **Step 1: Write failing tests**
  - An assistant entry with `blocks: [thought, text]` renders `ThoughtBlock` then the text.
  - An entry with `blocks: []` and one tool call renders its pill (pins the deleted fallback's last unique case).
  - A resumed-history assistant entry built only from `agent_message_chunk` replay renders identically to a live one.
- [ ] **Step 2: Run** `npx vitest run tests/ui/chat-stream.test.tsx tests/store` — Expected: new tests FAIL, or fail to typecheck.
- [ ] **Step 3: Implement** the type change, the handler updates and the deleted fallback. Port fixtures with `assistantEntry`.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(transcript): make turn blocks the single ordered source`

---

### Task R9: Decompose `App.tsx` — one `Overlay` value, slash handler table, layout hooks

**Review source:** Batch 5B review #1 (overlay flags closed by hand in about 7 places) and whole repo #4 (1185-line `App.tsx`, ~150-line slash chain, embedded `SessionSwitcherOverlay`, magic layout constants).

**Files:**
- Create: `src/ui/app/overlay.ts`, `src/ui/app/OverlayHost.tsx`, `src/ui/app/slash-dispatch.ts`, `src/ui/app/SessionsOverlay.tsx`, `src/ui/app/use-ctrl-c-exit.ts`, `src/ui/app/use-layout-budget.ts`, `src/ui/app/use-quota-after-turn.ts`
- Modify: `src/ui/App.tsx`, `src/ui/slash-commands.ts`
- Test: `tests/ui/app/overlay.test.ts`, `tests/ui/app/slash-dispatch.test.ts`, `tests/ui/app/use-layout-budget.test.ts` (create), `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `src/ui/app/overlay.ts`:
  - `export type Overlay = { kind: "picker"; picker: PickerKind } | { kind: "context" } | { kind: "settings"; tab: SettingsTab } | { kind: "sessions"; focus: "open" | "resume"; resumeFilter?: string };`
  - `export function isBlockingOverlay(overlay: Overlay | null): boolean` — `true` for every non-null overlay. It is used by `hasOverlay` and the Ctrl+C context.
- `<App />` holds `const [overlay, setOverlay] = useState<Overlay | null>(null)`. Every opener is `setOverlay({...})`; every closer is `setOverlay(null)`. `switcherOptions`, `activePicker`, `contextPanelOpen` and the settings flag from 5B are deleted.
- `src/ui/app/OverlayHost.tsx`: `export function OverlayHost(props: { overlay: Overlay; ...render deps }): React.JSX.Element` — a single `switch (overlay.kind)`, preserving today's precedence relative to `PermissionModal` / `AskQuestionPicker`.
- `src/ui/app/slash-dispatch.ts`:
  - `export interface SlashContext { session: SessionState; store: SessionStore; client: AcpClientLike; quotaManager?: QuotaManager; workspaceRoot: string; openOverlay(o: Overlay): void; setBannerError(msg: string | null): void; }`
  - `export type SlashHandler = (ctx: SlashContext, args: string) => void;`
  - `export const LOCAL_SLASH_HANDLERS: Readonly<Record<string, SlashHandler>>` — one entry per local command (`clear`, `new`, `help`, `usage`, `quota`, `context`, `config`, `rename`, `color`, …). Picker commands map to `openOverlay({ kind: "picker", picker })`. `resume` is handled before the active-session check, as today. `/compact` is not a local handler: it returns `"forward"`, and the 5B before/after feedback tracking stays in the forward path (`App`'s send function).
  - `export function dispatchSlash(ctx: SlashContext, slash: ParsedSlash): "handled" | "forward" | "unknown"`.
- `src/ui/app/SessionsOverlay.tsx`: today's `SessionSwitcherOverlay`, moved unchanged.
- Hooks:
  - `useCtrlCExit({ exitWindowMs, overlayOpen, askOpen, promptRef, askRef })` → `{ exitNotice }`.
  - `useLayoutBudget({ rows, hasMessages, hasOverlay, hasError, mascotFitsWidth, pendingPermission, bannerRows })` → `{ compactHeader, showHeaderMascot, headerRows, overlayBudgetRows, permissionDetailRows }`. The named constants move here with their comments.
  - `useQuotaAfterTurn(activeSession, quotaManager)`.

- [ ] **Step 1: Write failing tests**
  - `slash-dispatch`: every `LOCAL_SLASH_COMMANDS` name without `pickerKind` has a handler; every `pickerKind` command opens that picker; an unadvertised `/foo` → `"unknown"`; an advertised one → `"forward"`.
  - `use-layout-budget`: pure-function cases copied from today's `layout.test.tsx` expectations (12, 16 and 24 rows, with and without an overlay).
  - **Review Focus 5 (`app-integration`):**
    - open `/context`, then `/model` → only `ModelPicker` is rendered;
    - Ctrl+C with `/config` open does not clear a typed draft;
    - a permission request arriving while `/context` is open is rendered exactly as before this task (snapshot the frame before the refactor and assert equality).
- [ ] **Step 2: Run** `npx vitest run tests/ui/app tests/ui/app-integration.test.tsx` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the modules and shrink `App.tsx` to wiring.
- [ ] **Step 4: Verify** `wc -l src/ui/App.tsx` is < 600. Then run `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(app): single Overlay state, slash handler table and layout hooks`

---

### Task R10: One `fitLayout` helper; `SettingsModal` split per tab; occupancy grid as data

**Review source:**
- Batch 5B review #5: the EffortPicker tier table.
- Batch 5B review #6: the glyph-encoded grid.
- Whole repo #9: five height-fitting engines.
- New: `SettingsModal.tsx` was 1431 lines when this plan was written (created from 0 lines).

**Files:**
- Create: `src/ui/fit-layout.ts`, `src/ui/settings/StatusTab.tsx`, `src/ui/settings/ConfigTab.tsx`, `src/ui/settings/UsageTab.tsx`, `src/ui/settings/StatsTab.tsx`, `src/ui/settings/heatmap.ts`
- Modify: `src/ui/EffortPicker.tsx`, `src/ui/ContextPanel.tsx`, `src/ui/slash-menu-layout.ts`, `src/ui/SettingsModal.tsx`, `src/store/local-stats.ts`
- Test: `tests/ui/fit-layout.test.ts`, `tests/ui/heatmap.test.ts` (create), `tests/ui/effort-picker.test.tsx`, `tests/ui/context-panel.test.tsx`, `tests/ui/settings-modal.test.tsx`, `tests/ui/config-picker.test.tsx`, `tests/ui/model-picker.test.tsx`

**Interfaces:**
- `src/ui/fit-layout.ts`: `export function fitLayout<L>(candidates: readonly L[], measureRows: (layout: L) => number, budget: number | undefined): L` — returns `candidates[0]` when `budget` is undefined or non-finite, else the first candidate whose `measureRows` is ≤ `max(1, floor(budget))`, else the last candidate.
- `EffortPicker`: candidates are written as changes from the full layout (`{ ...full, showSpacers: false }`, …), and `measureRows` is one function derived from the same flags the JSX reads. The conditional multiplier tier becomes an ordinary candidate.
- `ContextPanel`: uses `fitLayout` in place of its local `find`.
- `buildOccupancyGrid(...)` returns `GridCell[][]` with `type GridCell = "used" | "threshold" | "free"`. `OccupancyGridRow` maps cells to glyph and color directly, with no glyph decoding.
- `resolvePickerChromeLayout`: tiers 1–4 become candidates with `measureRows = chromeRows + 3` (minimum list rows), then `maxVisibleItems` is computed from the chosen chrome. The ultra-tight tiers (budget ≤ 3) stay explicit. Output stays identical for every existing test.
- `SettingsModal.tsx` keeps only the tab bar, outer layout and input routing (< 400 lines). Each `*TabView` moves to `src/ui/settings/`.
- `heatmap.ts` takes `buildHeatmapGrid` and `intensityGlyph`. Its date-key helpers are deleted in favor of `formatLocalDateKey` exported from `local-stats.ts`.

- [ ] **Step 1: Write failing tests**
  - `fitLayout([a,b,c], m, 5)` picks the first fitting candidate; `undefined` budget → `a`; nothing fits → `c`.
  - `buildOccupancyGrid(500, 1000, 800, 10, 1)` → `["used"×5, "free"×3, "threshold", "free"]`.
  - `heatmap` cases ported from `settings-modal.test.tsx`.
- [ ] **Step 2: Run** `npx vitest run tests/ui/fit-layout.test.ts tests/ui/heatmap.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** and migrate the four call sites and the SettingsModal split. All existing picker, panel and modal layout tests must pass unchanged (they are the contract for the 12–24 row terminals).
- [ ] **Step 4: Verify** that every file under `src/ui/` is < 1000 lines and `SettingsModal.tsx` is < 400. Then run `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(ui): shared fitLayout, per-tab settings modules and data occupancy grid`

---

### Task R11: `runAgyCommand`, startup errors, and the `client.ts` split

**Review source:** whole repo #10 (bounded `agy` subcommand runners written twice; Batch 8.5 would add a third), #7 (auth detection in both `client.ts` and `cli.ts`), and the 1388-line `client.ts`.

**Files:**
- Create: `src/acp/agy-command.ts`, `src/acp/startup-errors.ts`, `src/acp/agy-process.ts`
- Modify: `src/acp/client.ts`, `src/acp/quota.ts`, `src/cli.ts`
- Test: `tests/acp/agy-command.test.ts`, `tests/acp/startup-errors.test.ts` (create), `tests/acp/client.test.ts`, `tests/acp/quota.test.ts`, `tests/cli-flags.test.ts`

**Interfaces:**
- `src/acp/agy-command.ts`:
  - `export interface AgyCommandOptions { timeoutMs?: number; output: { maxBytes: number; onOverflow: "tail" | "fail" }; env?: NodeJS.ProcessEnv; spawnImpl?: typeof spawn; killGraceMs?: number }`
  - `export type AgyCommandResult = { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } | { kind: "timeout" } | { kind: "overflow" } | { kind: "spawn_error"; error: unknown };`
  - `export function runAgyCommand(args: readonly string[], options: AgyCommandOptions): { promise: Promise<AgyCommandResult>; abort(): void }` — stdio `["ignore","pipe","pipe"]`, settle once, SIGTERM→SIGKILL on timeout/overflow/abort, and the 25 ms exit-without-close fallback from `checkAgyAvailability`.
- `checkAgyAvailability` → `runAgyCommand(["acp","--help"], { output: { maxBytes: 4096, onOverflow: "tail" } })`.
- `probeAgyQuota` → `runAgyCommand(["usage","--json"], { timeoutMs: QUOTA_TIMEOUT_MS, output: { maxBytes: QUOTA_MAX_OUTPUT_BYTES, onOverflow: "fail" }, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" } })`. The existing result mapping stays.
- `src/acp/startup-errors.ts`: `isAuthError(error, stderrText?)`, `formatStartupError(error, stderrText?)` and `AUTH_MESSAGE`. `cli.formatCliStartupError` delegates to them, and the cli's own `AUTH_ERROR_RE` / `isAuthStartupError` are deleted.
- `src/acp/agy-process.ts`: `terminateChild`, `teardownChildAndConnection`, `createLoggedStream`, `appendTail`.
- `client.ts` deletes the `IMAGES_UNSUPPORTED_MESSAGE` re-export; importers use `input/clipboard.ts`.

- [ ] **Step 1: Write failing tests**
  - `runAgyCommand` with a fake spawn covers:
    - exit 0 with stdout;
    - timeout → `{kind:"timeout"}`, and SIGKILL after the grace period;
    - overflow `fail` → `{kind:"overflow"}`;
    - overflow `tail` keeps the last `maxBytes` characters;
    - a spawn throw → `spawn_error`;
    - `exit` without `close` settles within 25 ms.
  - `formatStartupError({ code: -32000 })` contains `agy acp --login`.
  - `formatCliStartupError` produces the same messages as today's cases in `cli-flags.test.ts`.
- [ ] **Step 2: Run** `npx vitest run tests/acp tests/cli-flags.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** and migrate. The quota policy env and limits are unchanged.
- [ ] **Step 4: Verify** `wc -l src/acp/client.ts` is < 900. Then run `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(acp): bounded runAgyCommand, shared startup errors and client split`

---

### Task R12: Dead branches, duplicated `Header` JSX, import paths

**Review source:** whole repo Medium items.

**Files:**
- Modify: `src/ui/ConfigPicker.tsx`, `src/ui/App.tsx` (or `src/ui/app/OverlayHost.tsx`), `src/ui/Header.tsx`, `src/ui/PromptInput.tsx`, `src/ui/slash-commands.ts`, and the importers of `PickerKind` / `IMAGES_UNSUPPORTED_NOTICE`
- Test: `tests/ui/config-picker.test.tsx`, `tests/ui/header-layout.test.tsx`, `tests/ui/prompt-images.test.tsx`

**Interfaces:**
- `ConfigPickerProps.kind: "mode" | "color"`. The `model` and `thought_level` cases of `getPickerMeta` and the `onSelectModel` prop are deleted (`App` routes those kinds to `ModelPicker` / `EffortPicker`).
- `Header.tsx`: `function HeaderTitleRow({ displayTitle, accentColor, statusMeta }): React.JSX.Element`, shared by the compact and full layouts.
- `PickerKind` is imported from `slash-commands.ts` everywhere. `PromptInput` stops re-exporting it. `IMAGES_UNSUPPORTED_NOTICE` is deleted in favor of `IMAGES_UNSUPPORTED_MESSAGE` from `input/clipboard.ts`.

- [ ] **Step 1: Update tests:**
  - delete the `config-picker` cases for `kind="model"` / `"thought_level"`;
  - add a `header-layout` assertion that the compact and full layouts render the same title text and status label for the same session.
- [ ] **Step 2: Run** `npx vitest run tests/ui/config-picker.test.tsx tests/ui/header-layout.test.tsx` — Expected: the new assertion FAILS before the shared row exists (or passes, which proves equivalence).
- [ ] **Step 3: Implement** the deletions and the shared row.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 5: Commit** `refactor(ui): remove dead picker branches, share header title row, canonical imports`

---

### Task R13: Sync docs and amend the Batch 6 plan

**Files:**
- Modify: `AGENTS.md`, `docs/superpowers/plans/PROJECT_SCOPE.md`, `docs/superpowers/plans/ROADMAP.md`, `docs/superpowers/plans/BUGS_FIXED.md`, `docs/superpowers/plans/BATCH_6_PLAN.md`

- [ ] **Step 1: Update docs**
  - **`AGENTS.md` Map:**
    - add `src/util/`, `src/domain/models.ts`;
    - add `acp/session-config.ts`, `acp/usage.ts`, `acp/agy-command.ts`, `acp/startup-errors.ts`, `acp/agy-process.ts`;
    - add `store/atomic-file.ts`, `store/session-updates.ts`, `store/ask-question.ts`;
    - add `ui/app/*`, `ui/settings/*`, `ui/fit-layout.ts`, `ui/token-format.ts`;
    - add the layering rule (`ui → store/acp → domain/util`, no `ui` imports below `ui`) and the < 1000-line rule.
  - **`PROJECT_SCOPE.md`:** `stats.jsonl` (append-only, one-time legacy import), and auto-compact percentages using the launch-time value with `Applies on next launch`.
  - **`ROADMAP.md`:** add a "Refactor R" entry under Already Done (between 5B and 6), and change the `stats.json` mentions in the guardrails and in §5.4 to `stats.jsonl`.
  - **`BUGS_FIXED.md`:** record the stats lost-update race (R5) and the auto-compact display mismatch (R4) with their commits.
  - **`BATCH_6_PLAN.md`:** it is already written against this plan's layout (`Overlay` kind `"sessions"`, `src/ui/app/*`, `slash-dispatch.ts`, `HeaderTitleRow`, `SESSION_UPDATE_HANDLERS`, `runAgyCommand`, `src/ui/settings/*`, the `local-config` field table). Only check that every module and function name it uses matches what R1–R12 actually produced, and fix any name that drifted.
- [ ] **Step 2: Run** `npm test && npx tsc --noEmit` — Expected: all pass.
- [ ] **Step 3: Commit** `docs: record Refactor R and align Batch 6 plan with new module layout`
