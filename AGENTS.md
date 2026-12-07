# AGENTS.md — Supergravity

A Claude Code-style React 19 / Ink 8 / TypeScript 7 (ESM) TUI (`supergravity-cli`, binaries `sgy` and `supergravity-cli`, formerly Anti-Friction). It is an ACP client for Google's **unmodified** `agy acp`, talking over stdin/stdout JSON-RPC.

## Read first
- `docs/superpowers/plans/PROJECT_SCOPE.md` is the source of truth for scope, the verified agy baseline, current behavior, and decisions.
- `docs/superpowers/plans/ROADMAP.md` is the consolidated roadmap: the shipped batches and the agy watch list (no batch is scheduled).
- `docs/superpowers/plans/BUGS_OPEN.md` lists known bugs to fix next.
- `docs/superpowers/plans/FUTURE_IDEAS.md` collects unscheduled ideas; move one into `ROADMAP.md` when it is picked up.
- `docs/superpowers/plans/BUGS_FIXED.md` is the history of fixes, with commits.
- `docs/superpowers/plans/UNSUPPORTED_COMMANDS.md` lists commands intentionally unsupported due to ACP/policy boundaries.

When you fix a bug, move it from OPEN to FIXED with its commit. When you change a behavior or decision, update PROJECT_SCOPE.md.

## Commands
- `npm test` — vitest, full suite
- `npx tsc --noEmit` — typecheck `src/`
- `npm run typecheck` — typecheck `src/` and `tests/` (`tsconfig.test.json`); keep it at 0 errors
- `npm run build` — `src/` → `dist/`
- `npm run dev` — run from source (tsx)
- `npm start` — run `dist/cli.js`
  - Flags: `--isolated` (`--process-per-session`), `--debug`, `--no-mouse`
- `npm run generate:mascot` — regenerate `src/mascot/sprites.generated.ts` from `Mascot-look/genie_34x48.png` (full sprite) and `Mascot-look/genie_18x26.png` (small sprite)

## Map
- **`src/cli.ts`:** flags, the agy version/auth gate, signal and exit handling, terminal restore.
- **`src/acp/`:**
  - `client.ts`: `AcpClient` (parallel turns, crash recovery, shutdown, image capability). At 985 lines: put new client logic in `session-lifecycle.ts`, not here.
  - `session-lifecycle.ts`: session lifecycle helpers (reload, fork, resume with `additionalDirectories`).
  - `agent-info.ts`: `parseInitializeResponse` / `AgentInfo` (capabilities, agy version, login methods) and the plan-tier parser.
  - `remote-control.ts`: `agy remote-control start|status|stop` via `runAgyCommand` plus the status parser.
  - `quota.ts`: `QuotaManager`, runs `agy usage --json`.
  - `session-config.ts`: the single ACP session-config parser.
  - `usage.ts`: single usage normalization.
  - `agy-command.ts`: bounded `runAgyCommand`.
  - `agy-process.ts`: agy child-process spawn/lifecycle.
  - `startup-errors.ts`: shared startup error mapping.
  - `debug-log.ts`, `workspace.ts`.
- **`src/store/`:**
  - `session-store.ts`: external store, turn timeline, badges.
  - `local-session-meta.ts`: `sessions.json`.
  - `session-title.ts`.
  - `session-updates.ts`: `SESSION_UPDATE_HANDLERS` table.
  - `ask-question.ts`: shared `ask_question` helpers.
  - `atomic-file.ts`: atomic `0o600` file writes.
  - `state-dir.ts`: `supergravity/` state dir, one-time migration from `anti-friction/`.
  - `local-config.ts`: `config.json` (`quotaEnabled`, `defaultEffort`, `stickyHeader`, `autoCompactOverride`).
  - `auto-compact.ts`: parsing and window resolution for `AGY_CLI_AUTO_COMPACT_OVERRIDE`.
  - `tool-call-model.ts`: one parsed tool-call model (kind, summary, paths, exit code, subagent role).
  - `task-steps.ts`: `update_steps` checklist parsing.
  - `local-stats.ts`: policy-safe append-only `stats.jsonl` store and measured effort multiplier.
- **`src/ui/`:**
  - `App.tsx` (root wiring) with `app/` (`overlay.ts` single `Overlay` value, `OverlayHost.tsx`, `slash-dispatch.ts` handler table, `SessionsOverlay.tsx`, `use-ctrl-c-exit.ts`, `use-layout-budget.ts`, `use-quota-after-turn.ts`, plus `use-local-config.ts`, `use-session-actions.ts`, `use-store-snapshots.ts`, `use-agents-draft.ts` for the Agents-view prompt draft, `use-new-session-defaults.ts` for in-memory model/effort defaults, `use-prompt-queue.ts` for per-session prompts queued during a turn), `PromptInput.tsx` (editing, grouped slash menu, `@` mentions, image chips), and `PromptDropdown.tsx` (shared height-aware windowed fuzzy dropdown).
  - `ChatStream.tsx`, `ThinkingIndicator.tsx` (themed animated thinking indicator), `Header.tsx`, `StatusLine.tsx`, `SessionSwitcher.tsx` (Home), `PermissionModal.tsx`, `AskQuestionPicker.tsx`, `ConfigPicker.tsx`, `EffortPicker.tsx`, `EffortShimmer.tsx`, `ModelPicker.tsx`, `ContextPanel.tsx`, `SettingsModal.tsx` (tab shell) with `settings/` (`StatusTab.tsx`, `ConfigTab.tsx`, `UsageTab.tsx`, `StatsTab.tsx`, `heatmap.ts`, `outer-layout.ts`, `use-config-tab.ts`).
  - `ResumePicker.tsx` (`/resume`), `CopyPicker.tsx` + `copy-targets.ts` (`/copy`), `InitConfirm.tsx` (`/init` `AGENTS.md` overwrite confirmation), `SessionLabel.tsx` (colored session pill), `new-session.ts` (new session plus defaults), `LogoutConfirm.tsx` (`/logout` y/N), `ActivityDock.tsx` (pinned dock above the prompt) with `TaskChecklist.tsx` and `SubagentStrip.tsx`, `QueuedPrompts.tsx` (queued prompts pinned above the prompt), `file-icons.ts`.
  - `theme.ts`: per-model dynamic theme engine with effort-intensity scaling, `NO_COLOR`/fallback modes, `<ThemeProvider />` and `useTheme()`.
  - `animation-clock.ts`: single shared auto-stopping `AnimationClock` and `useAnimationTick()`.
  - `ModeBar.tsx`: permissions mode bar under the prompt (Shift+Tab cycling).
  - `quota-format.ts`: `% used` formatting and severity for `/quota`, `/usage` and StatusLine.
  - `fit-layout.ts` (shared `fitLayout`), `token-format.ts`, `effort-catalog.ts`, `slash-commands.ts`, `slash-menu-layout.ts`, `terminal.ts`.
