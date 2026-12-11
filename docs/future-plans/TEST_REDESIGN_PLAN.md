# Test redesign plan

Goal: a suite that guards every intended behavior once, at the cheapest level that can really observe it, with fewer and shorter tests and no timing luck.

Companion files:
- `docs/TEST_FEATURE_MAP.md`: every intended behavior, where it lives, its current tests and its proposed single owner test.
- `docs/TEST_WATCHLIST.md`: behaviors that were tried and verified untestable (or only testable on some OS or by hand), so devs know to watch them.

This file is a plan in the `docs/future-plans/` sense of `AGENTS.md`. The rewrite itself is shipped (section 0), but migration step 5 is not done and the section 8 findings marked as needing a decision are still open (Ctrl+Backspace as `^H`, tmux OSC 52, `TERM=dumb`, the balanced-collapse intent, the `delegate_task` effort doc, the `/config get|set` key doc, dead code). When they are settled, fold the watch list into `PROJECT_SCOPE.md` and delete this file.

## 0. Status (PR #4)

The rewrite is done on branch `test/redesign-rewrite`, built on top of PR #2 (the safety, approval, history and long-paste fixes), whose new tests are folded into the rewritten files. Measured on that branch, 4 CPUs, Node 22:

| Measure | Before (`5146ad6`) | After (PR #2 + rewrite) |
|---|---|---|
| `it` blocks (an `it.each` counts as 1) | 803 | 507 |
| Runtime cases (table rows counted) | 828 | 1,754 |
| Test code (`*.test.ts(x)`) | 28,649 lines | 22,084 lines |
| v8 coverage, lines | 90.7% | 95.1% |
| v8 coverage, branches | 82.3% | 87.1% |
| Needs a built `dist/` | yes | no |
| Tests with wall-clock thresholds | 7 | 0 |

The suite passed repeated normal runs, shuffled runs and runs with 4 CPUs kept busy, and CI on Linux, macOS and Windows. About 135 mutations were tried in private copies of `src/` during the rewrite, and a later independent round tried 125 more aimed at user-visible behaviour. The real survivors of that round in the prompt queue, permission content and chat scrolling now have tests that kill them; the rest are listed in the PR as open gaps.

Tests went from 803 to 497 mostly because inputs were folded into `it.each` tables, not because tests were deleted: of the 791 verdicts in Appendix A, 46 were DROP and 367 MERGE, and every merged input survives as a table row.

Deviations from this plan:
- The `platform` parameter of section 6 was done with `withPlatform()` in `tests/helpers/env.ts` instead of a `src/` change. The test rewrite itself changes no `src/` file; the bugs it found were fixed afterwards in separate commits (see `BUGS_FIXED.md`).
- MOVE verdicts across files were left in place (they pass; moving them is cosmetic).
- Scenarios were kept to one flow each, and each step asserts before the next runs, so a failure points at its step. The debugging cost of long scenarios, raised in a review of PR #3, is the trade-off for covering wiring once.

## 1. Baseline (measured on `5146ad6`)

| Measure | Value |
|---|---|
| Test files | 20 |
| Tests (runtime cases) | 828, all passing after `npm run build` |
| Test code | about 29,000 lines |
| Source code | about 37,000 lines in `src/` |
| Full run | about 27 s on 4 CPUs |
| v8 coverage of `src/` | lines 90.7%, branches 82.3%, functions 91.8% |

How redundancy was measured: every test was run once with V8 precise coverage captured per test (an `afterEach` hook that calls `Profiler.takePreciseCoverage`; the script is in Appendix C). From that:

| Finding | Count |
|---|---|
| Tests needed to keep 100% of today's covered code (greedy set cover) | 440 of 828 |
| Tests needed for 99% / 95% of it | 226 / 98 |
| Tests that cover no code that any other test misses | 447 |
| Tests whose covered code is a subset of one other single test | 151 (120 of them in the same file) |

Coverage-redundant is not the same as assertion-redundant, so every verdict in Appendix A comes from reading the test body; the numbers were only the lead. Subprocess tests (`tests/e2e/cli-process.test.ts`) are not instrumented, which is also why `src/cli.ts` reads as 68%.

What the research found, in one paragraph: the suite is solid on the core invariants (a deliberate mutation that added wrapper text to prompts broke 12 tests; one that serialized sessions broke the parallel-turn test), but many of its tests repeat inputs another test already proves (the cut in test count comes mostly from folding inputs into tables, not from deleting tests), many single-key or single-input tests should be one table, a few important user paths are never run end to end (most of `use-session-actions.ts`, the bell/OSC 9 alert, Ctrl+O, the crash-loop cap, the CLI crash handler, the 50-entry open-sessions cap, the Windows rename retry), and seven tests depend on wall-clock speed.

## 2. Principles for the new suite

1. **One owner per behavior.** Each row of `TEST_FEATURE_MAP.md` names exactly one owner test. Other tests may pass through the behavior but do not assert it again.
2. **Pick the lowest level that can observe the behavior.** Levels, cheapest first: pure unit → filesystem in a temp dir → `AcpClient` over `FakeAgyServer` → component via `renderTty` → real `<App/>` over the fake agy → subprocess or PTY. A pure function gets a unit table; a wiring promise ("pressing X in the app sends Y to agy") gets an App test.
3. **Tables for inputs, scenarios for wiring.** Parsers, key decoders, slash routing, config fields and platform matrices become `it.each` tables where each row is one input and one expected outcome. Wiring between UI, store and client is proven by a small number of long scenario tests (section 4) that walk a realistic session and assert many behaviors on the way.
4. **Assert outcomes, not implementation.** Assert on JSON-RPC frames agy receives, on files written, on exit codes and on rendered text matched loosely. Keep the existing `AGENTS.md` bans: no colors, ANSI details, animation frames, constants or exact copy. Tests that break this rule (22 in the UI output files alone) are marked DROP or REWRITE in Appendix A.
5. **No wall-clock thresholds.** Replace every `toBeLessThan(ms)` with a deterministic probe: an import-trace hook, held fake-agy responses, fake timers or an injected clock (section 6).
6. **Inject the environment.** Platform, clock, PATH and clipboard runners are parameters, so Windows and macOS branches run on Linux too. Tests that need a real OS feature are tagged and skipped visibly, never weakened by an `if` inside the test.
7. **Every fake-agy test keeps asserting `server.invariantErrors` is empty**, and the invariant checker grows one rule (no `_meta.antigravity.systemPrompt` or `autoReview` in any frame), so the "no prompt overhead" policy is guarded by every integration test at no extra cost.

## 3. Target layout

The 20 files stay (as `AGENTS.md` asks), with these counts. "Now" counts test bodies; "Proposed" counts `it` blocks, where an `it.each` table counts as one block and keeps every distinct input as a row.

| File | Now | Proposed | Main change |
|---|---|---|---|
| tests/acp/protocol.test.ts | 63 | 42 | Session lifecycle scenario, start/stop race table, MCP raw-frame table, reaper timeline |
| tests/acp/quota.test.ts | 36 | 16 | Parser and probe tables |
| tests/acp/subprocess-policy.test.ts | 46 | 28 | `runAgyCommand` result table, availability contract table |
| tests/acp/wire-parsers.test.ts | 20 | 16 | Parser tables |
| tests/e2e/cli-process.test.ts | 11 | 9 + 2 new | Import-trace probe for `--version`; crash-restore PTY test; real SIGKILL escalation |
| tests/store/persistence.test.ts | 44 | 22 | State-dir round trip; config field table |
| tests/store/local-stats.test.ts | 21 | 15 | Fixed clock; 2 tests move to UI files |
| tests/store/session-store.test.ts | 46 | 32 | Optional store lifecycle scenario |
| tests/store/acp-fixtures.test.ts | 21 | 12 | One replay test per fixture |
| tests/input/clipboard-images.test.ts | 48 | 14 | One per-platform clipboard matrix; fake-binary smoke test |
| tests/input/workspace-and-util.test.ts | 32 | 17 | Mention and path tables; 3 tests move to acp |
| tests/ui/prompt-input.test.tsx | 77 | 17 | Editing-key, chip, paste, mouse and history tables |
| tests/ui/prompt-queue.test.tsx | 12 | 3 | One "running turn" scenario |
| tests/ui/slash-routing.test.ts | 33 | 6 | One slash dispatch table |
| tests/ui/pickers-and-modals.test.tsx | 57 | 29 | Permission, ask_question and settings tables |
| tests/ui/chat-stream.test.tsx | 68 | 50 | Transcript scenario |
| tests/ui/chrome-and-layout.test.tsx | 94 | 39 | Layout matrix; attention scenario; 10 tests move to their own areas |
| tests/ui/session-switcher.test.tsx | 37 | 22 | Agents-view scenario |
| tests/ui/terminal-and-exit.test.tsx | 34 | 14 | Capability and SGR tables; kitty negotiation test |
| tests/e2e/tui-acp.test.tsx | 28 | about 23 | Editing-session, slash-matrix, approvals and pickers scenarios |
| **Total** | **about 830** | **428** | Table rows keep every distinct input and add about 100 rows for gaps |

So the suite roughly halves in test count, loses no input that is checked today, and gains the gap coverage of section 5. Exact per-test verdicts (KEEP, MERGE into X, DROP, REWRITE) are in Appendix A.

## 4. Combined scenario tests

Each one replaces several tests and owns several behaviors. IDs refer to `TEST_FEATURE_MAP.md`. Items marked "prototype passes" were written and run during the research.

| # | Name and file | What it walks through | Owns | Replaces |
|---|---|---|---|---|
| S1 | Session lifecycle, `acp/protocol` ("P #n" = row n of the protocol.test.ts table in Appendix A) | new session with saved model/effort/mode → prompt streaming a tool call and a permission → approve → cancel → crash mid-turn → replay → reload → fork → close; settings re-applied after crash, reload and fork | ACP-076, 079, 081, 084, 086, 091, 094 | P #13, parts of #17, #19, #31 |
| S2 | Start/stop/restart race table, `acp/protocol` | 10 rows: start during stop, during recovery, concurrent starts share one spawn, stop dedupe, stopSync, restart interrupted by stop, start after stop re-enables the orchestrator (X-001) | ACP-055, 058–063, 090, X-001 | 5 tests |
| S3 | MCP raw-frame table, `acp/protocol` | bad auth ×4, oversized frames, -32700, -32601, unknown tool, bad arguments, handler throw (prototype passes, 11 rows) | ACP-122–125 | 1 test, fills mcp-server.ts gaps |
| S4 | CLI signals and crash teardown, `e2e/cli-process` (in-process `main()`) | SIGINT → 130 and second signal forces exit; SIGTERM with a hung stop → 143 at the 5 s deadline (fake timers); uncaught exception → exit 1; terminal restored, quota disposed before `client.stop`, listeners removed (prototype passes 12/12) | ACP-018–024 | new; lets the PTY test shrink |
| S5 | Orchestrator delegation tables, `acp/protocol` | builder setup failures, Hydrogen effort guard, MCP attachment by entry point; reaper timeline with fake timers | ACP-068, 069, 130–132, 136, 138 | about 15 tests |
| S6 | State-dir round trip, `store/persistence` | migrate legacy dir → write config, sessions, open-sessions, history, stats → reload every store → modes 0600/0700, no temp files | ST-001, 010, 011, 024, 032, 040, 044, 063 | 3 tests, and the 0600 checks in 6 others |
| S7 | Fixture replay per ACP fixture, `store/acp-fixtures` | every recorded fixture fed live and as replay; tool calls, steps, subagent role, badge | ST-120, 124, 125, 128 | 8 tests |
| S8 | Per-platform clipboard matrix, `input/clipboard-images` | about 30 rows over linux-wayland/x11/none, darwin, win32 with an injected runner; plus one smoke test with fake `xclip`/`wl-copy`/`osascript`/`powershell.exe` binaries on PATH (prototype passes 5/5) | IN-001–014 | 20 tests |
| S9 | Editing session, `e2e/tui-acp` | type with newlines and Ctrl+A → exact prompt frame; history ↑; Ctrl+R; image chip sent before text; failed send restores draft; Shift+Tab once; `?` help; kitty copy; Ctrl+C sequence and window expiry with a mocked clock; ← opens Agents | UIP-002, 005, 010–012, 037, 045, 061, 097, 098, 106–108 | parts of 3 tests |
| S10 | Slash command matrix, `e2e/tui-acp` | about 35 rows of input × session state × advertised commands, including `/fork`, `/reload` and `/add-dir` refused mid-turn, forwarded commands queued mid-turn, local ones run at once | UIP-063, 120–147 | most of 7 tests |
| S11 | Running turn, `ui/prompt-queue` | queue add, ↑ pop, drain, Esc cancel keeps draft, pause and resume, Ctrl+X with dropdown open, Ctrl+Enter force-send without overlap, failed queued send | UIP-003, 034, 085–099 | 10 tests |
| S12 | Approvals and ask_question, `e2e/tui-acp` | permission during a failed model switch, PgDn/End on a long command, ↓↓ Enter picks the third option, Esc cancels; ask_question single, multi, Other, Esc restores | UIP-110, 155, 179, 185–190 | 1 test (and fixes its order dependence) |
| S13 | Pickers through the App, `e2e/tui-acp` | `/model`, `/effort`, `/thought` with `s`, `/permissions`, `/color`, Config default model, Orchestrator custom with `d`, mid-session confirm | UIP-151–161, 204 | half of 1 test; covers the untested half of `use-session-actions.ts` |
| S14 | Transcript scenario, `ui/chat-stream` | thought → text → reads → command → diff in detailed mode; Ctrl+O and kitty Ctrl+O; scroll anchor kept; `/focus minimal` and `balanced` (prototype passes) | UIV-064, 070–087 | 4 tests |
| S15 | Layout matrix, `ui/chrome-and-layout` | about 14 rows of size × headerSize × stickyHeader × overlay × dock, plus a NO_COLOR row; per frame: fits rows and columns, one footer on the last line, prompt borders intact | UIV-014, 024–029, 136, 137 | 18 tests |
| S16 | Attention scenario, `ui/chrome-and-layout` | background permission → exactly one BEL + OSC 9; throttled within 5 s; error counts as needing input; notifications off and non-TTY write nothing (prototype passes, and fails when its condition is flipped) | UIV-180–184 | new |
| S17 | Agents-view scenario, `ui/session-switcher` | groups, hover preview without switching, `+ New session` defaults, double Ctrl+X closes, lazy restore with original settings, load error keeps the row | UIV-150–169 | 4 tests |
| S18 | PTY smoke, `e2e/cli-process` (skipped without tmux or python3) | alt screen and mouse modes on, raw SGR wheel scrolls, final layout after a resize drag, 2×Ctrl+C restores everything and exits 130 | UIV-011, 012, 016 | parts of 2 tests |

## 5. Gaps to fill (no test today), by value

1. Most of `src/ui/app/use-session-actions.ts` (57% covered): mode, color, default model and custom orchestrator selections, and Esc on ask_question, are never run through the App. Owner: S12, S13.
2. Background bell and OSC 9 alert (`App.tsx:441-469`, 0% covered). Owner: S16.
3. Ctrl+O in the real App and kitty Ctrl+O. Owner: S14.
4. Crash-loop cap (`client.ts:647-655`): after repeated crashes the client stops respawning and marks sessions "crashed repeatedly". Verified testable. Owner: new row in S1.
5. CLI crash handler (`cli.ts:409-415`): an uncaught exception or rejection restores the terminal and exits 1. Verified 4/4 in a PTY. Owner: S4 plus one PTY row.
6. Closing a planner closes its builders (`orchestrator.ts:351-373`). Owner: S5.
7. MCP error paths (`mcp-server.ts:134-158, 425-578`). Owner: S3.
8. Open-sessions cap of 50 (`local-open-sessions.ts:92, 146`). Owner: S6.
9. Windows rename retry on EPERM/EBUSY (`atomic-file.ts:33-41`): untested on every OS including Windows CI. Owner: new unit table with a `renameSync` spy.
10. The five Windows branches read from `process.platform` with zero Linux coverage: `slash-dispatch.ts:251/261`, `debug-log.ts:80`, `atomic-file.ts:33`, `transport.ts:128`, `agy-command.ts:226-232`. All five were exercised on Linux in the research. Owner: one row each, after adding a `platform` parameter.
11. `/reload` refused mid-turn (never tested at any level). Owner: S10.
12. Permission modal ↑/↓ choice and long diff lines with color spans wrapping without truncation. Owner: permission table in `pickers-and-modals`.
13. Most argument and error forms of `slash-dispatch.ts` (77%). Owner: slash dispatch table.
14. Balanced-view collapse of runs of 4 or more, syntax-highlighting language rows (token kinds, not colors), table column shrink, builder TTL labels. Owner: rows in the existing chat-stream and chrome tables.
15. Policy checks with no guard today: never reading `~/.gemini` or the keyring, the layering rule (`ui → store/acp → domain/util`), and the 1000-line cap (`ChatEntryView.tsx` is at 949 lines, `App.tsx` at 947). Owner: one new "policy static checks" test that greps `src/`.
16. Smaller documented behaviors with no test: `+N dirs` in the header, compact header hiding its tile below 40 columns, no picker writing `[system]` lines, Agents/Resume merging several restore warnings into one banner, `/fork` of a closed session leaving it closed, Ctrl+V feedback on the no-session screen. See X-rows in the map.

## 6. Infrastructure changes (do these first)

| Change | Why |
|---|---|
| Vitest `globalSetup` that runs `tsc` (or fails with a clear message) | `sgy --version` test silently needs a fresh `dist/`; without it `npm test` fails locally, and with a stale one it tests old code |
| Import-trace probe for `--help`/`--version`/unknown flags: run `src/cli.ts` with a `module.registerHooks` hook that logs any resolve of `ink`, `react` or the ACP SDK | Replaces the flaky 120 ms budget (failed 6/6 with 4 busy CPUs) with a deterministic check of the actual promise "loads no UI" |
| Hold fake-agy `session/load` responses instead of measuring 45/100 ms in "Review Focus #1" | Failed 2/6 under load; the rewrite passed 12/12 |
| Move or delete the 5 remaining perf thresholds (`< 10 ms`, `< 15 ms`, `< 50 ms`, `< 2000 ms`) into `npm run bench` | Not behavior, and risky on shared CI runners |
| Fixed clock (`vi.setSystemTime`) in date-based tests; build days with `new Date(y, m, d - 1, 12)` | `renders Stats tab with heatmap…` fails for one hour a year after a DST change (reproduced) |
| `platform` parameter for the five hardcoded `process.platform` branches | Lets Windows paths run on Linux, as `state-dir`, `clipboard` and `agy-command` already do |
| `describe.runIf(posix)` instead of `if (process.platform !== "win32")` inside tests; skip guards for missing `git`, `python3`, `tmux`; `GIT_CEILING_DIRECTORIES` for git tests in temp dirs | Skips become visible in the report instead of silently weaker tests; a `TMPDIR` inside a repo breaks 2 tests today |
| `fake-agy-bin.mjs`: keep the process alive when `FAKE_AGY_IGNORE_SIGTERM=1`; answer `usage --json` with the recorded fixture shape | The "escalates SIGTERM to SIGKILL" test never sends SIGKILL today (the fake exits by itself); every subprocess run feeds quota a payload that isn't agy's real shape |
| `checkWireInvariants` rejects `_meta.antigravity.systemPrompt` and `autoReview` | Guards a documented exclusion in every fake-agy test |
| Replace fixed `tick(20–60 ms)` sleeps followed by negative assertions with `waitForFrame`/`vi.waitFor` | Faster, and a negative assertion after a short sleep can pass falsely |
| Wait for the lazy picker frame after `/model` in the approvals test | It fails 4/4 when run alone (lazy chunk not loaded yet); passes today only because an earlier test loads the chunk |

## 7. Migration order

Each step is its own PR and keeps `npm test` and `npm run typecheck` green.

1. Infrastructure (section 6). No test is removed yet.
2. Add the gap tests and scenarios S1–S18, next to the old tests. Re-run the per-test coverage script: every DROP or MERGE candidate should now be a coverage subset of its target.
3. Per file, apply Appendix A: merge into tables, delete DROP tests, rewrite REWRITE tests. Start with the files with most to gain: `prompt-input`, `chrome-and-layout`, `clipboard-images`, `slash-routing`, `terminal-and-exit`.
4. Check that nothing was lost: line and branch coverage must not fall below 90.7% / 82.3%, and two mutation spot checks per area (break one owned behavior, see its owner fail) must still fail.
5. Update `AGENTS.md` (test counts, levels, the owner rule), move the watch list into `PROJECT_SCOPE.md`, delete this plan.

## 8. Findings that need a decision before tests can be written

These are behaviors where the code and the docs disagree, or where the code looks wrong. A test can't be written until someone decides which side is right.

| Finding | Evidence | Options |
|---|---|---|
| Concurrent instances lose each other's writes to `sessions.json` and `history.json` | 4 processes × 50 writes lost about 61–64% of entries in 5/5 runs (no corruption, only lost updates). Docs say concurrent instances keep each other's changes | Add a lock file or re-read on conflict, or document the limit |
| Settled by PR #2: the 500-entry history cap is per workspace, with an overall ceiling | `local-history.ts` | Owned by the history cap rows in `persistence` |
| Ctrl+Backspace sent as `^H` (VTE-style terminals) deletes one character, not a word | Reproduced in `PromptInput`; FEATURES.md promises word delete | Treat `\x08` as word delete, or document |
| tmux-wrapped OSC 52 is dropped under tmux 3.3+ defaults | Verified in tmux 3.4: DCS-wrapped OSC 52 dropped, raw OSC 52 captured | Emit raw OSC 52 (or both) under `$TMUX` |
| `TERM=dumb` still enters the alt screen and turns on mouse reporting | Verified in tmux | Skip alt screen and mouse for `TERM=dumb` |
| Balanced collapse also collapses a leading run and counts thoughts as "actions" | `transcript-groups.ts` probe | Confirm intent |
| `delegate_task` effort: FEATURES.md says `low|medium|high`, code accepts `xhigh` too | `mcp-server.ts:15` | Fix the doc |
| `/config get|set` only accepts 8 `orchestrator.*` keys, docs imply any key | `slash-dispatch.ts:432-452` | Fix the doc or extend |
| Dead code: `SessionStore.flushActive`, the envelope branch in `unwrapSessionUpdate`, `computeToolDiffStats`, `isUnderRoot` | No callers | Delete instead of testing |
| Open bug D-504 (Planner should use only `delegate_task`) | ROADMAP | Test comes with the fix |
| Settled by PR #2: overlapping permission requests now queue (ACP-102) | `permissions.ts` `handleRequest`; reported by a review of PR #3 as a lost approval when agy asks twice | Owned by the PermissionBroker table and the approvals scenario |
| Settled by PR #2: session titles and OSC 9 alerts are stripped of control characters (UIV-180) | `App.tsx` attention effect; reported by the same review as an escape-code leak | Owned by the attention scenario's hostile-title rows |
| Decided by the owner: `defaultMode` defaults to `auto` and applies only to new sessions (ST-020) | `local-config.ts` FIELDS, `new-session.ts`; reported by a review of PR #3 | Owned by the "default mode for new sessions" tests in `protocol` and the config table in `persistence` |
| Settled by PR #2: long pastes fold into chips and the prompt height is capped | Reported by the same review; not reproduced or located here | Owned by the long-paste table in `prompt-input` |
| Fixed: kitty Ctrl+O toggled twice (UIV-086) | `App.tsx` | Owned by the Ctrl+O rows in `chat-stream` |
| Fixed: at 100×12 a long permission modal pushed the prompt and footer off screen | `use-layout-budget.ts`, `PermissionModal.tsx` | Owned by the layout matrix rows with 2, 3 and 4 options. Still open: with the pinned (default) header, below about 16 rows, the modal can still push the footer off; a taller multi-line draft is not counted either |
| Fixed: the Agents view at 14 rows with a draft hint rendered 15 lines | `SessionSwitcher.tsx` | Owned by the height sweep in `session-switcher` |
| Fixed: `listWorkspaceEntries` returned its cached array on a miss | `workspace-files.ts` | Owned by the cache rows in `workspace-and-util` |
| Fixed: h1/h2 markdown headings used the model accent | `chat-markdown.tsx` | Owned by the accent comparison in `chat-stream` |

Smaller doc drift (stale numbers, `agy-process.ts` listed in `AGENTS.md` but missing, `xsel` in README) is listed in `TEST_FEATURE_MAP.md`, section "Where the docs and the code disagree".

## Appendix A. Per-test verdicts

Written by area. Verdicts: KEEP (owner of the named behavior), MERGE into X (carry the named assertion over, then delete the body), DROP (fully duplicated by the named test), REWRITE (asserts a constant, color, frame or exact copy, or uses a wall clock), MOVE (belongs to another area's file). Short test IDs (P #n, PI-nn, CS-nn, …) are defined in each table, or in Appendix B for the UI input files.

### A1. ACP and process area (tests/acp, tests/e2e/cli-process)

Verdict legend: KEEP (owner), MERGE into X (carry over the named assertion; the body disappears), DROP, REWRITE, MOVE (belongs to another area).

##### B1. tests/acp/protocol.test.ts (63 → 42 bodies)

| # | Test | Verdict |
|---|---|---|
| 1 | accepts agy >= 1.5.0 with version and rejects failures or older versions | MERGE into S "checkAgyAvailability contract table" (rows: >=1.5.0 ok+version, <1.5.0 fail, unparseable ok, failure messages) |
| 2 | maps auth errors without false-matching words like designing or signing | KEEP (owner ACP-103); convert to it.each; add formatCliStartupError rows (ACP-017) |
| 3 | rewrites frozen session notifications without modifying the source | KEEP (ACP-050) |
| 4 | forwards a custom environment without an auto-compact override | MERGE into #14 (row: custom env forwarded, no AGY_CLI_AUTO_COMPACT_OVERRIDE) |
| 5 | waits for a concurrent stop before starting a fresh child | MERGE into NEW "start/stop/restart race table" |
| 6 | reports initialize failure to start callers waiting for crash recovery | MERGE into race table |
| 7 | terminates a child if stop interrupts its initialize request | MERGE into race table |
| 8 | cancels an already-aborted permission without creating a pending prompt | MERGE into NEW "PermissionBroker table" |
| 9 | retains the latest override supplied during a restart | MERGE into #10 (carry: 3 concurrent restart() calls → one spawn with the last override) |
| 10 | applies a changed restart override received after the child has spawned | KEEP (owner ACP-064) |
| 11 | rejects restart requests during shutdown | MERGE into race table |
| 12 | rejects a restart interrupted by shutdown | MERGE into race table |
| 13 | waits for the session replay before sending a prompt after a crash | MERGE into C1 scenario (carry: prompt after crash is sent only after session/load resolves) |
| 14 | spawns default vs --isolated, sends {}, logs frames, forwards autoCompactOverride, and handles startup auth errors | KEEP (owner ACP-047/048/049/053), REWRITE as it.each spawn contract; absorb #4, #28 |
| 15 | multiplexes concurrent sendPrompt turns in parallel and handles list, load, modelThoughtLevels, and accountTier | KEEP (ACP-070, 077, 083) |
| 16 | decodes tolerant session/update variants without SDK Zod errors and logs unmodified method name | KEEP (ACP-085) |
| 17 | handles permissions, cancelTurn, active vs idle closeSession, stopReasons, -32800, and normalizePermissionContent | KEEP (ACP-079/080/081/101) |
| 18 | sends image blocks with zero overhead, imagesFirst ordering, unsupported refusal, and post-crash capability update | KEEP (ACP-078) |
| 19 | recovers from single and chained crashes without reloading closed sessions or duplicating replay, and escalates stop() SIGKILL | KEEP (ACP-086/087) |
| 20 | reloads from real fixture with rollback on error, turn guard, and guard release on throw | KEEP (ACP-072); absorb #23; add "refused during active turn" row |
| 21 | handles /fork, /add-dir, capability omissions, and idempotent /logout using real agy fixture | KEEP (ACP-073/074/075) |
| 22 | a fresh agy process loads a session with the folders saved in sessions.json | KEEP (ACP-071) |
| 23 | Review Focus #1: failed reloadSession preserves title, usage, commands, model, and mode | MERGE into #20 (carry: title, usage, commands, model, mode survive a failed reload) |
| 24 | Review Focus #1: crash recovery reloads open sessions concurrently without blocking closeSession | REWRITE (wall clock `< 45`/`< 100`; flaky 1/12). Gate session/load responses, assert all loads pending at once and closeSession resolves while held (verified, 12/12) |
| 25 | sendPrompt rejects overlapping re-entrant turns on the same sessionId | KEEP (ACP-076) |
| 26 | createLoggedStream returns base.writable unwrapped when debugLogger is disabled | DROP (implementation detail; behavior covered by #3 and #27) |
| 27 | createLoggedStream serializes write and close when logging is enabled without locked-stream errors | KEEP (ACP-051); add abort row (ACP-052) |
| 28 | forwards appVersion to initialize clientInfo.version | MERGE into #14 (row: clientInfo.version == appVersion) |
| 29 | restart() respawns agy acp, applies updated autoCompactOverride, reloads open sessions with replay, and skips closed ones | KEEP (ACP-066) |
| 30 | restart() cancels in-flight turns, clears logged-out state, restores transcript on load failure, and deduplicates concurrent calls | KEEP (ACP-065); add spawn-failure row (ACP-067) |
| 31 | restores model, effort, and mode across restart(), crash recovery, /reload, and /fork | KEEP (ACP-091) |
| 32 | builds dynamic delegate_task tool schema with Hydrogen/Neon routing guide, excludes orchestrator presets, and sets additionalProperties: false | REWRITE (drop exact description text; keep enum, fallback names, additionalProperties, guide mentions the resolved model id) |
| 33 | closes authenticated sockets with oversized incomplete frames | MERGE into NEW "MCP raw frame table" |
| 34 | skips tool-change notifications for a socket whose writable side ended | KEEP (ACP-126) |
| 35 | exits with failure when the MCP socket resets after connecting | KEEP (ACP-128 in-process) |
| 36 | round-trips MCP JSON-RPC over the real stdio shim, pushes tools/list_changed, rejects bad auth, and exits cleanly | KEEP (ACP-128 subprocess owner) |
| 37 | sends mcpServers: [] with zero overhead when orchestrator is disabled | MERGE into NEW "MCP attachment by entry point" table (row: disabled → []) |
| 38 | attaches MCP only to parent sessions (Depth Cap = 1), applies model/effort/mode via ACP, and returns compact payload | KEEP (ACP-129) |
| 39 | reuses warm builders and recycles unknown, busy, or max-turn builders | KEEP (ACP-130) |
| 40 | returns an error and sends no prompt when a reused builder rejects settings | MERGE into NEW "builder setup failure table" |
| 41 | errors before prompting when the configured builder model is unavailable | MERGE into builder setup failure table |
| 42 | cleans up failed builder setup after exception | MERGE into builder setup failure table |
| 43 | cleans up failed builder setup after ACP rejection | MERGE into builder setup failure table |
| 44 | rejects explicit xhigh on the agy default Hydrogen even without a configured model | MERGE into NEW "Hydrogen effort guard table" |
| 45 | accepts explicit xhigh on a warm Neon builder with Hydrogen configured | MERGE into Hydrogen table |
| 46 | restores the previous builder effort when switching models without an effort argument | MERGE into Hydrogen table |
| 47 | guards Hydrogen effort when delegate_task uses the configured builder model | MERGE into Hydrogen table |
| 48 | enforces maxParallel concurrency limit with FIFO queueing | KEEP (ACP-133) |
| 49 | escalates after maxConsecutiveBuilderFailures consecutive failures | KEEP (ACP-134) |
| 50 | cascades parent cancellation to active child builders and queued delegations | KEEP (ACP-081/082); add "closing the planner closes and removes builders" row (verified) |
| 51 | marks idle builder cold at 270s soft cutoff and transparently recycles it on next delegation | MERGE into NEW C3 reaper timeline |
| 52 | hard-reaps idle builder at 300s by closing and removing its session | MERGE into C3 |
| 53 | never reaps builders that are active, awaiting approval, or focused by the user | MERGE into C3 |
| 54 | backs off failed planner keepalives and counts them against the attempt cap | KEEP (ACP-137) |
| 55 | keeps planner cache keepalive off by default and honors opt-in gates, caps, reset, and hidden entries | KEEP (ACP-137) |
| 56 | attaches orchestrator MCP on session/load for planner sessions and omits it for builder sessions (Depth Cap = 1) | MERGE into MCP attachment table |
| 57 | does not persist a planner role when loading its fork fails | KEEP (ACP-073) |
| 58 | attaches orchestrator MCP on session/fork, binds the forked session ID, and enforces Depth Cap = 1 on builder forks | MERGE into MCP attachment table |
| 59 | deduplicates concurrent OrchestratorMcpServer.start() calls and rejects if closed mid-start | KEEP (ACP-127) |
| 60 | preserves MCP servers on /add-dir for planner sessions and hydrates role/parentSessionId on session/load | MERGE into MCP attachment table |
| 61 | enforces permission ceiling, cleans up cancelled builder creation, flushes queue on disable/restart, and handles unbindSession | KEEP (ACP-135) |
| 62 | keeps plain sessions non-planner on createSession({ role: null }) and forkSession even when orchestrator is enabled | MERGE into MCP attachment table |
| 63 | restores saved model, effort, and mode even when session/load omits catalogs or returns expanded model IDs | KEEP (ACP-091) |

Tally: KEEP 31, REWRITE 2, MERGE 29, DROP 1. New bodies: race table, PermissionBroker table, builder setup failure table, Hydrogen table, MCP attachment table, MCP raw frame table, C1 lifecycle scenario, crash-loop cap, C3 reaper timeline = 9. **63 → 42 bodies** (about 75 runtime cases including table rows).

##### B2. tests/acp/quota.test.ts (36 → 16 bodies)

| Test | Verdict |
|---|---|
| inverts remaining into used percent and normalizes epoch resets | KEEP, convert to it.each (owner ACP-112); add "unknown window" and malformed-group rows |
| rejects invalid payloads | MERGE into the parse table |
| clamps overshoot and derives window from the id suffix | MERGE into the parse table |
| spawns agy usage --json with safe env | KEEP (owner spawn contract) |
| enforces the policy limits by default: 30 s timeout and a 1 MiB output cap | MERGE into "spawns agy usage --json with safe env" |
| short-circuits too_old by version without spawning and fails closed on unparseable version | KEEP as classification it.each owner |
| classifies unknown-subcommand stderr as too_old | MERGE into classification table |
| classifies auth errors | MERGE into classification table |
| does not treat words like author as auth errors | MERGE into classification table |
| returns error on spawn failure and bad output | MERGE into classification table (add timeout row) |
| deduplicates concurrent refreshes | KEEP |
| honors the refresh windows and force | KEEP (owner ACP-115) |
| tick respects the 1-minute floor after a post-turn probe | KEEP |
| throttles plain refresh after an error without snapshot | KEEP; add probe-rejection row (quota.ts:297) |
| keeps the old snapshot on error | MERGE into "throttles plain refresh…" |
| too_old is sticky: stops the timer and blocks force refresh | KEEP |
| start() polls every 5 minutes | KEEP |
| setEnabled(false) persists, aborts and clears loading | KEEP (owner toggle); add setEnabled-after-dispose row |
| setEnabled(true) right after turning quota off probes again at once | MERGE into setEnabled(false)… |
| dispose() aborts in-flight probes | KEEP; add double-dispose and unsubscribe rows |
| loads null for missing file | KEEP as it.each owner of cache validation |
| loads null for invalid JSON / missing fetchedAt / empty groups / non-finite usedPercent / out-of-range usedPercent / empty group buckets / out-of-range remainingFraction / negative usedFraction (8 tests) | MERGE into "loads null for missing file" table; add non-record and bad group-name rows |
| hydrates synchronously from cache when enabled | KEEP |
| does not hydrate when quota is disabled | KEEP (owner disabled behavior) |
| start() with quota off spawns no probe even when a cache exists | MERGE into "does not hydrate when quota is disabled" |
| renders a hydrated cache older than 10 minutes dimmed | MOVE to the UI area (tests ui/quota-format, not quota.ts) |
| survives a corrupt cache file | DROP (duplicated by the invalid-JSON row plus "hydrates synchronously…") |
| persists a successful probe snapshot | KEEP |
| keeps quota state when the cache cannot be written | KEEP |

Tally: KEEP 16, MERGE 18, MOVE 1, DROP 1. **36 → 16 bodies** (~36 runtime cases with table rows, plus ~6 new gap rows).

##### B3. tests/acp/subprocess-policy.test.ts (46 → 28 bodies)

| Test | Verdict |
|---|---|
| runAgyCommand › settles with stdout on exit 0 and spawns agy with the given args | KEEP as owner of NEW "runAgyCommand result table" (C5) |
| times out, then escalates to SIGKILL after the grace period | KEEP (ACP-034/037) |
| does not SIGKILL when the child exits within the grace period | MERGE into "times out…" (row) |
| settles with overflow when onOverflow is fail | MERGE into result table |
| keeps the last maxBytes characters when onOverflow is tail | MERGE into result table (add multi-chunk trim, stderr overflow, maxBytes<=0 rows) |
| reports spawn_error when spawn throws or the child emits error | MERGE into result table |
| abort terminates the child and settles once | MERGE into result table |
| preserves multi-byte UTF-8 characters split across pipe chunks | KEEP |
| drains both pipes after process exit within the command deadline | KEEP |
| returns the exit result when inherited pipes stay open (timeout undefined) | KEEP (existing it.each row) |
| returns the exit result when inherited pipes stay open (timeout 30000) | KEEP (existing it.each row) |
| terminateChildProcess › waits for taskkill before terminating a Windows batch wrapper | KEEP (ACP-033); add taskkill-error rows (agy-command.ts:166, 228) |
| resolveAgySpawn › returns direct agy on POSIX without modifying args | MERGE into "prefers agy.exe over agy.cmd…" (row) |
| rejects Windows batch shim paths subject to cmd variable expansion | KEEP; add unsafe-arg rows (ACP-031) |
| prefers agy.exe over agy.cmd, resolves .cmd/.bat via ComSpec, and respects case-insensitive Path | KEEP (ACP-028/029) |
| wires resolveAgySpawn into runAgyCommand and AgyTransport.spawnAndInitialize | KEEP (ACP-026) |
| signals the child directly when batch wrapping is simulated on POSIX | KEEP |
| compareSemver returns null for unparseable versions so version gates fail closed | MERGE into I › compares numerically (carry: null for unparseable) |
| extractVersion ignores unrelated numbers before the labelled agy version | MERGE into I › parses and extracts |
| checkAgyAvailability enforces policy env vars and finite timeout | KEEP as owner of NEW "checkAgyAvailability contract table" (absorbs P #1; 6 rows verified in a scratch copy) |
| parseRemoteControlStatus › parses the inactive sample | KEEP as it.each owner |
| parses active with an instance name | MERGE into that table |
| maps running/stopped and garbage | MERGE into that table |
| createRemoteControl › rejects instance names outside the allowlist without running agy | KEEP (it.each names) |
| start passes flags then runs status | KEEP |
| start without options sends no flags; stop runs status after | MERGE into "start passes flags…" |
| uses the global env and limits | KEEP; add overflow and non-Error spawn_error rows |
| rejects on timeout | KEEP |
| rejects a concurrent call as busy, then frees up | KEEP |
| notifies subscribers and refreshIfStale throttles | KEEP |
| stop transitions state from active to unknown and notifies subscribers when follow-up status fails | KEEP as it.each owner (2 rows) |
| start transitions state to unknown and notifies subscribers when follow-up status fails | MERGE into the row above |
| dispose() aborts an in-flight command | KEEP; add post-dispose guard row |
| debug-log › flushes the latest frames before synchronous shutdown returns | KEEP (ACP-107) |
| suppresses a write error during synchronous shutdown | KEEP |
| is disabled by default and writes nothing | KEEP as isDebugEnabled it.each owner (4 rows) |
| enables via --debug or ANTI_FRICTION_DEBUG=1 and creates file with 0600 permissions | MERGE into the isDebugEnabled table (file mode asserted once in the file-contract test) |
| defaults to the XDG state directory, creates the file 0600, and ignores log after close | KEEP (owner file contract ACP-106; add dir 0700) |
| refuses to reuse an existing file or symlink at the log path (O_EXCL) | KEEP |
| elides base64 image data in logged payloads without mutating the input | KEEP (ACP-108) |
| Review Focus #3: debugLogger buffered writes flush completely on close() with mode 0600 and image redaction | MERGE into "flushes the latest frames…" (carry: every buffered frame flushed by close()); redaction and 0600 already owned |
| workspace root & filtering › resolves git toplevel inside repo and falls back to cwd outside git | MERGE into I › uses the bounded git fallback for a .git worktree file (carry: cwd fallback outside git) |
| treats a symlinked session cwd as under its real workspace root | MERGE into "matches exact root and nested paths…" table |
| matches exact root and nested paths while rejecting prefix collisions | KEEP as filterSessionsByRoot it.each owner |
| handles default cwd, trailing slashes, dot-prefixed subdirs, and preserves session fields | MERGE into the table |
| matches Windows drive letters case-insensitively in isResolvedPathUnderRoot | MERGE into the table |

Tally (runtime cases): KEEP 28, MERGE 18. Bodies 45 → 27, plus NEW "transport teardown uses taskkill on Windows" = **28 bodies**.

##### B4. tests/acp/wire-parsers.test.ts (20 → 16 bodies; 11 in area → 7)

| Test | Verdict |
|---|---|
| parseInitializeResponse › parses the recorded agy 1.5.25 initialize response | KEEP (fixture owner) |
| treats missing, null and false capabilities as not advertised | KEEP as it.each owner (absorb next) |
| never throws on garbage | MERGE into the row above |
| parseAccountTier › reads the tier name and id and ignores upgradeUri | KEEP as it.each owner |
| reads the recorded session/new tier and returns null for the initialize shape | MERGE into the table |
| returns null for anything without a string name and never throws | MERGE into the table |
| parseSessionConfig › flattens grouped options for mode, model and thought level | KEEP as it.each owner |
| clears thought level when a model option has no thought_level option (Orchestrator preset) | MERGE into the table (row must stay: it guards the Orchestrator effort-clearing rule) |
| returns an empty patch for non-array input | MERGE into the table |
| extractSessionMetadata › builds metadata from modes, models and configOptions | KEEP |
| parseSingleConfigValue › maps a set_config_option echo onto the matching metadata field only | KEEP |
| NEW: parseConfigUpdate alias table (ACP-099) | NEW |
| domain/models (6) and effort-catalog (3) | Out of area; no verdict here. Note for the UI area: "effort-catalog › never invents token multipliers in effort descriptions" asserts copy. |

##### B5. tests/e2e/cli-process.test.ts (11 → 9 bodies, 13 runtime cases)

| Test | Verdict |
|---|---|
| handles --help and -v without touching agy, and fails fast on old agy or auth error | KEEP (subprocess owner of exit codes 0/1) |
| rejects unknown flags with usage and exit code 2 even alongside %j ([], "--help", "--version") (3 cases) | REWRITE as an in-process `main(argv)` it.each (no process spawn; add parseCliFlags rows); keep the 3 rows |
| sgy --version exits fast without loading Ink or ACP SDK | REWRITE: replace the 120 ms budget with a `module.registerHooks` resolve probe (verified deterministic) |
| POSIX PTY › applies --process-per-session, autoCompactOverride, defaultEffort, migration warning, and exits 143 restoring terminal on SIGTERM | KEEP |
| POSIX PTY › warns at startup when the saved default model is no longer offered | MERGE into "overlaps startup checks…" (in-process; carry: startupWarning names the missing model) |
| POSIX PTY › supports --no-mouse and escalates SIGTERM to SIGKILL on a hung agy child during shutdown | KEEP |
| POSIX PTY › handles rapid PTY shrink/grow resizes with balanced synchronized frames and zero unsynchronized clears | KEEP (behavior belongs to the UI smooth-resize area) |
| overlaps startup checks, starts quota before agy is ready, and skips a redundant or failing defaultEffort | KEEP (owner ACP-006/011/013) |
| wires TTY alternate-screen, double Ctrl+C exit 130, quota disposal before client.stop(), and stats.jsonl durability | KEEP; MOVE its "throwing statsStore must not break completeTurn" assertion to the store area |
| NEW: cli signal & fatal teardown table (3 rows, verified) | NEW |

##### B6. Overlapping tests in other files

| Test | Verdict |
|---|---|
| I › resolves a standard .git directory without spawning git | KEEP (owner ACP-109) |
| I › uses the bounded git fallback for a .git worktree file | KEEP (absorbs S workspace-root test) |
| I › resolves the root once and memoizes repeated session cwd realpaths | KEEP |
| I › compares numerically / I › parses and extracts | KEEP (absorb S semver rows) |
| tests/ui/terminal-and-exit.test.tsx › INK_RENDER_OPTIONS enables Ink incrementalRendering | DROP (asserts a constant; incremental rendering is exercised by the PTY resize test) |

##### B7. Totals

| File | Current bodies (runtime cases) | Proposed bodies |
|---|---|---|
| tests/acp/protocol.test.ts | 63 (63) | 42 |
| tests/acp/quota.test.ts | 36 (36) | 16 |
| tests/acp/subprocess-policy.test.ts | 45 (46) | 28 |
| tests/acp/wire-parsers.test.ts | 20 (20) | 16 (7 in area + 9 untouched) |
| tests/e2e/cli-process.test.ts | 9 (11) | 9 |
| **Total** | **173 (176)** | **111** |

Runtime cases go from 176 to about 190, because the it.each tables keep every merged row and add about 35 gap rows.

---


### A2. Store, input, util area (tests/store, tests/input)

##### tests/store/persistence.test.ts (44 → 26)
- creates a 0600 file in a fresh 0700 dir: **KEEP** (owner ST-001)
- overwrites an existing file: **MERGE** into "creates a 0600 file…". Carry over the second write and the content check.
- leaves no tmp file when rename fails: **KEEP** (ST-002)
- recreates a cached directory if removed externally before a subsequent write: **KEEP** (ST-004)
- resolves under absolute XDG_STATE_HOME / falls back to ~/.local/state when unset, blank or relative / resolves Windows state dir via XDG_STATE_HOME, LOCALAPPDATA, or USERPROFILE fallback: **MERGE** all three into NEW "state dir resolution" it.each (rows: platform, env, homeDir → expected; add stats/quota path rows)
- migrates old-only directory / leaves new-only directory untouched / reports conflict when both exist and touches neither / creates nothing when neither exists: **MERGE** into NEW "legacy migration" it.each (4 rows, each asserting status + both dirs' existence)
- defaults to quotaEnabled true and stickyHeader true for missing/invalid content: **MERGE** into NEW config field table
- store persists across reloads: **KEEP**, rewritten as the RMW owner. Two instances each set a different field; reload has both.
- saves defaultModel and defaultMode, defaulting the mode to auto: **MERGE** into field table
- loads valid defaultEffort values and ignores invalid strings/numbers: **MERGE** into field table
- setDefaultEffort preserves quotaEnabled, setQuotaEnabled preserves defaultEffort, and undefined removes defaultEffort: **MERGE** into field table ("reset" column) and RMW test
- persists stickyHeader and autoCompactOverride, ignores invalid overrides, and preserves all fields across read-merge-write: **REWRITE / MERGE**. It repeats the whole config literal many times. Rows go to the field table; the RMW part is already owned by "store persists across reloads".
- loads invalid fileIcons/chatDetail as defaults and persists setters at 0600: **MERGE** into field table (keep the `focused → minimal` row)
- defaults headerSize to full, ignores invalid values, and persists setHeaderSize at 0600: **MERGE** into field table
- Review Focus #3: local-config.update keeps previous in-memory state on disk write failure and skips no-op writes: **KEEP** (ST-025)
- normalizes, clamps, persists orchestrator config and skips no-op writes: **REWRITE**. Drop the `DEFAULT_ORCHESTRATOR_CONFIG` literal equality (it tests a constant). Turn it into an it.each of clamps and add the remove/non-record rows (ST-026/027).
- returns {} when file is missing, empty, or malformed JSON: **KEEP** as it.each (add an array row)
- filters invalid entries and non-string fields while keeping valid title and color: **MERGE** into NEW sanitize table
- persists title and color overrides across reloads without clobbering sibling fields: **KEEP** (ST-032 owner; add settings/dirs rows)
- round-trips session settings and drops non-string values: **MERGE**. The round trip goes into the ST-032 owner; the drop goes into the sanitize table.
- persists and sanitizes session role and parentSessionId and skips no-op writes: **MERGE** into the sanitize table plus a no-op row in ST-032
- keeps edits from another instance when writing: **KEEP**
- refreshes currentMap from disk when a no-op patch sees concurrent updates from another instance: **KEEP**
- guards session meta lookups against Object.prototype keys like toString and valueOf: **MERGE** with "never turns __proto__/constructor/prototype keys into session entries" into one it.each
- Review Focus #3: setSessionMeta batches full patch into 1 RMW rename while preserving another instance's entries: **KEEP**
- persists additionalDirectories at 0600 and survives color reset and reload: **MERGE** into the ST-032 owner
- ignores malformed additionalDirectories entries: **MERGE** into the sanitize table
- auto-compact: "parses bare positive integer token counts", "parses K and M shorthand with optional decimals", "parses integer percentages 1..100" and "rejects invalid, non-positive, fractional bare/percent, or non-string inputs" become **one it.each**. "uses default 400K clamped to model window when override is absent or invalid" and "resolves percent and token overrides and clamps to model window" become **one it.each**. "computes percent of the auto-compact window" and "returns 0 when the window is not positive" become **one it.each**. (8 → 3)
- never turns __proto__/constructor/prototype keys into session entries: **KEEP** as the merged prototype-guard it.each
- persists atomically at 0600, isolates workspaces, preserves concurrent writes, deduplicates, and handles malformed JSON: **KEEP** (ST-040), plus NEW cap test
- persists atomically at 0600, filters by cwd, deduplicates consecutive entries, caps at 500, and merges session prompts: **KEEP** (add load-over-500 and invalid-entry rows)
- re-reads and merges history.json on record() so concurrent stores do not clobber each other: **KEEP**

Resulting count: writeFileAtomic 3, state-dir 2, config 4 (field table, RMW, failure/no-op, orchestrator), meta 7, auto-compact 3, open-sessions 1, history 2 = **22**. Adding NEW win32 retry, fd-close, open-sessions cap and the C.1 round trip gives **26**.

##### tests/store/local-stats.test.ts (21 → 16; 2 moved out)
- returns [] without throwing when stats.jsonl is missing, empty, or has only invalid lines: **KEEP** as it.each
- skips a truncated last line and loads the valid lines only: **MERGE** as a row of the above
- appendLocalStat appends one line with 0o700 dir and 0o600 file permissions: **DROP** (its modes are asserted by "imports a legacy stats.json once…" and "Review Focus #3: recordTurn + flushSync…")
- imports a legacy stats.json once, writes stats.jsonl 0o600, and leaves stats.json byte-identical: **KEEP** (add `{turns:[]}` row)
- appends on a fresh line after a crash-truncated last line: **DROP** (duplicated by LS › Review Focus #3: recordTurn + flushSync persists valid JSONL lines after truncated tail with mode 0600)
- does not import the legacy stats.json when stats.jsonl fails with a non-ENOENT error: **KEEP**
- toTurnStatRecord clamps invalid counts and derives total tokens from usage: **KEEP**, REWRITE to it.each and add sanitize-reject rows
- two stores on one file keep every interleaved turn and notify subscribers: **KEEP**
- filters all / 7d / 30d ranges, computes aggregates, favoriteModelId, heatmap, and perModel tokensPerDay: **KEEP**
- tie-breaks favoriteModelId by highest totalTokens when turn counts are equal: **KEEP** as it.each with a lexical row
- computes currentStreakDays (ending today or yesterday) and longestStreakDays accurately: **KEEP** (+ empty/future rows)
- returns null when defaultLevel is null, target equals default, fewer than 5 turns exist, or default mean <= 0: **KEEP** as it.each
- computes ratio over most recent up to 20 turns per level on matching base model, ignoring other models: **KEEP**
- returns null when the selected level averages 0 tokens: **MERGE** as a row of the null table
- computeEffortMultiplier reverse-scans 20,000 turns in <10 ms: **REWRITE**. Wrap `turns` in a Proxy that counts index reads and assert ≤ 40+N reads. This proves the early break deterministically. Put the target turns first so the uncovered break at :310 is hit too. Passed 5/5 at load 5.6, but the wall-clock assert is still contention-sensitive.
- Review Focus #5: createLocalStatsStore defers reading stats.jsonl until getTurns() or subscribe(): **KEEP**
- Review Focus #3: recordTurn + flushSync persists valid JSONL lines after truncated tail with mode 0600: **KEEP** (ST-063 owner)
- persists every turn in an oversized batch when the file is writable: **KEEP**
- caps the pending retry buffer on repeated flushSync failures, dropping oldest: **KEEP**
- builds 7 rows with future days blank and today's intensity in its weekday row / collapses to a single row of weekly totals when rowsCount is 1: **MOVE** to the ui settings test file (`src/ui/settings/heatmap.ts`, outside this area)

Resulting count: **15**, plus NEW "recordTurn before lazy load merges pending" = **16**.

##### tests/store/session-store.test.ts (46 → 32)
- does not emit badges for chunk updates that leave the badge unchanged: **MERGE** into "isolates background chunk updates… throttles subscribeBadges by 150ms" (carry the unchanged-badge assertion)
- isolates background chunk updates from subscribeActive and throttles subscribeBadges by 150ms: **KEEP**
- handles ask_question lifecycle including restoreAskQuestionChoices and markAskQuestionAnswered: **KEEP**
- does not enter waiting_input if ask_question has invalid or missing questions: **MERGE** into "extractQuestions accepts args or rawInput and rejects malformed options". Keep one store-level row: invalid → done, not waiting_input.
- transitions in-flight sessions to interrupted on markAllInFlightInterrupted while leaving idle untouched: **KEEP**
- applies commands, usage, mode, config options, permissions, and errors accurately: **KEEP** (add invalid-command rows)
- maintains snapshot identity stability and handles removeSession fallback: **KEEP** (owner ST-091; the identity part overlaps ST-090, so trim it)
- replays multi-turn user_message_chunk and agent_message_chunk updates cleanly on session/load: **REWRITE** as a fixture-replay (C.2)
- applies late tool_call_update after completeTurn without reopening activeTurn or changing final status: **KEEP** as it.each owner
- populates firstPrompt on BadgeSummary from the first user prompt and updates cache when added: **KEEP**
- stores and persists local session title overrides, notifies listeners, and updates badges (#33): **KEEP** (+ blank rows)
- shows [Image #N] chips for replayed image blocks, alone or with text / separates replayed text that follows an image with a space / does not append a trailing space for an empty text chunk after an image: **MERGE** into one it.each (3 → 1)
- does NOT wipe availableThoughtLevels on a single-option configId/value model patch: **KEEP** as the thought-level it.each owner
- emits raw turn facts when usage is provided, skips when null/undefined, and catches callback errors: **KEEP**
- applyConfig({ modelId }) leaves thoughtLevel unchanged: **MERGE** into the thought-level it.each
- a config_option_update with a model option and no thought_level clears thought level: **MERGE** into the thought-level it.each
- finishLoad flushes a contentful active turn and goes idle when not replayed: **KEEP** as it.each owner
- persists settings on applyConfig and mode updates but never on finishLoad: **KEEP**
- replayed updates during a load never overwrite saved settings: **MERGE** into "persists settings…" (same lifecycle)
- a failed load of an open session stops blocking settings persistence: **KEEP**
- finishLoad on a replayed session clears error only: **MERGE** into the finishLoad it.each
- ignores inherited Object.prototype keys as session update kinds: **KEEP** as the prototype it.each (add unknown-session rows)
- clears entries and the active turn but keeps metadata: **KEEP** (+ restoreTranscript)
- only the latest ask counts: a newer answered ask masks an older pending one: **KEEP**
- extractQuestions accepts args or rawInput and rejects malformed options: **KEEP** as it.each
- a thought chunk during an approval keeps the session waiting_approval: **KEEP** (+ tool_call row)
- session_info_update with title null clears the agent title: **KEEP**
- sums token usage across turns into sessionUsage: **KEEP** (or fold into the NEW completeTurn it.each)
- prefers the local override, then a real agent title, then the first prompt: **REWRITE**. Drop the `UNTITLED_SESSION_LABEL` constant assert; use "is not empty and not the uuid".
- collapses whitespace and truncates by codepoint without splitting emoji: **KEEP** as it.each (add 200 KB and whitespace-only rows)
- preserves failed, skipped, and cancelled statuses and tolerates malformed updates: **MERGE** into the AF mapStatus table (duplicated by AF › maps cancelled and degrades unknown or malformed step statuses safely to pending)
- Review Focus #2: coalesces burst streaming emits while flushing permission/turn boundaries synchronously: **KEEP**
- in-memory meta store preserves sibling fields on color clear and emits localMeta on persistSettings: **KEEP**
- empty chunks, unchanged usage_update, and status-only update_steps preserve identities: **KEEP**
- resolveSessionDisplayTitle truncates 200KB prompts in O(1) time (<10 ms): **DROP**. Its coverage is a subset of the emoji test; add a 200 KB row there without timing.
- records timestamps on beginTurn and completeTurn while omitting them on replayed history: **KEEP** as the live-vs-replay it.each owner
- captures bounded tool call diffs and precomputes oversized diffs above 64KB: **KEEP** (store-level owner of ST-123)
- tracks thought duration on live turns and omits it on replayed history: **MERGE** into the timestamps it.each
- setSessionRole clears parentSessionId for non-builder roles and setSessionMetaBatch mirrors role/parentSessionId: **KEEP**
- skips onTurnCompleted for hidden keepalive turns: **MERGE** into the onTurnCompleted test
- rejects invalid usage_update payloads (NaN, Infinity, negative, or zero size): **KEEP** (it.each)
- does not reopen phantom activeTurn on late tool_call_update after waiting_input -> idle, while keeping replay intact: **MERGE** into the late tool_call_update it.each
- guards localMeta lookups against Object.prototype keys: **MERGE** into the prototype it.each
- unrefs activeTimer and badgeTimer and skips redundant config_option_update emits: **KEEP**

Resulting count: **32**. NEW badge-mapping, completeTurn stopReason and account-info tests would make **35**.

##### tests/store/acp-fixtures.test.ts (21 → 12)
- parses a successful run_command from the 1.5.25 fixture / keeps a non-zero exit code (agy reports status completed) / parses write_file locations, kind and diff paths / parses update_steps as a plain tool record: **MERGE** into NEW "replays tool-calls-1.5.25.json" it.each, one row per fixture update with expected fields (4 → 1)
- falls back to rawInput.toolSummary: **KEEP** (or a row of the above)
- tolerates malformed payloads without throwing: **KEEP**
- merges updates over an existing record: **KEEP**
- takes the role from args.Role in the 1.5.25 invoke_subagent fixture / falls back to TypeName, toolSummary and title / returns null for non-subagent tools / extracts swarm worker roles from swarm-live.json and skips action: title: **MERGE** into NEW extractSubagent it.each, with an args.name row added (4 → 1)
- maps unknown statuses to pending and falls back to rawInput / maps cancelled and degrades unknown or malformed step statuses safely to pending: **MERGE** into NEW mapStatus it.each with id/description rows (2 → 1)
- ignores other tools and malformed payloads: **KEEP**
- maps plan entries: **MERGE** into "empty steps clear the dock; plan updates render as done" (same plan path; carry entry mapping)
- tracks the real agy fixture and freezes the last checklist at turn end / maps every status from task-steps-live.json and freezes them at turn end: **MERGE** into the C.2 fixture replay for task-steps-live (live part)
- empty steps clear the dock; plan updates render as done: **KEEP**
- turn 2 starts fresh and turn 1's frozen block is unchanged; resetTranscript clears: **KEEP**
- replayed history keeps each turn's last checklist once / restores checklist blocks on session/load replayUpdates: **MERGE** into the C.2 replay part (2 → 0 extra; same test as live, `describe.each(["updates","replayUpdates"])` = 2 cases)

Resulting count: parseToolCall 4, subagent 1, steps 2, store 2 (empty/plan, turn 2), fixture replays 3 (tool-calls-1.5.25, task-steps-live live, task-steps-live replay) = **12**.

##### tests/input/clipboard-images.test.ts (48 → 15; 5 moved out)
- reports typed codes for missing tools and unsupported clipboard content: **MERGE** into the C.3 matrix
- reuses the discovered clipboard backend for later reads in the same environment: **KEEP**
- refuses clipboard images over 20 MB, including when the reader hits maxBuffer: **KEEP**. Make it it.each over platform and absorb the size part of the macOS and Windows tests.
- reads a PNG with wl-paste on Wayland / reads a PNG with xclip on X11 / falls back to xclip when wl-paste is not installed or fails / preserves hard errors like maxBuffer and timeout when fallback does not succeed / preserves %s when the alternate backend has no content (2) / reports a missing image when the tool runs but the clipboard holds no PNG: **MERGE** into the C.3 matrix
- explains how to get a clipboard tool when none is installed: **REWRITE** as a matrix row asserting `code: "no_tool"` and that the message names a tool. No exact copy.
- reads UTF-8 text with wl-paste --no-newline on Wayland / reads UTF-8 text with xclip on X11 and falls back from wl-paste on ENOENT / throws ClipboardImageError when clipboard is empty or no tool is installed: **MERGE** into the matrix (kind=text)
- returns { kind: 'image', image } … / falls back to { kind: 'text', text } … / throws when both image and text fail or when image exceeds 20 MB: **MERGE** into one readClipboardContent it.each (3 → 1)
- writes text with wl-copy when WAYLAND_DISPLAY is set / writes text with xclip -selection clipboard when only DISPLAY is set / falls back to xclip when wl-copy fails with ENOENT / throws ClipboardWriteError with install hint when both fail with ENOENT: **MERGE** into the matrix (kind=write); add the "Failed to copy" row (IN-012)
- falls back to OSC 52 (and tmux DCS passthrough) when native tools are unavailable: **KEEP**
- reads and writes UTF-8 text with pbpaste and pbcopy / reads a PNG image with pngpaste first and falls back to osascript on ENOENT or failure / enforces MAX_IMAGE_BYTES, rejects non-PNG, and uses macOS-specific no_tool messages: **MERGE** into the matrix (platform=darwin rows) and the 20 MB it.each
- reads and writes UTF-8 text with powershell.exe and falls back to pwsh on ENOENT: **REWRITE + MERGE**. Assert the cmd name and output only, not the PowerShell script text.
- reads PNG image via base64 stdout and enforces PNG signature and size: **MERGE** into the matrix and the 20 MB it.each
- resolves when the command exits even if a background child keeps stdio open (xclip): **KEEP** (real subprocess; the 2000 ms bound passed 5/5)
- rejects on a non-zero exit and survives EPIPE on a command that ignores stdin: **KEEP**
- accepts absolute, home, relative and file:// paths, quoted or shell-escaped / parses Windows drive, UNC, relative, tilde, and file:// paths without corrupting backslashes / recognizes quoted Windows drive and UNC paths on non-Windows platforms: **MERGE** into the NEW parsePastedPath accept it.each (+ malformed `file://`, `~\`, `..\` rows)
- rejects ordinary text and multi-line pastes: **KEEP** as the reject it.each
- loads .png, .jpg/.jpeg and .webp files with the right MIME type / loads pasted image paths asynchronously and returns null for non-image text / returns null for missing files, directories and other extensions: **MERGE** into NEW imageFromPastedText it.each (`describe.each(["sync","async"])`)
- identifies PNG, JPEG and WebP by magic bytes / returns null for plain text and truncated headers: **MERGE** into one detectImageMimeType it.each
- does not read the file when images are unsupported: **KEEP**
- uses the detected MIME type instead of the extension: **DROP** (its coverage is a subset of "loads .png, .jpg/.jpeg and .webp…"; keep it as a "mislabeled.png containing JPEG" row)
- rejects non-image bytes masquerading as an image: **MERGE** as a row of the imageFromPastedText table
- refuses a pasted image file over 20 MB without reading it: **KEEP**
- re-verifies buffer length after readFile to guard against TOCTOU growth: **KEEP**
- extractCopyTargets ×5: **MOVE** to the ui test file (`src/ui/copy-targets.ts`, outside this area)

Resulting count: matrix 1, backend 1, 20 MB 1, content 1, OSC 1, write runner 2, parse 2, mime 1, image loading 1, unsupported 1, 20 MB file 2 = **14**, plus NEW real-runner fake-binary smoke = **15**.

##### tests/input/workspace-and-util.test.ts (32 → 17; 3 moved out)
- resolveWorkspaceRoot ×2, filterSessionsByRoot ×1: **MOVE** to the acp test file (outside this area)
- findActiveMention ×6: **MERGE** into one it.each
- formatMentionInsertion ×3: **MERGE** into one it.each
- surfaces direct children first when query ends with / and strips a leading quote when filtering: **MERGE** into one it.each (+ empty query with limit)
- filters 10,000 paths in a single fast pass for empty and multi-character queries: **REWRITE**. Keep the correctness asserts; loosen the timing to a generous bound or drop it (passed 5/5 at load 5.6).
- uses maxEntries as part of the workspace cache key / uses the resolved workspace root as part of the cache key: **MERGE** into one it.each (+ cache returns a copy, empty root, git maxEntries cap)
- does not cache a timed-out partial listing: **KEEP**
- respects .gitignore, skips .git and node_modules, and includes parent dirs in a git repo: **KEEP**
- falls back to readdir in a non-git dir and still skips .git and node_modules: **KEEP** (+ symlink row)
- unrefs readdir timeout timers and skips launching a batch when deadline has expired: **REWRITE**. It mocks `Date.now` call counts. Inject a clock, or assert the outcome only: a past deadline gives a partial result that is not cached.
- returns 0 for an empty query / matches case-insensitive subsequences and returns null on non-match: **MERGE** into one it.each
- ranks exact > prefix > boundary > contiguous > sparse subsequence: **KEEP**
- prefers word/slash/hyphen boundary matches over earlier non-boundary matches: **MERGE** into the ranking test
- sizes scoring rows for lowercase expansions: **KEEP**
- preserves input order on empty query: **MERGE** into "limits ranked results without changing order or empty-query behavior"
- filters and sorts by descending score with stable tie-breaking: **KEEP**
- ranks lowercase-expanding matches with their full folded length: **KEEP**
- limits ranked results without changing order or empty-query behavior: **KEEP**
- compares numerically: **KEEP** (owner; SP › compareSemver returns null for unparseable versions so version gates fail closed is a DROP candidate there)
- parses and extracts: **KEEP** (+ empty row)

Resulting count: mention 1, format 1, filter 2, list 5, fuzzyScore 3, fuzzyFilter 3, semver 2 = **17**.

##### Totals
- Current, in these six files: **212** (202 in-area plus 10 to move).
- After verdicts: **22 + 15 + 32 + 12 + 14 + 17 = 112**.
- Plus NEW gap tests listed in D: **~127**.
- Out-of-area tests: 10 move to ui/acp files. `tests/ui/pickers-and-modals.test.tsx › diffLines …` should move to a util test.

---


### A3. UI input side (prompt, queue, slash, pickers)

Rule used: coverage data (`pertest-redundancy.tsv`) as a lead, then the body. A test whose assertions are a different
row of the same behavior becomes a table row (MERGE), not a DROP. "copy" = asserts exact user-facing text, which
AGENTS.md says not to test; such checks become regexes or structural checks.

##### B1. tests/ui/prompt-input.test.tsx (77 → 17 `it` blocks, about 135 table rows)

| Test | Verdict | Target and what to carry |
|---|---|---|
| PI-01 | MERGE → T-SLASHMENU | rows `/model⏎ /mode⏎ /thought⏎ /effort⏎` → submitted |
| PI-02 | MERGE → T-SLASHMENU | row: `/model\r` in one chunk |
| PI-03 | MERGE → T-SLASHMENU | row: `/goal fix bug⏎` verbatim |
| PI-04 | MERGE → T-SLASHMENU | rows `/ ↓ ⏎`→`/new`, `/comp⏎`→`/compact` |
| PI-05 | MERGE → T-SLASHMENU | row `/perm ↓ ⏎`→`/permissions`, second Enter sends nothing |
| PI-06 | MERGE → T-SLASHMENU | row `/goa⏎` inserts `/goal `, no submit |
| PI-07 | MERGE → T-SLASHMENU | row with isTurnRunning=true |
| PI-08 | MERGE → T-SLASHMENU | Tab row |
| PI-09 | MERGE → T-SLASHMENU | `/model ↓ ⏎` with `model-x` advertised |
| PI-10 | MERGE → T-SLASHMENU | `/permissions ↓ Tab` |
| PI-11 | MERGE → T-SLASHMENU | `/mode⏎` row (hiding is T-SUGGEST) |
| PI-12 | MERGE → T-SLASHMENU | `/model Esc ⏎` |
| PI-13 | DROP | same assertion as PI-04's `/comp⏎` row and PI-03 |
| PI-14 | MERGE → T-EDIT | `\`+Enter and Alt+Enter rows |
| PI-15 | MERGE → T-EDIT | bracketed paste row |
| PI-16 | MERGE → T-TURNKEYS | Esc idle/running rows |
| PI-17 | MERGE → T-CHROME | custom placeholder row only (default text is copy) |
| PI-18 | MERGE → T-EDIT | `?` rows |
| PI-19 | MERGE → T-DROPDOWN | headings only for visible groups |
| PI-20 | MERGE → T-DROPDOWN | tight maxHeightRows |
| PI-21 | MERGE → T-SLASHMENU | Esc dismiss keeps `/hel`, next key reopens |
| PI-22 | MERGE → T-CHROME | it.each(columns: 40 → label, 8 → none); keep top width = bottom width |
| PI-23 | MERGE → T-CHROME | row |
| PI-24 | MERGE → T-MENTION | one scenario: open, ↓, Tab, Enter |
| PI-25 | MERGE → T-MENTION | folder drill-down step |
| PI-26 | MERGE → T-MENTION | Esc + plain submit step |
| PI-27 | MERGE → T-MENTION | email step (listWorkspaceEntries not called) |
| PI-28 | MERGE → T-RACE | row: Ctrl+C via useCtrlCExit clears, late path result dropped |
| PI-29 | MERGE → T-CHIP | base row (two chips, stripped text, displayText) |
| PI-30 | MERGE → T-CHIP | image-only + numbering restart |
| PI-31 | MERGE → T-CHIP | Backspace row |
| PI-32 | MERGE → T-CHIP | ←/→ atomic row |
| PI-33 | MERGE → T-CHIP | typed `[Image #1]` row (imagesFirst) |
| PI-34 | MERGE → T-PASTE | unsupported row |
| PI-35 | MERGE → T-PASTE | clipboard error row |
| PI-36 | DROP | same observable as PI-29 through readClipboardContent; T-PASTE has one `{kind:'image'}` row |
| PI-37 | MERGE → T-PASTE | `{kind:'text'}` and text-is-a-path rows |
| PI-38 | MERGE → T-PASTE | read failure + image-unsupported rows |
| PI-39 | MERGE → T-PASTE | quoted dragged path row |
| PI-40 | MERGE → T-PASTE | path without support row |
| PI-41 | MERGE → T-RACE | `ref.clear()` row |
| PI-42 | MERGE → T-RACE | submit row |
| PI-43 | MERGE → T-RACE | no-arg slash row |
| PI-44 | MERGE → T-PASTE | empty bracketed paste row |
| PI-45 | MERGE → T-EDIT | Forward Delete row |
| PI-46 | MERGE → T-CHIP | Forward Delete on chip row |
| PI-47 | KEEP → T-RESTORE | also absorb OT-07 (pendingDraft once) |
| PI-48 | MERGE → T-TURNKEYS | Ctrl+X rows |
| PI-49 | MERGE → T-TURNKEYS + T-SEQ | Ctrl+Enter rows; `isCtrlEnterSequence` cases into T-SEQ |
| PI-50 | MERGE → T-TURNKEYS | press+release once, keypad, NumLock, LF rows |
| PI-51 | MERGE → T-TURNKEYS | Ctrl+G BEL, kitty press/release, Ctrl+Shift+G rows |
| PI-52 | MERGE → T-EDIT + T-SEQ | Shift+Enter rows; selection replaced; dropdown open; `isShiftEnterSequence` cases |
| PI-53 | MERGE → T-VNAV | soft-wrap row (assert via submitted text, not frame rows) |
| PI-54 | MERGE → T-VNAV | sticky column row |
| PI-55 | MERGE → T-WRAP | computeVisualRows/moveCursorVerticallyVisual cases |
| PI-56 | MERGE → T-VNAV | chip line row |
| PI-57 | MERGE → C3 + T-SLASHMENU | queue recall part to C3; dropdown ↑/↓ row to T-SLASHMENU |
| PI-58 | MERGE → T-EDIT | SGR row |
| PI-59 | MERGE → T-EDIT | Ctrl+A/E rows |
| PI-60 | MERGE → T-EDIT + T-CHIP | Ctrl+U rows |
| PI-61 | MERGE → T-EDIT | Ctrl+K row |
| PI-62 | MERGE → T-EDIT + T-CHIP | Ctrl+W, Alt+Backspace rows |
| PI-63 | MERGE → T-EDIT | word jump rows; ← on empty does not open with Ctrl |
| PI-64 | MERGE → T-EDIT + T-COPY | selection edit rows; kitty/xterm copy rows |
| PI-65 | MERGE → T-COPY | multi-line copy row |
| PI-66 | MERGE → T-CHIP + T-EDIT | selected-chip replace/delete; Esc clears selection |
| PI-67 | DROP | pure insertAt/moveCursor checks; coverage subset of PI-65; behavior observed by T-EDIT |
| PI-68 | MERGE → T-WRAP | visualPointToHit/computeMouseSelection cases |
| PI-69 | MERGE → T-MOUSE | drag, backward, click, multiline rows |
| PI-70 | MERGE → T-MOUSE | border label, chip, Esc, disabled, mouseEnabled=false rows |
| PI-71 | MERGE → T-VNAV | boundary jump rows |
| PI-72 | MERGE → T-VNAV | Shift boundary rows |
| PI-73 | DROP | duplicate of PI-57 and PQ-03 |
| PI-74 | KEEP → T-HIST | absorb PI-75, PI-76 |
| PI-75 | MERGE → T-HIST | multi-line before history, Shift never history |
| PI-76 | MERGE → T-HIST | queue-empty fallback (onRecallQueued false) |
| PI-77 | KEEP → T-CTRLR | add rows: Ctrl+G cancels, Enter with no match, Backspace, dedupe |

Resulting file: T-SLASHMENU, T-DROPDOWN, T-EDIT, T-CHIP, T-PASTE, T-RACE, T-TURNKEYS, T-SEQ, T-VNAV, T-WRAP,
T-COPY, T-MOUSE, T-HIST, T-CTRLR, T-MENTION, T-RESTORE, T-CHROME = **17 `it` blocks** (most are `it.each`).
Proof of concept: `tests/ui/exp-table.test.tsx` in the experiment copy holds T-EDIT with 24 rows in about 60 lines.
All 24 rows passed on the first run, in 2.2 s. The pattern is: type the keys, type a marker `X`, press Enter, then
assert `onSubmit(expected)`. The marker's position shows where the cursor was, so the test reads no frames and no
ANSI.

##### B2. tests/ui/prompt-queue.test.tsx (12 → 3)

| Test | Verdict | Target and what to carry |
|---|---|---|
| PQ-01 | MERGE → C3 | in-order verbatim drain; REWRITE copy `"2 queued · ↑ edit · …"` to `/2 queued/` |
| PQ-02 | MERGE → C3 | pause on cancelled, Enter-on-empty resumes |
| PQ-03 | MERGE → C3 | ↑ pops newest |
| PQ-04 | KEEP | parallel-sessions invariant (own scenario; coverage-redundant but distinct assertion) |
| PQ-05 | MERGE → C3 | failed queued send → front + paused + banner (regex) |
| PQ-06 | KEEP | pure row math used by the layout budget |
| PQ-07 | MERGE → C3 | Esc keeps draft, Interrupting…, pauses |
| PQ-08 | MERGE → C3 | Ctrl+X with dropdown open |
| PQ-09 | MERGE → C3 | Ctrl+Enter with draft |
| PQ-10 | DROP | dup of PQ-09 at App level; Ctrl+G ≡ Ctrl+Enter is proven in T-TURNKEYS |
| PQ-11 | MERGE → C3 | Ctrl+Enter empty → queued head |
| PQ-12 | MERGE → C3 | no overlap; Esc/Ctrl+X drop pending force-send (C3's spine) |

##### B3. tests/ui/slash-routing.test.ts (33 → 6)

| Test | Verdict | Target |
|---|---|---|
| SR-01 | KEEP → T-CATALOG | add SR-02, SR-03 |
| SR-02 | MERGE → T-CATALOG | every pickerKind opens its picker |
| SR-03 | MERGE → T-CATALOG | `/compact` not local |
| SR-04 | MERGE → T-DISPATCH | unknown/forward rows |
| SR-05 | MERGE → T-DISPATCH | `/constructor`, `/toString` rows |
| SR-06 | MERGE → T-DISPATCH | `/config` `/usage` `/context` rows |
| SR-07 | MERGE → T-DISPATCH | `/resume` rows |
| SR-08 | MERGE → T-DISPATCH | `/model gpt` advertised row |
| SR-09 | MERGE → T-DISPATCH | `/plan` row |
| SR-10 | MERGE → T-DISPATCH | `/plan` unavailable row |
| SR-11 | MERGE → T-DISPATCH | `/plan <task>` rows |
| SR-12 | MERGE → T-DISPATCH | `/init` 3 rows |
| SR-13 | DROP | dup of SR-02 (aliases are pickerKind commands) |
| SR-14 | KEEP → T-CONFIGCMD | rewrite as it.each(input → patch / feedback / banner) and add the gap rows |
| SR-15 | MERGE → T-COMPACTFB | it.each(before, after, override → text) |
| SR-16 | MERGE → T-COMPACTFB | row |
| SR-17 | MERGE → T-COMPACTFB | rows |
| SR-18 | MERGE → T-HELP | group order |
| SR-19 | MERGE → T-HELP | `/mode` hidden |
| SR-20 | MERGE → T-HELP | shortcuts listed (keys, not sentences) |
| SR-21 | MERGE → T-DISPATCH | `/commands` ≡ `/help` row |
| SR-22 | MERGE → T-SUGGEST | classify |
| SR-23 | MERGE → T-SUGGEST | grouping, dedupe, fuzzy |
| SR-24 | MERGE → T-SUGGEST | exact hoist |
| SR-25 | MERGE → T-SUGGEST | `/mode` hidden |
| SR-26 | MERGE → T-DISPATCH | session=null rows |
| SR-27 | MERGE → T-DISPATCH | needs_session/unknown rows |
| SR-28 | DROP | hand-written client mock; same behavior is in TA-06 and TA-02 over the fake agy |
| SR-29 | MERGE → TA-24 | carry: model/effort/mode carried to the new session; `onRemovePersistedSession` called after the old session is gone |
| SR-30 | MERGE → C2 | row: fake agy fails `session/new` on `/clear` → old session active, not closed |
| SR-31 | MERGE → C2 | row: no session, `/clear` creates one with saved defaults |
| SR-32 | MERGE → T-DISPATCH | `/restart` idle row (suggestion listing → T-SUGGEST) |
| SR-33 | MERGE → T-DISPATCH | `/restart` running row |

T-DISPATCH is one `it.each` over `(session: present | null | running, advertised, input) → (outcome, overlay,
banner regex, system message regex, client call)`. It has about 60 rows and covers all the slash-dispatch.ts
branches that are uncovered today (see the gaps list).

##### B4. tests/ui/pickers-and-modals.test.tsx (57 → 29)

| Test | Verdict | Target and what to carry |
|---|---|---|
| PM-01 | MERGE → T-PERMTEXT | long command row (+ one rendered check that the tail is visible) |
| PM-02 | MERGE → T-PERMTEXT | wide Unicode row |
| PM-03 | KEEP → T-DIFF | |
| PM-04 | KEEP → T-PERMKEYS | add Home/End, ↑/↓ wrap, Enter selects 2nd option, Esc |
| PM-05 | MERGE → T-PERMKEYS | prepared lines prop |
| PM-06 | KEEP → T-PERMROWS | absorb PM-07 |
| PM-07 | MERGE → T-PERMROWS | long title row |
| PM-08 | MERGE → T-ASK | single-select row |
| PM-09 | MERGE → T-ASK | multi + multi-question rows |
| PM-10 | MERGE → T-ASK | Other row |
| PM-11 | MERGE → T-ASK | SGR/control row |
| PM-12 | KEEP → T-ASKWIN | |
| PM-13 | MERGE → T-ASK | empty question Esc row |
| PM-14 | MERGE → T-ASK | Esc row |
| PM-15 | KEEP → T-COPYPREVIEW | |
| PM-16 | REWRITE → T-CONFIRM | it.each over keys; move `groupRuns`/`resolveModelDisplayName` to the util area |
| PM-17 | DROP | coverage subset of PM-12; asserts indicator glyphs |
| PM-18 | KEEP → T-WINLIST | |
| PM-19 | KEEP → T-ASKCLEAR | (or a T-CTRLC row) |
| PM-20 | KEEP | ordering invariant over the fake agy |
| PM-21 | KEEP | role reconciliation (unique new-session branch) |
| PM-22 | MERGE → T-MODELSEL | |
| PM-23 | KEEP → T-MODELSEL | it.each(hasHistory, target, key → onSelect / confirm / back) |
| PM-24 | MERGE → T-MODELSEL | |
| PM-25 | KEEP → T-ORCHPRESET | |
| PM-26 | MERGE → T-ORCHPRESET | |
| PM-27 | KEEP → T-ORCHCUSTOM | |
| PM-28 | MERGE → T-ORCHPRESET | planner-only indicator |
| PM-29 | MERGE → T-ORCHCUSTOM | |
| PM-30 | REWRITE → T-ORCHCUSTOM | drop "gold" color and copy; keep the customSummary = view defaults check |
| PM-31 | MERGE → T-PICKERFIT | |
| PM-32 | MERGE → T-PICKERFIT + T-ORCHPRESET | tight height rows to T-PICKERFIT; scroll preservation to T-ORCHPRESET |
| PM-33 | MERGE → T-EFFORTKEYS | Enter row |
| PM-34 | KEEP → T-EFFORTKEYS | it.each over Enter/s/S/←→/Esc |
| PM-35 | MERGE → T-EFFORTKEYS | fixed-effort rows |
| PM-36 | REWRITE → T-EFFORTMULT | 127 lines → it.each(turnsTarget, turnsDefault, level → shown?) |
| PM-37 | KEEP → T-MODE | |
| PM-38 | REWRITE → T-COLOR | drop the palette list and hex/ansi constants; keep alias → current marked, ↓↓⏎ selects |
| PM-39 | KEEP → T-SETNAV | absorb PM-40, PM-51, PM-53, PM-54 |
| PM-40 | MERGE → T-SETNAV | lazy stats load |
| PM-41 | REWRITE → T-NOCOLOR | assert "no color SGR at all under NO_COLOR", not particular hex codes (chrome area may own it) |
| PM-42 | MERGE → T-SETCONFIG | search and Esc rows |
| PM-43 | MERGE → T-SETCONFIG | Default model row |
| PM-44 | KEEP → T-SETCONFIG | it.each(row label search, key → onUpdateConfig patch) |
| PM-45 | MERGE → T-SETCONFIG | header size row |
| PM-46 | KEEP → T-AUTOCOMPACT | it.each over inputs |
| PM-47 | KEEP → T-USAGE | |
| PM-48 | MERGE → T-USAGE | compact forms |
| PM-49 | KEEP → T-STATS | drop exact copy checks |
| PM-50 | KEEP → T-SETFIT | 7026 unique bytes |
| PM-51 | MERGE → T-SETNAV | null-session row |
| PM-52 | MERGE → T-SETCONFIG | orchestrator rows + xhigh warning |
| PM-53 | MERGE → T-SETNAV | double Esc with search |
| PM-54 | MERGE → T-SETNAV | double Esc while editing |
| PM-55 | KEEP → T-RESUME | add filter row |
| PM-56 | MERGE → C2 | `/model` opens on first try (waits for the lazy chunk) |
| PM-57 | KEEP → T-LAZYESC | |

Count: 4 permission + 3 ask + 3 shared + 2 new-session + 4 model + 2 effort + 2 config pickers + 7 settings +
1 resume + 1 lazy = **29**.

##### B5. Tests in other files that touch my code

| Test | Verdict |
|---|---|
| TA-01 | SPLIT → C2 (slash gating, bare `/`, image refusal, `/compact` feedback, `/plan`, `/permissions`, `/init` become rows). Wire checks for plain prompts and image-first `/etc/hosts` → C1. |
| TA-06 | MERGE → C2 rows |
| TA-07 | MERGE → C2 rows (compact cancelled/failed, `/plan <task>` gating) |
| TA-12 | KEEP as C4 base. **It depends on test order (see TEST_WATCHLIST.md): it fails when run alone.** Fix: wait for the ModelPicker frame before pressing keys. |
| TA-13 | SPLIT: Shift+Tab and failed-send draft restore → C1. `/effort` persistence and the Orchestrator confirm → C5. |
| TA-15 | SPLIT: slash parts → C2 rows. `/usage` `r` refresh stays a row in C2. |
| TA-17 | MERGE → C2 row (sessionless `/help` notice) |
| TA-24, TA-27 | KEEP |
| OT-01..OT-06 (terminal-and-exit useCtrlCExit) | MERGE → T-CTRLC (one it.each: overlay, ask, selection, kitty variants, window expiry) |

##### B6. Totals for my files

| File | Now | Proposed `it` blocks |
|---|---|---|
| tests/ui/prompt-input.test.tsx | 77 | 17 |
| tests/ui/prompt-queue.test.tsx | 12 | 3 |
| tests/ui/slash-routing.test.ts | 33 | 6 |
| tests/ui/pickers-and-modals.test.tsx | 57 | 29 |
| **Total** | **179** | **55** (plus about 300 table rows) |
| tui-acp parts (TA-01, 06, 07, 12, 13, 15, 17) | 7 | 5 (C1 to C5) |

---


### A4. UI output side (chat, chrome, sessions, terminal, tui-acp)

Legend: KEEP, MERGE into X (carry ...), DROP (dup/subset of ...), REWRITE (reason). "u" = unique covered bytes from pertest-redundancy.tsv, used only as a lead; verdicts come from reading bodies. "(elsewhere)" = behavior belongs to another area; verdict given but owner is that area.

##### B1. tests/ui/chat-stream.test.tsx (68 -> 50)

| ID | Test (describe > name) | Verdict |
|---|---|---|
| CS-01 | ChatStream > renders thought, tool calls, and text chunks in arrival order (#44) | MERGE into TRANSCRIPT-SCENARIO (carry the order assertion thought < text < tool) |
| CS-02 | ChatStream > renders thoughts in a separate Thinking block, never glued to the answer | MERGE into TRANSCRIPT-SCENARIO (carry "thought line != text line") |
| CS-03 | ChatStream > scrolls with PageUp/PageDown and follows the tail while streaming | KEEP (owner UIV-100) |
| CS-04 | ChatStream > scrolls ~3 lines on SGR mouse wheel up/down and ignores other mouse events (#45) | KEEP |
| CS-05 | ChatStream > renders markdown links with OSC 8 hyperlinks and shows file:// links relative to workspaceRoot (#46) | KEEP |
| CS-06 | ChatStream > hides trailing numbered choices when hideTrailingChoices is true and restores them on Esc | KEEP |
| CS-07 | ChatStream > keeps choices hidden and renders [answered] pill after ask_question submission | KEEP |
| CS-08 | ChatStream > renders a replayed assistant entry identically to a live one | KEEP |
| CS-09 | ChatStream > renders headerNode at the top of the scrollable content when provided | MERGE into LAYOUT-MATRIX (stickyHeader=false row) |
| CS-10 | ChatStream > does not re-render unchanged historical entries while activeTurn streams | KEEP |
| CS-11 | ChatStream user message accent bar > User messages are right-aligned with a bounded bubble and right-side accent bar | MERGE into CS-13 (carry right alignment + 80% bound as a width row) |
| CS-12 | ChatStream user message accent bar > Multi-line user prompts wrap cleanly within the bounded right-aligned width (<= 80% of viewport) | DROP (subset of CS-13) |
| CS-13 | ChatStream user message accent bar > Narrow terminal (width 24) clamps user bubble cleanly without overflow | KEEP as it.each over widths (24, 60, 100) |
| CS-14 | ThinkingIndicator > uses crisp non-emoji braille spinner glyphs and no emoji characters | DROP (asserts a constant glyph array) |
| CS-15 | ThinkingIndicator > renders a braille spinner glyph when active and a non-emoji dot fallback when inactive | KEEP, REWRITE lightly (assert active subscribes and changes, inactive static; no specific glyph) |
| CS-16 | ThinkingIndicator > only the trailing ThoughtBlock in a streaming activeTurn animates live ThinkingIndicator | KEEP |
| CS-17 | TaskChecklist active spinner and styling > renders a styled left bar, progress summary, distinct step markers, and animates in_progress steps on clock ticks | REWRITE (drop frame-by-frame and bar-color checks; keep progress summary and per-status markers) |
| CS-18 | TaskChecklist active spinner and styling > forwards clock and running state through ChatStream and ActivityDock | KEEP |
| CS-19 | TaskChecklist active spinner and styling > styles done checklist steps subtly while active in_progress and failed steps stay crisp | MERGE into CS-17 (carry: failed/in_progress markers present; drop dim/bold SGR checks) |
| CS-20 | ToolCallPill rich lines > differentiates completed tool-call categories and keeps completed rows muted while active/failed states stay crisp | REWRITE (heavy color asserts; assert category icon/label text per kind instead) |
| CS-21 | ToolCallPill rich lines > hides update_steps pills and renders a frozen checklist block | KEEP |
| CS-22 | ToolCallPill rich lines > labels a subagent pill with its role | MERGE into CS-20 (row: subagent role label) |
| CS-23 | ToolCallPill rich lines > renders markdown headings, inline code, links, and fenced code with semantic colors rather than model accent | REWRITE (checks 255;46;77 etc.; keep structure only, or one check "output identical across two model accents") |
| CS-24 | ToolCallPill rich lines > shows a red failure marker for a non-zero exit code | KEEP (assert marker glyph + exit code text, not red) |
| CS-25 | ToolCallPill rich lines > shows edit paths relative to the workspace root | KEEP |
| CS-26 | chat-selection and mouse drag selection > normalizes and extracts single-line and multi-line selections while stripping ANSI and trailing spaces | KEEP |
| CS-27 | chat-selection and mouse drag selection > supports mouse wheel scrolling and drag-to-copy selection while ignoring plain clicks | KEEP |
| CS-28 | chat-selection and mouse drag selection > mouse drag motion over unchanged cells does not re-extract viewport lines | KEEP |
| CS-29 | chat-selection and mouse drag selection > extractVisibleLinesFromViewport culls off-screen boxes before reading child text | KEEP |
| CS-30 | chat-selection and mouse drag selection > clips content-space selection ranges to the current viewport | KEEP |
| CS-31 | chat-selection and mouse drag selection > anchors selection to content row when scrolling down during a drag | KEEP as it.each (down, up, stationary) |
| CS-32 | chat-selection and mouse drag selection > extends selection when wheeling while mouse button is held stationary | MERGE into CS-31 (subset) |
| CS-33 | chat-selection and mouse drag selection > anchors selection when scrolling up in reverse direction during a drag | MERGE into CS-31 (row "up") |
| CS-34 | chat-selection and mouse drag selection > respects ViewportLine minCol bounds in extractSelectedText and getSelectionOverlaySlices | KEEP |
| CS-35 | chat-selection and mouse drag selection > excludes empty left margin when selecting right-aligned user bubbles and mixed assistant/user drags | KEEP |
| CS-36 | chat-selection and mouse drag selection > pairs same-chunk wheel + drag clipping with the committed visibleLines offset | MERGE into CS-53 (same mechanism; carry the drag-motion variant) |
| CS-37 | chat-selection and mouse drag selection > avoids redundant drag re-renders while activeTurn streams unchanged visible selection lines | KEEP |
| CS-38 | chat-selection and mouse drag selection > preserves text of unmounted virtualized entries when dragging and scrolling across a long transcript | KEEP as it.each over entry kinds (add minimal/balanced/user/system: gap UIV-106) |
| CS-39 | chat-selection and mouse drag selection > matches Ink word-wrap row count in estimateEntryRows for user and thought blocks | MERGE into CS-47 (rows: user, thought) |
| CS-40 | chat-selection and mouse drag selection > keeps narrow table card spacer rows in sync between mounted and virtual text | KEEP |
| CS-41 | chat-selection and mouse drag selection > copies the displayed table rows and linked labels when selection skips an unmounted entry | KEEP |
| CS-42 | chat-selection and mouse drag selection > preserves blank lines in unmounted fenced code blocks | MERGE into CS-38 (row: fenced code with blank lines) |
| CS-43 | message HH:MM timestamps > formatMessageTime formats zero-padded 24h local HH:MM and returns empty for non-finite values | KEEP |
| CS-44 | message HH:MM timestamps > renders HH:MM on user and completed assistant entries, omits on streaming/replayed/system, and adjusts estimateEntryRows | KEEP |
| CS-45 | ChatStream viewport virtualization > computeVirtualWindow mounts only visible entries + overscan in a 200-entry transcript | KEEP as it.each (12, 13, 200 entries) |
| CS-46 | ChatStream viewport virtualization > bypasses virtualization for tiny chats (entries.length <= 12) | MERGE into CS-45 (row 12) |
| CS-47 | ChatStream viewport virtualization > estimateEntryRows accounts for wrapping, markdown/code, thought, tool pills, checklists, and cache invalidation | KEEP |
| CS-48 | ChatStream viewport virtualization > Review Focus #4: resizing width or toggling chatDetail invalidates cached heights and keeps tail pinned | KEEP |
| CS-49 | ChatStream viewport virtualization > wraps long assistant and system messages inside the viewport without clipping trailing characters | KEEP |
| CS-50 | ChatStream viewport virtualization > aligns selection overlay with Ink-wrapped indented markdown and wide Unicode cells | KEEP |
| CS-51 | ChatStream viewport virtualization > keeps selection highlight strictly above the scroll-below indicator when rowsBelow > 0 | KEEP |
| CS-52 | ChatStream viewport virtualization > renders the scroll indicator on its own full-width row without transcript bleed-through | MERGE into CS-51 (subset; carry full-width row check) |
| CS-53 | ChatStream viewport virtualization > anchors selection to original content rows on same-chunk wheel-up + release | KEEP |
| CS-54 | Track 2: syntax highlighting, inline markdown, and GFM tables > tokenizes multi-language code blocks, threads block comments, and short-circuits on colorMode=none | KEEP as it.each over languages, asserting token kinds (add gap rows UIV-124/125) |
| CS-55 | Track 2: ... > parses headings h1-h6, italic, strike, blockquotes, and lists without italicizing snake_case | KEEP |
| CS-56 | Track 2: ... > parses and lays out GFM tables as Unicode grids on wide terminals and stacked cards on narrow terminals | KEEP (add shrink-with-wrap row, gap UIV-128) |
| CS-57 | Track 2: ... > renders syntax-highlighted code, tables, and blockquotes and matches estimateEntryRows | REWRITE (drop color asserts; keep "rendered rows == estimateEntryRows") |
| CS-58 | Inline diffs in transcript (Track 3) > renders +N -M counts, syntax-colored context, intra-line emphasis, and collapses >8 lines | REWRITE (keep counts + collapse thresholds per chatDetail; drop SGR checks) |
| CS-59 | 3-level focus view and Ctrl+O expansion (Track 4) > groups thoughts, reads/searches, and commands in balanced mode while keeping edits and failures visible | KEEP as pure buildBalancedRenderItems table (add >=4 collapse, "other" group, 32-char label rows) |
| CS-60 | 3-level focus view and Ctrl+O expansion (Track 4) > omits hidden transcript entries and hidden active turns from the rendered chat stream | KEEP |
| CS-61 | focused / detailed chat view and file icons > detailed shows raw command and first 3 output lines; focused is one line | MERGE into TRANSCRIPT-SCENARIO (carry "l3 shown, l4 not") |
| CS-62 | focused / detailed chat view and file icons > focused hides thought text of a finished turn; detailed shows it | MERGE into TRANSCRIPT-SCENARIO |
| CS-63 | focused / detailed chat view and file icons > focused mode shows only active tool while streaming and collapses completed tools above text | KEEP (mid-stream state) |
| CS-64 | focused / detailed chat view and file icons > focused shows one dim Thinking line while the turn runs | MERGE into CS-63 (subset) |
| CS-65 | focused / detailed chat view and file icons > formatToolActivitySummary tallies visible tool calls deterministically with pluralization and failures | KEEP |
| CS-66 | parseInlineSegments fast-paths plain lines without markdown delimiters | KEEP |
| CS-67 | stripTrailingNumberedChoices > leaves normal prose and non-trailing numbered lists untouched | MERGE into CS-68 (it.each rows) |
| CS-68 | stripTrailingNumberedChoices > strips bracketed and numbered trailing choices while keeping the preamble | KEEP as it.each |
| new | TRANSCRIPT-SCENARIO (real App) | ADD (prototype passes) |

Result: 68 - 2 DROP - 17 MERGE + 1 new = 50. REWRITE: 6 (CS-15, CS-17, CS-20, CS-23, CS-57, CS-58).

##### B2. tests/ui/chrome-and-layout.test.tsx (94 -> 39, of which 9 belong to other areas)

| ID | Test (describe > name) | Verdict |
|---|---|---|
| CL-01 | tight terminals (real <App /> over JSON-RPC) > keeps the header pinned while PgUp/PgDn scroll a long chat | MERGE into LAYOUT-MATRIX (stickyHeader row with PgUp) |
| CL-02 | tight terminals ... > /model keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX (overlay=/model) |
| CL-03 | tight terminals ... > /effort keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-04 | tight terminals ... > /color keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-05 | tight terminals ... > /mode keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-06 | tight terminals ... > /permissions-mode keeps the prompt and status line on screen | DROP (same picker as CL-05, 0 unique) |
| CL-07 | tight terminals ... > /context keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-08 | tight terminals ... > /config keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-09 | tight terminals ... > /usage keeps the prompt and status line on screen | MERGE into LAYOUT-MATRIX |
| CL-10 | pure layout math > adjustScrollWindow keeps the active row visible with minimal movement | KEEP (elsewhere: pickers) |
| CL-11 | pure layout math > collapses whitespace before truncating a single-line description | KEEP (elsewhere: pickers) |
| CL-12 | pure layout math > guards NaN and non-finite inputs in resolvePickerChromeLayout | KEEP (elsewhere: pickers) |
| CL-13 | useLayoutBudget invariants over a terminal grid > never overcommits rows, starves the chat, or hides the permission details | KEEP (owner; add headerSize and dock<=leftover assertions) |
| CL-14 | useLayoutBudget invariants over a terminal grid > a taller terminal never switches a full header back to compact | MERGE into CL-13 (monotonic assertion across rows) |
| CL-15 | fixed chrome layout (#31c) > keeps header, full 3-row prompt box borders, and status line intact in a long chat | MERGE into LAYOUT-MATRIX (base invariants) |
| CL-16 | Footer rotating hint (#43) > pins the checklist above the prompt, hides update_steps pills and keeps the footer at 24 rows | MERGE into LAYOUT-MATRIX (dock=checklist row) |
| CL-17 | Footer rotating hint (#43) > keeps full untruncated permission title and prompt row visible at 50x16 | MERGE into LAYOUT-MATRIX (overlay=permission, 50x16) |
| CL-18 | TaskChecklist > collapses earlier steps: 8 steps at maxRows 4 | DROP (subset of CL-22) |
| CL-19 | TaskChecklist > keeps the in-progress step visible even when it does not fit | KEEP |
| CL-20 | TaskChecklist > indicates omitted steps at maxRows 2 and maxRows 3 | DROP (subset of CL-22) |
| CL-21 | TaskChecklist row cap > collapses trailing pending steps: 20 steps, active at index 1, maxRows 6 | MERGE into CL-22 (row) |
| CL-22 | TaskChecklist row cap > never exceeds maxRows and handles degenerate sizes | KEEP as it.each |
| CL-23 | ActivityDock subagent strip > shows one line per running subagent and hides when both complete | MERGE into CL-28 |
| CL-24 | ActivityDock subagent strip > collapses to one summary line when rows are short, hides at 0 rows | MERGE into CL-25 (rows 0, 1) |
| CL-25 | ActivityDock subagent strip > windows checklist and subagent strip when maxRows >= 3 instead of collapsing to summary | KEEP as it.each maxRows (0,1,2,3,8) |
| CL-26 | ActivityDock subagent strip > renders failed, skipped, and cancelled step statuses without throwing | MERGE into CL-28 (status rows) |
| CL-27 | ActivityDock subagent strip > caps 25 steps on a 50x16 terminal within dockMaxRows and preserves DOCK_MIN_CHAT_ROWS | MERGE into LAYOUT-MATRIX |
| CL-28 | ActivityDock subagent strip > renders SubagentStrip swarm checklist with header and keeps finished agents visible | KEEP |
| CL-29 | dock budget under the permission modal (Review Focus 5) > gives the dock only leftover rows, never stealing from the modal | MERGE into CL-13 |
| CL-30 | dock budget under the permission modal (Review Focus 5) > other overlays keep the dock at 0 | DROP (subset of CL-13) |
| CL-31 | dock budget under the permission modal (Review Focus 5) > headerSize 'small' forces compactHeader on tall terminals while reserving exact permission modal rows | MERGE into CL-13 (headerSize dimension) |
| CL-32 | dock at 12 rows with a permission request (real render) > short request: full permission text, one-line dock, prompt visible | MERGE into LAYOUT-MATRIX |
| CL-33 | dock at 12 rows with a permission request (real render) > long request: modal untruncated by the dock, dock hidden | MERGE into LAYOUT-MATRIX |
| CL-34 | buildOccupancyGrid > builds a default 20x3 (60-cell) grid proportional to occupancy | KEEP (elsewhere: context panel) |
| CL-35 | buildOccupancyGrid > places a threshold marker (┆) when autoCompactWindow is distinct from 100% and omits it at 100% | KEEP (elsewhere) |
| CL-36 | buildOccupancyGrid > supports compact 20x1 grid and guards invalid/zero sizes safely | MERGE into CL-34 (elsewhere) |
| CL-37 | <ContextPanel /> > renders model name, occupancy grid, used/size %, free space tokens & %, and Auto-compact line without invented categories | MERGE into CL-38 (elsewhere) |
| CL-38 | <ContextPanel /> > respects launchAutoCompact with custom note and ignores invalid overrides | KEEP (elsewhere) |
| CL-39 | usageColor > anchors the truecolor gradient and interpolates between stops | REWRITE then MERGE into CL-40 (replace hex anchors with "severity rank non-decreasing in percent") |
| CL-40 | usageColor > uses 4 steps on ansi16, nothing without color, and treats NaN as 0 | KEEP |
| CL-41 | contextLevel > steps at 25, 50 and 90 percent of the auto-compact window | KEEP as it.each |
| CL-42 | contextLevel > treats a NaN or negative percent as calm | MERGE into CL-41 (rows) |
| CL-43 | contextLevel > gives each level a distinct color on truecolor and ansi16, and none without color | DROP (color assertion; "none without color" goes to CL-40) |
| CL-44 | formatAgentsGeminiQuotaLine > formats single-bucket Gemini groups, reports the max percent, and dims stale snapshots | MERGE into SS-31 table |
| CL-45 | quota-format > formatQuotaBar fills cells by % used, never full below 100 or empty above 0 | KEEP |
| CL-46 | quota-format > formatStatusLineQuota shows only the active pool | MERGE into CL-48 |
| CL-47 | quota-format > formatStatusLineQuota falls back to the highest-used pool | MERGE into CL-48 |
| CL-48 | quota-format > formatStatusLineQuota weekly, percent, staleness | KEEP as it.each (+ formatQuotaError row) |
| CL-49 | quota-format > formatStatusLineQuota returns null when unavailable | MERGE into CL-48 |
| CL-50 | Footer narrow width > drops quota and the shortcuts hint but keeps Ctx on a narrow terminal | DROP (dup of CL-55) |
| CL-51 | Footer narrow width > drops remote before quota and the hint when narrow | KEEP as the one Footer render it.each (widths x running/notice) |
| CL-52 | Footer narrow width > does not render rotating slash-command hints | MERGE into CL-51 (negative assertion) |
| CL-53 | Footer narrow width > renders Ctx in tokens using launchAutoCompact without '%' suffix and keeps severity colors | REWRITE (drop "severity colors") |
| CL-54 | Footer narrow width > displays 'Esc to interrupt' on the left when isTurnRunning is true and no transient notice is active | MERGE into CL-51 (row running) |
| CL-55 | planFooter > drops the cycle hint, then usage, then the hint as the width shrinks, keeping mode and Ctx | KEEP as it.each |
| CL-56 | planFooter > never drops a notice: it replaces the mode, truncated only if needed | MERGE into CL-55 (row) |
| CL-57 | planFooter > drops remote before usage | MERGE into CL-55 (row) |
| CL-58 | planFooter > keeps background attention badge above hints, remote, and usage | KEEP |
| CL-59 | Footer in the real App at 30 columns > stays one row with the notice and Ctx after a Ctrl+C | MERGE into LAYOUT-MATRIX (30-col row) |
| CL-60 | model-art.generated > resolveModelArtKey maps all 8 active agy acp model IDs (with or without effort suffix) and unknown IDs | KEEP as it.each |
| CL-61 | model-art.generated > MODEL_BIG_ART has 9-row static and 4-phase pulse frames for every key in truecolor and ansi256 | REWRITE then MERGE into CL-65 (iterate every key: renders 9 rows without fallback) |
| CL-62 | ModelArt > size="small" renders a 2-row, 5-col element tile | MERGE into CL-65 |
| CL-63 | ModelArt > size="normal" renders a 3-row, 11-col periodic tile with rounded atomic mass | MERGE into CL-65 |
| CL-64 | ModelArt > preserves ice-blue hue for Hydrogen at low effort and renders \| rail in NO_COLOR mode | REWRITE then MERGE into CL-67 (keep NO_COLOR rail; drop hue) |
| CL-65 | ModelArt > size="big" renders 9-row Big logo at >=64 cols, Normal at <64 cols, and plain symbol at <40 cols | KEEP as MODELART-SIZES it.each (size x cols x key) |
| CL-66 | ModelArt > unknown modelId renders a safe fallback without throwing | MERGE into CL-65 (row) |
| CL-67 | ModelArt > under colorMode="none" (NO_COLOR=1), renders static output with no animation subscription | KEEP |
| CL-68 | ModelArt > during state="working" with high/xhigh effort advances pulse frames, and clicking inside triggers a flicker burst | REWRITE (assert clock subscription on/off and burst subscription after click; not frame contents) |
| CL-69 | <Header /> ModelArt integration > formatWorkspaceFolderName returns the workspace folder basename and handles edge cases | KEEP |
| CL-70 | <Header /> ModelArt integration > full Header renders the Normal element tile (10 / Ne / Neon), basename only, no Mode/Thinking/hints, and computeFullHeaderRows(true, false) === 5 | MERGE into CL-72 (HEADER-MODES row full) |
| CL-71 | <Header /> ModelArt integration > Header shows the effort next to the model, full and compact | MERGE into CL-72 |
| CL-72 | <Header /> ModelArt integration > compact Header renders the Small 4x2 tile (10 / Ne), Model and basename, and omits Mode/Thinking within HEADER_COMPACT_ROWS | KEEP as HEADER-MODES it.each (full/compact/unnamed/orchestrator) |
| CL-73 | <Header /> ModelArt integration > updates the rendered tile immediately when session.modelId switches from gemini-4-neon to gemini-4-carbon | DROP (subset of TA-08) |
| CL-74 | <Header /> ModelArt integration > renders "Current chat" placeholder title when the session is unnamed | MERGE into CL-72 |
| CL-75 | <Header /> ModelArt integration > keeps Supergravity title consistent across models while applying model accent to Model and Effort | DROP (asserts 38;2 color prefixes) |
| CL-76 | <Welcome /> ModelArt width fallbacks > renders Big art at 64 cols and Normal tile at 50 cols even when height fits only Normal tile | KEEP as it.each (+ orchestrator pair row) |
| CL-77 | formatModeDisplay and <Footer /> > returns agy-aligned labels, prefixes, and colorMode-aware colors for built-in and custom modes | REWRITE (labels/prefixes only) |
| CL-78 | formatModeDisplay and <Footer /> > renders agy-aligned labels for default, accept-edits, auto, and plan in <Footer /> | DROP (dup of CL-77 + CL-51) |
| CL-79 | resolveModelSpec resolves fable, haiku, and gemini-4-argon consistently with zero catalog drift | KEEP (elsewhere: model catalog) |
| CL-80 | model-art.generated.ts stays compact (<30 KB), sprites.generated.ts is deleted, and big art lines are memoized | DROP (file-size/constant check; not behavior) |
| CL-81 | truncateCells truncates long strings in linear time with exact cell width | KEEP |
| CL-82 | wrapCells wraps text by terminal cell width including wide Unicode characters | KEEP |
| CL-83 | PromptInput consumes pendingDraft once without overwriting non-empty input | KEEP (elsewhere: input) |
| CL-84 | streaming chunks do not re-render memoized PromptInput when active chrome props stay unchanged | KEEP (elsewhere: input/perf) |
| CL-85 | supportsTruecolor > recognizes WT_SESSION, iTerm.app, and COLORTERM while keeping Apple_Terminal on fallback | MERGE into TE capability table |
| CL-86 | Orchestrator Footer status & SubagentStrip live builders > renders Orch: summary in Footer when orchestratorStatus is provided, omits when undefined, and stays single-line on narrow terminals | KEEP |
| CL-87 | Orchestrator ... > renders live child Builders in SubagentStrip for working, waiting approval, warm idle, and cold states and respects maxRows | KEEP (add TTL map rows) |
| CL-88 | Orchestrator ... > falls back to orchestrator planner model and effort in newSessionDefaultsFromConfig when orchestrator is enabled | KEEP (elsewhere: orchestrator config) |
| CL-89 | Orchestrator ... > only builds OrchestratorFooterStatus for role === 'planner' sessions | MERGE into CL-93 (row) |
| CL-90 | Orchestrator ... > resolves gold theme and periodic tile metadata for orchestrator | DROP (hex constants) |
| CL-91 | Orchestrator ... > <Header /> with orchestratorPair shows Orchestrator branding, pair label, and gold Orchestrator tile | MERGE into CL-72 (row; text only) |
| CL-92 | Orchestrator ... > <Welcome /> with orchestratorPair renders Planner -> Executor tiles, gold arrow, and Orchestrator subtitle | MERGE into CL-76 (row; text only) |
| CL-93 | Orchestrator ... > buildOrchestratorFooterStatus prefers live session model/effort over static config after /effort | KEEP |
| CL-94 | Orchestrator ... > CustomOrchestratorBigArt falls back to compact small tiles under 29 cols and OR under 13 cols | KEEP |
| new | LAYOUT-MATRIX (real App it.each) | ADD |
| new | ATTENTION-SCENARIO (real App, bell/OSC 9 + footer badge) | ADD (prototype passes) |

Result: 94 - 11 DROP - 46 MERGE + 2 new = 39. Of these, CL-10, 11, 12, 34, 35, 38, 79, 83, 84, 88 (10 tests, after merges) belong to pickers/context/input/catalog areas and should move to their files; UI-owned remainder 29. REWRITE: CL-53, CL-68, CL-77 (plus CL-39, CL-61, CL-64 rewritten as they merge).

##### B3. tests/ui/session-switcher.test.tsx (37 -> 22)

| ID | Test (SessionSwitcher > ...) | Verdict |
|---|---|---|
| SS-01 | does not read selection or list-window refs during render | DROP (reads source text; enforce with eslint react-compiler/react-hooks refs rule) |
| SS-02 | typing in the Agents draft bar does not re-render AgentsHeader or SessionSwitcher list | KEEP |
| SS-03 | navigates with arrows and activates open session and New Session on Enter | KEEP as it.each keys (Up/Down/Enter/Right) |
| SS-04 | cancels the turn on first Ctrl+X and closes+removes on second Ctrl+X within 2s | KEEP as one Ctrl+X state-machine test (fake timers) |
| SS-05 | expires Ctrl+X confirmation after 2000ms | MERGE into SS-04 (phase: advance 2000 ms) |
| SS-06 | cancels pending Ctrl+X confirmation on Esc without closing, and closes on Esc normally | MERGE into SS-04 (phase: Esc) |
| SS-07 | groups badges as needsInput, working, idle keeping store order and omitting empty groups | KEEP |
| SS-08 | keeps the cursor on a session when another session is inserted above it | KEEP as it.each list mutations |
| SS-09 | selects the item now at the old index, clamped, when the selected session disappears | MERGE into SS-08 |
| SS-10 | selects + New session after the only session is closed | MERGE into SS-08 |
| SS-11 | keeps an initially empty selection on New session after sessions arrive once the user moved | MERGE into SS-08 |
| SS-12 | preserves the selected row and scroll window when the badge list shrinks and grows | KEEP as it.each heights (14, 15, 24) |
| SS-13 | windows 10 sessions at 14 rows keeping selection, footer and height in bounds | DROP (subset of SS-12) |
| SS-14 | prompt row > Enter submits a non-blank draft, acts on the row when blank | KEEP |
| SS-15 | prompt row > Esc clears the draft first, then closes | KEEP |
| SS-16 | prompt row > ignores SGR mouse reports instead of typing them into the draft | KEEP |
| SS-17 | prompt row > keeps the prompt row and footer visible at 15 rows with 6 sessions | MERGE into SS-12 (row) |
| SS-18 | useAgentsDraft sessionless slash routing > clears draft for handled sessionless commands (/usage, /config) and shows hint for session-scoped commands (/compact, /fork) | KEEP |
| SS-19 | Agents header bar > formats session counts concisely | KEEP |
| SS-20 | Agents header bar > renders header bar with Normal model tile, title, workspace, agyVersion + accountTier, counts, and compact Gemini quota above the draft bar | KEEP as it.each widths |
| SS-21 | Agents header bar > hides the Normal model tile on narrow terminals (columns: 45) and truncates without wrapping | MERGE into SS-20 (row 45) |
| SS-22 | Agents header bar > renders no floating genie above the list and keeps selected row and footer visible at 14 rows | DROP (subset of SS-12; regression for a removed feature) |
| SS-23 | renders "Current chat" for an unnamed session while keeping "+ New session" | MERGE into SS-24 (row) |
| SS-24 | omits redundant [Working]/[Idle] and (active) labels while keeping current indicator, step progress, and non-redundant badges | KEEP |
| SS-25 | opens highlighted session or New Session on Right Arrow when draft is empty, and ignores Right Arrow when draft is non-empty | MERGE into SS-03 (rows) |
| SS-26 | hover preview header and default-model draft bar > Moving selection between sessions dynamically updates the Agents View header ... without mutating activeSessionId | KEEP |
| SS-27 | hover preview ... > Highlighting + New session or rendering with 0 open sessions previews defaultSessionPreview cleanly without throwing | MERGE into SS-26 |
| SS-28 | hover preview ... > Bottom draft bar renders inside a bordered box with default-model placeholder and displays default permission mode + effort below it | MERGE into SS-26 |
| SS-29 | hover preview ... > pins a single + New session row below the divider and above the draft bar without New sessions use, and activates it via Enter or Right Arrow | KEEP |
| SS-30 | compact Gemini quota indicator above draft bar > formatAgentsGeminiQuotaLine extracts only the Gemini group and formats 5h Session and weekly Weekly buckets | MERGE into SS-31 |
| SS-31 | compact Gemini quota ... > formatAgentsGeminiQuotaLine returns null for null, too_old, or missing Gemini group, and Quota off when disabled | KEEP as it.each (absorbs SS-30, CL-44) |
| SS-32 | compact Gemini quota ... > renders the compact Gemini quota line directly above the bottom draft bar (not in header) and never displays Claude percentages | MERGE into SS-20 |
| SS-33 | SessionsOverlay persisted unloaded sessions > renders unloaded persisted sessions under Idle with hover preview, lazily loads on Enter, and removes on Ctrl+X x2 without touching agy | KEEP |
| SS-34 | nested child Builder sessions > nests child Builder sessions under their parent Planner and allows selecting them via keyboard | KEEP |
| SS-35 | SessionsOverlay + New session Custom Orchestrator > opens Custom Orchestrator from + New session, saves config via callback, and launches a new session without modifying the old one | KEEP |
| SS-36 | SessionsOverlay + New session Custom Orchestrator > does not leak newSessionDefaults.effort into fixed-effort Orchestrator presets while preserving modeId | KEEP |
| SS-37 | SessionsOverlay + New session Custom Orchestrator > renders AgentsHeader and SessionSwitcher with gold Orchestrator theme and Or tile when hovering a Custom Orchestrator planner session | REWRITE (assert Or tile and Orchestrator text, not gold) |
| new | AGENTS-SCENARIO (real App) | ADD |

Result: 37 - 3 DROP - 13 MERGE + 1 new = 22. REWRITE: 1.

##### B4. tests/ui/terminal-and-exit.test.tsx (34 -> 14)

| ID | Test | Verdict |
|---|---|---|
| TE-01 | createSmoothResizeStdout > coalesces rapid resizes on a fixed cadence, suppresses unsynchronized clear writes, and repaints atomically inside BSU/ESU | KEEP |
| TE-02 | createSmoothResizeStdout > drives a real Ink fullscreen app across shrink and grow drags with zero unsynchronized clears or stale frames | KEEP (5/5 stable under load) |
| TE-03 | SGR mouse reporting helpers (#45) > exports enable/disable sequences and recognizes SGR mouse sequences | MERGE into TE-04 (carry isSgrMouseSequence rows; drop constant equality) |
| TE-04 | SGR mouse reporting helpers (#45) > extracts SGR left-button clicks and ignores releases, wheel, right-click, and plain text | KEEP as SGR decode it.each |
| TE-05 | SGR mouse reporting helpers (#45) > extracts SGR pointer press/drag/release events and ignores wheel events | MERGE into TE-04 |
| TE-06 | SGR mouse reporting helpers (#45) > ignores Shift-modified wheel events in extractSgrMouseWheelEvents | MERGE into TE-04 |
| TE-07 | supportsHyperlinks (#11) > does not assume OSC 8 from truecolor alone | MERGE into capability table |
| TE-08 | supportsHyperlinks (#11) > detects known hyperlink-capable terminals | KEEP as the terminal capability table (env -> {colorMode, truecolor, hyperlinks, animations}) |
| TE-09 | supportsHyperlinks (#11) > honours opt-outs | MERGE into capability table |
| TE-10..15 | resolveColorMode > (6 it.each rows: NO_COLOR '1'; NO_COLOR '' + COLORTERM truecolor; NO_COLOR ''; TERM dumb + COLORTERM truecolor; COLORTERM 24bit; {}) | MERGE into capability table (rows kept) |
| TE-16 | animationsEnabled > returns true when color is supported and stdout is a TTY | MERGE into capability table |
| TE-17 | animationsEnabled > returns false when NO_COLOR is set (non-empty) | MERGE into capability table |
| TE-18 | animationsEnabled > returns false when TERM is dumb | MERGE into capability table |
| TE-19 | animationsEnabled > returns false when stdout is not a TTY | MERGE into capability table |
| TE-20 | AnimationClock > shares one timer across two subscribers and stops when the last unsubscribes | KEEP |
| TE-21 | AnimationClock > never starts a timer and keeps tick at 0 when disabled | KEEP |
| TE-22 | useAnimationTick > does not subscribe when inactive, subscribes when active, and stops on toggle or unmount | KEEP |
| TE-23 | useCtrlCExit draft guard > does not clear the prompt draft while an overlay is open and arms exit instead | KEEP (elsewhere: input/exit) |
| TE-24 | useCtrlCExit draft guard > clears the prompt draft first when no overlay is open | MERGE into TE-26 (elsewhere) |
| TE-25 | useCtrlCExit draft guard > ignores Ctrl+Shift+C so clipboard copy does not clear the prompt or arm exit | MERGE into TE-27 (elsewhere) |
| TE-26 | useCtrlCExit draft guard > with a real PromptInput > copies the selection on legacy Ctrl+C without clearing, then clears once nothing is selected | KEEP (elsewhere) |
| TE-27 | useCtrlCExit draft guard > with a real PromptInput > kitty Ctrl+Shift+C with no selection leaves the prompt and shows no notice | KEEP (elsewhere) |
| TE-28 | useCtrlCExit draft guard > with a real PromptInput > kitty-encoded Ctrl+C behaves like \x03 | KEEP (elsewhere) |
| TE-29 | INK_RENDER_OPTIONS enables Ink incrementalRendering | DROP (constant) |
| TE-30 | subscribeSgrMouse shares a single stdin data listener across multiple subscribers | KEEP |
| TE-31 | subscribeSgrMouse skips buffers without 0x1b before decoding and dispatches ESC chunks | MERGE into TE-30 |
| TE-32 | extractPrintableInput filters escape sequences, SGR mouse reports, and control characters | KEEP as it.each |
| TE-33 | extractPrintableInput preserves printable text around escape sequences | MERGE into TE-32 |
| TE-34 | extractPrintableInput removes single-character ESC sequences and preserves other text | MERGE into TE-32 |
| new | PTY-SMOKE (tmux) | ADD (or hand to cli-process owner) |

Result: 34 - 1 DROP - 20 MERGE + 1 new = 14 (counting the capability table and SGR table as one test each; if vitest counts it.each rows the table rows stay ~20 but bodies are shared). 4 of the 14 (useCtrlCExit) belong to the input area.

##### B5. tests/e2e/tui-acp.test.tsx (UI-relevant only; 28 -> 23)

| ID | Test (TUI <-> AcpClient <-> JSON-RPC E2E > ...) | Verdict |
|---|---|---|
| TA-01, 02, 04-07, 09-15, 24, 25, 27 | (commands, models, approvals, restart: other areas) | n/a here (owned by e2e/commands areas). TA-15 also covers /focus and /config stickyHeader; keep. |
| TA-03 | shows effort once while the header is still fixed with sticky header off | MERGE into LAYOUT-MATRIX (stickyHeader=false, no messages row) |
| TA-08 | multiplexes parallel background sessions, switches via Agents view & /resume, handles double Ctrl+X and + New session picker | KEEP (largest unique coverage, 22.8 KB) |
| TA-16 | renders Big model art on empty session welcome screen and updates it on /model switch | KEEP |
| TA-17 | renders statusNotice from sessionless /help on both no-session and Agents screens | KEEP (commands area) |
| TA-18 | opens Agents view with Left Arrow and re-enters the highlighted session with Right Arrow | MERGE into AGENTS-SCENARIO |
| TA-19 | the Agents draft previews agy's model when no default is set | MERGE into AGENTS-SCENARIO |
| TA-20 | the Agents draft previews and creates the saved default | MERGE into AGENTS-SCENARIO |
| TA-21 | updates Agents View header to hovered session model/mode/effort while keeping default model in draft bar | DROP (subset of TA-08; hover also in AGENTS-SCENARIO) |
| TA-22 | opens ModelPicker with inline effort selection from + New session in Agents View and creates session with selected model and effort | KEEP |
| TA-23 | creates session directly from + New session when 0 sessions have ever been opened | KEEP |
| TA-26 | persists non-closed Agents sessions across restart and lazily restores on select with original model/effort/mode | KEEP |
| TA-28 | displays Orch: status in Footer only for planner sessions and clears it when switching to a regular model | KEEP |

Result: 28 - 1 DROP - 4 MERGE = 23.

##### B6. Totals

| File | Current | Proposed | Notes |
|---|---|---|---|
| chat-stream.test.tsx | 68 | 50 | +1 TRANSCRIPT-SCENARIO |
| chrome-and-layout.test.tsx | 94 | 39 | +LAYOUT-MATRIX, +ATTENTION-SCENARIO; 10 should move to other areas |
| session-switcher.test.tsx | 37 | 22 | +AGENTS-SCENARIO |
| terminal-and-exit.test.tsx | 34 | 14 | +PTY-SMOKE; 4 belong to input area |
| tui-acp.test.tsx | 28 | 23 | UI-relevant changes only |
| Total | 261 | 148 | it.each tables counted as one test; ~3 new pure gap tests (computeAnchoredScrollTop, NO_COLOR real-App contract, formatCachedTokens row) bring it to ~151 |

Tests flagged under AGENTS.md (colors/ANSI/frames/constants/source reading): DROP 9 (CS-14, CL-43, CL-75, CL-80, CL-90, SS-01, TE-29, plus constant halves of TE-03, CL-61), REWRITE 13 (CS-15, CS-17, CS-20, CS-23, CS-57, CS-58, CL-39, CL-53, CL-61, CL-64, CL-68, CL-77, SS-37).

---


## Appendix B. Test IDs used in the UI input tables


OT (other files):
| ID | Test |
|---|---|
| OT-01 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard › does not clear the prompt draft while an overlay is open and arms exit instead` |
| OT-02 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard › clears the prompt draft first when no overlay is open` |
| OT-03 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard › ignores Ctrl+Shift+C so clipboard copy does not clear the prompt or arm exit` |
| OT-04 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard > with a real PromptInput › copies the selection on legacy Ctrl+C without clearing, then clears once nothing is selected` |
| OT-05 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard > with a real PromptInput › kitty Ctrl+Shift+C with no selection leaves the prompt and shows no notice` |
| OT-06 | `tests/ui/terminal-and-exit.test.tsx › useCtrlCExit draft guard > with a real PromptInput › kitty-encoded Ctrl+C behaves like \x03` |
| OT-07 | `tests/ui/chrome-and-layout.test.tsx ›  › PromptInput consumes pendingDraft once without overwriting non-empty input` |
| OT-08 | `tests/ui/chrome-and-layout.test.tsx › <ContextPanel /> › renders model name, occupancy grid, used/size %, free space tokens & %, and Auto-compact line without invented categories` |
| OT-09 | `tests/ui/chrome-and-layout.test.tsx › Footer in the real App at 30 columns › stays one row with the notice and Ctx after a Ctrl+C` |
| OT-10 | `tests/ui/session-switcher.test.tsx › SessionSwitcher > useAgentsDraft sessionless slash routing › clears draft for handled sessionless commands (/usage, /config) and shows hint for session-scoped commands (/compact, /fork)` |
| OT-11 | `tests/e2e/cli-process.test.ts › CLI real subprocess & terminal contract › wires TTY alternate-screen, double Ctrl+C exit 130, quota disposal before client.stop(), and stats.jsonl durability` |
| OT-12 | `tests/e2e/cli-process.test.ts › CLI real subprocess & terminal contract > POSIX PTY terminal contract › applies --process-per-session, autoCompactOverride, defaultEffort, migration warning, and exits 143 restoring terminal on SIGTERM` |

PI, PQ, SR, PM, TA:
| ID | Test |
|---|---|
| PI-01 | `tests/ui/prompt-input.test.tsx › PromptInput › routes local picker slash commands through onSubmit` |
| PI-02 | `tests/ui/prompt-input.test.tsx › PromptInput › submits a slash command immediately when pasted with Enter` |
| PI-03 | `tests/ui/prompt-input.test.tsx › PromptInput › submits agent slash commands like /goal fix bug verbatim` |
| PI-04 | `tests/ui/prompt-input.test.tsx › PromptInput › runs a highlighted no-arg command immediately on Enter without sending partial text` |
| PI-05 | `tests/ui/prompt-input.test.tsx › PromptInput › submits a highlighted picker command immediately on Enter and clears input` |
| PI-06 | `tests/ui/prompt-input.test.tsx › PromptInput › inserts '/<command> ' on Enter for commands with arguments and keeps cursor in input` |
| PI-07 | `tests/ui/prompt-input.test.tsx › PromptInput › never submits typed text while the slash menu is open even when a turn is running` |
| PI-08 | `tests/ui/prompt-input.test.tsx › PromptInput › completes highlighted suggestions with Tab without submitting` |
| PI-09 | `tests/ui/prompt-input.test.tsx › PromptInput › Enter selects the arrow-highlighted lower suggestion even when input exactly matches a picker command` |
| PI-10 | `tests/ui/prompt-input.test.tsx › PromptInput › Tab completes the arrow-highlighted lower suggestion instead of index 0` |
| PI-11 | `tests/ui/prompt-input.test.tsx › PromptInput › routes /mode through onSubmit while hiding it from the /mo dropdown` |
| PI-12 | `tests/ui/prompt-input.test.tsx › PromptInput › Enter after Esc submits the exact local slash command` |
| PI-13 | `tests/ui/prompt-input.test.tsx › PromptInput › submits a fully typed argument-less agent command on the first Enter` |
| PI-14 | `tests/ui/prompt-input.test.tsx › PromptInput › inserts line breaks with \+Enter and Alt+Enter, then submits the multi-line text` |
| PI-15 | `tests/ui/prompt-input.test.tsx › PromptInput › inserts bracketed pastes verbatim with normalized line breaks` |
| PI-16 | `tests/ui/prompt-input.test.tsx › PromptInput › invokes onCancel on Esc only when isTurnRunning is true` |
| PI-17 | `tests/ui/prompt-input.test.tsx › PromptInput › renders default /commands placeholder and supports custom placeholder` |
| PI-18 | `tests/ui/prompt-input.test.tsx › PromptInput › calls onOpenHelp when ? is pressed on empty input without inserting '?', and inserts '?' on non-empty input` |
| PI-19 | `tests/ui/prompt-input.test.tsx › PromptDropdown › renders group headings only for groups with visible items` |
| PI-20 | `tests/ui/prompt-input.test.tsx › PromptDropdown › shrinks visible items when maxHeightRows is tight so short terminals never overflow` |
| PI-21 | `tests/ui/prompt-input.test.tsx › PromptDropdown › dismisses the slash dropdown on Esc in PromptInput without clearing '/hel' text` |
| PI-22 | `tests/ui/prompt-input.test.tsx › PromptInput border label › draws the label in the top border with the same width as the bottom border` |
| PI-23 | `tests/ui/prompt-input.test.tsx › PromptInput border label › drops the label when the terminal is too narrow` |
| PI-24 | `tests/ui/prompt-input.test.tsx › PromptInput @ mentions › opens dropdown on @, navigates with arrows, and completes a file with Tab/Enter without submitting` |
| PI-25 | `tests/ui/prompt-input.test.tsx › PromptInput @ mentions › selecting a folder inserts @dir/ without trailing space and keeps dropdown open filtered to dir/*` |
| PI-26 | `tests/ui/prompt-input.test.tsx › PromptInput @ mentions › dismisses @ dropdown on Esc without altering text and submits plain @path text unchanged` |
| PI-27 | `tests/ui/prompt-input.test.tsx › PromptInput @ mentions › never opens dropdown for email addresses like user@domain.com` |
| PI-28 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › discards an async pasted-image result when Ctrl+C clears the draft` |
| PI-29 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › pastes a clipboard image as an [Image #N] chip and sends it with the stripped text` |
| PI-30 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › sends an image on its own and restarts the numbering for the next prompt` |
| PI-31 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › Backspace on the chip removes the whole chip and its image` |
| PI-32 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › moves the cursor over a chip as one unit so text can't be typed inside it` |
| PI-33 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › treats typed [Image #N] text as plain text, never as the attached chip` |
| PI-34 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › does not attach anything when agy lacks image support` |
| PI-35 | `tests/ui/prompt-input.test.tsx › PromptInput image attachments (Ctrl+V) › reports clipboard errors without touching the input` |
| PI-36 | `tests/ui/prompt-input.test.tsx › PromptInput unified Ctrl+V paste (readClipboardContent) › attaches an image when readClipboardContent resolves { kind: 'image' }` |
| PI-37 | `tests/ui/prompt-input.test.tsx › PromptInput unified Ctrl+V paste (readClipboardContent) › inserts text (including image-path detection) when readClipboardContent resolves { kind: 'text' }` |
| PI-38 | `tests/ui/prompt-input.test.tsx › PromptInput unified Ctrl+V paste (readClipboardContent) › calls onAttachError only when neither image nor text can be read or when image is unsupported` |
| PI-39 | `tests/ui/prompt-input.test.tsx › PromptInput pasted image paths › attaches a bracketed-pasted image path (quoted, as dragged) as a chip` |
| PI-40 | `tests/ui/prompt-input.test.tsx › PromptInput pasted image paths › pastes the path as text and explains why when agy lacks image support` |
| PI-41 | `tests/ui/prompt-input.test.tsx › PromptInput clipboard races and empty paste › drops a late clipboard read after the input was cleared` |
| PI-42 | `tests/ui/prompt-input.test.tsx › PromptInput clipboard races and empty paste › drops a late clipboard read after the prompt was submitted` |
| PI-43 | `tests/ui/prompt-input.test.tsx › PromptInput clipboard races and empty paste › drops a late clipboard read after Enter ran a no-arg slash command` |
| PI-44 | `tests/ui/prompt-input.test.tsx › PromptInput clipboard races and empty paste › attaches the clipboard image on an empty bracketed paste` |
| PI-45 | `tests/ui/prompt-input.test.tsx › PromptInput Forward Delete (#9) › deletes the character at the cursor and is a no-op at the end` |
| PI-46 | `tests/ui/prompt-input.test.tsx › PromptInput Forward Delete (#9) › removes a chip and its image only when the cursor sits on it` |
| PI-47 | `tests/ui/prompt-input.test.tsx › PromptInput restore() › restores text and image chips only into an empty input` |
| PI-48 | `tests/ui/prompt-input.test.tsx › PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter) › Ctrl+X calls onCancel when isTurnRunning is true even with slash dropdown open, and is a no-op when idle` |
| PI-49 | `tests/ui/prompt-input.test.tsx › PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter) › Ctrl+Enter invokes onForceSend with draft/attachments and resets input, or sends empty string while running` |
| PI-50 | `tests/ui/prompt-input.test.tsx › PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter) › ignores Kitty Ctrl+Enter key-release (:3u) and supports press/repeat, lock modifiers, and keypad Enter` |
| PI-51 | `tests/ui/prompt-input.test.tsx › PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter) › Ctrl+G invokes onForceSend with draft or empty input while running (legacy BEL and Kitty CSI-u)` |
| PI-52 | `tests/ui/prompt-input.test.tsx › PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter) › supports Shift+Enter newline insertion via Kitty CSI-u and xterm modifyOtherKeys` |
| PI-53 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › Up/Down moves one visual row at a time across a soft-wrapped paragraph` |
| PI-54 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › preserves sticky visual column across a shorter hard-wrapped middle line` |
| PI-55 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › accounts for [Image #N] chip visual width and clamps innerWidth >= 1` |
| PI-56 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › navigates across a soft-wrapped [Image #1] line inside PromptInput` |
| PI-57 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › recalls queued message on Up when empty and navigates dropdown with Up/Down when open` |
| PI-58 | `tests/ui/prompt-input.test.tsx › PromptInput soft-wrapped vertical navigation › ignores SGR mouse drag and release sequences without inserting characters` |
| PI-59 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Ctrl+A and Ctrl+E move cursor to start and end of the current line` |
| PI-60 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Ctrl+U kills from cursor to start of current line and drops killed image chips` |
| PI-61 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Ctrl+K kills from cursor to end of current line without deleting newline or next line` |
| PI-62 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Ctrl+W and Alt+Backspace delete the previous word (and image chip as one unit)` |
| PI-63 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Ctrl+Left / Ctrl+Right and Alt+B / Alt+F jump by word without triggering Agents view on empty input` |
| PI-64 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Shift+Left / Shift+Right selects text, copies with Ctrl+Shift+C, replaces on typing or Backspace, and collapses on plain arrows` |
| PI-65 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › Shift+Up / Shift+Down selects across lines and Ctrl+Shift+C copies selection without altering draft` |
| PI-66 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › replaces or deletes selected image chips cleanly and clears selection on Esc when idle` |
| PI-67 | `tests/ui/prompt-input.test.tsx › PromptInput readline shortcuts and Shift+Arrow selection › tracks selection ranges while editing prompt state` |
| PI-68 | `tests/ui/prompt-input.test.tsx › PromptInput mouse selection › visualPointToHit and computeMouseSelection map visual coordinates and chips` |
| PI-69 | `tests/ui/prompt-input.test.tsx › PromptInput mouse selection › supports drag-to-select, auto-copy, backward drag, plain click, and multiline drag` |
| PI-70 | `tests/ui/prompt-input.test.tsx › PromptInput mouse selection › handles borderLabel (borderTop=false), atomic [Image #N] chips, Esc cancel, disabled, and mouseEnabled=false` |
| PI-71 | `tests/ui/prompt-input.test.tsx › PromptInput ArrowUp/ArrowDown boundary jump › moves to end on ArrowDown at last line and start on ArrowUp at first line (single-line, multi-line, soft-wrapped)` |
| PI-72 | `tests/ui/prompt-input.test.tsx › PromptInput ArrowUp/ArrowDown boundary jump › extends selection to end on Shift+ArrowDown at last line and to start on Shift+ArrowUp at first line` |
| PI-73 | `tests/ui/prompt-input.test.tsx › PromptInput ArrowUp/ArrowDown boundary jump › still recalls queued item on ArrowUp when prompt is empty` |
| PI-74 | `tests/ui/prompt-input.test.tsx › PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search › cycles through history on ArrowUp/ArrowDown and restores draft with image chips` |
| PI-75 | `tests/ui/prompt-input.test.tsx › PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search › navigates multiline lines before recalling history and never triggers history on Shift+Arrow` |
| PI-76 | `tests/ui/prompt-input.test.tsx › PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search › falls back to history when queue is empty (onRecallQueued returns false)` |
| PI-77 | `tests/ui/prompt-input.test.tsx › PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search › supports inline Ctrl+R reverse search, cycling matches, accepting with Enter, and restoring draft on Esc` |
| PQ-01 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › queues prompts typed during a turn and sends them verbatim, one per turn, in order` |
| PQ-02 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › pauses after an interrupted turn; Enter on an empty prompt sends the next one` |
| PQ-03 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › ↑ on an empty prompt moves the newest queued prompt back into the input` |
| PQ-04 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › drains a background session's queue when its own turn ends, without blocking other sessions` |
| PQ-05 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › puts a queued prompt back and pauses when sending it fails` |
| PQ-06 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › queuedPromptRows counts the title, up to three prompts and an overflow row` |
| PQ-07 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Esc while a turn is running interrupts the model, preserves draft, shows "Interrupting…", and pauses queued prompts` |
| PQ-08 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Ctrl+X while a turn is running interrupts the model immediately even when a slash dropdown is open` |
| PQ-09 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Ctrl+Enter with a draft while a turn is running cancels the active turn and sends the draft immediately` |
| PQ-10 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Ctrl+G with a draft while a turn is running cancels the active turn and sends the draft immediately` |
| PQ-11 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Ctrl+Enter with empty input while a turn is running and a prompt is queued cancels the active turn and dispatches the queued head immediately` |
| PQ-12 | `tests/ui/prompt-queue.test.tsx › prompt queue (real App over JSON-RPC) › Ctrl+Enter does not overlap turns before cancellation settles, and manual Esc/Ctrl+X cancels any pending force-send` |
| SR-01 | `tests/ui/slash-routing.test.ts › LOCAL_SLASH_HANDLERS › has a handler for every local command without a pickerKind` |
| SR-02 | `tests/ui/slash-routing.test.ts › LOCAL_SLASH_HANDLERS › opens the matching picker for every pickerKind command` |
| SR-03 | `tests/ui/slash-routing.test.ts › LOCAL_SLASH_HANDLERS › does not list /compact as a local handler` |
| SR-04 | `tests/ui/slash-routing.test.ts › dispatchSlash › returns unknown for an unadvertised command and forward for an advertised one` |
| SR-05 | `tests/ui/slash-routing.test.ts › dispatchSlash › does not treat inherited object keys as local commands` |
| SR-06 | `tests/ui/slash-routing.test.ts › dispatchSlash › opens the settings tabs and context panel through openOverlay` |
| SR-07 | `tests/ui/slash-routing.test.ts › dispatchSlash › opens the resume sessions overlay with an optional filter` |
| SR-08 | `tests/ui/slash-routing.test.ts › dispatchSlash › forwards an advertised command that shares a name with a picker command when it has arguments` |
| SR-09 | `tests/ui/slash-routing.test.ts › dispatchSlash › switches to plan mode on /plan with no args when plan mode is available` |
| SR-10 | `tests/ui/slash-routing.test.ts › dispatchSlash › sets banner error on /plan when plan mode is unavailable` |
| SR-11 | `tests/ui/slash-routing.test.ts › dispatchSlash › forwards /plan <task> when advertised and returns unknown when not advertised` |
| SR-12 | `tests/ui/slash-routing.test.ts › dispatchSlash › handles /init when idle (missing vs existing AGENTS.md) and blocks during a running turn` |
| SR-13 | `tests/ui/slash-routing.test.ts › dispatchSlash › opens mode picker for /permissions-mode, /permissions, and hidden alias /mode` |
| SR-14 | `tests/ui/slash-routing.test.ts › dispatchSlash › supports /config get and /config set for orchestrator keys and subagents.maxParallel alias` |
| SR-15 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › formats before -> after auto-compact percentages, after-only percentage, and fallback` |
| SR-16 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › respects custom autoCompactOverride in formatCompactFeedback` |
| SR-17 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › reports next-turn update instead of an increased or unchanged percentage when agy reports summarization usage` |
| SR-18 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › groups formatHelpText into Supergravity, agy, and Skills` |
| SR-19 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › formatHelpText lists /permissions-mode and omits a separate /mode bullet` |
| SR-20 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › formatHelpText includes a Shortcuts section with all core keybindings` |
| SR-21 | `tests/ui/slash-routing.test.ts › formatCompactFeedback and /compact help hint › dispatchSlash handles /commands identically to /help` |
| SR-22 | `tests/ui/slash-routing.test.ts › classifyAgentCommand & buildSlashSuggestions › classifies built-in agy commands vs skills including unknown future commands` |
| SR-23 | `tests/ui/slash-routing.test.ts › classifyAgentCommand & buildSlashSuggestions › groups supergravity -> agy -> skills, keeps unknown commands, and fuzzy-matches` |
| SR-24 | `tests/ui/slash-routing.test.ts › classifyAgentCommand & buildSlashSuggestions › hoists exact name match to index 0` |
| SR-25 | `tests/ui/slash-routing.test.ts › classifyAgentCommand & buildSlashSuggestions › hides /mode from autocomplete and suppresses advertised mode while keeping /permissions-mode` |
| SR-26 | `tests/ui/slash-routing.test.ts › dispatchSlash without an active session › handles /usage, /quota, /quota off, /config, /resume, and /help with session === null` |
| SR-27 | `tests/ui/slash-routing.test.ts › dispatchSlash without an active session › returns needs_session for session-scoped commands and unknown for unrecognized ones` |
| SR-28 | `tests/ui/slash-routing.test.ts › /new vs /clear session lifecycle › /new creates a new session and activates it while keeping the previous session open` |
| SR-29 | `tests/ui/slash-routing.test.ts › /new vs /clear session lifecycle › /clear resets current session in place, carries over config & localMeta, and closes/removes old session` |
| SR-30 | `tests/ui/slash-routing.test.ts › /new vs /clear session lifecycle › /clear leaves old session intact and active without closing it when createSession rejects` |
| SR-31 | `tests/ui/slash-routing.test.ts › /new vs /clear session lifecycle › /clear when sessionless creates and activates a fresh session using newSessionDefaults` |
| SR-32 | `tests/ui/slash-routing.test.ts › /restart slash command › is sessionless, appears in slash suggestions, and restarts immediately when no turn is running` |
| SR-33 | `tests/ui/slash-routing.test.ts › /restart slash command › opens restart_confirm overlay with running turn count when any session has a running turn` |
| PM-01 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal › shows the full long command, including its dangerous tail` |
| PM-02 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal › wraps wide Unicode permission details to terminal cells without dropping whitespace` |
| PM-03 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal › diffLines computes minimal diffs with removals before additions and reconstructs both sides` |
| PM-04 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal › renders toolCall.content diffs and scrolls with PgDn/PgUp` |
| PM-05 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal › uses the precomputed detail lines supplied by the app` |
| PM-06 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal narrow width › renders exactly the rows the layout budget counts at 50 columns` |
| PM-07 | `tests/ui/pickers-and-modals.test.tsx › PermissionModal narrow width › counts wrapped title rows at narrow columns without truncating` |
| PM-08 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › submits plain chosen option text on single-select with no wrapper text` |
| PM-09 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › supports multi-select with Space + Enter and joins multiple questions with newlines` |
| PM-10 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › accepts typed input for Other free-text fallback and submits verbatim` |
| PM-11 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › ignores SGR mouse sequences and control characters in Other input` |
| PM-12 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › windows options to terminal height and scrolls the focused choice into view` |
| PM-13 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › dismisses the empty-question prompt on Esc` |
| PM-14 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker › calls onDismiss when Esc is pressed` |
| PM-15 | `tests/ui/pickers-and-modals.test.tsx › shared picker primitives › bounds copy previews to 256 characters without truncating copied text` |
| PM-16 | `tests/ui/pickers-and-modals.test.tsx › shared picker primitives › renders and handles the shared confirmation prompt` |
| PM-17 | `tests/ui/pickers-and-modals.test.tsx › shared picker primitives › renders a compact picker frame with combined scroll indicators` |
| PM-18 | `tests/ui/pickers-and-modals.test.tsx › shared picker primitives › does not handle navigation while a windowed list is inactive` |
| PM-19 | `tests/ui/pickers-and-modals.test.tsx › AskQuestionPicker clearOther (#10) › clears typed Other text via the handle and reports whether it did` |
| PM-20 | `tests/ui/pickers-and-modals.test.tsx › new-session settings › waits for model selection, then applies thought_level and mode concurrently` |
| PM-21 | `tests/ui/pickers-and-modals.test.tsx › new-session settings › resetCurrentSessionInPlace reconciles replacement role with the cleared session` |
| PM-22 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › immediately selects a different model on empty session (hasHistory: false) without confirmation` |
| PM-23 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › shows mid-session confirmation when switching to a different model with history, supports n/Esc back and Enter/y confirm` |
| PM-24 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › immediately calls onSelect without confirmation when changing only effort on the current model even with history` |
| PM-25 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › opens Orchestrator preset sub-view via Enter or →, updates read-only Planner/Executor breakdown with ↑/↓, and returns via ← or Esc` |
| PM-26 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › confirms mid-session switch in Orchestrator preset sub-view, returning to sub-view on Esc/n and selecting on Enter/y` |
| PM-27 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › opens Custom Orchestrator from Orchestrator sub-view, cycles Planner/Executor models & inline Effort slider via Tab/←→/[], and applies via Enter or d (saveAsDefault)` |
| PM-28 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › scopes Orchestrator active indicator and initial focus to role === 'planner' sessions only` |
| PM-29 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › confirms mid-session Planner model switch in Custom Orchestrator when hasHistory is true` |
| PM-30 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › renders gold [OR] badge, custom-only copy when no presets exist, and matches CustomOrchestratorView defaults in customSummary` |
| PM-31 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › fits CustomOrchestratorView within maxHeightRows on narrow terminals with xhigh warning` |
| PM-32 | `tests/ui/pickers-and-modals.test.tsx › ModelPicker › preserves scroll window across arrow presses and respects tight maxHeightRows in OrchestratorPresetView` |
| PM-33 | `tests/ui/pickers-and-modals.test.tsx › EffortPicker › calls onSelect(level, { saveAsDefault: false }) on Enter` |
| PM-34 | `tests/ui/pickers-and-modals.test.tsx › EffortPicker › calls onSelect(level, { saveAsDefault: true }) on s and S` |
| PM-35 | `tests/ui/pickers-and-modals.test.tsx › EffortPicker › shows fixed-effort notice when availableThoughtLevels is empty (Orchestrator) and closes on Enter or Esc` |
| PM-36 | `tests/ui/pickers-and-modals.test.tsx › EffortPicker › shows measured effort multiplier when >= 5 turns exist for both target and default, and hides on default or < 5 turns` |
| PM-37 | `tests/ui/pickers-and-modals.test.tsx › ConfigPicker › navigates modes with Down + Enter and calls onSelectConfig('mode', value)` |
| PM-38 | `tests/ui/pickers-and-modals.test.tsx › ConfigPicker › renders ConfigPicker for kind='color' with 12 curated accents, legacy alias mapping, and colorMode resolution (#38)` |
| PM-39 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders tab bar and switches across all 4 tabs with ←/→ and closes on Esc` |
| PM-40 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › loads stats only after switching to the Stats tab` |
| PM-41 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › does not emit hardcoded red ContextPanel colors under NO_COLOR` |
| PM-42 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › lists all 4 settings on Config tab, supports search filtering, and Esc clears search before closing` |
| PM-43 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › cycles Default model from the session catalog and shows the mode description` |
| PM-44 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › toggles Quota polling, cycles Default effort, and toggles Session header on Config tab` |
| PM-45 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › lists Header size (full / small) on Config tab and toggles it via onUpdateConfig` |
| PM-46 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › edits Auto-compact threshold inline, validates input, rejects invalid values, and clears on empty or 'default'` |
| PM-47 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders Usage tab with Gemini & Claude/GPT % used, session tokens, auto-compact %, and refreshes on r` |
| PM-48 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders compact and ultra-compact Usage bucket summaries without the quota ring` |
| PM-49 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders Stats tab with heatmap, favorite model, totals, streaks, breakdown, per-model tokens/day, and cycles ranges on t` |
| PM-50 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › fits cleanly within tight maxHeightRows (16, 10, 6, 4, 2, 1) across all 4 tabs` |
| PM-51 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders global status rows and 'no session' for session rows when session is null, and switches tabs cleanly` |
| PM-52 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › renders orchestrator controls on Config tab, toggles them, and warns when builder effort is xhigh` |
| PM-53 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › advances through searchQuery and searchFocused and closes modal on same-tick double Esc` |
| PM-54 | `tests/ui/pickers-and-modals.test.tsx › <SettingsModal /> › exits editingAutoCompact and closes modal on same-tick double Esc` |
| PM-55 | `tests/ui/pickers-and-modals.test.tsx › <ResumePicker /> › excludes sessions tagged as builder in localMeta from the resume list` |
| PM-56 | `tests/ui/pickers-and-modals.test.tsx › lazy overlay loading › opens ModelPicker on the first /model command and closes cleanly on Esc` |
| PM-57 | `tests/ui/pickers-and-modals.test.tsx › lazy overlay loading › closes immediately on Esc while a lazy overlay chunk is still suspended` |
| TA-01 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › enforces zero prompt overhead, slash gating, /compact feedback, /plan, /permissions, and /init` |
| TA-02 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › /new applies the saved default model` |
| TA-03 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › shows effort once while the header is still fixed with sticky header off` |
| TA-04 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › a default model agy no longer offers warns once` |
| TA-05 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › an unadvertised default mode sends nothing` |
| TA-06 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › runs every local command without sending a prompt: /new, /rename, /color, /help, /usage, /context` |
| TA-07 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › never reports a compaction that was cancelled or failed, and gates /plan <task> on advertisement` |
| TA-08 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › multiplexes parallel background sessions, switches via Agents view & /resume, handles double Ctrl+X and + New session picker` |
| TA-09 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E > resume restores saved settings › shows every warning when saved session settings fail to restore` |
| TA-10 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E > resume restores saved settings › resume restores the saved model, effort and mode` |
| TA-11 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E > resume restores saved settings › resume skips a model agy no longer offers` |
| TA-12 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › handles inline approvals and ask_question over real JSON-RPC without orphaning permissions on model failure` |
| TA-13 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › drives /model Orchestrator confirm, /effort persistence, Shift+Tab overlap guard, and draft restore on send failure` |
| TA-14 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › adds a folder dropped with escaped shell characters` |
| TA-15 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › supports /reload, /fork, /add-dir, /logout, /remote-control, /focus, /copy, /config stickyHeader, and reactive /usage` |
| TA-16 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › renders Big model art on empty session welcome screen and updates it on /model switch` |
| TA-17 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › renders statusNotice from sessionless /help on both no-session and Agents screens` |
| TA-18 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › opens Agents view with Left Arrow and re-enters the highlighted session with Right Arrow` |
| TA-19 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › the Agents draft previews agy's model when no default is set` |
| TA-20 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › the Agents draft previews and creates the saved default` |
| TA-21 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › updates Agents View header to hovered session model/mode/effort while keeping default model in draft bar` |
| TA-22 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › opens ModelPicker with inline effort selection from + New session in Agents View and creates session with selected model and effort` |
| TA-23 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › creates session directly from + New session when 0 sessions have ever been opened` |
| TA-24 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › resets the current session in place on /clear while preserving title, color, and disk history without duplicating in Agents view` |
| TA-25 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › shows next-turn context update on /compact when agy emits pre-compaction summarization usage` |
| TA-26 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › persists non-closed Agents sessions across restart and lazily restores on select with original model/effort/mode` |
| TA-27 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › /restart respawns agy acp, confirms y/N when a turn is running, and works without an active session` |
| TA-28 | `tests/e2e/tui-acp.test.tsx › TUI <-> AcpClient <-> JSON-RPC E2E › displays Orch: status in Footer only for planner sessions and clears it when switching to a regular model` |

## Appendix C. Per-test coverage script

Used to find coverage-redundant tests. Save it outside the repo, point a copy of `vitest.config.ts` at it in `setupFiles` (after `tests/helpers/setup.ts`), and run with `PERTEST_OUT=<dir>`. It writes, per test file, which byte ranges of `src/` each test executed. Then compare sets: a test whose set is a subset of another test's set is a MERGE or DROP candidate, to be confirmed by reading it.

```ts
import { Session } from "node:inspector/promises";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, afterEach, afterAll, expect } from "vitest";

const session = new Session();
session.connect();
const outDir = process.env.PERTEST_OUT!;
const records: any[] = [];
let started = false;

beforeAll(async () => {
  if (started) return;
  started = true;
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
});
beforeEach(async () => {
  await session.post("Profiler.takePreciseCoverage"); // reset counters
});
afterEach(async () => {
  const st = expect.getState();
  const { result } = await session.post("Profiler.takePreciseCoverage") as any;
  const files: Record<string, number[][]> = {};
  for (const s of result) {
    const url: string = s.url;
    const i = url.indexOf("/supergravity-cli/src/");
    if (i < 0) continue;
    const rel = url.slice(i + "/supergravity-cli/".length).replace(/\?.*$/, "");
    const ranges: number[][] = [];
    for (const fn of s.functions) for (const r of fn.ranges) ranges.push([r.startOffset, r.endOffset, r.count > 0 ? 1 : 0]);
    (files[rel] ??= []).push(...ranges);
  }
  records.push({ file: path.relative(process.cwd(), st.testPath ?? ""), test: st.currentTestName, files });
});
afterAll(() => {
  if (!records.length) return;
  fs.writeFileSync(path.join(outDir, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`), JSON.stringify(records));
  records.length = 0;
});
```
