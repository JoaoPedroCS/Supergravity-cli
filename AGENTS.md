# AGENTS.md — Supergravity

Supergravity (`supergravity-cli`, binaries `sgy` and `supergravity-cli`; formerly Anti-Friction) is a Claude Code-style TUI in React 19, Ink 8 and TypeScript 7 (ESM). It is an ACP client for Google's **unmodified** `agy acp`, using JSON-RPC over stdin/stdout.

## Docs (`docs/`)
| File | Read when |
|---|---|
| `PROJECT_SCOPE.md` | You change behavior or need history. Scope and why, the verified agy baseline and its traps, rulings, the commands and features excluded by ACP or by policy, and per-version history (features, decisions, difficulties). When a version ships, add its entry here. |
| `workflow/define/PENDING.md` | You pick up or plan work: every open item in one place (bugs, owner decisions, improvements, polish, manual checks, the agy watch list and ideas). |
| `MANUAL-TESTS.html` | You need, or suggest, a check that a person must do with real agy or a real terminal. Joao opens it in Firefox, ticks boxes, saves and commits. |
| `workflow/` | Work in progress (specs, plans, reviews). See "Workflow Docs" below. |
| `TEST_FEATURE_MAP.md` | You add or change a behavior, or need the list of shipped features to preserve: every feature by category with its test(s). |

When you fix a bug, remove it from `workflow/define/PENDING.md` and, if it could come back or explains a decision, add one line to its version's Difficulties in `PROJECT_SCOPE.md`. When you change a behavior, update its line in `TEST_FEATURE_MAP.md`; record a decision or difficulty in `PROJECT_SCOPE.md`.

## Commands
- `npm test`: runs the vitest suite.
- `npm run lint` checks TypeScript and TSX with Biome. `npm run format` rewrites those files. Generated mascot data and build and coverage output are excluded.
- `npm run coverage` runs the suite with V8 on Ubuntu / Node 24 in CI. It counts all source TS and TSX except generated mascot data. Child processes, including spawned CLI instances, do not contribute hits. Raise each threshold after sustained gains. Document the reason for any decrease.
- `npm run typecheck`: typechecks `src/` and `tests/`. Keep it at 0 errors. `npx tsc --noEmit` checks `src/` only.
- `npm run build`: compiles `src/` to `dist/`.
- `npm run dev`: runs from source. `npm start` runs `dist/cli.js`. Both run React's production build unless `NODE_ENV` is set (`src/react-runtime.ts`).
  - Flags: `--isolated` (alias `--process-per-session`), `--debug`, `--no-mouse`, `--cwd <dir>` (open sessions in `<dir>` instead of the launch folder).
- `npm run generate:mascot`: regenerates `src/mascot/model-art.generated.ts`.
- `npm run probe:mcp`: after `npm run build`, checks that the Custom Orchestrator shim reaches its own bridge and lists `delegate_task` (no agy needed; `node --import tsx scripts/mcp-probe.mjs --src` for the dev shim).
- `npm run check:guardrails`: compares the proposed change against its comparison base (PR head vs merge-base with event base SHA, push before/after range, or local working tree vs tracked target branch), flags weakened guardrails without a scoped `Guardrail-Override:`, and validates added or modified `sgy-receipt v1` blocks under `docs/workflow/reviews/`.
- `npm run verify`: runs the full offline verification gate (`check:guardrails`, `lint`, `typecheck`, `build`, `test`, `probe:mcp`, `smoke:pilot`). CI stays strictly offline with respect to `agy`.
- `npm run verify:live`: local-only routed verifier. Runs offline verification first (allowing regeneration of stale receipts in the target review file without bypassing other failures), runs the union of affected scenarios once each (reusing the built shim probe from offline verify), atomically writes versioned `sgy-receipt v1` blocks into `docs/workflow/reviews/<version>.md`, and revalidates them. Use `--all` for every route.

## Map
- **`src/cli.ts`:** the agy version/auth gate, signals, exit codes and terminal restore. `src/cli-args.ts`: flag parsing and `--cwd` resolution (no UI imports, so `--help` stays fast). `src/react-runtime.ts`: loads React's production build.
- **`src/acp/`:**
  - `client.ts`: `AcpClient` (parallel turns, crash recovery, shutdown). It is close to the 1000-line cap, so put new client logic in `session-lifecycle.ts` (reload, fork, resume).
  - `agent-info.ts`: `initialize` parsing and plan tier.
  - `session-config.ts`, `usage.ts`: the single config and usage parsers.
  - `quota.ts`: `agy usage --json`.
  - `remote-control.ts`: `agy remote-control`.
  - `agy-command.ts`: bounded `runAgyCommand`.
  - `git-checkout.ts`: `readCheckout`, a folder's Git checkout for the Agents view.
  - `transport.ts`, `permissions.ts`, `startup-errors.ts`, `debug-log.ts`, `workspace.ts` (also the `.sgy/worktrees/` rule for inherited Git variables).
