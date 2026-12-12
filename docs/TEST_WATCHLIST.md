# Test watch list

Behaviors that automated tests can't prove, or can prove only on some systems. Every entry here was tried during the test redesign research (on Linux, Node 22, 4 CPUs, no `agy` binary, no display server), not guessed. When you change code in one of these areas, check it by hand as the last column says.

See `docs/TEST_FEATURE_MAP.md` for every behavior and its owner test. The redesign plan is shipped and deleted; leftovers are in `docs/PDCA/1-Pre-Plan/PENDING.md`.

## 1. Can't be tested automatically: check by hand

| Behavior | Why no test can prove it | What was tried | What the suite does instead | How to check by hand |
|---|---|---|---|---|
| The real `agy` contract: `agy acp --help` version and login text, the ACP messages, `agy usage --json` shape, `agy remote-control` | No `agy` binary in CI, and a real call needs a Google sign-in | Looked for `agy` on PATH; a logging decoy on PATH showed the suite never calls a real agy | Recorded fixtures in `tests/fixtures/` and the fake agy | After each agy release, run `sgy` once against it and re-record the fixtures. Proposed: an opt-in `AGY_CONTRACT=1` test that runs the real binary through the same parsers |
| Windows process handling for real: `.cmd`/`.bat` through `ComSpec`, `taskkill /T /F` killing the whole tree, `.exe` preferred over `.cmd` | Needs `cmd.exe` and Windows process trees | All branch logic ran on Linux with an injected `platform` and fake PATH files | Branch-logic tests with injected platform; the Windows CI job runs the rest of the suite | On Windows: start `sgy` with a `.cmd` shim for agy, quit with Ctrl+C twice, confirm no `agy`/`node` process is left |
| Windows rename retry clears real locks | The retry makes 4 immediate attempts with no delay; whether an antivirus or indexer lock clears in that time can't be forced, even on Windows | The retry logic itself ran on Linux with a `renameSync` spy (EPERM, EBUSY, give up after 4) | Unit test of the retry (proposed) | If Windows users report `EBUSY` on save, add a short backoff |
| File permissions on Windows | Node maps `0600` to the read-only bit only; `stat().mode` reads `0666` | Not applicable on Linux | Mode checks run on Linux and macOS only | Nothing to check; there is no ACL handling to test |
| Text and images really reaching or coming from the OS clipboard | No `xclip`, `wl-copy`, `pbcopy` or display in CI | Fake `xclip`, `wl-copy`, `osascript`, `powershell.exe` and `pwsh` binaries on PATH proved the exact arguments and stdin the app sends (5/5 runs) | Per-platform matrix with an injected runner, plus the fake-binary smoke test (skipped on Windows) | Copy with `/copy` and paste an image with Ctrl+V on Wayland, X11, macOS and Windows |
| OSC 52 copy reaching the system clipboard | Depends on the terminal and, under tmux, on `allow-passthrough` and `set-clipboard` | In tmux 3.4 with default settings the tmux-wrapped OSC 52 that Supergravity sends was dropped, while raw OSC 52 was captured (see "Findings" below) | The emitted bytes are asserted | Copy over SSH and inside tmux with default settings |
| Background alerts actually showing (bell, OSC 9 desktop notification) | Up to the terminal and the OS; tmux turns BEL into a window flag and swallows OSC 9 | The exact bytes, the 5 s throttle and the opt-outs were asserted in a real App test (6/6, and the test fails when its condition is flipped) | Attention scenario test (proposed) | Trigger a permission in a background session in iTerm2, kitty, WezTerm and Windows Terminal |
| How colors look, truecolor vs 256 vs 16 colors | Appearance can't be observed; only the chosen mode can | In tmux: `COLORTERM=truecolor` gave 24-bit codes, plain `xterm-256color` gave 256-color codes, `NO_COLOR` and `TERM=dumb` gave none | Color-mode selection table; a NO_COLOR row in the layout matrix | Look at the app in a light and a dark theme after theme changes |
| Wide characters and emoji widths in terminals other than the reference | Terminals disagree on emoji presentation, ZWJ sequences and flags | Our width library matched tmux 3.4 on all 16 samples tried (CJK, emoji, ZWJ family, flags, combining marks) | Width-based layout tests | Check prompts with emoji in macOS Terminal and Windows conhost |
| Synchronized output (DEC 2026) preventing tearing | The visible effect can't be captured; tmux only exposes the final screen | The suite already asserts every repaint is wrapped in begin/end-synchronized-update | Sequence-discipline tests | Resize the window quickly in a terminal that supports mode 2026 |
| Real terminals sending SGR mouse events; Shift+drag native selection | Terminal-side; Shift+drag never reaches the app | Raw SGR bytes injected into a PTY scrolled 3 lines per wheel notch | SGR decoding and mouse handling tests; PTY smoke (proposed) | Wheel, click and drag in each supported terminal |
| Shift+Enter in legacy terminals | Without kitty or xterm modifyOtherKeys, Shift+Enter sends the same bytes as Enter | Sent `\r`: it submits, exactly like Enter | All distinguishable forms (`CSI 13;2u`, `CSI 27;2;13~`, raw LF) and the fallbacks (`\` + Enter, Alt+Enter) are testable | None; this is a terminal limit. Same for Ctrl+Enter vs Enter (Ctrl+G is the fallback) |
| Which bytes a given terminal sends for Ctrl+Backspace, Ctrl+Shift+C, Ctrl+V | Terminal and user-config dependent; Windows Terminal may paste on Ctrl+V itself | Each encoding was fed to the prompt (see "Findings" for `^H`) | Key-decoding table rows | Try the keys in each supported terminal after changing key handling |
| Whether a terminal supports the kitty keyboard protocol | Terminal-side | The negotiation itself (`CSI ? u` → `CSI >1u`, pop on exit) was proven in-process 10/10 | Kitty negotiation test (proposed) | Ctrl+Shift+C copy in kitty, WezTerm, foot, Ghostty |
| Supergravity never reads `~/.gemini`, agy tokens or the keyring | A test can only prove a negative for the code paths it runs | `strace` on a 15 s run with a fake HOME holding a sentinel credentials file: 0 accesses in 5/5 runs; a control that does read it is caught | Proposed: a static check that greps `src/` for those paths (all platforms) plus the `strace` run as a Linux-only test | Review any new filesystem access under `$HOME` in code review |
| `NODE_ENV` in children on Windows, with the production React preload | Windows CI can't start the full app (PTY tests are POSIX-only, and a non-TTY run exits 2 before the preload) | A Windows-only in-process row checks that `Node_Env` counts as set; the POSIX owner test checks agy, its probes and git | The `Node_Env` row, and the POSIX PTY owner test | On Windows, run `sgy` with `NODE_ENV` unset and check from a tool agy runs that `NODE_ENV` is not set |
| Whether the `delegate_task` description makes a Planner choose `delegate_task` over `invoke_subagent` | It is guidance to a model; the fake agy can't show what a real Planner chooses | The description wording, the display of native subagents and their unchanged permission flow are tested (P "X-020") | The schema test and that test | With real agy in Custom Orchestrator and `--debug`, send 10 delegation-heavy prompts and count `invoke_subagent` vs `delegate_task` calls, before and after the wording change. A measurement, not a pass threshold |
| `--cwd` on a Windows folder whose ACL denies listing it | CI runs a deny-ACE row, but a real ACL and user may differ from the runner (an administrator) | `icacls /deny *S-1-1-0:(RD)` in the Windows CI job | The CI row | On Windows, deny listing on a folder and run `sgy --cwd <folder>`: it must exit 2 with `can't open folder` |
| Which `AGENTS.md` real agy writes for `/init`, and whether it finds `AGENTS.md` at the session folder, the git root or both | A real agy is needed | The confirmation covers both candidates | tui-acp › /init rows | In a repo subfolder, run `sgy`, then `/init` with `AGENTS.md` only at the repo root; see which file agy writes |
| Whether agy's file tools resolve relative paths from the session cwd when it differs from the shell's folder (`sgy --cwd Y` from X) | The `agy` process itself keeps the shell's folder | session/new carries the folder; the fake agy records it | cli-process › session/new uses the launch folder | From X run `sgy --cwd Y`, with a different `probe.txt` in X and Y: ask agy to read `probe.txt`, list `.` and write `out.txt`. It must read Y's file and write `Y/out.txt` |
| The session pill label is black (or white) on its color, not gray | Colors and ANSI details are not tested (AGENTS.md); the bug was the terminal drawing bold palette black as bright black | Seen on GNOME Console: peach pill with a gray label (0.2.0) | Frame tests that show pills (Header, Agents, `/resume`) stay green | On GNOME Console and Konsole, in truecolor and with `COLORTERM= TERM=xterm` (16 colors): pills `peach`, `sand`, `lime` (black label) and `rose` (white label) in the Header, the Agents view and `/resume`. Truecolor: literal black, bold. 16 colors: the palette's unbrightened black, not bold |
| The Custom Orchestrator delegation count (0.2.1) | It is a model's choice through real agy | Bridge events and attachment state are tested with the fake agy (P "OrchestratorMcpServer & stdio MCP shim") | `npm run probe:mcp` checks the shim without agy | With `sgy --debug` in an empty folder: the steps in `docs/PDCA/1-Pre-Plan/MANUAL-TESTS.md` §1; record `tools/list`, `tools/call` outcomes and the count per prompt there |
| `--version`/`--help` from a removed folder on Windows | Not applicable: Windows cannot remove a process's current folder | — | POSIX spawn rows and an in-process TTY row (C "a current folder that no longer exists") | Nothing to check |
| Path keys on case-insensitive volumes and Windows path forms: macOS case variants, drive-letter case, UNC, junctions, `subst` | No macOS or Windows machine for the research | Containment is tested with Windows drive-letter case | persistence › historyReadKeys on win32 | `~/Code/Repo` vs `~/code/repo` and `C:` vs `c:` can give separate history and open-session keys (true before 0.2.0); check them by hand |
| Whether real agy advertises a `/view` command (0.3.0) | Needs the real `available_commands_update` | Routing is tested with the fake agy: an advertised command reaches agy, a local one does not | slash-routing rows | Start `sgy`, type `/` and check `/view` is listed once; with `--debug`, search the log's `available_commands_update` for `view` |
| The last line of a long failing run reaching the chat (0.3.0) | Real tool output shapes come from agy | 260-line fake failures in every chat detail level | CS › failure reasons under tool rows | Ask agy to run a command that prints 500 lines and exits 1: the row ends with the real last line; `/view` shows the head, the "middle not kept" marker and the tail |
| `@` finds a late file in a large repository, and typing stays responsive (0.3.0) | Needs a real repository past 10,000 files and a person typing | A 10,001-path listing, a capped temp repo and held probes | WU and PI partial-index rows | In a repo with more than 10,000 files, type `@` and the exact name of a file that sorts last: it is offered first. In a non-git folder that size, type an exact deep path: it appears after "Indexing files…" |
| Shared checkouts in the Agents view on real folders (0.3.0) | Real Git layouts, Windows paths and narrow terminals | Temp repos for main, subfolder, linked, detached, separate Git dir, bare and unborn; fake lookups for the UI | WU › readCheckout; SW › Agents rows that share a checkout | Open two sessions in the main checkout, one in a subfolder and one in a linked worktree: the first three show `⚠ shared` and the branch, the worktree does not. Repeat on Windows (drive-letter case, junctions) and at 40 columns |

## 2. Testable only on some systems

These tests are worth having, but they skip on some machines. Mark them with `describe.runIf` / `skipIf` so the skip shows in the report.

| Test | Needs | Skips on |
|---|---|---|
| PTY terminal contract (alt screen, mouse modes, restore on exit, exit codes 130 and 143) | `python3` (its `pty` module) on POSIX | Windows; machines without `python3` |
| PTY smoke with resize drag and raw mouse bytes (proposed) | `tmux` | Windows; machines without `tmux` |
| Crash restores the terminal and exits 1 (proposed; 4/4 runs) | `python3` PTY wrapper | Windows |
| `~/.gemini` never touched (proposed) | `strace` | macOS, Windows, Linux without `strace` |
| File mode 0600/0700 checks | POSIX file modes | Windows |
| Clipboard fake-binary smoke test | `#!/bin/sh` scripts on PATH | Windows |
| Git workspace-root and `.gitignore` tests | `git` on PATH, temp dir outside any repo | Machines without `git`; a `TMPDIR` inside a repo breaks 2 tests today |
| SIGTERM → SIGKILL after about 2 s on a hung agy (proposed fix; measured 2010–2020 ms) | POSIX signals, Linux `/proc` for a timing bound | Windows; assert "killed, not graceful exit" without a bound elsewhere |

## 3. Tests that depend on speed today

These pass on a quiet machine and fail under load. The redesign replaced each with a deterministic check.

| Test | Threshold | Failure rate seen | Replacement |
|---|---|---|---|
| `cli-process › sgy --version exits fast without loading Ink or ACP SDK` | < 120 ms (400 ms on CI or Windows) | 1/7 full runs; 6/6 with 4 busy CPUs | Import-trace hook that fails if `ink`, `react` or the ACP SDK loads (deterministic, verified) |
| `cli-process › handles --help and -v without touching agy, …` | default 5 s test timeout for 4 cold `tsx` spawns | 1/7 full runs | Spawn the built CLI or raise the timeout |
| `protocol › Review Focus #1: crash recovery reloads open sessions concurrently…` | < 45 ms and < 100 ms | 2/6 with 4 busy CPUs | Hold the fake `session/load` replies and assert ordering (12/12) |
| `workspace-and-util › filters 10,000 paths in a single fast pass…` | < 50 ms | 1/6 with 4 busy CPUs | Move to `npm run bench` |
| `chrome-and-layout › truncateCells truncates long strings in linear time…` | < 15 ms | 0/24, tight margin | Move to `npm run bench` |
| `session-store › resolveSessionDisplayTitle truncates 200KB prompts in O(1) time` | < 10 ms | 0/24 | Move to `npm run bench` or assert work done |
| `local-stats › computeEffortMultiplier reverse-scans 20,000 turns in <10 ms` | < 10 ms | 0/24 | Same |
| `clipboard-images › resolves when the command exits even if a background child keeps stdio open (xclip)` | < 2000 ms | 0/24 | Assert it resolves before the child exits, with no bound |
| `pickers-and-modals › renders Stats tab with heatmap, …` | builds "yesterday" as now − 24 h | Fails for one hour after a DST spring-forward (reproduced with a fixed clock in America/Los_Angeles) | Fixed system time; build days with `new Date(y, m, d - 1, 12)` |
| `tui-acp › handles inline approvals and ask_question …` | keys sent before the lazy model picker loads | 4/4 when run alone; passes in the full file only because an earlier test loads the picker | Wait for the picker frame before pressing keys |

No other order dependence was found (2 full and 6 targeted shuffled runs).

## 4. Hidden environment dependencies

| Dependency | Effect today | Fix |
|---|---|---|
| `dist/` built by `npm run build` | `npm test` alone fails the `--version` test, and a stale `dist/` tests old code | `globalSetup` builds, or the test stops needing `dist/` |
| `git` on PATH | 2 tests fail without it | Skip guard |
| Temp dir outside a git repo | 2 tests fail when `TMPDIR` is inside a repo | `GIT_CEILING_DIRECTORIES` |
| `python3` | PTY tests fail instead of skipping | Skip guard |
| Node version | CI covers 22.15.0 (Linux only), latest 22 and 24 | Nothing to fix in tests |

Not dependencies (checked): a real `agy`, the network (only loopback), the real `$HOME` (nothing written there), time zone (3 zones tried), locale (`LANG=C`).

## 5. Findings from the research (code or docs look wrong)

Each was reproduced. They are listed here because a test for them can only be written after deciding the intended behavior.

| Finding | Reproduction |
|---|---|
| Two Supergravity instances writing `sessions.json` or `history.json` at the same time lose each other's changes | 4 processes × 50 writes lost about 61% of `sessions.json` entries and about 64% of `history.json` entries in 5/5 runs. Files are never corrupted. 2 processes × 3 writes lost nothing in 10 runs, so normal human pace is fine. `stats.jsonl` appends lost nothing (800/800) |
| The 500-entry prompt history cap is global, not per workspace as documented | `src/store/local-history.ts:136` |
| Ctrl+Backspace sent as `^H` (VTE-style terminals) deletes one character, not a word | `one two three` → `one two thre` in the prompt |
| tmux-wrapped OSC 52 copy is dropped by tmux 3.3+ with default settings | tmux 3.4 defaults: wrapped dropped, raw captured |
| `TERM=dumb` still switches to the alt screen and turns on mouse reporting | Verified in tmux: colors off, alt screen on |
| The "escalates SIGTERM to SIGKILL" e2e test never sends SIGKILL | The fake agy exits by itself 22–108 ms after SIGTERM; with a keep-alive it was killed at about 2.01 s |
| The fake agy's `usage --json` reply is not agy's real shape | `tests/helpers/fake-agy-bin.mjs` answers `{ "buckets": [] }`; the recorded sample has `status/command/data/groups/buckets` |

## 6. Looked untestable, but isn't

So nobody skips these by mistake. Each was proven with a working test during the research.

- Double Ctrl+C within 2 s: mock `Date.now`, no real waiting.
- Kitty keyboard negotiation and `CSI 99;6u` copy: fake TTY streams in-process.
- CLI signal handling (SIGINT 130, second signal, 5 s deadline, uncaught exception): call `main()` in-process with injected dependencies and fake timers. Pass the signal name to `process.emit("SIGINT", "SIGINT")`, wait for the injected render before signalling, and remove leaked listeners after each test.
- Crash-loop cap: a fake agy that crashes on every `session/load`.
- Every Windows branch in `src/`: inject `platform` (or redefine `process.platform`) on Linux.
- Bell and OSC 9 alerts: spy on `process.stdout.write` with `isTTY` forced on.
- No wrapper text in prompts, and no global lock between sessions: already guarded; deliberate mutations broke 12 tests and 1 test respectively.