- **`src/domain/models.ts`:** model and effort domain rules.
- **`src/util/`:** `guards.ts`, `semver.ts`, `fuzzy.ts` (case-insensitive fuzzy subsequence matcher/scorer) shared helpers.
- **`src/input/`:** `clipboard.ts` (`wl-paste`/`wl-copy`, `xclip`), `image-path.ts` (pasted paths), `workspace-files.ts` (`.gitignore`-aware file/folder indexer and `@` mention helpers).
- **`src/mascot/`:** `Mascot.tsx` (flowing-gas animation while working and on click) and the generated sprites.

## Layering
- `ui → store/acp → domain/util`: lower layers never import from `ui`, and `domain/util` import nothing above them.
- Every `src` file stays under 1000 lines (largest now: `client.ts` at 985 and `ModelPicker.tsx`).

## Invariants (never break)
- **No added capabilities:** `clientCapabilities: {}`.
- **No prompt overhead:**
  - Never add wrapper text to prompts, `ask_question` answers or picker changes.
  - Pickers use `session/set_model` / `session/set_config_option`.
- **Slash commands:** text starting with `/` reaches agy only if agy advertised that command. Otherwise it is handled locally or shown as "Unknown command".
- **Parallel sessions:** never serialize sessions behind a global lock.
- **History:**
  - Never delete agy's disk history.
  - Crash recovery never reloads closed sessions.
- **Quota is policy-safe:** use only `agy usage --json` (agy 1.5.22+) and `agy remote-control start|status|stop` (64 KiB output cap, fail on overflow, one in-flight call per subcommand) with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`. Never read agy tokens, the keyring or `~/.gemini/antigravity*`. 30 s timeout, 1 MiB cap, one in-flight probe, 5-min background cadence (1-min floor after a turn), `/quota off` opt-out.
- **Debug log:** off by default. When on, it goes in the XDG state dir `supergravity/` (`SUPERGRAVITY_DEBUG=1`; `ANTI_FRICTION_DEBUG` is a legacy fallback), created 0600 with `O_EXCL`.
- **Terminal restore:** every exit path restores the terminal:
  - primary screen
  - cursor
  - auto-wrap
  - mouse reporting
- **Exit codes:** Ctrl+C → 130 (double press), SIGTERM → 143.
- **Permission modal:** never truncates what is being approved.

## Tests
- 20 files mirroring the layers: `tests/{acp,store,input,ui,e2e}`. Add a test to the existing file for its area; don't start a new file per component.
- **Spine:** `tests/helpers/fake-agy.ts` (`FakeAgyServer`, `createConnectedClient`) runs the real `AcpClient` over NDJSON streams and records `invariantErrors` (non-empty `clientCapabilities`, an unadvertised slash command reaching `session/prompt`, an image sent without `promptCapabilities.image`). Every test that uses it asserts `server.invariantErrors` is empty.
  - `tests/acp/protocol.test.ts`: wire fidelity, parallel sessions, crash recovery, persistence across processes.
  - `tests/e2e/tui-acp.test.tsx`: real `<App />` over the real client.
  - `tests/e2e/cli-process.test.ts`: spawns `src/cli.ts` with `tests/helpers/fake-agy-bin.mjs` on `PATH` (exit codes, terminal restore, startup gates).
- Test UI behavior through the fake agy rather than a hand-written `AcpClientLike` mock. Never `vi.mock("ink")` to spy on props; assert on the rendered frame or on the JSON-RPC frames agy receives.
- `tests/helpers/ui.ts`: `makeSession`, `renderTty` (real Ink render with real `columns`/`rows`; ink-testing-library ignores sizes), `waitForFrame`, `pressEsc`, `flushMicrotasks`. `tests/helpers/setup.ts` sets `IS_REACT_ACT_ENVIRONMENT`.
- Cut, don't keep: tests of constants, colors, ANSI trivia, animation frames or exact copy that a user would not notice changing.

## Working rules
- Work directly on `master`. Never create branches or worktrees.
- Use one commit per fix. Never add `Co-Authored-By` or any AI attribution.
- Use TDD: write a failing test first, then run the full suite, `tsc` and `npm run typecheck` before committing.
- Ink rendering is throttled. In real-render tests (`inkRender` + PassThrough), wait about 100 ms before you assert on stdout.