- **`src/store/`:**
  - `session-store.ts`: the external store, turn timeline and badges.
  - `session-updates.ts`: the `SESSION_UPDATE_HANDLERS` table.
  - `tool-call-model.ts`, `task-steps.ts`: parsed tool calls and `update_steps` checklists.
  - `checkout-cache.ts`: checkout lookups beside the store (never persisted).
  - State-dir files, all written atomically with mode 0600:
    - `local-config.ts`: `config.json`.
    - `local-session-meta.ts`: `sessions.json`.
    - `local-stats.ts`: `stats.jsonl`.
    - `state-dir.ts`, `atomic-file.ts`, `state-file.ts` (keeps changes in memory when a write fails).
  - `auto-compact.ts`, `ask-question.ts`, `session-title.ts`.
- **`src/ui/`:**
  - `App.tsx`: root composition (`App`, `AppProps`, `AcpClientLike`). Split into `AppView.tsx` (layouts) and hooks/components in `app/`:
    - `use-app-controller.ts`: root view-model controller, delegating to `use-app-notices.ts` (banners/notices), `use-app-overlay.ts` (overlay wiring) and `use-prompt-wiring.ts` (shared prompt callbacks).
    - `MainPrompt.tsx`: shared prompt component for no-session and main layouts.
    - `overlay.ts`: the single `Overlay` value.
    - `slash-dispatch.ts`: the slash handler table.
    - `use-layout-budget.ts`: row budgeting.
    - `use-attention.ts`: the footer attention badge and the background bell.
    - `use-redraw.ts`: `Ctrl+L` clear and repaint.
    - `use-suspend-key.ts`: `Ctrl+Z`, through `terminal-suspend.ts` (`suspendToShell`, around Ink's `suspendTerminal`).
    - `internal-errors.ts` and `use-internal-errors.ts`: the unhandled-rejection channel and its banner.
    - `use-prompt-queue.ts` and the other `use-*.ts` hooks.
  - `PromptInput.tsx` and `PromptDropdown.tsx`: editing, the slash menu, `@` mentions and image chips.
    - `prompt-window.tsx`: the prompt's visible rows, height cap and placeholder.
    - `prompt-keys.ts`: raw key sequences (Ctrl+Enter, Shift+Enter, a trailing Enter) and pasted text. `prompt-key-router.ts`: pure key routing ahead of normal editing.
    - `prompt-history.ts`: `↑`/`↓` history steps.
    - `use-key-chord.ts` handles Ctrl+X Ctrl+S. `use-external-editor.ts` hands Ctrl+G to `src/input/external-editor.ts`.
    - `use-shell-mode.ts` isolates command drafts and recall. `app/use-local-commands.ts` owns commands across view changes. `src/input/local-shell.ts` runs the shell and bounds output.
    - `use-prompt-paste.ts`: bracketed and clipboard pastes.
  - `use-chunk-safe-state.ts`: state that key handlers read before the next render, for keys that arrive in one chunk.
  - `ToolCallRow.tsx`: tool call rows, status icons and categories. `tool-output.ts`: output previews and the loss marker.
  - `ToolCallViewer.tsx` and `tool-call-view.ts`: `/view`, the tool call pager.
  - `DiffOverlay.tsx` and `diff-view.ts`: `/diff`, the working-tree browser (reuses the pager).
  - `checkout-sharing.ts`: which Agents rows share a checkout.
  - `ErrorBanner.tsx`: the error banner and the no-session notice, with their row counts.
  - `HelpOverlay.tsx`, `shortcuts.ts` and `KeyHints.tsx`: searchable help, centralized shortcut/key catalog and priority-dropping overlay key hints.
  - `transcript-search.ts` indexes displayed text and tool documents. `app/use-transcript-search.ts` and `app/TranscriptSearchHost.tsx` handle search, jumps and per-entry expansion.
  - `ChatStream.tsx`, `chat-selection-model.ts`, `chat-selection-paint.ts` and `use-chat-mouse-selection.ts` (drag selection), `Header.tsx`, `Footer.tsx` (one-line mode, quota and context), `ActivityDock.tsx`.
  - `SessionSwitcher.tsx`: the Agents view.
  - Pickers and modals: `*Picker.tsx`, `PermissionModal.tsx`, `ContextPanel.tsx`, and `SettingsModal.tsx` with its tabs in `settings/`.
  - `theme.ts`: the per-model theme, `useTheme()`. `terminal-background.ts`: OSC 11 / `COLORFGBG` terminal background detection. `animation-clock.ts`: the single shared animation timer. `usage-color.ts`: the quota gradient and context steps.
- **`src/git/`:**
  - `git-command.ts`: `runGit`, the one bounded Git runner (argument arrays, timeout, output cap, bytes out, optional stdin; `--no-optional-locks` and fsmonitor off on every call).
  - `working-tree.ts`: the `/diff` reader (`readWorkingTreeStatus`, `readFileDiff`). Read-only: plumbing diffs that never rewrite the index, `--literal-pathspecs`, configured clean filters switched off.
- **`src/domain/models.ts`:** model and effort rules.
- **`src/util/`:** guards, semver, fuzzy match, `terminal-text.ts` (`stripTerminalControls`, the one stripper for untrusted text, `cleanTranscriptText` for transcript display, and `showControls`, which spells hidden characters out) and `workspace-path.ts` (`workspaceRelativePath`).
- **`src/input/`:** clipboard, pasted image paths, workspace file index.
- **`src/mascot/`:** periodic model tiles (`ModelArt.tsx`) and generated art (`model-art.generated.ts`).

## Layering
Same-level and downward imports are allowed; upward imports, unknown `src/` directories, and unclassified root files are rejected (`tests/acp/subprocess-policy.test.ts`). Modules below level 3 never import `react`, `ink`, `react-reconciler`, or `scheduler`.

| Level | Directories / root files | Role |
|---|---|---|
| 4 | `cli.ts` | Top-level CLI composition; nothing in `src/` may import it. |
| 3 | `ui`, `mascot`, `react-runtime.ts` | TUI, model art (imports UI helpers), and React/Ink preload (out of `engine` and below). |
| 2 | `engine` | Non-UI lifecycle composing clients and stores without React, Ink, or UI imports. |
| 1 | `acp`, `store`, `git`, `input`, `types` | Core adapters, stores, git, input, and shared ACP types (`types/acp.ts` imports `CheckoutInfo` from `acp`). |
| 0 | `domain`, `util`, `cli-args.ts` | Shared rules, utilities, and UI-free CLI argument parsing. |

- Every `src` file stays under 1000 lines.

## Invariants (never break)
- **Code speaks for itself (HIGH PRIORITY):** Avoid comments by default—code should speak for itself through clear naming and structure. Never write comments that narrate what code does, or that justify bad behavior, workarounds, or lazy routes; fix the code instead. Only keep or write a comment when it captures a genuinely critical, non-obvious invariant, protocol/terminal/platform trap, or subtle constraint that cannot be expressed in code alone.
- **No added capabilities:** `clientCapabilities: {}`.
- **Local commands:** Only a typed standalone `!` in an empty session prompt enters command mode. Keep commands and output out of ACP, prompt history and queues. Stop children on transcript replacement, close and exit.
- **No prompt overhead:** never add wrapper text to prompts, `ask_question` answers or picker changes. Pickers use `session/set_model` and `session/set_config_option`.
- **Slash commands:** text starting with `/` reaches agy only if agy advertised that command. Anything else is handled locally or shown as "Unknown command", except a path: a first word with a second `/` (`/etc/hosts …`) is sent as a normal prompt.
- **Parallel sessions:** never serialize sessions behind a global lock.
- **History:** never delete agy's disk history. Crash recovery never reloads closed sessions.
- **Policy-safe agy access:**
  - Only the first-party subcommands `agy usage --json` (agy 1.5.22+) and `agy remote-control start|status|stop`.
  - Run them with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, with timeouts and output caps, and one call in flight per subcommand.
  - Never read agy tokens, the keyring or `~/.gemini/antigravity*`.
  - `/quota off` turns quota polling off. The limits are in `PROJECT_SCOPE.md`.
- **Debug log:** off by default. When on, it is written to the XDG state dir `supergravity/` as files created 0600 with `O_EXCL`. Keep at most two 10 MiB parts per run. Prune only during a debug run, keeping the newest five runs and protecting recent, live or indeterminate owners.
- **Terminal restore:** every exit path restores the primary screen, the cursor, auto-wrap and mouse reporting.
- **Exit codes:** Ctrl+C pressed twice → 130, SIGTERM → 143, SIGHUP → 129.
- **Internal errors:** an unhandled rejection shows a banner and keeps sessions running; an uncaught exception is fatal (restore, exit 1).
- **Permission modal:** never truncates what is being approved.

## Tests
- There are 20 files in `tests/{acp,store,input,ui,e2e}`. Add a test to the existing file for its area; don't start a new file per component.
- **Spine:** `tests/helpers/fake-agy.ts` (`FakeAgyServer`, `createConnectedClient`) runs the real `AcpClient` over NDJSON and records `invariantErrors`. Every test that uses it asserts that `server.invariantErrors` is empty.
  - `tests/e2e/tui-acp.test.tsx`: the real `<App />` over the real client.
  - `tests/e2e/cli-process.test.ts`: spawns `src/cli.ts` with `tests/helpers/fake-agy-bin.mjs` on `PATH`.
- Test UI behavior through the fake agy, not a hand-written client mock. Never `vi.mock("ink")`. Assert on the rendered frame or on the JSON-RPC frames that agy receives.
- `tests/helpers/ui.ts` has `renderTty` (a real Ink render with real sizes), `waitForFrame`, `pressEsc` and `flushMicrotasks`. Ink output is throttled, so wait for the frame you expect (`waitForFrame` or `vi.waitFor`) before you assert on stdout, never a fixed sleep.
- Don't test constants, colors, ANSI details, animation frames or exact copy.
- Each behavior has one owner test (see `docs/TEST_FEATURE_MAP.md`). Add an input as a row of the owner's `it.each` table rather than a new test.
- Property tests live in the owner file and use the shared arbitrary in `tests/helpers/terminal-text-arb.ts`.
- No wall-clock budgets (`toBeLessThan(ms)` on elapsed time) and no fixed sleep before a negative assertion: use `vi.waitFor`, `waitForFrame`, fake timers, `vi.setSystemTime` or held fake-agy responses. Performance belongs in `npm run bench`.
- `tests/helpers/env.ts` has `withPlatform("win32", fn)` to run Windows branches on any OS, `hasCommand` and `isPosix` for `describe.runIf`/`it.runIf` (never an `if` on the platform inside a test), and `gitEnvFor` for git in temp dirs. `tests/helpers/import-trace.mjs` checks which modules a CLI path loads.
- `npm test` needs no build.
- `tests/helpers/setup.ts` clears an inherited `NO_COLOR`, `FORCE_COLOR=0` and `TERM=dumb`, so tests render in color on any shell; CI runs the suite once more with `NO_COLOR=1`.

## Working rules
- Default branch: `master`.
- Make one commit per fix, with no `Co-Authored-By` or other AI attribution.
- Use TDD: write a failing test first. Before you commit, run `npm test` and `npm run typecheck`.
- Before merging a version milestone PR, bump `"version"` in `package.json` and `package-lock.json` to match the version being shipped (so `sgy --version`, Status, and npm publish stay in sync).
- After making and pushing changes, rebuild and update whatever is needed (e.g. `npm run build` so `dist/` and the linked `sgy` binary are up to date, plus `npm run generate:mascot` if mascot assets changed) so the user can `/restart` to have the changes applied.
- Model selection: only use Gemini Neon (harder tasks) or Gemini Helium (easier tasks). Never use Carbon or Hydrogen.

## Workflow Docs (`docs/workflow/`)
Workflow: Uses the 6-stage Define -> Plan -> Build -> Verify -> Review -> Ship loop.
- `docs/workflow/define/` - Specs (`YYYY-MM-DD-<slug>.md`) and the open backlog (`PENDING.md`).
- `docs/workflow/plans/` - Active and queued plans (`YYYY-MM-DD-<slug>-v1.md` or version milestones like `0.8.4.md`).
- `docs/workflow/reviews/` - Final diff, PR, or release review reports, scoped `Guardrail-Override:` justifications, and versioned `sgy-receipt v1` verification receipts (`docs/workflow/reviews/<version>.md`).
- Do not preload these folders; open only the specific file relevant to the current task or area.
- For plans, check the `Status` line and ignore `superseded` plans unless asked.
- **Fresh Check session (read-only source review):** run Check in a fresh session with read-only source access so it reviews independently of Do. Compare the Plan against Do, try at least one counterexample or failure case against the changed behavior, and record findings and failures in `docs/workflow/reviews/<version>.md`. Explicitly classify any unmatched executable path in `scripts/lib/verify-routes.ts` rather than letting it fall through silently. After Act fixes, rerun every affected route (`npm run verify` and, locally when required, `npm run verify:live`) and refresh receipts for the updated inputs; an unchanged historical receipt cannot satisfy a fresh route, and a missing, blocked, skipped, unsupported, stale or failed receipt never satisfies a route. Keep CI fully offline with respect to `agy`.
- **After the PR is merged:** update permanent docs (`PROJECT_SCOPE.md`, `TEST_FEATURE_MAP.md`), then delete the merged plan and review files and remove completed ideas from `docs/workflow/define/`. Move anything left undone into `docs/workflow/define/PENDING.md` with enough context to act on later.
- **Manual tests:** whenever you suggest a test that a person must do before a merge or an npm release (real agy, a real terminal, another OS), add it to `docs/MANUAL-TESTS.html` as one short checkbox `<li>` under the workflow that shares its setup. Keep prompts that can use one session together and avoid release headings. Include what to do and what to look for. When the person must send a prompt or run a command, put the exact text in its own `<pre>` right under the check, ready to copy (no placeholders to fill in). Edit the raw HTML; keep `&`, `<`, `>` escaped. Remove a check once it passes and nothing depends on it.
