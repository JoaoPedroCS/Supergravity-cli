# Supergravity-cli Batch 3 (Rename, Quota Used %, Mode Bar) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename Anti-Friction to Supergravity (`supergravity-cli` / `sgy`) with safe state migration, add policy-safe account quota visibility displaying **% used** for both Gemini and Claude/GPT models via `agy usage --json`, and add a Claude Code-style permissions mode bar directly below the prompt input with `Shift+Tab` cycling.

**Architecture:** Six self-contained tasks built on the existing React 19 / Ink 8 / `SessionStore` / `AcpClient` architecture. State paths and local preferences are centralized under `~/.local/state/supergravity/` with a one-time non-destructive migration from `anti-friction`. Account quota runs exclusively via Google's first-party `agy usage --json` subcommand behind a single-flight, rate-limited `QuotaManager` that converts `remaining_fraction` to `usedPercent` (`100 - remaining%`) without touching agy credentials or internal files. Mode switching reuses `AcpClient.setConfigOption(sessionId, "mode", nextModeId)` driven by a dedicated 1-row `<ModeBar />` and `Shift+Tab` in `PromptInput`.

**Tech Stack:** Node 24+, TypeScript 7 (ESM), React 19, Ink 8, `@agentclientprotocol/sdk` 2.12+, Vitest + `ink-testing-library`.

**Spec:** Approved design decisions from brainstorming (2026-12-06), superseding the draft `Fix_Batch_3.md` (items #48–#56; #57 deferred). Baseline verified live on `agy v1.5.25`.

---

## Global Constraints

- **Project naming (Option A, approved 2026-12-06):**
  - npm package: `supergravity-cli`
  - GitHub repository: `JoaoPedroCS/Supergravity-cli`
  - CLI binaries: `sgy` (primary, shown in `--help`) and `supergravity-cli` (long alias; avoids clashing with the unrelated `supergravity` npm package)
  - TUI display title: `Supergravity`
  - State directory: `$XDG_STATE_HOME/supergravity/` (fallback `~/.local/state/supergravity/`), mode `0o700`
  - Env var: `SUPERGRAVITY_DEBUG=1`, reading `ANTI_FRICTION_DEBUG=1` as fallback for one release
  - ACP client identity: `supergravity-cli`, internal notification method `_supergravity/session_update`
- **Google `agy` policy & privacy invariants:**
  - Use **only** the first-party documented subcommand `agy usage --json` (introduced in agy `1.5.22`).
  - Always pass `AGY_CLI_DISABLE_AUTO_UPDATE=true` (lowercase `true`) and `BROWSER=false` so probing never triggers auto-updates or browser login flows.
  - Never read agy's OAuth tokens, OS keyring, or `~/.gemini/antigravity*` conversation/credential files (item #57 is explicitly deferred out of this batch).
  - Enforce a 30 s timeout, 1 MiB output cap, single in-flight probe, minimum 5-minute background refresh cadence (1-minute minimum after a completed turn), and `/quota off` opt-out.
- **Usage inversion (approved 2026-12-06):**
  - Convert every bucket's `remaining_fraction` (`0..1`) into `usedFraction = clamp(1 - remaining_fraction, 0, 1)` and `usedPercent = Math.round(usedFraction * 100)`.
  - Display `% used` for **both** Gemini and Claude/GPT groups across `/quota`, `/usage`, and `StatusLine`.
  - Flip severity thresholds for `% used`: **yellow** at `>= 80% used`, **red** at `>= 95% used`, **dim** when stale (> 10 minutes old).
- **Existing project invariants (from `AGENTS.md`):**
  - `clientCapabilities: {}`; zero prompt overhead (mode cycling uses `session/set_config_option`).
  - Unknown `/commands` never reach agy.
  - Never delete agy's disk history.
  - Files in state dir use `0o700` dir / `0o600` files (atomic rename for JSON, `O_EXCL` for debug logs).
  - Work directly on `master`; never create branches or worktrees; one commit per task; never add `Co-Authored-By` or AI attribution.
  - Never create `CLAUDE.md`; update `AGENTS.md` instead.
  - Run `npm test` and `npx tsc --noEmit` before every commit.

## Review Focus

1. **Both state directories exist on startup (`anti-friction` and `supergravity`):** keep `supergravity` untouched, never delete `anti-friction`, and log a one-line warning when debug logging is enabled — pinned in Task 1 & Task 2.
2. **Unused epoch reset time (`1970-01-01T00:00:00Z`) and malformed/NaN `remaining_fraction`:** unused buckets must render `0% used (not started)` (never a negative countdown), and non-finite or missing fractions must be rejected rather than rendering `NaN%` — pinned in Task 3 & Task 4.
3. **Rapid `Shift+Tab` presses, active draft/image chips, or open overlays:** mode cycling must guard against overlapping in-flight requests, preserve typed text and `[Image #N]` chips, ignore `Shift+Tab` while any modal/picker/switcher is open, and never break plain `Tab` slash completion — pinned in Task 5.
4. **Slow, hanging, or overlapping `agy usage --json` probes during exit:** concurrent calls must share one in-flight child, timeout/cap must kill the child (`SIGTERM` → `SIGKILL`), and `dispose()` on TUI exit must terminate any active probe without orphan processes or unhandled rejections — pinned in Task 3.
5. **Older `agy` (< 1.5.22) where `agy acp --help` omits a version string:** stderr matching `unexpected argument "usage"` must classify as `too_old`, display `"Quota needs agy 1.5.22 or newer. Run \`agy update\`."` in `/quota`, stop further background polling, and show nothing for quota in `StatusLine` — pinned in Task 3 & Task 4.

---

## File Structure

**New files:**
- `src/store/state-dir.ts` — XDG state directory resolution (`supergravity`), legacy path resolution (`anti-friction`), and one-time non-destructive startup migration.
- `src/store/local-config.ts` — Atomic `0o600` store for `~/.local/state/supergravity/config.json` (`{ quotaEnabled: boolean }`).
- `src/acp/quota.ts` — Policy-safe `agy usage --json` prober, strict output parser (inverting `remaining_fraction` → `usedPercent`), and cached/deduplicated `QuotaManager`.
- `src/ui/quota-format.ts` — Pure formatters for `/quota`, `/usage`, and compact `StatusLine` used-% summaries + reset/staleness labels.
- `src/ui/ModeBar.tsx` — 1-row permissions mode bar directly under `PromptInput` (`▸▸ bypass permissions on (shift+tab to cycle)`).
- `README.md` — Project documentation for Supergravity (`supergravity-cli` / `sgy`).
- `tests/fixtures/agy-usage-sample.json` — Sanitized `agy 1.5.25` `agy usage --json` fixture.
- `tests/store/state-dir.test.ts`, `tests/store/local-config.test.ts`, `tests/cli-flags.test.ts`, `tests/acp/quota.test.ts`, `tests/ui/quota-ui.test.tsx`, `tests/ui/mode-bar.test.tsx`.

**Modified files:**
- `package.json`, `package-lock.json` — Rename package to `supergravity-cli`, bins `sgy` + `supergravity-cli`, repo URLs.
- `src/cli.ts` — `--help`/`-h`, `--version`/`-v`, startup migration, `localConfigStore` + `QuotaManager` lifecycle, Supergravity log strings.
- `src/acp/debug-log.ts` — Use `resolveStateDir()`, `SUPERGRAVITY_DEBUG=1` with `ANTI_FRICTION_DEBUG=1` fallback.
- `src/acp/client.ts` — Export `compareSemver`, rename client identity/errors to Supergravity / `supergravity-cli`.
- `src/store/local-session-meta.ts` — Use `resolveStateDir()` for `sessions.json`.
- `src/ui/Header.tsx`, `src/ui/Welcome.tsx` — Display title `Supergravity`.
- `src/ui/slash-commands.ts` — Add `/quota` command definition; integrate quota block into `formatUsageText`.
- `src/ui/StatusLine.tsx` — Render compact Gemini + Claude used-% quota segment on the right side.
- `src/ui/PromptInput.tsx` — Handle `Shift+Tab` (`onCycleMode`) before plain `Tab`.
- `src/ui/App.tsx` — Wire `QuotaManager`, `/quota` subcommands, post-turn quota refresh, `<ModeBar />`, `handleCycleMode`, and updated `BOTTOM_CHROME_ROWS = 5`.
- Existing tests referencing `"Anti-Friction"`, `anti-friction`, or bottom chrome row offsets.
- `AGENTS.md`, `docs/superpowers/plans/PROJECT_SCOPE.md`, `docs/superpowers/plans/BUGS_OPEN.md`, `docs/superpowers/plans/BUGS_FIXED.md`.

---

### Task 1: State Directory Migration & Local Config Store

**Files:**
- Create: `src/store/state-dir.ts`
- Create: `src/store/local-config.ts`
- Modify: `src/store/local-session-meta.ts:28-45`
- Modify: `src/acp/debug-log.ts:20-38`
- Test: `tests/store/state-dir.test.ts`
- Test: `tests/store/local-config.test.ts`
- Modify: `tests/store/local-session-meta.test.ts`
- Modify: `tests/acp/debug-log.test.ts`

**Interfaces:**
- Produces (`src/store/state-dir.ts`):
  - `resolveStateDir(env?: NodeJS.ProcessEnv, homeDir?: string): string` → `<stateHome>/supergravity`
  - `resolveLegacyStateDir(env?: NodeJS.ProcessEnv, homeDir?: string): string` → `<stateHome>/anti-friction`
  - `export type StateMigrationResult = { status: "migrated" | "already_new" | "conflict" | "none"; stateDir: string; legacyDir: string; warning?: string }`
  - `migrateLegacyStateDir(env?: NodeJS.ProcessEnv, homeDir?: string): StateMigrationResult`
- Produces (`src/store/local-config.ts`):
  - `export interface LocalConfig { quotaEnabled: boolean }`
  - `export interface LocalConfigStore { get(): LocalConfig; setQuotaEnabled(enabled: boolean): LocalConfig }`
  - `resolveConfigPath(env?: NodeJS.ProcessEnv, homeDir?: string): string` → `<stateHome>/supergravity/config.json`
  - `loadLocalConfig(filePath?: string): LocalConfig`
  - `saveLocalConfig(config: LocalConfig, filePath?: string): void`
  - `createLocalConfigStore(filePath?: string): LocalConfigStore`

- [ ] **Step 1: Write failing tests for state dir resolution, migration, and local config**

Create `tests/store/state-dir.test.ts` covering:
- `resolveStateDir` uses absolute `XDG_STATE_HOME` (`<xdg>/supergravity`) and falls back to `~/.local/state/supergravity` when unset, blank, or relative.
- `migrateLegacyStateDir`:
  1. **Old only:** `anti-friction/sessions.json` exists, `supergravity/` does not → renames directory to `supergravity/`, contents intact, returns `{ status: "migrated" }`, old dir gone.
  2. **New only:** `supergravity/sessions.json` exists, `anti-friction/` does not → untouched, returns `{ status: "already_new" }`.
  3. **Both exist (Review Focus #1):** both `anti-friction/sessions.json` and `supergravity/sessions.json` exist → keeps `supergravity/` content unchanged, leaves `anti-friction/` untouched, returns `{ status: "conflict", warning: expect.stringMatching(/anti-friction.*supergravity/i) }`.
  4. **Neither exists:** creates nothing eagerly, returns `{ status: "none" }`.

Create `tests/store/local-config.test.ts` covering:
- `resolveConfigPath` resolves to `<stateHome>/supergravity/config.json`.
- `loadLocalConfig` returns `{ quotaEnabled: true }` when missing, empty, invalid JSON, array, or non-boolean `quotaEnabled`.
- `saveLocalConfig` creates parent dir with mode `0o700` and writes `config.json` atomically with mode `0o600` (no leftover `.tmp` files).
- `createLocalConfigStore` persists `setQuotaEnabled(false)` and `setQuotaEnabled(true)` across reloads.

Update `tests/store/local-session-meta.test.ts` and `tests/acp/debug-log.test.ts` to assert:
- `resolveSessionsMetaPath` and `debugLogDirectory` resolve under `supergravity`.
- `isDebugEnabled` returns `true` for `--debug`, `SUPERGRAVITY_DEBUG=1`, and legacy fallback `ANTI_FRICTION_DEBUG=1`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/store/state-dir.test.ts tests/store/local-config.test.ts tests/store/local-session-meta.test.ts tests/acp/debug-log.test.ts`
Expected: FAIL (missing modules and old `anti-friction` paths).

- [ ] **Step 3: Implement `src/store/state-dir.ts` and `src/store/local-config.ts`, and update `local-session-meta.ts` and `debug-log.ts`**

- In `src/store/state-dir.ts`: resolve `stateHome` identically to `local-session-meta.ts` (`env.XDG_STATE_HOME?.trim()` when absolute, else `path.join(effectiveHome, ".local", "state")`). In `migrateLegacyStateDir`, check `fs.existsSync(legacyDir)` and `fs.existsSync(stateDir)`; when only `legacyDir` exists, run `fs.renameSync(legacyDir, stateDir)` and return `status: "migrated"`; when both exist, leave both untouched and return `status: "conflict"` with `warning: "Both legacy anti-friction and supergravity state directories exist; using supergravity and leaving anti-friction untouched."`.
- In `src/store/local-config.ts`: follow the exact atomic temp-file + `O_EXCL` (`0o600`) + `renameSync` pattern from `local-session-meta.ts` (parent dir `0o700`).
- In `src/store/local-session-meta.ts`: replace path resolution body with `path.join(resolveStateDir(env, homeDir), "sessions.json")`.
- In `src/acp/debug-log.ts`: `debugLogDirectory` delegates to `resolveStateDir(env)`. `isDebugEnabled` checks `argv.includes("--debug") || env.SUPERGRAVITY_DEBUG === "1" || env.ANTI_FRICTION_DEBUG === "1"`.

- [ ] **Step 4: Run targeted tests and full verification**

Run: `npx vitest run tests/store/state-dir.test.ts tests/store/local-config.test.ts tests/store/local-session-meta.test.ts tests/acp/debug-log.test.ts && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/store/state-dir.ts src/store/local-config.ts src/store/local-session-meta.ts src/acp/debug-log.ts tests/store/state-dir.test.ts tests/store/local-config.test.ts tests/store/local-session-meta.test.ts tests/acp/debug-log.test.ts
git commit -m "feat: migrate state directory to supergravity and add local config store"
```

---

### Task 2: Rename Project to Supergravity (`supergravity-cli` / `sgy`), CLI Flags & UI Strings

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json` (regenerated via `npm install --package-lock-only`)
- Modify: `src/cli.ts`
- Modify: `src/acp/client.ts:102,181,532,541,982,1036`
- Modify: `src/ui/Header.tsx:97,152`
- Modify: `src/ui/Welcome.tsx:38`
- Modify: `src/ui/App.tsx:348,758`
- Create: `tests/cli-flags.test.ts`
- Modify: `tests/ui/chat-stream.test.tsx`, `tests/ui/header-layout.test.tsx`, `tests/ui/app-integration.test.tsx`, `tests/ui/slash-commands.test.tsx`, `tests/ui/config-picker.test.tsx`, `tests/acp/client.test.ts`, `tests/acp/workspace.test.ts`, `tests/store/session-store.test.ts`, `tests/mascot/mascot.test.ts`

**Interfaces:**
- Consumes: `migrateLegacyStateDir` from `src/store/state-dir.ts`.
- Produces (`src/cli.ts`):
  - `CliFlags` extended with `help: boolean; version: boolean`
  - `formatCliHelp(): string` (program name `sgy`, lists `--isolated`, `--debug`, `--no-mouse`, `-h/--help`, `-v/--version`)
  - `getCliVersion(): string` (reads version from `package.json` via `import.meta.url`)
- Produces (`src/acp/client.ts`):
  - Exported `compareSemver(a: string, b: string): number`

- [ ] **Step 1: Write failing tests for CLI `--help`/`--version`, startup migration warning, and renamed UI/ACP strings**

Create `tests/cli-flags.test.ts`:
- `parseCliFlags(["--help"])` and `parseCliFlags(["-h"])` set `help: true`; `["--version"]` / `["-v"]` set `version: true`.
- `main(["--help"], {}, { stdout, checkAgyAvailability })` prints help mentioning `sgy`, `--isolated`, `--debug`, `--no-mouse`, exits without calling `checkAgyAvailability` or setting non-zero `exitCode`.
- `main(["--version"], {}, { stdout, checkAgyAvailability })` prints `sgy <version>` matching `package.json` version and does not call `checkAgyAvailability`.
- `main([], { XDG_STATE_HOME: tmpDir, SUPERGRAVITY_DEBUG: "1" }, deps)` with both legacy `anti-friction/` and `supergravity/` dirs present (Review Focus #1) logs the migration conflict warning into the debug log and leaves both directories intact.

Update existing tests (`tests/ui/chat-stream.test.tsx`, `tests/ui/header-layout.test.tsx`, `tests/ui/app-integration.test.tsx`, `tests/ui/slash-commands.test.tsx`, `tests/ui/config-picker.test.tsx`, `tests/acp/client.test.ts`, `tests/acp/workspace.test.ts`, `tests/store/session-store.test.ts`, `tests/mascot/mascot.test.ts`) to expect `"Supergravity"`, `supergravity/sessions.json`, `_supergravity/session_update`, and renamed fixture paths.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/cli-flags.test.ts tests/ui/header-layout.test.tsx tests/acp/client.test.ts`
Expected: FAIL.

- [ ] **Step 3: Apply the rename across `package.json`, `src/cli.ts`, `src/acp/client.ts`, and UI components**

- `package.json`:
  - `"name": "supergravity-cli"`
  - `"bin": { "sgy": "dist/cli.js", "supergravity-cli": "dist/cli.js" }`
  - `"repository": { "type": "git", "url": "https://github.com/JoaoPedroCS/Supergravity-cli.git" }`
  - `"homepage": "https://github.com/JoaoPedroCS/Supergravity-cli#readme"`
  - `"bugs": { "url": "https://github.com/JoaoPedroCS/Supergravity-cli/issues" }`
  - Run `npm install --package-lock-only` to update `package-lock.json` cleanly (never edit lockfile by hand).
- `src/cli.ts`:
  - Handle `--help`/`-h` and `--version`/`-v` at the top of `main()` before `checkAvailability()`, writing to `outStream` and returning immediately.
  - Run `const migration = migrateLegacyStateDir(env)` before opening `debugLogger` and `localMetaStore` (so migration runs once before either creates `supergravity/`). If `migration.warning`, write `{ event: "state_migration_warning", message: migration.warning }` to `debugLogger.log("out", ...)`.
  - Rename `"Anti-Friction debug log:"` → `"Supergravity debug log:"` and `"Anti-Friction crashed:"` → `"Supergravity crashed:"`.
- `src/acp/client.ts`:
  - Export `compareSemver`.
  - Rename `SESSION_UPDATE_INTERNAL_METHOD` → `"_supergravity/session_update"`.
  - Rename `client({ name: "supergravity-cli" })` and `clientInfo: { name: "supergravity-cli", version: "0.1.0" }`.
  - Update availability error messages from `"Anti-Friction"` to `"Supergravity"`.
- `src/ui/Header.tsx`, `src/ui/Welcome.tsx`, `src/ui/App.tsx`:
  - Replace user-facing `"Anti-Friction"` with `"Supergravity"`.

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: All tests PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json src/cli.ts src/acp/client.ts src/ui/Header.tsx src/ui/Welcome.tsx src/ui/App.tsx tests/
git commit -m "feat: rename project to Supergravity (supergravity-cli / sgy) and add CLI help/version"
```

---

### Task 3: Policy-Safe Quota Probe (`agy usage --json`) & Used-% Normalization

**Files:**
- Create: `tests/fixtures/agy-usage-sample.json`
- Create: `src/acp/quota.ts`
- Create: `tests/acp/quota.test.ts`

**Interfaces:**
- Consumes: `compareSemver` from `src/acp/client.ts`, `LocalConfigStore` from `src/store/local-config.ts`.
- Produces (`src/acp/quota.ts`):
  ```ts
  export const MINIMUM_AGY_QUOTA_VERSION = "1.5.22";
  export const QUOTA_TIMEOUT_MS = 30_000;
  export const QUOTA_MAX_OUTPUT_BYTES = 1024 * 1024;
  export const QUOTA_AUTO_REFRESH_MS = 5 * 60 * 1000;
  export const QUOTA_POST_TURN_REFRESH_MS = 60 * 1000;

  export type QuotaWindow = "5h" | "weekly" | string;
  export interface QuotaBucket {
    id: string;
    name?: string;
    window: QuotaWindow;
    remainingFraction: number;
    usedFraction: number;   // clamp(1 - remainingFraction, 0, 1)
    usedPercent: number;    // Math.round(usedFraction * 100)
    resetTime: string | null; // null when missing or Unix epoch (not started)
  }
  export interface QuotaGroup {
    name: string;
    buckets: QuotaBucket[];
  }
  export interface QuotaSnapshot {
    groups: QuotaGroup[];
    fetchedAt: number; // epoch ms
  }
  export type QuotaErrorKind = "too_old" | "auth" | "timeout" | "error";
  export interface QuotaViewState {
    enabled: boolean;
    loading: boolean;
    snapshot: QuotaSnapshot | null;
    error: QuotaErrorKind | null;
  }
  export function parseAgyUsageOutput(rawJson: string, now?: number): QuotaSnapshot | null;
  export function probeAgyQuota(options?: ProbeAgyQuotaOptions): { promise: Promise<QuotaProbeResult>; abort: () => void };
  export class QuotaManager {
    constructor(options: QuotaManagerOptions);
    getState(): QuotaViewState;
    subscribe(listener: () => void): () => void;
    refresh(options?: { force?: boolean }): Promise<QuotaViewState>;
    notifyTurnCompleted(): void;
    setEnabled(enabled: boolean): void;
    start(): void;
    dispose(): void;
  }
  ```

- [ ] **Step 1: Save sanitized `agy usage --json` fixture and write failing unit tests**

Create `tests/fixtures/agy-usage-sample.json` using the verified `agy v1.5.25` JSON shape (with `"Gemini Models"` having `gemini-weekly` and `gemini-5h`, and `"Claude and GPT models"` having `3p-weekly` and `3p-5h` at `remaining_fraction: 1` and `reset_time: "1970-01-01T00:00:00Z"`).

Create `tests/acp/quota.test.ts` testing:
1. `parseAgyUsageOutput(fixture)` returns both groups with inverted `usedPercent`:
   - `gemini-weekly` (`remaining_fraction: 0.9880...`) → `usedPercent: 1`, `resetTime: "2026-12-13T18:03:01Z"`
   - `gemini-5h` (`remaining_fraction: 0.9820...`) → `usedPercent: 2`, `resetTime: "2026-12-06T23:03:01Z"`
   - `3p-weekly` & `3p-5h` (`remaining_fraction: 1`, `reset_time: "1970-01-01T00:00:00Z"`) → `usedPercent: 0`, `resetTime: null` (Review Focus #2).
2. `parseAgyUsageOutput` rejects non-`"SUCCESS"` status, missing/wrong `command.name`, empty buckets, and non-finite/`NaN`/string `remaining_fraction` (Review Focus #2); clamps slight float overshoot (e.g. `-0.001` or `1.001`) into `[0, 1]`.
3. `probeAgyQuota` spawns `agy ["usage", "--json"]` with `env.AGY_CLI_DISABLE_AUTO_UPDATE === "true"` and `env.BROWSER === "false"`.
4. `probeAgyQuota` classifies:
   - `agyVersion: "1.5.20"` → `{ ok: false, error: "too_old" }` without spawning `agy`.
   - stderr containing `unexpected argument "usage"` when version is unknown → `{ ok: false, error: "too_old" }` (Review Focus #5).
   - stderr containing auth/login error → `{ ok: false, error: "auth" }`.
   - hanging child exceeding `timeoutMs` → sends `SIGTERM`, returns `{ ok: false, error: "timeout" }` (Review Focus #4).
   - stdout exceeding `maxOutputBytes` → kills child, returns `{ ok: false, error: "error" }`.
5. `QuotaManager`:
   - Deduplicates concurrent `refresh()` calls into a single spawn (Review Focus #4).
   - Respects 5-minute auto-refresh window and 1-minute `notifyTurnCompleted()` floor (does not probe if cache < 1 min old; does probe if cache >= 1 min old).
   - `refresh({ force: true })` bypasses the cache window (unless disabled or `too_old`).
   - Stops background timer permanently once `too_old` is detected (Review Focus #5).
   - `setEnabled(false)` persists to `LocalConfigStore`, cancels timers, aborts any in-flight probe, and clears `loading`.
   - `dispose()` aborts any in-flight child cleanly with no unhandled rejections (Review Focus #4).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/acp/quota.test.ts`
Expected: FAIL (`src/acp/quota.ts` does not exist).

- [ ] **Step 3: Implement `src/acp/quota.ts`**

- Implement `parseAgyUsageOutput` with strict runtime validation (zero extra runtime dependencies): verify `status === "SUCCESS"`, `command?.name === "usage"`, `Array.isArray(command.data?.groups)`, filter buckets with `typeof id === "string"` and `typeof remaining_fraction === "number" && Number.isFinite(remaining_fraction)`, compute `clampedRemaining = Math.min(1, Math.max(0, remaining_fraction))`, `usedFraction = 1 - clampedRemaining`, `usedPercent = Math.round(usedFraction * 100)`, normalize epoch `reset_time` (`Date.parse(rt) <= 0` or invalid date → `null`). Require at least 1 valid bucket overall.
- Implement `probeAgyQuota`: short-circuit `too_old` if `agyVersion && compareSemver(agyVersion, MINIMUM_AGY_QUOTA_VERSION) < 0`. Spawn `agy` with `["usage", "--json"]`, `stdio: ["ignore", "pipe", "pipe"]`, `env: { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" }`. Track byte length of stdout/stderr against `QUOTA_MAX_OUTPUT_BYTES`; enforce `QUOTA_TIMEOUT_MS`; return `{ promise, abort }` where `abort()` kills the child (`SIGTERM`, then `SIGKILL` after grace). Match `unexpected argument ["']?usage["']?|unknown (?:sub)?command ["']?usage["']?/i` → `"too_old"` and auth regex → `"auth"`.
- Implement `QuotaManager`: external store (`getState()` returns stable snapshot reference updated on changes so `useSyncExternalStore` works cleanly), `start()` triggers initial probe (if enabled) and sets a 5-minute unref'd interval, `notifyTurnCompleted()` triggers a probe if enabled, not `too_old`, not already in-flight, and `now - lastFetchedAt >= QUOTA_POST_TURN_REFRESH_MS`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run tests/acp/quota.test.ts && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add tests/fixtures/agy-usage-sample.json src/acp/quota.ts tests/acp/quota.test.ts
git commit -m "feat: add policy-safe agy usage quota prober with used-% normalization"
```

---

### Task 4: Quota UI (`/quota`, `/usage`, and `StatusLine`)

**Files:**
- Create: `src/ui/quota-format.ts`
- Modify: `src/ui/slash-commands.ts:15-71`
- Modify: `src/ui/StatusLine.tsx:7-128`
- Modify: `src/ui/App.tsx` (props, `useSyncExternalStore` subscription, `/quota` handler, `/usage` handler, post-turn refresh, `StatusLine` prop)
- Modify: `src/cli.ts` (instantiate `localConfigStore` + `QuotaManager`, pass to `<App />`, dispose on cleanup)
- Create: `tests/ui/quota-ui.test.tsx`

**Interfaces:**
- Consumes: `QuotaManager`, `QuotaViewState`, `QuotaGroup`, `QuotaBucket` from `src/acp/quota.ts`.
- Produces (`src/ui/quota-format.ts`):
  - `export const QUOTA_STALE_MS = 10 * 60 * 1000;`
  - `formatResetTime(resetTime: string | null, now?: number): string` → `"not started"` | `"resets in <1m"` | `"resets in 2h 14m"` | `"resets in 6d 23h"`
  - `formatUpdatedAgo(fetchedAt: number, now?: number): string` → `"updated just now"` | `"updated N min ago"`
  - `formatQuotaReport(state: QuotaViewState, now?: number): string`
  - `formatStatusLineQuota(state: QuotaViewState | null | undefined, now?: number): { text: string; color?: "yellow" | "red"; dim: boolean } | null`
- Modifies (`src/ui/App.tsx`):
  - `AppProps.quotaManager?: QuotaManager`

- [ ] **Step 1: Write failing tests for quota formatting, `/quota` commands, `/usage`, and `StatusLine`**

Create `tests/ui/quota-ui.test.tsx`:
- `formatResetTime`: `null` → `"not started"`; epoch `"1970-01-01T00:00:00Z"` → `"not started"`; 30s → `"resets in <1m"`; 2h 14m → `"resets in 2h 14m"`; 6d 23h → `"resets in 6d 23h"` (Review Focus #2).
- `formatQuotaReport`:
  - Renders both `Gemini Models` and `Claude and GPT models` with 5h and weekly **% used** (e.g., `5h: 2% used (resets in 4h 4m)`, `Weekly: 1% used (resets in 6d 23h)`, `5h: 0% used (not started)`) and `"updated N min ago"`.
  - When `enabled === false` → `"Quota is off. Run /quota on to turn it on."`
  - When `error === "too_old"` → `"Quota needs agy 1.5.22 or newer. Run \`agy update\`."` (Review Focus #5)
  - When `error === "auth"` → `"Sign in by running \`agy\` in a terminal"`
  - When `error === "timeout"` → `"Timed out"`
  - When `error === "error"` → `"Couldn't read quota from agy"`
- `formatStatusLineQuota`:
  - Returns compact both-groups used % (e.g. `Gem 2% · Claude 0%` using the 5h window, or highest-used bucket per group if weekly is higher — e.g. `Gem 85% (wk) · Claude 0%`).
  - Color rules: `undefined` below 80% used, `"yellow"` at `>= 80%` used, `"red"` at `>= 95%` used; `dim: true` when `now - fetchedAt > QUOTA_STALE_MS` (10 min).
  - Returns `null` when `enabled === false`, `error === "too_old"`, or `snapshot === null`.
- Full `<App />` integration tests:
  - `/quota` appends the formatted report as a system message (never sent to `client.sendPrompt`).
  - `/quota refresh` calls `quotaManager.refresh({ force: true })` and appends the updated report.
  - `/quota off` calls `quotaManager.setEnabled(false)`, confirms with `"Quota is off. Run /quota on to turn it on."`, and hides quota from `StatusLine`.
  - `/quota on` calls `quotaManager.setEnabled(true)` and triggers refresh.
  - `/usage` shows both session token totals AND the quota block (and still shows session tokens when quota is off or `too_old`).
  - `StatusLine` renders the compact quota segment when a snapshot is available and omits it when `too_old` or off.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/ui/quota-ui.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `src/ui/quota-format.ts` and integrate with `slash-commands.ts`, `StatusLine.tsx`, `App.tsx`, and `cli.ts`**

- In `src/ui/quota-format.ts`:
  - Short group label mapper for `StatusLine`: `/gemini/i` → `"Gem"`, `/claude|gpt|3p/i` → `"Claude"`, fallback → first word of group name.
  - For each group in `StatusLine`: pick the 5h bucket by default, or the weekly bucket if `weekly.usedPercent > fiveHour.usedPercent` (suffixing ` (wk)` only when weekly dominates so the user sees the most constrained limit). Compute max `usedPercent` across all displayed buckets for `color` (`>= 95` → `"red"`, `>= 80` → `"yellow"`).
  - In `formatQuotaReport`: if `enabled === false` return disabled message; if `error === "too_old"` return too-old message; if `snapshot` exists, format each group's 5h and weekly buckets as `% used` plus `formatUpdatedAgo`, appending a single short error line if a later refresh failed; if no snapshot yet and `loading`, return `"Checking account quota..."`; else return the single-line error message.
- In `src/ui/slash-commands.ts`:
  - Add `{ name: "quota", description: "Show account quota usage (refresh | on | off)" }` to `LOCAL_SLASH_COMMANDS` (no `hint` so Enter on `/quota` runs immediately!).
  - Update `formatUsageText(session: SessionState, quotaState?: QuotaViewState | null, now?: number)` to append `formatQuotaReport(quotaState, now)` when `quotaState` is provided, falling back to a brief note only if no `quotaState` was passed.
- In `src/ui/StatusLine.tsx`:
  - Add `quotaState?: QuotaViewState | null` to `StatusLineProps`.
  - Include `/quota` in `STATUS_HINTS`.
  - Render the compact quota `<Text>` on the right side next to `Ctx:` (separated by ` · `) when `formatStatusLineQuota(quotaState)` is non-null.
- In `src/ui/App.tsx`:
  - Accept optional `quotaManager?: QuotaManager`. Subscribe via `useSyncExternalStore` when provided.
  - Handle `/quota`, `/quota refresh`, `/quota on`, `/quota off` (and unknown subcommand → `"Usage: /quota [refresh|on|off]"`).
  - Observe active session turn transitions (`thinking`/`working` → `done`/`idle`) and call `quotaManager?.notifyTurnCompleted()`.
  - Pass `quotaState` to `StatusLine` and `formatUsageText`.
- In `src/cli.ts`:
  - Create `localConfigStore = createLocalConfigStore(resolveConfigPath(env))` and `quotaManager = new QuotaManager({ configStore: localConfigStore, agyVersion: availability.version })`, call `quotaManager.start()`, pass to `<App />`, and call `quotaManager.dispose()` in both `cleanupSync` and `cleanupAsync`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors. (Verify existing `tests/ui/slash-commands.test.tsx` tests for `/usage` still pass or update any assertion expecting the old "Account quota: not available" string.)

- [ ] **Step 5: Commit**

```bash
git add src/ui/quota-format.ts src/ui/slash-commands.ts src/ui/StatusLine.tsx src/ui/App.tsx src/cli.ts tests/ui/quota-ui.test.tsx tests/ui/slash-commands.test.tsx
git commit -m "feat: display Gemini and Claude quota used-% in /quota, /usage, and StatusLine"
```

---

### Task 5: Permissions Mode Bar Below Prompt Input & `Shift+Tab` Cycling

**Files:**
- Create: `src/ui/ModeBar.tsx`
- Modify: `src/ui/PromptInput.tsx:32-56,422-440`
- Modify: `src/ui/App.tsx:58-62,632-647,791-895`
- Create: `tests/ui/mode-bar.test.tsx`
- Modify: `tests/ui/layout.test.tsx:69-104`

**Interfaces:**
- Produces (`src/ui/ModeBar.tsx`):
  ```ts
  export interface ModeDisplay {
    prefix: string; // "▸▸" or "▸"
    label: string;  // e.g. "bypass permissions on", "accept edits on", "plan mode on", "default permissions"
    color?: string; // "red" | "magenta" | "green" | "cyan" | undefined
    dim?: boolean;
  }
  export function formatModeDisplay(modeId: string, availableModes: readonly AvailableMode[]): ModeDisplay;
  export interface ModeBarProps {
    modeId: string;
    availableModes: readonly AvailableMode[];
  }
  export function ModeBar(props: ModeBarProps): React.JSX.Element;
  ```
- Modifies (`src/ui/PromptInput.tsx`):
  - `PromptInputProps.onCycleMode?: () => void`

- [ ] **Step 1: Write failing tests for `<ModeBar />`, `Shift+Tab` cycling, and updated layout chrome**

Create `tests/ui/mode-bar.test.tsx`:
- `formatModeDisplay` maps:
  - `"auto"` → `{ prefix: "▸▸", label: "bypass permissions on", color: "red" }`
  - `"accept-edits"` → `{ prefix: "▸▸", label: "accept edits on", color: "magenta" }`
  - `"plan"` → `{ prefix: "▸▸", label: "plan mode on", color: "green" }`
  - `"default"` → `{ prefix: "▸", label: "default permissions", dim: true }`
  - Unknown future mode `{ id: "custom", name: "Custom Mode" }` → `{ prefix: "▸▸", label: "Custom Mode", color: "cyan" }`.
- `<ModeBar />` renders `(shift+tab to cycle)` when `availableModes.length > 1`, and omits `(shift+tab to cycle)` when `availableModes.length <= 1`.
- `<App />` integration with `Shift+Tab` (`"\x1b[Z"`):
  1. Cycles through `["default", "accept-edits", "auto", "plan"]` in order and wraps back to `"default"`, calling `client.setConfigOption("s-1", "mode", nextId)` each time (zero prompt overhead; `sendPrompt` never called).
  2. Preserves typed draft text and `[Image #1]` chip in `PromptInput` when `Shift+Tab` is pressed (Review Focus #3).
  3. Ignores overlapping `Shift+Tab` presses while a previous `setConfigOption` promise is still pending (Review Focus #3).
  4. Ignores `Shift+Tab` when `ConfigPicker`, `PermissionModal`, `AskQuestionPicker`, or `SessionSwitcher` is open (Review Focus #3).
  5. Plain `Tab` (`"\t"`) still completes slash suggestions without cycling mode (Review Focus #3).
  6. A rejected `setConfigOption` shows the error banner without marking the session as errored.

Update `tests/ui/layout.test.tsx`:
- Verify the bottom 5 rows are: `promptTop` (`lines[n-5]`), `promptMiddle` (`lines[n-4]`), `promptBottom` (`lines[n-3]`), `<ModeBar />` (`lines[n-2]`, containing mode label), and `<StatusLine />` (`lines[n-1]`, containing `Turn:` and `Ctx:`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/ui/mode-bar.test.tsx tests/ui/layout.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `src/ui/ModeBar.tsx` and wire `PromptInput.tsx` + `App.tsx`**

- In `src/ui/ModeBar.tsx`: render a single 1-row `<Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>` showing `<Text color={display.color} dimColor={display.dim} bold={!display.dim}>{`${display.prefix} ${display.label}`}</Text>` followed (when `availableModes.length > 1`) by `<Text dimColor>{" (shift+tab to cycle)"}</Text>`.
- In `src/ui/PromptInput.tsx`: inside `useInput`, **before** `if (key.tab)`, handle:
  ```ts
  if (key.tab && key.shift) {
    onCycleMode?.();
    return;
  }
  ```
- In `src/ui/App.tsx`:
  - Update `const PROMPT_AND_STATUS_ROWS = 4;` → `const BOTTOM_CHROME_ROWS = 5;` (PromptInput 3 + ModeBar 1 + StatusLine 1) so `compactHeader` and `permissionDetailRows` remain exact.
  - Add `modeCyclingRef = useRef(false)` and `handleCycleMode`: if `!activeSessionId || !activeSession || activeSession.availableModes.length <= 1 || modeCyclingRef.current`, return; compute `nextMode = modes[(currentIdx + 1) % modes.length]`; set `modeCyclingRef.current = true`; call `client.setConfigOption(activeSessionId, "mode", nextMode.id)` with `.catch((err) => setBannerError(...))` and `.finally(() => { modeCyclingRef.current = false; })`.
  - Pass `onCycleMode={handleCycleMode}` to `<PromptInput />`.
  - Render `<ModeBar modeId={activeSession.modeId} availableModes={activeSession.availableModes} />` directly between `<PromptInput />` and `<StatusLine />`.

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/ui/ModeBar.tsx src/ui/PromptInput.tsx src/ui/App.tsx tests/ui/mode-bar.test.tsx tests/ui/layout.test.tsx
git commit -m "feat: add permissions mode bar below prompt input with Shift+Tab cycling"
```

---

### Task 6: Documentation, README, Scope Sync & Final Verification

**Files:**
- Create: `README.md`
- Modify: `AGENTS.md`
- Modify: `docs/superpowers/plans/PROJECT_SCOPE.md`
- Modify: `docs/superpowers/plans/BUGS_OPEN.md`
- Modify: `docs/superpowers/plans/BUGS_FIXED.md`

- [ ] **Step 1: Create `README.md`**

Include:
- Title `# Supergravity` and immediately underneath: `Formerly Anti-Friction.`
- Install: `npm i -g supergravity-cli`
- Usage: `sgy`, `sgy --isolated`, `sgy --debug`, `sgy --no-mouse`, `sgy --help`, `sgy --version` (noting `supergravity-cli` also works as the full command alias).
- Features overview: ACP client for unmodified `agy acp`, permissions mode bar with `Shift+Tab` cycling, `/quota` and `/usage` showing **% used** for Gemini and Claude/GPT (requires `agy` 1.5.22+ via first-party `agy usage --json`; never reads agy credentials or tokens).
- State directory: `~/.local/state/supergravity/` (respects `$XDG_STATE_HOME`; migrates automatically once from `anti-friction/`).
- Disclaimers:
  - Not affiliated with or endorsed by Google.
  - Not related to the other `supergravity` npm package (`mithun50/SuperGravity`).

- [ ] **Step 2: Update `AGENTS.md`, `PROJECT_SCOPE.md`, `BUGS_OPEN.md`, and `BUGS_FIXED.md`**

- `AGENTS.md`: update title to `# AGENTS.md — Supergravity`, update map with `src/store/state-dir.ts`, `src/store/local-config.ts`, `src/acp/quota.ts`, `src/ui/quota-format.ts`, `src/ui/ModeBar.tsx`, and note the policy-safe quota invariant.
- `docs/superpowers/plans/PROJECT_SCOPE.md`: update name (`Supergravity` / `supergravity-cli` / `sgy`), verified `agy` baseline (`v1.5.25`, including `agy usage --json`), quota `% used` behavior + thresholds + `/quota off`, `<ModeBar />` + `Shift+Tab`, state dir migration (`supergravity/` + `SUPERGRAVITY_DEBUG`), and note #57 (local `conversations/` scan) under Deferred / roadmap.
- `docs/superpowers/plans/BUGS_OPEN.md` & `BUGS_FIXED.md`: update headings to `Supergravity`.

- [ ] **Step 3: Verify clean rename, build, CLI output, typecheck, and full tests**

Run:
```bash
npm test && npx tsc --noEmit && npm run build
node dist/cli.js --help
node dist/cli.js --version
grep -rn -i "anti[-_ ]*friction" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist src/ tests/ package.json README.md AGENTS.md
```
Expected:
- Full test suite passes, `tsc --noEmit` exits 0, `npm run build` exits 0.
- `--help` prints `sgy` usage; `--version` prints `sgy 0.1.0`.
- Grep returns **only** intentional legacy references: `src/store/state-dir.ts` (migration), `src/acp/debug-log.ts` (`ANTI_FRICTION_DEBUG` fallback), `tests/store/state-dir.test.ts`, `tests/acp/debug-log.test.ts`, `tests/cli-flags.test.ts`, and `README.md` ("Formerly Anti-Friction.").

- [ ] **Step 4: Commit**

```bash
git add README.md AGENTS.md docs/superpowers/plans/PROJECT_SCOPE.md docs/superpowers/plans/BUGS_OPEN.md docs/superpowers/plans/BUGS_FIXED.md
git commit -m "docs: add Supergravity README and update scope and agent docs"
```

---

## Manual Follow-Up (Outside Git Commits)

After the commits are pushed, rename the GitHub repository and update the local remote:
```bash
gh api -X PATCH repos/JoaoPedroCS/Anti-friction -f name=Supergravity-cli
git remote set-url origin https://github.com/JoaoPedroCS/Supergravity-cli.git
```
