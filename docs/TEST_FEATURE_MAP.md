# Test feature map

Every intended behavior of Supergravity, where it lives, which tests cover it today, whether it can be tested and at what level, and the **one** test that should own it. Built for the test redesign (shipped; the plan file was deleted, see git history, and its leftovers are in `docs/PDCA/1-Pre-Plan/PENDING.md`); behaviors that can't be tested reliably are explained in `docs/TEST_WATCHLIST.md`.


> **How to read this file.** Line numbers are as of commit `5146ad6` and drift as code changes; the file and the function or component named next to them are the stable reference. The "current tests" column names tests as they were before the rewrite in PR #4; test IDs such as `P #n` or `PI-nn` refer to the plan's appendices and are historical once the plan is deleted. The behavior rows and their testability verdicts are what stays useful.

> **How it is grouped.** Rows are grouped by user-facing feature, so a new feature's test is easy to place. IDs keep their old prefixes from the earlier layer-based layout (ACP- for `src/cli.ts` and `src/acp`, ST- store, IN- input, UT- util and domain, UIP- UI input side, UIV- UI output side, X- documented behaviors with no code row, D- the docs), so references in other docs still work. A row that touches two features sits under the category of its owner test.

## Where does a new feature's test go?

Find the feature's category, extend its owner test file (as an `it.each` row where one fits), and add a row to that category with the next free ID of the prefix for the code layer it lives in.

| Category | What belongs here | Owner test file(s) | Section |
|---|---|---|---|
| Startup, CLI flags and debug log | `sgy` flags, the agy availability gate, startup wiring and warnings, startup errors, workspace-root resolution, the `--debug` log. | `tests/e2e/cli-process.test.ts`; `tests/acp/protocol.test.ts` (availability and startup errors); `tests/acp/subprocess-policy.test.ts` (debug log); `tests/input/workspace-and-util.test.ts` (workspace root) | [§1](#1-startup-cli-flags-and-debug-log) |
| agy process and ACP protocol | Spawning agy and its subcommands (policy env, Windows shims, timeouts, kill), the transport, start/stop/restart, crash recovery, remote control, and parsing what agy sends (initialize, config options, model and effort catalog). | `tests/acp/subprocess-policy.test.ts`; `tests/acp/protocol.test.ts`; `tests/acp/wire-parsers.test.ts` | [§2](#2-agy-process-and-acp-protocol) |
| Sessions: create, load, resume, fork, reload and close | Session lifecycle over ACP: list and load, `/resume` filtering by workspace, fork, reload, extra folders, logout, close, settings restored after load, the session title. | `tests/acp/protocol.test.ts`; `tests/e2e/tui-acp.test.tsx`; `tests/acp/subprocess-policy.test.ts` (session filtering by root); `tests/store/session-store.test.ts` (display title) | [§3](#3-sessions-create-load-resume-fork-reload-and-close) |
| Turns, tool calls and session state | Sending a prompt and how a turn streams into the store: status badges, transitions, replay, usage and config updates, tool calls, diffs, task steps and subagents. | `tests/store/session-store.test.ts`; `tests/store/acp-fixtures.test.ts`; `tests/acp/protocol.test.ts` (sendPrompt, cancel, stop reasons) | [§4](#4-turns-tool-calls-and-session-state) |
| Approvals, permission mode and questions | Permission requests and the permission modal, Shift+Tab permission mode, `ask_question` parsing, the picker and its lifecycle. | `tests/ui/pickers-and-modals.test.tsx`; `tests/e2e/tui-acp.test.tsx` (approvals scenario); `tests/store/session-store.test.ts`; `tests/acp/protocol.test.ts` (PermissionBroker) | [§5](#5-approvals-permission-mode-and-questions) |
| Prompt editing, history and selection | Keys and editing in the prompt box, vertical navigation, prompt history and Ctrl+R, selecting and copying prompt text with keys or the mouse. | `tests/ui/prompt-input.test.tsx`; `tests/e2e/tui-acp.test.tsx` (editing session) | [§6](#6-prompt-editing-history-and-selection) |
| Clipboard, images and file mentions | Clipboard read/write backends and OSC 52, pasted image paths and image chips, `@` file and folder mentions and the workspace file listing. | `tests/input/clipboard-images.test.ts`; `tests/input/workspace-and-util.test.ts`; `tests/ui/prompt-input.test.tsx` (paste and chip tables) | [§7](#7-clipboard-images-and-file-mentions) |
| Running turn, queue and force-send | What keys do while a turn runs: Esc and Ctrl+X cancel, the prompt queue, ↑ recall from the queue, force-send, failed sends. | `tests/ui/prompt-queue.test.tsx`; `tests/ui/prompt-input.test.tsx` (turn-key table) | [§8](#8-running-turn-queue-and-force-send) |
| Slash commands and the slash menu | The `/` menu, routing local vs advertised commands, and what each local command does. | `tests/ui/slash-routing.test.ts`; `tests/e2e/tui-acp.test.tsx` (slash command matrix); `tests/ui/prompt-input.test.tsx` (slash menu keys) | [§9](#9-slash-commands-and-the-slash-menu) |
| Pickers and the settings modal | Model, effort, mode, color, resume, copy and confirm pickers, the Orchestrator preset and custom views, and the `/config` settings modal tabs. | `tests/ui/pickers-and-modals.test.tsx`; `tests/e2e/tui-acp.test.tsx` (pickers through the App) | [§10](#10-pickers-and-the-settings-modal) |
| Chat transcript, markdown, scrolling and selection | How the transcript renders (timeline, thoughts, tool calls, diffs, chat detail levels, Ctrl+O), markdown, code and tables, scrolling, virtualization, mouse selection and copy. | `tests/ui/chat-stream.test.tsx` | [§11](#11-chat-transcript-markdown-scrolling-and-selection) |
| Layout, header, footer and activity dock | The row budget, header modes and model art, the welcome screen, footer segments, the checklist and subagent dock. | `tests/ui/chrome-and-layout.test.tsx`; `tests/e2e/tui-acp.test.tsx` | [§12](#12-layout-header-footer-and-activity-dock) |
| Agents view | The Agents view (session switcher): groups, navigation, hover preview, draft bar, `+ New session`, closing and lazily restoring sessions. | `tests/ui/session-switcher.test.tsx`; `tests/e2e/tui-acp.test.tsx` | [§13](#13-agents-view) |
| Orchestrator | Planner and Builder sessions: MCP attachment, `delegate_task`, the MCP bridge and shim, builder reuse and reaping, keepalive, and the Orchestrator footer and builder strip. | `tests/acp/protocol.test.ts`; `tests/ui/chrome-and-layout.test.tsx` (Orchestrator footer and live builders) | [§14](#14-orchestrator) |
| Quota, usage stats and context window | The `agy usage` quota probe and cache, `stats.jsonl` and its analytics, turn usage, the auto-compact window, and how quota and context show in the footer and context panel. | `tests/acp/quota.test.ts`; `tests/store/local-stats.test.ts`; `tests/ui/chrome-and-layout.test.tsx` (quota, usage and context display); `tests/store/persistence.test.ts` (auto-compact) | [§15](#15-quota-usage-stats-and-context-window) |
| Persistence, config and state dir | Atomic writes, the state dir and its legacy migration, `config.json`, `sessions.json`, `open-sessions.json` and `history.json`. | `tests/store/persistence.test.ts` | [§16](#16-persistence-config-and-state-dir) |
| Terminal, Ctrl+C, alerts and exit | Terminal capabilities, input and mouse decoding, resize, alt screen, Ctrl+C to copy, clear and exit, signals and teardown, background bell alerts. | `tests/ui/terminal-and-exit.test.tsx`; `tests/e2e/cli-process.test.ts` (signals and teardown); `tests/ui/chrome-and-layout.test.tsx` (background attention) | [§17](#17-terminal-ctrlc-alerts-and-exit) |
| Shared helpers and policy checks | Small shared helpers (semver, fuzzy match, line diff, guards) and repo-wide policies checked statically or by the fake-agy spine. | `tests/input/workspace-and-util.test.ts`; `tests/acp/subprocess-policy.test.ts` (policy static checks); `tests/helpers/fake-agy.ts` (wire invariants) | [§18](#18-shared-helpers-and-policy-checks) |

## How this map was built

- **From the code:** each area of `src/` was read file by file and every behavior it implements got a row (593 rows).
- **From the docs:** `README.md`, `AGENTS.md`, `docs/PROJECT_SCOPE.md`, `docs/FEATURES.md`, `docs/ROADMAP.md` (since merged into `PROJECT_SCOPE.md`), `docs/BUGS_FIXED.md` and `sgy --help` were split into 547 atomic documented behaviors (D-rows), then matched by meaning to the code rows. 505 match a code row, 17 need no test (colors, animation frames, exact copy, constants), and 25 had no code row; those are X-rows, filed under their feature category. Appendix 1 is the full D-row → code-row table.
- **Current tests:** names are exact. Long names are shortened with `…`. Short test IDs (P #n, S, Q, C, PI-nn, PQ-nn, SR-nn, PM-nn, TA-nn, OT-nn, CS-nn, CL-nn, SS-nn, TE-nn) were defined in Appendices A and B of the deleted `docs/TEST_REDESIGN_PLAN.md` (last at commit `34901f3`, path `docs/future-plans/TEST_REDESIGN_PLAN.md`; recover it with `git show 34901f3:docs/future-plans/TEST_REDESIGN_PLAN.md`).
- **Owner:** the existing test that should own the behavior after the redesign, or `NEW: <name>`. Names like T-EDIT, T-DISPATCH or TRANSCRIPT-SCENARIO are the tables and scenarios described in that plan (its section 4 lists the scenarios as S1–S18).
- **X-rows:** "Current test" names are exact `file › name` from test-inventory.tsv. "none" means grep over `tests/` found no assertion of this behavior.

## Test levels

Each original area used the same ladder, with its own abbreviations. A row's ID prefix tells you which column its "Best level" uses: ACP area (ACP-), Store area (ST-, IN-, UT-), UI input (UIP-), UI output (UIV-).

| Level | ACP area | Store area | UI input | UI output |
|---|---|---|---|---|
| Pure function | unit | pure-unit | U | PU |
| Real files in a temp dir | — | fs-in-tmpdir | — | — |
| `AcpClient` over `FakeAgyServer` | fake | fake-agy integration | — | — |
| Component via `renderTty` | — | — | C | RC |
| Real `<App/>` over the fake agy | app | — | A | APP |
| `main()` in-process with injected deps | inproc-main | — | — | — |
| Subprocess or PTY | sub | — | P | PTY |
| Only by hand (real agy, real terminal, real OS) | manual | manual | M | MAN |

Levels: PU = pure-unit, RC = renderTty/ink component, APP = real `<App/>` over fake agy, PTY = subprocess in tmux/pty, MAN = manual.

## Summary

| Code area (by ID prefix) | Rows | Prefix |
|---|---|---|
| CLI entry and ACP client, transport, quota, orchestrator | 142 | ACP- |
| Store, persistence and state dir | 107 | ST- |
| Input (clipboard, image paths, workspace files) | 29 | IN- |
| Util and domain (semver, fuzzy, diff, models) | 20 | UT- |
| UI input side (prompt, queue, slash, pickers, modals, settings) | 163 | UIP- |
| UI output side (chat, layout, header, footer, Agents view, terminal) | 155 | UIV- |
| Documented behaviors with no code row | 25 | X- |

- ST-, IN-, UT-: **Behavior count: 149 rows** (ST 104, IN 26, UT 19). That is 147 live behaviors; ST-113 and ST-114 are dead or unreachable code.
- UIP-: Total: 160 atomic behaviors (UIP-001 … UIP-205; the numbering skips some IDs to leave room for new rows). About 150 are testable in-process (yes), 6 partly, 1 dead code, plus the manual/terminal-side items in TEST_WATCHLIST.md.
- UIV-: Total: 151 behaviors (IDs UIV-001..UIV-187, numbered by group with gaps between groups).

Rows per feature category are given at the top of each category below.

## 1. Startup, CLI flags and debug log

`sgy` flags, the agy availability gate, startup wiring and warnings, startup errors, workspace-root resolution, the `--debug` log.

Owner test files: `tests/e2e/cli-process.test.ts`; `tests/acp/protocol.test.ts` (availability and startup errors); `tests/acp/subprocess-policy.test.ts` (debug log); `tests/input/workspace-and-util.test.ts` (workspace root). Rows: 25.

### Flags and startup wiring

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-001 | Unknown flags print usage to stderr and set exit code 2, even next to --help/--version | src/cli.ts:186 | C › rejects unknown flags with usage and exit code 2 even alongside %j ([], "--help", "--version") | yes | inproc-main (it.each) + 1 sub row | C › rejects unknown flags… (REWRITE in-process it.each) |
| ACP-002 | `--help`/`-h` prints help and exits 0 without spawning agy | src/cli.ts:191 | C › handles --help and -v without touching agy, and fails fast on old agy or auth error | yes | sub | C › handles --help and -v… |
| ACP-003 | `--version`/`-v` prints `sgy <pkg version>` and exits 0 without spawning agy | src/cli.ts:195, 159 | C › handles --help and -v…; C › sgy --version exits fast without loading Ink or ACP SDK | yes | sub | C › handles --help and -v… |
| ACP-004 | --help/--version/unknown flags never import react, ink or the ACP SDK | src/cli.ts:186-197 (imports deferred to 200-224) | C › sgy --version exits fast without loading Ink or ACP SDK (timing proxy, flaky) | yes | sub with module.registerHooks probe | REWRITE C › sgy --version exits fast… as "NEW: help/version/unknown flags load no UI or SDK modules" |
| ACP-005 | Parse flags: --isolated == --process-per-session, --debug, --no-mouse | src/cli.ts:115 | C › applies --process-per-session…; C › supports --no-mouse… | yes | unit (parseCliFlags it.each) | NEW: parseCliFlags table (folded into ACP-001 table) |
| ACP-006 | Availability check, workspace-root resolution and lazy imports run concurrently | src/cli.ts:200-224 | C › overlaps startup checks, starts quota before agy is ready, and skips a redundant or failing defaultEffort | yes | inproc-main | C › overlaps startup checks… |
| ACP-007 | Availability failure prints the message and exits 1 | src/cli.ts:241 | C › handles --help and -v… (old agy, auth error rows) | yes | sub | C › handles --help and -v… |
| ACP-008 | Legacy state-dir migration runs once; a failure becomes a startup warning instead of aborting | src/cli.ts:247-253 | C › applies --process-per-session… (warning path) | yes | inproc-main | C › applies --process-per-session… (success); failure branch NEW row in C › overlaps startup checks… |
| ACP-009 | --debug / SUPERGRAVITY_DEBUG enables the debug logger and prints its path on stderr; the migration warning is logged into it | src/cli.ts:254-261 | none in-process (sub only via PTY output) | yes | inproc-main | NEW row in C › overlaps startup checks… |
| ACP-010 | Stores live under the state dir; completed turns are recorded into stats.jsonl via onTurnCompleted | src/cli.ts:~265-290 | C › wires TTY alternate-screen, double Ctrl+C exit 130, quota disposal before client.stop(), and stats.jsonl durability | yes | inproc-main | C › wires TTY alternate-screen… |
| ACP-011 | QuotaManager.start() runs before client.start() (quota probe overlaps agy startup) | src/cli.ts:306 | C › overlaps startup checks… | yes | inproc-main | C › overlaps startup checks… |
| ACP-012 | Client created with isolated, appVersion, orchestrator config and autoCompactOverride from config | src/cli.ts:296 | C › applies --process-per-session, autoCompactOverride…; P › spawns default vs --isolated… | yes | inproc-main | C › overlaps startup checks… (assert createClient options) |
| ACP-013 | Startup session uses saved defaults; warnings (missing model, failing effort) joined with " · " into startupWarning | src/cli.ts:430-454 | C › warns at startup when the saved default model is no longer offered; C › overlaps startup checks… | yes | inproc-main | C › overlaps startup checks… (absorb the PTY warning test) |
| ACP-016 | Any startup exception prints formatCliStartupError and exits 1 | src/cli.ts:480, 104 | C › handles --help and -v… (auth row) | yes | inproc-main | NEW: cli signal & fatal teardown table (row "client.start throws") |
| ACP-017 | formatCliStartupError keeps text that already says `agy acp --login`, otherwise formats via formatStartupError | src/cli.ts:104 | none (subprocess only) | yes | unit | NEW row in P › maps auth errors… table |
| ACP-025 | Module runs main() only when invoked directly (symlinked bin included) | src/cli.ts:494-525 | C (all sub tests implicitly) | yes | sub | C › handles --help and -v… |

### agy availability gate and startup errors

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-043 | checkAgyAvailability runs `agy acp --help` with a 10 s timeout and 4 KiB tail | agy-command.ts:432 | S › checkAgyAvailability enforces policy env vars and finite timeout | yes | unit | NEW: checkAgyAvailability contract table |
| ACP-044 | Availability: ok with version >= 1.5.0; unparseable version → ok without version; < 1.5.0 → fail | agy-command.ts:432 | P › accepts agy >= 1.5.0 with version and rejects failures or older versions | yes | unit | checkAgyAvailability contract table (verified rows) |
| ACP-045 | Availability failures: "Unable to launch" (sync), "could not be executed" (async), "did not complete", non-zero exit "'agy acp --help' failed (reason)" | agy-command.ts:440-465 | P › accepts agy >= 1.5.0… (partial); non-zero-exit row untested | yes | unit | checkAgyAvailability contract table (verified rows: stderr reason, signal, exit code) |
| ACP-103 | isAuthError: code -32000 or text match, no false match on designing/signing/author; formatStartupError idempotent and appends stderr | src/acp/startup-errors.ts:11, 18 | P › maps auth errors without false-matching words like designing or signing; Q › does not treat words like author as auth errors | yes | unit | P › maps auth errors… (it.each) |

### Debug log

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-105 | isDebugEnabled: --debug, SUPERGRAVITY_DEBUG=1, legacy ANTI_FRICTION_DEBUG=1 | src/acp/debug-log.ts:24 | S › is disabled by default and writes nothing; S › enables via --debug or ANTI_FRICTION_DEBUG=1… | yes | unit | S › is disabled by default… (it.each) |
| ACP-106 | Debug log file: dir 0700, file 0600, O_EXCL (no reuse, no symlink), path under XDG state dir, log ignored after close | debug-log.ts:36-120 | S › defaults to the XDG state directory…; S › refuses to reuse an existing file or symlink…; S › enables via --debug…; S › Review Focus #3… | yes | unit | S › defaults to the XDG state directory… |
| ACP-107 | Debug log batching with setImmediate and synchronous flush on close; write errors suppressed | debug-log.ts:69 | S › flushes the latest frames before synchronous shutdown returns; S › suppresses a write error during synchronous shutdown; S › Review Focus #3… | yes | unit | S › flushes the latest frames… |
| ACP-108 | Base64 image data redacted only in outgoing session/prompt, input not mutated | debug-log.ts:46, 61 | S › elides base64 image data…; S › Review Focus #3… | yes | unit | S › elides base64 image data… |
| ACP-144 | The orchestrator bridge token in `mcpServers[].env` is never written to the debug log, in any direction; the client registers the live token, and every occurrence of it (stringified errors, MCP metadata, keys) is scrubbed from each line. Inbound echoes are redacted before reaching errors or transcripts even without debug logging. The input is not mutated | src/acp/debug-log.ts, orchestrator.ts, client.ts, transport.ts | NEW (v0.2.1) | yes | unit + fake | S › never writes the orchestrator bridge token: %s (%s); S › scrubs a registered secret wherever it appears: %s (%s); P › attachment facts through the client: debug log… |

### Workspace root

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-109 | resolveWorkspaceRoot: .git dir short-circuits; .git file or GIT_DIR uses bounded git (5 s); falls back to cwd | src/acp/workspace.ts:24 | I › resolves a standard .git directory…; I › uses the bounded git fallback…; S › resolves git toplevel inside repo… | yes | unit | I › uses the bounded git fallback… |
| ACP-151 | `readCheckout(cwd)` tells a Git checkout (real toplevel and common dir, branch or null, short HEAD or null), a folder outside Git and an unavailable result (missing, bare, inside a Git dir, failed). Bounded Git from the folder with `gitEnvForFolder`. | src/acp/git-checkout.ts | WU › readCheckout › main, subfolder, linked, detached, separate Git dir, unborn, bare, missing, outside Git | yes | fs-in-tmpdir + git | WU › readCheckout it.each |
| ACP-152 | A worktree under `<root>/.sgy/worktrees/` is discovered from its own metadata even when inherited `GIT_DIR`/`GIT_WORK_TREE` name the parent; the parent keeps the 0.2.1 rule and never lists the worktree. | src/acp/workspace.ts `inheritedGitAssociation`, src/input/workspace-files.ts | WU › reads a worktree under .sgy/worktrees from its own metadata…; WU › never lists a managed worktree from its parent when it falls back to readdir | yes | fs-in-tmpdir + git | KEEP |


## 2. agy process and ACP protocol

Spawning agy and its subcommands (policy env, Windows shims, timeouts, kill), the transport, start/stop/restart, crash recovery, remote control, and parsing what agy sends (initialize, config options, model and effort catalog).

Owner test files: `tests/acp/subprocess-policy.test.ts`; `tests/acp/protocol.test.ts`; `tests/acp/wire-parsers.test.ts`. Rows: 60.

### Subprocesses: policy env, Windows shims, runAgyCommand, termination

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-026 | mergeEnv overrides keys case-insensitively on win32, case-sensitively elsewhere | src/acp/agy-command.ts:37 | S › wires resolveAgySpawn into runAgyCommand and AgyTransport.spawnAndInitialize | yes | unit | S › wires resolveAgySpawn… |
| ACP-027 | Every agy subprocess gets AGY_CLI_DISABLE_AUTO_UPDATE=true and BROWSER=false | agy-command.ts (policy env) | S › checkAgyAvailability enforces policy env vars and finite timeout; Q › spawns agy usage --json with safe env; S › uses the global env and limits; P › spawns default vs --isolated… | yes | unit | S › checkAgyAvailability enforces policy env vars… (one owner; others keep a one-line assert) |
| ACP-028 | Windows: agy resolved on PATH/PATHEXT; .exe/.com preferred over .cmd/.bat; Path key case-insensitive | agy-command.ts:74 | S › prefers agy.exe over agy.cmd, resolves .cmd/.bat via ComSpec, and respects case-insensitive Path | yes (simulated) | unit | S › prefers agy.exe over agy.cmd… |
| ACP-029 | Batch shims run via ComSpec `/d /s /c` with quoted command line and windowsHide | agy-command.ts:74 | S › prefers agy.exe over agy.cmd… | yes (simulated) | unit | same |
| ACP-030 | Shim path containing `%`, `!`, `"` is rejected | agy-command.ts:74 | S › rejects Windows batch shim paths subject to cmd variable expansion | yes | unit | same |
| ACP-031 | Args with cmd metacharacters `& | < > ^ % ! " CR LF NUL` are rejected for batch shims | agy-command.ts (CMD_UNSAFE_ARG_RE) | none | yes | unit | NEW rows in S › rejects Windows batch shim paths… |
| ACP-032 | POSIX: spawn agy directly, args untouched | agy-command.ts:74 | S › returns direct agy on POSIX without modifying args | yes | unit | S › prefers agy.exe… (row) |
| ACP-033 | terminateChildProcess: wrapped child → taskkill /T /F first, then SIGTERM | agy-command.ts:175 | S › waits for taskkill before terminating a Windows batch wrapper | yes | unit | same |
| ACP-034 | After the grace period: SIGKILL (POSIX) or taskkill with SIGKILL fallback (Windows non-wrapped) | agy-command.ts:175 | S › times out, then escalates to SIGKILL after the grace period | yes | unit + fake timers | same |
| ACP-035 | No SIGKILL when the child exits within the grace period | agy-command.ts:175 | S › does not SIGKILL when the child exits within the grace period | yes | unit | S › times out… (row) |
| ACP-036 | runAgyCommand: stdin ignored, stdout/stderr piped, settles `exit` with code/signal/stdout/stderr | agy-command.ts:281 | S › settles with stdout on exit 0 and spawns agy with the given args | yes | unit | NEW: runAgyCommand result table (owner, from S › settles with stdout…) |
| ACP-037 | Timeout settles `timeout` and terminates the child | agy-command.ts:281 | S › times out… | yes | unit | S › times out… |
| ACP-038 | Output cap: `fail` settles `overflow`, `tail` keeps the last maxBytes across chunks | agy-command.ts:252-270, 351 | S › settles with overflow when onOverflow is fail; S › keeps the last maxBytes characters when onOverflow is tail | yes | unit | runAgyCommand result table (add multi-chunk + stderr overflow + maxBytes<=0 rows) |
| ACP-039 | Spawn throw or child `error` settles `spawn_error` | agy-command.ts:281 | S › reports spawn_error when spawn throws or the child emits error | yes | unit | runAgyCommand result table |
| ACP-040 | Abort terminates the child and settles once with spawn_error "aborted" | agy-command.ts:281 | S › abort terminates the child and settles once | yes | unit | runAgyCommand result table |
| ACP-041 | Multi-byte UTF-8 split across chunks is preserved | agy-command.ts:281 | S › preserves multi-byte UTF-8 characters split across pipe chunks | yes | unit | same |
| ACP-042 | After exit, remaining output drains until both pipes close or 250 ms idle, within the deadline | agy-command.ts:281 | S › drains both pipes after process exit within the command deadline; S › returns the exit result when inherited pipes stay open (timeout undefined/30000) | yes | unit + fake timers | S › drains both pipes… and S › returns the exit result… (it.each) |

### Transport

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-047 | Spawn args `acp` or `acp --process-per-session` | src/acp/transport.ts:251 | P › spawns default vs --isolated, sends {}, logs frames, forwards autoCompactOverride, and handles startup auth errors | yes | fake | same (REWRITE as it.each spawn contract) |
| ACP-048 | Env = process env + policy env + AGY_CLI_AUTO_COMPACT_OVERRIDE only when set | transport.ts:251 | P › spawns default vs --isolated…; P › forwards a custom environment without an auto-compact override | yes | fake | P › spawns default vs --isolated… |
| ACP-049 | initialize sends protocolVersion, clientCapabilities {} and clientInfo {name, version=appVersion} | transport.ts:251 | P › spawns default vs --isolated…; P › forwards appVersion to initialize clientInfo.version | yes | fake | P › spawns default vs --isolated… |
| ACP-050 | `session/update` is rewritten to `_supergravity/session_update` without mutating the frame | transport.ts:50 | P › rewrites frozen session notifications without modifying the source; P › decodes tolerant session/update variants… | yes | fake | P › rewrites frozen session notifications… |
| ACP-051 | With a debug logger, in/out frames are logged with the original method name; write/close are serialized | transport.ts:50 | P › createLoggedStream serializes write and close…; P › decodes tolerant…; P › spawns default vs --isolated… | yes | unit | P › createLoggedStream serializes write and close… |
| ACP-052 | Logged stream propagates abort to the base writable | transport.ts:107-116 | none | yes | unit | NEW row in P › createLoggedStream serializes… |
| ACP-053 | Spawn throw / auth stderr is mapped through formatStartupError with the stderr tail (4096 chars) | transport.ts:271 | P › spawns default vs --isolated… (auth); sync throw untested | yes | fake | P › spawns default vs --isolated… (add sync-throw row) |
| ACP-054 | Death before initialize rejects start; death after initialize triggers crash recovery | transport.ts:300-350 | P › recovers from single and chained crashes…; P › reports initialize failure to start callers waiting for crash recovery | yes | fake | P › recovers from single and chained crashes… |
| ACP-055 | stop() during initialize terminates the child and rejects "agy acp stopped during initialization" | transport.ts:361 | P › terminates a child if stop interrupts its initialize request | yes | fake | NEW: start/stop/restart race table |
| ACP-056 | cancelInFlightAndStop sends session/cancel for active turns (500 ms race) then terminates | transport.ts:219 | P › recovers from single and chained crashes… (stop SIGKILL); P › handles permissions, cancelTurn… | yes | fake | P › recovers from single and chained crashes… |
| ACP-057 | Teardown on Windows with a wrapped child uses `taskkill /PID <pid> /T /F`, falling back to SIGTERM if taskkill throws | transport.ts:122-139 | none | yes (platform override) | unit | NEW: transport teardown uses taskkill on Windows (verified) |

### Start, stop and restart

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-058 | start() waits for an in-flight stop before spawning a fresh child | src/acp/client.ts:152 | P › waits for a concurrent stop before starting a fresh child | yes | fake | start/stop/restart race table |
| ACP-059 | start() during crash recovery waits for the new transport or receives its initialize failure | client.ts:152-159 | P › reports initialize failure to start callers waiting for crash recovery | yes | fake | start/stop/restart race table (add success row) |
| ACP-060 | Concurrent start() calls share one spawn; start() when connected is a no-op | client.ts:161-162 | none | yes | fake | start/stop/restart race table |
| ACP-061 | stop() is deduplicated, stops the orchestrator, then cancels in-flight turns and terminates | client.ts:174 | P › recovers from single and chained crashes… | yes | fake | start/stop/restart race table |
| ACP-062 | stopSync kills the child synchronously (exit handler path) | client.ts:198 | none in-process | yes | fake | start/stop/restart race table |
| ACP-063 | restart() rejects while stopping ("agy acp is stopping"), and if stop interrupts it | client.ts:209 | P › rejects restart requests during shutdown; P › rejects a restart interrupted by shutdown | yes | fake | start/stop/restart race table |
| ACP-064 | Concurrent restart() calls coalesce; the latest override wins; an override changed after spawn chains one more restart | client.ts:209 | P › retains the latest override supplied during a restart; P › applies a changed restart override received after the child has spawned; P › restart() cancels in-flight turns… (dedupe) | yes | fake | P › applies a changed restart override… (merged) |
| ACP-065 | restart() marks in-flight turns interrupted ("Restarting agy acp..."), clears crash count and logged-out state | client.ts:209 | P › restart() cancels in-flight turns, clears logged-out state, restores transcript on load failure, and deduplicates concurrent calls; T › /restart respawns agy acp, confirms y/N when a turn is running, and works without an active session | yes | fake | P › restart() cancels in-flight turns… |
| ACP-066 | restart() respawns with the new autoCompactOverride and reloads open, non-closed sessions with replay | client.ts:209, 680 | P › restart() respawns agy acp, applies updated autoCompactOverride, reloads open sessions with replay, and skips closed ones | yes | fake | same |
| ACP-067 | restart() spawn failure puts every session in error | client.ts:261-267 | none | yes | fake | NEW row in P › restart() cancels in-flight turns… |

### Crash recovery

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-086 | Crash recovery: in-flight turns → interrupted, permissions cleared, respawn + initialize, load each open non-closed session concurrently | client.ts:635-700 | P › recovers from single and chained crashes…; P › Review Focus #1: crash recovery reloads open sessions concurrently without blocking closeSession | yes | fake | P › recovers from single and chained crashes… |
| ACP-087 | A load failure during recovery marks only that session error | client.ts:680 | P › recovers from single and chained crashes… | yes | fake | same |
| ACP-088 | closeSession is not blocked by in-progress recovery loads | client.ts:514, 680 | P › Review Focus #1: crash recovery reloads… (wall-clock) | yes | fake | REWRITE with gated loads (verified) |
| ACP-089 | Crash-loop cap: more than 3 crashes in 5 s stops respawning and errors every session "agy acp crashed repeatedly and could not be recovered." | client.ts:647-655 | none | yes | fake | NEW: crash-loop cap stops respawning (verified) |
| ACP-090 | Stop during recovery aborts recovery cleanly | client.ts:660, 668, 684 | none | yes | fake | start/stop/restart race table |

### Wire parsing

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-085 | Tolerant decoding of session/update variants (no SDK Zod errors) | client.ts:615; session-config.ts | P › decodes tolerant session/update variants… | yes | fake | same |
| ACP-095 | parseInitializeResponse reads versions, auth methods, capabilities; missing/null/false = not advertised; never throws | src/acp/agent-info.ts:20 | W › parses the recorded agy 1.5.25 initialize response; W › treats missing, null and false capabilities as not advertised; W › never throws on garbage | yes | unit | W › parses the recorded… (+ it.each for the other two) |
| ACP-096 | parseAccountTier reads name/id, ignores upgradeUri, null for anything else | agent-info.ts:57 | W › reads the tier name and id…; W › reads the recorded session/new tier…; W › returns null for anything without a string name… | yes | unit | W › reads the tier name and id… (it.each) |
| ACP-097 | parseSessionConfig flattens grouped options; a model option without thought_level clears effort; non-array → {} | session-config.ts:109 | W › flattens grouped options…; W › clears thought level…; W › returns an empty patch for non-array input | yes | unit | W › flattens grouped options… (it.each) |
| ACP-098 | parseSingleConfigValue maps a set_config_option echo onto one field | session-config.ts:143 | W › maps a set_config_option echo… | yes | unit | same |
| ACP-099 | parseConfigUpdate accepts aliases modeId/currentModeId/modelId/currentModelId/thoughtLevel; parseModeUpdate fallback | session-config.ts:156, 178 | none | yes | unit | NEW: parseConfigUpdate alias table |
| ACP-100 | extractSessionMetadata builds metadata from modes, models, configOptions | session-config.ts:184 | W › builds metadata from modes, models and configOptions | yes | unit | same |

### Model and effort catalog

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UT-020 | Effort levels are validated. `baseModelId` trims, lowercases and strips one effort suffix. | src/domain/models.ts:3, :424-433 | WP › validates effort levels; WP › baseModelId trims, lowercases and strips one effort suffix | yes | pure-unit | KEEP |
| UT-021 | Family classification: Claude, orchestrator, quota pool (gpt → third_party). | models.ts:434-460 | WP › classifies model families; WP › quotaPoolForModel maps models to quota pools | yes | pure-unit | KEEP |
| UT-022 | Thought levels bind to the longest matching base id. Base ids are skipped. Order follows VALID_EFFORT_LEVELS. | models.ts:463-505 | WP › binds effort variants to the longest matching base model id; WP › extracts per-model thought levels ordered by VALID_EFFORT_LEVELS | yes | pure-unit | KEEP |
| UT-023 | `resolveModelSpec` matches the most specific catalog entry first (orchestrator presets before generic; opus-5-5 before opus). | models.ts:140, :409 | CL › resolveModelSpec resolves fable, haiku, and gemini-4-argon consistently with zero catalog drift | yes | pure-unit | NEW: model spec table (id → family, default effort, useCase) |
| UT-024 | Default effort per family: opus-5-5 medium, generic opus high, haiku-5-5 medium, haiku high, sonnet high, fable high. | models.ts:140-400 | none | yes | pure-unit | same NEW (gap) |
| UT-025 | `useCase` is nulled when a matched non-official id differs from `officialModelId`. | models.ts:415 | none | yes | pure-unit | same NEW (gap) |
| UT-026 | `resolveModelDisplayName`. | models.ts:506 | PM (≈line 547) | yes | pure-unit | row in the same NEW table |

### Remote control

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-119 | parseRemoteControlStatus: inactive, active + name, running/stopped, garbage | src/acp/remote-control.ts:20 | S › parses the inactive sample; S › parses active with an instance name; S › maps running/stopped and garbage | yes | unit | S › parses the inactive sample (it.each) |
| ACP-120 | createRemoteControl: allowlisted instance names, flags, 30 s/64 KiB fail-on-overflow, busy guard, status after start/stop (unknown on failure), subscribers, refreshIfStale throttle, dispose aborts | remote-control.ts:56-190 | S › createRemoteControl (10 tests); T › supports /reload, /fork, /add-dir, /logout, /remote-control… | yes | unit | S › start passes flags then runs status (+ others listed in B) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-001 | D-045 | `start()` after an explicit `stop()` re-enables the Orchestrator bridge (`orchestrator.resume()` after initialize, only when not intentionally stopped) | src/acp/client.ts:608; src/acp/orchestrator.ts:385-391 | none (no test does stop() then start() and checks a new planner session gets the MCP server) | yes / fake agy | acp C2 "start/stop/restart race table": add row "stop → start → createSession(planner) carries mcpServers" |


## 3. Sessions: create, load, resume, fork, reload and close

Session lifecycle over ACP: list and load, `/resume` filtering by workspace, fork, reload, extra folders, logout, close, settings restored after load, the session title.

Owner test files: `tests/acp/protocol.test.ts`; `tests/e2e/tui-acp.test.tsx`; `tests/acp/subprocess-policy.test.ts` (session filtering by root); `tests/store/session-store.test.ts` (display title). Rows: 18.

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-070 | listSessions follows cursors and stops on a repeated cursor | session-lifecycle.ts:611 | P › multiplexes concurrent sendPrompt turns… (pagination) | yes | fake | P › multiplexes concurrent sendPrompt turns… |
| ACP-071 | loadSession un-closes, waits for recovery and concurrent loads, suppresses replay if a turn is active; sends additionalDirectories only when advertised; hydrates role/parent from sessions.json; removes a new session on failure | client.ts:344; session-lifecycle.ts:73 | P › multiplexes…; P › a fresh agy process loads a session with the folders saved in sessions.json; P › preserves MCP servers on /add-dir… (hydrate); T › persists non-closed Agents sessions across restart… | yes | fake | P › a fresh agy process loads a session… (owner) + C1 scenario |
| ACP-072 | reloadSession: "No active session", "A reload is already running", refuses during a turn, restores settings, rolls the transcript back on failure ("Try /reload again.") | client.ts:362; session-lifecycle.ts:160-200 | P › reloads from real fixture with rollback on error, turn guard, and guard release on throw; P › Review Focus #1: failed reloadSession preserves title, usage, commands, model, and mode; T › supports /reload, /fork… | yes | fake | P › reloads from real fixture… (absorb Review Focus failed-reload asserts; add turn-active row, verified) |
| ACP-073 | forkSession: unsupported → FORK_UNSUPPORTED_MESSAGE; turn guard; load failure closes the copy ("Forked, but loading the copy failed:"); title "<src> (fork)"; restores settings and dirs; planner forks bound, builder forks keep role/parent | client.ts:389; session-lifecycle.ts:204 | P › handles /fork, /add-dir, capability omissions, and idempotent /logout using real agy fixture; P › attaches orchestrator MCP on session/fork…; P › does not persist a planner role when loading its fork fails | yes | fake | P › handles /fork, /add-dir… |
| ACP-074 | addDirectory: requires capability; duplicate path is a no-op; resumes with the full list; state updated only after agy accepts | session-lifecycle.ts:268-300 | P › handles /fork, /add-dir…; P › preserves MCP servers on /add-dir…; T › adds a folder dropped with escaped shell characters | yes | fake | P › handles /fork, /add-dir… (add duplicate/no-session rows) |
| ACP-075 | logout: only when advertised; idempotent; every session → error with LOGGED_OUT_MESSAGE; prompts refused | client.ts:433, 472; session-lifecycle.ts:306 | P › handles /fork, /add-dir…, and idempotent /logout…; T › supports /reload, /fork, /add-dir, /logout… | yes | fake | P › handles /fork, /add-dir… |
| ACP-082 | closeSession closes child builders first, unbinds, cancels an active turn, sends session/close | client.ts:514; orchestrator.ts:351; session-lifecycle.ts:557 | P › handles permissions, cancelTurn… (close); closeChildrenOf untested | yes | fake | P › cascades parent cancellation… (add close row, verified) |
| ACP-083 | setModel / setConfigOption update the store from agy's response only (no applySessionUpdate side effects) | client.ts:528, 535; session-lifecycle.ts:320 | P › multiplexes concurrent sendPrompt turns… | yes | fake | same |
| ACP-084 | Updates for closed sessions are dropped; replay content is dropped while rehydrating | client.ts:615-630 | P › recovers from single and chained crashes… (no duplicate replay); closed drop untested | yes | fake | C1 scenario |
| ACP-091 | Settings capture/restore: model, effort, mode re-applied after restart, crash, reload, fork; falls back to sessions.json when no live model | session-settings.ts:32, 57, 155 | P › restores model, effort, and mode across restart(), crash recovery, /reload, and /fork; P › restores saved model, effort, and mode even when session/load omits catalogs…; T › resume restores the saved model, effort and mode | yes | fake | P › restores model, effort, and mode across… |
| ACP-092 | Restore skips: missing model (warn), effort for orchestrator presets / unlisted / same level, unlisted mode; effort and mode applied in parallel | session-settings.ts:57-150 | P › restores saved model…; T › resume skips a model agy no longer offers; T › shows every warning when saved session settings fail to restore | yes | unit + fake | NEW: applySessionSettings decision table (unit) |
| ACP-093 | createDirectSettingsClient refuses when the session is inactive | session-lifecycle.ts:451-465 | none | yes | unit | applySessionSettings decision table (row) |
| ACP-094 | Rehydrate waits on a pending user load instead of double-loading | session-lifecycle.ts:476-510 | none | yes | fake | C1 scenario |
| ACP-110 | filterSessionsByRoot: exact/nested/prefix collision, symlinks, trailing slash, Windows drive case-insensitive, memoized realpath | workspace.ts:83, 101 | S › treats a symlinked session cwd…; S › matches exact root and nested paths…; S › handles default cwd, trailing slashes…; S › matches Windows drive letters…; I › resolves the root once and memoizes… | yes | unit | S › matches exact root and nested paths… (it.each) |
| ACP-111 | isUnderRoot is test-only (no production caller) | workspace.ts:79 | S (workspace tests) | n/a | — | Remove the export or keep untested (dead code) |
| ST-133 | Display title: local override, then a real (non-uuid) agent title, then the first visible prompt (collapsed, ≤40 codepoints, emoji-safe), then the placeholder. | src/store/session-title.ts:24-100 (:65 uncov) | SS › prefers the local override, then a real agent title, then the first prompt; SS › collapses whitespace and truncates by codepoint without splitting emoji; SS › resolveSessionDisplayTitle truncates 200KB prompts in O(1) time (<10 ms) | yes | pure-unit | one it.each (drop the constant and timing asserts) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-002 | D-047 | A finished load deletes its `sessionLoads` entry only if it is still its own promise (identity guard) | src/acp/client.ts:379-385 | none specific (concurrent load waiting is asserted only indirectly by P › multiplexes concurrent sendPrompt turns…) | yes / fake agy (hold one load, start a reload/load, release in order) | acp C1 "fake-agy session lifecycle": add a two-overlapping-loads step |
| X-012 | D-320 | `/fork` of a closed source leaves the source closed (fork loads only the copy) | src/acp/client.ts:389-425 (no `loadSession` on the source; `loadSession` would un-close it at :345) | none | yes / fake agy | acp C1 lifecycle or a row in the fork test (P › handles /fork, /add-dir, capability omissions…): close s1, fork s1, assert s1 not reloaded/still closed |


## 4. Turns, tool calls and session state

Sending a prompt and how a turn streams into the store: status badges, transitions, replay, usage and config updates, tool calls, diffs, task steps and subagents.

Owner test files: `tests/store/session-store.test.ts`; `tests/store/acp-fixtures.test.ts`; `tests/acp/protocol.test.ts` (sendPrompt, cancel, stop reasons). Rows: 49.

### Prompts and turns over ACP

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-076 | sendPrompt refuses when logged out, or when a turn is active (checked before and after waiting for recovery) | client.ts:472-490 | P › sendPrompt rejects overlapping re-entrant turns on the same sessionId; P › waits for the session replay before sending a prompt after a crash | yes | fake | P › sendPrompt rejects overlapping… |
| ACP-077 | Parallel prompts on different sessions are multiplexed and complete out of order | client.ts:472 | P › multiplexes concurrent sendPrompt turns… | yes | fake | same |
| ACP-078 | Images: refused when promptCapabilities.image is false; imagesFirst ordering; text block omitted when empty; capability refreshed after crash | session-lifecycle.ts:343-380 | P › sends image blocks with zero overhead, imagesFirst ordering, unsupported refusal, and post-crash capability update | yes | fake | same |
| ACP-079 | Stop reasons: cancelled/error clear the pending permission; -32800 maps to cancelled; other errors set session error and rethrow | session-lifecycle.ts:400-450 | P › handles permissions, cancelTurn, active vs idle closeSession, stopReasons, -32800, and normalizePermissionContent | yes | fake | same |
| ACP-139 | A prompt sent while `/reload` replays waits for the replay (also when the load fails) and is refused if the session is closed meanwhile | src/acp/client.ts (sendPrompt, waitForSessionLoads) | P › a prompt sent during /reload waits for the replay (it.each) | yes | fake | same |
| ACP-140 | React's production build loads only when NODE_ENV is unset, and children see the user's NODE_ENV unchanged; a load failure rolls back | src/react-runtime.ts, src/cli.ts | NEW (v0.2.0) | yes | e2e-pty | cli-process › NODE_ENV=$nodeEnv runs React's $build build… (4 rows); startup checks › preload rows, rollback and Windows `Node_Env` |
| ACP-141 | `--cwd <dir>` / `--cwd=<dir>`: parsed whole-token; a missing, empty, repeated or option-like value, and a folder that is missing, a file, a broken link or unreadable, exit 2 with every error listed, no stdout and no agy; argument errors win over --help/--version; printed values lose control characters | src/cli-args.ts, src/cli.ts | cli-process › parseCliFlags(%j); argument errors exit 2…; never loads Ink, React or the ACP SDK | yes | unit + inproc-main | same |
| ACP-142 | resolveLaunchFolders: session folder = real path of the launch folder; project root = git toplevel of it, the folder itself outside a repository, or when the root does not contain the folder (GIT_DIR/GIT_WORK_TREE); links and linked worktrees grouped under the target | src/acp/workspace.ts | subprocess-policy › resolveLaunchFolders… | yes | unit | same |
| ACP-143 | The first session/new opens in the launch folder, and the agy process keeps the shell's folder | src/cli.ts | cli-process › session/new uses the launch folder: $row; gives the App the project root and the launch folder separately… | yes | e2e-pty + inproc-main | same |
| ST-140 | History: prompts are recorded under the session's folder; a subfolder session also recalls the project root's prompts, in file order | src/store/local-history.ts (historyReadKeys) | persistence › list(historyReadKeys(...)); tui-acp › launch folder vs project root › ↑ … | yes | unit + e2e | same |
| UIP-160 | `+ New session`, `/new` without a session, the Agents view and `/resume` use the launch folder and the project root as described in PROJECT_SCOPE | src/ui/app/SessionsOverlay.tsx, slash-dispatch.ts | tui-acp › launch folder vs project root | yes | e2e | same |
| UIP-161 | `@` mentions index one folder per session cwd: no previous-folder files after a switch, one listing per folder in flight, a failed listing retries only on a new query | src/ui/use-prompt-dropdown.ts | prompt-input › PromptInput @ mentions across a root change; tui-acp › @ suggestions follow the active session's folder | yes | ui + e2e | same |
| UIP-162 | A pasted `./`/`../` image path resolves from the session folder; a clipboard or path read in flight is dropped when the session or folder changes | src/ui/PromptInput.tsx, use-prompt-paste.ts | prompt-input › paste rows; PromptInput reads in flight when the session changes | yes | ui | same |
| UIP-163 | `/init` asks before overwriting when AGENTS.md exists in the session folder or the project root | src/ui/app/slash-dispatch.ts | tui-acp › /init: $row | yes | e2e | same |
| ACP-080 | A prompt racing a close settles when the session closes | session-lifecycle.ts:343 | P › handles permissions, cancelTurn… (active close) | yes | fake | same |
| ACP-081 | cancelTurn cancels the pending permission, cascades to child builders, sends session/cancel | client.ts:504 | P › handles permissions, cancelTurn…; P › cascades parent cancellation to active child builders and queued delegations | yes | fake | P › handles permissions, cancelTurn… |

### Session status, transitions and updates

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-080 | Status maps to a badge: thinking/working→Working, waiting_approval→Needs Approval, waiting_input→Needs Input, idle/done→Idle, plus interrupted and error. | src/store/session-transitions.ts:31 | indirectly SS › does not emit badges for chunk updates that leave the badge unchanged | yes | pure-unit | NEW: badge mapping it.each (cheap; replaces nothing) |
| ST-081 | `upsertSession`: the first new session with a modelId sets the agy baseline. An empty modelId marks the session loading. A new session persists its settings. | src/store/session-store.ts:322-344 | SS › persists settings on applyConfig and mode updates but never on finishLoad; PR (createLocalSessionMetaStore cases) | yes | pure-unit | SS › persists settings on applyConfig … (add baseline assert) |
| ST-082 | Settings are persisted on applyConfig, `current_mode_update` and `config_option_update`, but never on finishLoad or replayed load updates. | session-store.ts:345, :428-448, :590-610 | SS › persists settings on applyConfig and mode updates but never on finishLoad; SS › replayed updates during a load never overwrite saved settings | yes | pure-unit | merge into one "settings persistence lifecycle" |
| ST-083 | `abortLoad` (failed load) stops blocking settings persistence. | session-store.ts:356-375 | SS › a failed load of an open session stops blocking settings persistence | yes | pure-unit | KEEP |
| ST-084 | `finishLoad`: not replayed → flush the active turn and go idle. Replayed → clear the error only. | session-transitions.ts:99 | SS › finishLoad flushes a contentful active turn and goes idle when not replayed; SS › finishLoad on a replayed session clears error only | yes | pure-unit | merge into it.each |
| ST-085 | Thought level: applyConfig({modelId}) keeps it. A model option with no thought_level clears it. A single-option configId/value patch does not wipe the available levels. | session-updates.ts:336-376 | SS › applyConfig({ modelId }) leaves thoughtLevel unchanged; SS › a config_option_update with a model option and no thought_level clears thought level; SS › does NOT wipe availableThoughtLevels on a single-option configId/value model patch | yes | pure-unit | merge into one it.each |
| ST-086 | A redundant `config_option_update` emits nothing. Timers are unref'd. | session-store.ts:657-710 | SS › unrefs activeTimer and badgeTimer and skips redundant config_option_update emits | yes | pure-unit | KEEP |
| ST-087 | Active emits are coalesced over 16 ms for chunk kinds. Permission and turn boundaries flush synchronously. | session-store.ts:70, :699 | SS › Review Focus #2: coalesces burst streaming emits while flushing permission/turn boundaries synchronously | yes | pure-unit (fake timers) | KEEP |
| ST-088 | Background-session chunks don't notify `subscribeActive`. Badge emits are throttled at 150 ms and skipped if the badge is unchanged. | session-store.ts:292, :657 | SS › isolates background chunk updates from subscribeActive and throttles subscribeBadges by 150ms; SS › does not emit badges for chunk updates that leave the badge unchanged | yes | pure-unit | merge into one |
| ST-089 | `activeEmitIntervalMs ≤ 0` emits synchronously. | session-store.ts:701-702 (uncov) | none | yes | pure-unit | row in ST-087 (low value) |
| ST-090 | Snapshot identity is stable for no-op updates: empty chunks, unchanged usage_update, status-only update_steps. | session-store.ts:657 | SS › empty chunks, unchanged usage_update, and status-only update_steps preserve identities; SS › maintains snapshot identity stability and handles removeSession fallback | yes | pure-unit | SS › empty chunks, … preserve identities |
| ST-091 | `removeSession` falls back to the first remaining session. Removing a missing session is a no-op. | session-store.ts:402-418 (:405 uncov) | SS › maintains snapshot identity stability and handles removeSession fallback | yes | pure-unit | KEEP |
| ST-092 | `beginTurn` / `completeTurn` stamp timestamps on live turns but not on replayed history. Thought duration is recorded likewise. | session-transitions.ts:118-200 | SS › records timestamps on beginTurn and completeTurn while omitting them on replayed history; SS › tracks thought duration on live turns and omits it on replayed history | yes | pure-unit | merge into it.each (live vs replay) |
| ST-093 | completeTurn: stopReason cancelled→interrupted, error→error, else done. pendingPermission is cleared on cancel or error. sessionUsage accumulates. | session-transitions.ts:138-200 | PR › handles permissions, cancelTurn, active vs idle closeSession, stopReasons, -32800, and normalizePermissionContent; SS › sums token usage across turns into sessionUsage | yes | pure-unit | NEW: completeTurn stopReason it.each (store level; cheap) |
| ST-096 | `markAllInFlightInterrupted` interrupts thinking/working/approval sessions and leaves idle untouched. | session-transitions.ts:248 | SS › transitions in-flight sessions to interrupted on markAllInFlightInterrupted while leaving idle untouched | yes | pure-unit | KEEP |
| ST-097 | `onTurnCompleted` receives raw turn facts when usage is present. It is skipped for null usage and for hidden keepalive turns. Callback errors are swallowed. | session-store.ts:450-487 | SS › emits raw turn facts when usage is provided, skips when null/undefined, and catches callback errors; SS › skips onTurnCompleted for hidden keepalive turns | yes | pure-unit | merge (it.each) |
| ST-098 | A late tool_call_update after completeTurn (or after waiting_input→idle) updates in place and never reopens the active turn or changes the final status. | src/store/session-updates.ts:260-320 | SS › applies late tool_call_update after completeTurn without reopening activeTurn or changing final status; SS › does not reopen phantom activeTurn on late tool_call_update after waiting_input -> idle, while keeping replay intact | yes | pure-unit | merge into it.each over end state |
| ST-099 | Replayed user and agent chunks across multiple turns rebuild the transcript. | session-updates.ts:173-258 | SS › replays multi-turn user_message_chunk and agent_message_chunk updates cleanly on session/load | yes | fixture replay | NEW fixture-replay (see C.2) |
| ST-100 | Replayed image blocks become `[Image #N]` chips, separated by a space from following text, with no trailing space for empty text. | session-updates.ts:173-200 | SS › shows [Image #N] chips for replayed image blocks, alone or with text; SS › separates replayed text that follows an image with a space; SS › does not append a trailing space for an empty text chunk after an image | yes | pure-unit | merge into one it.each |
| ST-101 | A thought chunk during an approval keeps waiting_approval. A tool_call during approval keeps it too (:295 uncov). | session-updates.ts:33, :295 | SS › a thought chunk during an approval keeps the session waiting_approval | yes | pure-unit | KEEP + tool_call row |
| ST-102 | Commands, usage, mode, config options, permissions and errors apply. Invalid commands are filtered. | session-updates.ts:144-160, :378-420 | SS › applies commands, usage, mode, config options, permissions, and errors accurately | yes | pure-unit | KEEP (add invalid-command rows; :146, :151, :387 uncov) |
| ST-103 | Invalid usage_update (NaN, Infinity, negative, zero size) is rejected. | session-updates.ts:441 | SS › rejects invalid usage_update payloads (NaN, Infinity, negative, or zero size) | yes | pure-unit | KEEP (it.each) |
| ST-104 | `session_info_update` with title null clears the agent title. | session-updates.ts:378+ | SS › session_info_update with title null clears the agent title | yes | pure-unit | KEEP |
| ST-105 | Update kinds and localMeta lookups ignore inherited Object.prototype keys. | session-store.ts:430, :123 | SS › ignores inherited Object.prototype keys as session update kinds; SS › guards localMeta lookups against Object.prototype keys | yes | pure-unit | merge into it.each |
| ST-106 | Updates or completes for an unknown session are ignored. | session-store.ts:430, :455 (uncov) | none | yes | pure-unit | row in ST-105 it.each (gap, cheap) |
| ST-107 | `resetTranscript` clears entries and the active turn but keeps metadata. `restoreTranscript` puts them back. | session-store.ts:376-389 | SS › clears entries and the active turn but keeps metadata | yes | pure-unit | KEEP (+ restore row; restore untested at store level) |
| ST-108 | Local title/color overrides persist, notify and update badges. Blank values are ignored. | session-store.ts:123-150 (:126, :145 uncov) | SS › stores and persists local session title overrides, notifies listeners, and updates badges (#33) | yes | pure-unit | KEEP + blank rows |
| ST-109 | `setSessionRole` clears parentSessionId for non-builders. `setSessionMetaBatch` mirrors role and parentSessionId. | session-store.ts:200-240 | SS › setSessionRole clears parentSessionId for non-builder roles and setSessionMetaBatch mirrors role/parentSessionId | yes | pure-unit | KEEP |
| ST-110 | The in-memory meta store keeps sibling fields when color is cleared. persistSettings emits localMeta. | session-store.ts:590-610 | SS › in-memory meta store preserves sibling fields on color clear and emits localMeta on persistSettings | yes | pure-unit | KEEP |
| ST-111 | Badge summary `firstPrompt` comes from the first visible user prompt and is cached and updated. | session-store.ts:292, :640 | SS › populates firstPrompt on BadgeSummary from the first user prompt and updates cache when added | yes | pure-unit | KEEP |
| ST-112 | `setAccountTier` keeps the last tier on null. `markAllLoggedOut`, `touchSessionActivity`, `getAgyNewSessionBaseline`. | session-store.ts:250-290 | indirect: PR, tests/ui/slash-routing.test.ts | partly | pure-unit | NEW: account/agent info small it.each (gap) |
| ST-113 | `flushActive` has **no callers in src** (dead code). | session-store.ts:505 | none | n/a | n/a | delete the code, no test |
| ST-114 | `unwrapSessionUpdate` `{update:{…}}` envelope branch is unreachable: client.ts:632 passes `notification.update`. | session-updates.ts:427-437 | none | n/a | n/a | simplify the code, no test |

### Tool calls, diffs, task steps and subagents

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-120 | `parseToolCall` reads args/rawInput/record.rawInput, kind, locations, exit code and title fallback to rawInput.toolSummary. | src/store/tool-call-model.ts:32, :165 | AF › parses a successful run_command from the 1.5.25 fixture; AF › keeps a non-zero exit code (agy reports status completed); AF › parses write_file locations, kind and diff paths; AF › parses update_steps as a plain tool record; AF › falls back to rawInput.toolSummary | yes | fixture replay | NEW: AF fixture replay tool-calls-1.5.25 (it.each over fixture updates) |
| ST-121 | Merge semantics over an existing record. A missing toolCallId reuses the existing id. | tool-call-model.ts:165-200 (:170 uncov) | AF › merges updates over an existing record | yes | pure-unit | KEEP |
| ST-122 | Malformed payloads never throw. | tool-call-model.ts:165 | AF › tolerates malformed payloads without throwing | yes | pure-unit | KEEP (it.each) |
| ST-123 | Diffs: paths deduped. Over 64,000 chars, ops are precomputed and collapsed, capped at 250 plus a "… +N more" line. | tool-call-model.ts:76-125 (:86, :97 uncov) | SS › captures bounded tool call diffs and precomputes oversized diffs above 64KB | yes | pure-unit | KEEP + NEW row: >250 ops truncation line (gap) |
| ST-124 | Subagent role: invoke_subagent, run_workflow, swarm (action add only). Role order: args.Role, TypeName, name, toolSummary, title. | tool-call-model.ts:128-160 (:143, :157 uncov) | AF › takes the role from args.Role in the 1.5.25 invoke_subagent fixture; AF › falls back to TypeName, toolSummary and title; AF › returns null for non-subagent tools; AF › extracts swarm worker roles from swarm-live.json and skips action: title | yes | pure-unit + fixture | NEW: extractSubagent it.each (incl. args.name row) |
| ST-125 | Step status mapping: done/completed→done, in_progress, failed, skipped, cancelled, else pending. | src/store/task-steps.ts:5 | AF › maps unknown statuses to pending and falls back to rawInput; AF › maps cancelled and degrades unknown or malformed step statuses safely to pending; SS › preserves failed, skipped, and cancelled statuses and tolerates malformed updates | yes | pure-unit | NEW: mapStatus it.each |
| ST-126 | Step id and description are preserved when non-empty. | task-steps.ts:22-24 (uncov) | none | yes | pure-unit | row in ST-125 (gap) |
| ST-127 | Plan entries render as steps. Empty steps clear the dock. Other tools are ignored. | task-steps.ts:32-60 | AF › maps plan entries; AF › empty steps clear the dock; plan updates render as done; AF › ignores other tools and malformed payloads | yes | pure-unit | KEEP 2 |
| ST-128 | The checklist freezes at turn end. Turn 2 starts fresh. resetTranscript clears. Replay keeps each turn's last checklist once. | task-steps.ts:62; session-updates.ts:173 | AF › tracks the real agy fixture and freezes the last checklist at turn end; AF › turn 2 starts fresh and turn 1's frozen block is unchanged; resetTranscript clears; AF › replayed history keeps each turn's last checklist once; AF › restores checklist blocks on session/load replayUpdates; AF › maps every status from task-steps-live.json and freezes them at turn end | yes | fixture replay | NEW: AF fixture replay task-steps-live (live + replay) |
| ST-141 | User text is stored without terminal escapes (live `beginTurn`, replayed `user_message_chunk` with split sequences held across chunks, session titles); agy still receives the prompt byte for byte. | session-transitions.ts `applyBeginTurn`, session-updates.ts `userMessageChunk`, session-title.ts | SS › escape rows (beginTurn, replayed chunks it.each, title); protocol › sends a prompt with terminal escapes to agy byte for byte and shows it clean | yes | pure-unit + fake | KEEP |
| ST-142 | Tool output keeps its first and last 2,048 characters with the cut offset (no lone surrogates, a partial OSC payload dropped); the command is parsed from the tool input; both survive partial updates. A diff over the memory cap keeps 250 ops and counts the omitted ones. | tool-call-model.ts `boundResultText`, `parseCommand` | SS › bounds, update and replacement rows; SS › a diff over the memory cap | yes | pure-unit | KEEP |


## 5. Approvals, permission mode and questions

Permission requests and the permission modal, Shift+Tab permission mode, `ask_question` parsing, the picker and its lifecycle.

Owner test files: `tests/ui/pickers-and-modals.test.tsx`; `tests/e2e/tui-acp.test.tsx` (approvals scenario); `tests/store/session-store.test.ts`; `tests/acp/protocol.test.ts` (PermissionBroker). Rows: 23.

### Permission requests and the permission modal

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-101 | normalizePermissionContent keeps text/diff content | session-config.ts:245 | P › handles permissions, cancelTurn… | yes | unit | P › handles permissions… |
| ACP-102 | PermissionBroker: aborted signal / invalid params → cancelled; invalid options filtered; abort while pending clears the modal. Since PR #2, overlapping requests queue in arrival order. | src/acp/permissions.ts:20-105 | P › cancels an already-aborted permission without creating a pending prompt; P › handles permissions, cancelTurn… | yes | unit | NEW: PermissionBroker table (abort-while-pending verified) |
| UIP-205 | agy's `CommandLine` (and `command`, `cmd`) shows as the command; any other command key stays under Input | src/ui/permission-details.ts (inputToLines) | `tests/ui/pickers-and-modals.test.tsx` › shows agy's CommandLine as the command… | yes | U | same |
| UIP-175 | Full command / input / text content wrapped to width, rows concatenate back to the source (wide Unicode, whitespace kept) | permission-details.ts:405-490 | PM-01, PM-02 | yes | U | T-PERMTEXT (it.each: long command, wide Unicode, JSON input) |
| UIP-176 | Long diff lines with colored spans wrap without losing text or spans | permission-details.ts:371-400, 477-484 | none (sliceSpansForPieces uncovered) | yes | U | T-PERMTEXT row (gap) |
| UIP-177 | Diffs: minimal line diff, removals before additions, context collapse | permission-details.ts:124-220, diffLines | PM-03, PM-04 | yes | U | T-DIFF |
| UIP-178 | PgDn/PgUp scroll with above/below indicators; Home/End jump | PermissionModal.tsx:87-96 | PM-04 (PgUp/PgDn only) | yes | C | T-PERMKEYS (gap: Home/End) |
| UIP-179 | ↑/↓ cycle options (wrap); Enter resolves selected option; Esc → cancelled + session/cancel | PermissionModal.tsx:82-118, use-session-actions.ts:171-191 | TA-12 (Enter on first, Esc) | yes | C + A | T-PERMKEYS (gap: ↑/↓) + C4 |
| UIP-180 | Modal rows equal the layout budget, title wraps (not truncated) at narrow widths | PermissionModal.tsx, use-layout-budget.ts | PM-06, PM-07, OT (chrome 50x16) | yes | C | T-PERMROWS |
| UIP-181 | App passes precomputed detail lines | App.tsx (buildPermissionDetailLines) | PM-05 | yes | C | T-PERMKEYS prop row |
| UIP-182 | `computeToolDiffStats` export | permission-details.ts:222-245 | none | n/a | — | dead code: no caller in src or tests; delete |

### Permission mode

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-098 | Shift+Tab cycles the permission mode; overlapping presses ignored; never while an approval is pending | use-session-actions.ts:140-170, PromptInput.tsx:578-581 | TA-12, TA-13 | yes | A | C4 (pending) + C1 (cycle, overlap) |

### ask_question

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-094 | A pending ask_question with valid questions at end_turn → waiting_input with hideNumberedChoices. Invalid questions do not. markAnswered and restoreChoices work. | session-transitions.ts:150-160, :217-246 | SS › handles ask_question lifecycle including restoreAskQuestionChoices and markAskQuestionAnswered; SS › does not enter waiting_input if ask_question has invalid or missing questions | yes | pure-unit | KEEP lifecycle; MERGE invalid into extractQuestions table |
| ST-095 | Only the latest ask counts. | src/store/ask-question.ts:50-75 | SS › only the latest ask counts: a newer answered ask masks an older pending one | yes | pure-unit | KEEP |
| ST-129 | `extractQuestions` reads args first, then rawInput. Any malformed item → undefined. `is_multi_select` is kept. Tool detection falls back to the title. | src/store/ask-question.ts:4-40 (:15, :33 uncov) | SS › extractQuestions accepts args or rawInput and rejects malformed options | yes | pure-unit | KEEP as it.each (+ title-only row) |
| UIP-185 | Hides agy's numbered text; single-select Enter submits the option text only | AskQuestionPicker.tsx:100-117 | PM-08, TA-12 | yes | C + A | T-ASK row + C4 |
| UIP-186 | Multi-select Space toggles, Enter joins with ", "; multiple questions joined by newline | AskQuestionPicker.tsx:84-99, 154-167 | PM-09 | yes | C | T-ASK rows |
| UIP-187 | "Other": typing on the Other row starts editing; Enter submits verbatim; Backspace edits; ↑/↓ leave editing | AskQuestionPicker.tsx:104-111, 129-153, 170-178 | PM-10 | yes | C | T-ASK rows |
| UIP-188 | Multi-select + Other text combined; Enter on empty Other in multi starts editing | AskQuestionPicker.tsx:67-92 | none (lines 70-77, 91-98 uncovered) | yes | C | T-ASK rows (gap) |
| UIP-189 | Other ignores SGR mouse bytes and control chars | AskQuestionPicker.tsx:139-153 | PM-11 | yes | C | T-ASK row |
| UIP-190 | Esc dismisses: choices restored in chat, status back to idle | AskQuestionPicker.tsx:285, use-session-actions.ts:208-216 | PM-13, PM-14 (component) | yes | A | C4 row (App path uncovered) |
| UIP-191 | Options windowed to terminal height | AskQuestionPicker.tsx:64-66 | PM-12 | yes | C | T-ASKWIN |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-015 | D-374 | Render precedence: open overlay > permission modal > ask_question picker (modal outside OverlayHost) | src/ui/App.tsx:861-885 | none | yes / app (pending permission + pending ask; open /model) | uiprompt C4 "approvals and ask_question": add step "permission and ask both pending → permission first, ask after answer" |


## 6. Prompt editing, history and selection

Keys and editing in the prompt box, vertical navigation, prompt history and Ctrl+R, selecting and copying prompt text with keys or the mouse.

Owner test files: `tests/ui/prompt-input.test.tsx`; `tests/e2e/tui-acp.test.tsx` (editing session). Rows: 41.

### Editing keys

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-001 | Printable keys insert at the cursor; private-use chars stripped from typed/pasted text | src/ui/PromptInput.tsx:740-756, src/ui/prompt-editing.ts:64 | PI-33 (typed `[Image #1]` stays text) | yes | C | T-EDIT row + T-CHIP row |
| UIP-002 | Enter submits trimmed-non-empty text verbatim; whitespace-only is not sent | PromptInput.tsx:562-576 | PI-03, PI-13, many | yes | C | T-EDIT (every row ends in Enter) |
| UIP-004 | `\`+Enter replaces the backslash with a newline | PromptInput.tsx:541-559 | PI-14 | yes | C | T-EDIT |
| UIP-005 | Alt+Enter inserts a newline | PromptInput.tsx:536-539 | PI-14, PI-54 | yes | C | T-EDIT |
| UIP-006 | Shift+Enter inserts a newline: kitty `CSI 13;2u`, xterm `CSI 27;2;13~` (via raw stdin listener, Ink drops it), raw LF `\n` | PromptInput.tsx:53-63, 457-459, 527-534 | PI-52, PI-50 (LF) | yes | C | T-EDIT rows + T-SEQ |
| UIP-007 | Kitty key-release events (`:3u`) are ignored | PromptInput.tsx:474-481 | PI-50, PI-51, PI-52 | yes | C | T-TURNKEYS rows |
| UIP-008 | Bracketed paste inserted verbatim with CRLF/CR normalized to LF | PromptInput.tsx:758-767, prompt-editing.ts:38 | PI-15 | yes | C | T-EDIT row |
| UIP-009 | Non-bracketed multi-char chunk is treated as a paste (path detection) | PromptInput.tsx:749-752 | PI-05 (indirect) | yes | C | T-PASTE row |
| UIP-010 | `?` on empty input opens /help and is not inserted; on non-empty input it is inserted | PromptInput.tsx:728-738 | PI-18 | yes | C (+A for help text) | T-EDIT row + C1 (help shows in chat) |
| UIP-011 | `←` on empty input with no selection opens the Agents view | PromptInput.tsx:710-720, prompt-editing.ts:395 | PI-63 (negative), TA-18 | yes | A | C1 (positive), T-EDIT row (Ctrl+Left on empty does not open) |
| UIP-012 | Ctrl+A / Ctrl+E move to start/end of the current line | prompt-editing.ts:420-424 | PI-59 | yes | C | T-EDIT |
| UIP-013 | Ctrl+U kills to line start (drops killed chips) | prompt-editing.ts:425 | PI-60 | yes | C | T-EDIT + T-CHIP |
| UIP-014 | Ctrl+K kills to line end, keeps the newline | prompt-editing.ts:427 | PI-61 | yes | C | T-EDIT |
| UIP-015 | Ctrl+W, Alt+Backspace, Ctrl+Backspace delete the previous word (chip as one unit) | prompt-editing.ts:412-413, 429 | PI-62 | partly (see TEST_WATCHLIST.md: `^H` form deletes one char) | C | T-EDIT rows (Ctrl+W, Alt+Bksp, kitty `CSI 127;5u`) |
| UIP-016 | Forward Delete removes the char at the cursor, no-op at end | prompt-editing.ts:416-418 | PI-45 | yes | C | T-EDIT |
| UIP-017 | Ctrl+Left/Right and Alt+B/F jump by word | prompt-editing.ts:388-390, 402-404, 437-444 | PI-63 | yes | C | T-EDIT |
| UIP-018 | Shift+Left/Right extend a selection; typing or Backspace replaces it; plain arrows collapse to its edge | prompt-editing.ts:391-409, 336 | PI-64, PI-66 | yes | C | T-EDIT rows |
| UIP-019 | Ctrl+Shift+Left/Right select by word | prompt-editing.ts:388-390 | none (verified working , see TEST_WATCHLIST.md) | yes | C | T-EDIT row (prototype passes) |
| UIP-020 | Shift+Up/Down select across lines; at the first/last line they extend to 0/end | PromptInput.tsx:588-627 | PI-65, PI-72 | yes | C | T-VNAV rows |
| UIP-021 | Esc clears a selection when idle (does not cancel) | PromptInput.tsx:501-504 | PI-66 | yes | C | T-EDIT row |
| UIP-022 | SGR mouse byte sequences never insert characters | PromptInput.tsx:744-748 | PI-58 | yes | C | T-EDIT row |
| UIP-023 | Placeholder (default and custom prop) | PromptInput.tsx (render) | PI-17 | yes | C | T-CHROME row (custom only; default text is copy) |
| UIP-024 | Border label drawn in the top border at the same width; dropped when too narrow | PromptInput.tsx:792-797 | PI-22, PI-23 | yes | C | T-CHROME |
| UIP-025 | `restore()` fills only an empty input (text + chips); `pendingDraft` is consumed once | PromptInput.tsx:283-318 | PI-47, OT-07 | yes | C | T-RESTORE |
| UIP-026 | `clear()` empties draft + images and invalidates in-flight clipboard reads | PromptInput.tsx:299-307 | PI-28, PI-41 | yes | C | T-RACE |
| UIP-027 | Prompt input disabled (no keys handled) while any overlay is open | App.tsx:902, overlay.ts:20 | PI-70 (disabled), TE draft guard | yes | A | C1 row |

### Vertical navigation, history and Ctrl+R

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-030 | ↑/↓ move one visual (soft-wrapped) row, accounting for border/padding/gutter (cols-6) | PromptInput.tsx:598-622, prompt-wrap.ts:154 | PI-53 | yes | C | T-VNAV |
| UIP-031 | Sticky visual column across shorter lines | prompt-wrap.ts:154-181 | PI-54 | yes | C | T-VNAV |
| UIP-032 | `[Image #N]` chips count with their visual width; innerWidth clamped ≥1 | PromptInput.tsx:609-616, prompt-wrap.ts:34 | PI-55, PI-56 | yes | U + C | T-WRAP + T-VNAV row |
| UIP-033 | ↑ on first line jumps to 0; ↓ on last line jumps to end (before history) | PromptInput.tsx:628-631, 688-696 | PI-71 | yes | C | T-VNAV |
| UIP-035 | ↑/↓ at boundary cycle history; ↓ past newest restores the saved draft incl. chips | PromptInput.tsx:632-687 | PI-74, PI-76 | yes | C | T-HIST |
| UIP-036 | Multi-line text navigates lines before history; Shift+↑/↓ never touch history | PromptInput.tsx:623-627 | PI-75 | yes | C | T-HIST |
| UIP-037 | History entries come from local history (cwd-filtered) merged with session prompts; submit records the prompt | App.tsx:535, use-prompt-submission.ts:367-370 | none at App level (store-level: persistence tests) | yes | A | C1 (submit, then ↑ recalls it) |
| UIP-038 | Ctrl+R opens inline reverse search; typing filters (case-insensitive, newest first, deduped) | use-history-search.ts:30-50, 113-121 | PI-77 | yes | C | T-CTRLR |
| UIP-039 | Ctrl+R again cycles matches; Enter accepts; Esc restores the saved draft | use-history-search.ts:89-105 | PI-77 | yes | C | T-CTRLR |
| UIP-040 | Ctrl+G cancels the search (not force-send); Enter with no match restores the draft; Backspace edits the query | use-history-search.ts:81, 93-98, 106-110 | none (lines 108, 124-141 uncovered) | yes | C | T-CTRLR rows (gap) |
| UIP-206 | A draft sent from the Agents view is recorded in prompt history under the new session's cwd once it is sent: a failed creation records nothing, a failed send keeps the entry, a sessionless local slash command records nothing. | use-agents-draft.ts, use-prompt-submission.ts `recordPromptHistory` | TA › prompt history recall (Agents drafts, Ctrl+R and sibling isolation) | yes | A | KEEP |

### Selection and copy

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-045 | Ctrl+Shift+C copies the selection: Ink ctrl+shift+c, kitty `CSI 99;6u`/`67;6u`, xterm `CSI 27;6;67~`/`27;6;99~` (raw listener) | prompt-editing.ts:367-375, PromptInput.tsx:461-463, 700-703 | PI-64, PI-65, OT-02 | yes | C | T-COPY + T-SEQ |
| UIP-046 | Copied text expands chips to `[Image #N]` labels | PromptInput.tsx:428-431 | none explicit | yes | C | T-COPY row |
| UIP-047 | Copy failure with the default writer reports via onAttachError | PromptInput.tsx:437-440 | none (uncovered) | yes | C | T-COPY row (inject rejecting writer) |
| UIP-048 | Mouse: click positions cursor; drag selects (forward/backward/multiline); release auto-copies | prompt-mouse-selection.ts:45-196, prompt-wrap.ts:183-258 | PI-68, PI-69 | yes (SGR bytes) | U + C | T-WRAP + T-MOUSE |
| UIP-049 | Mouse respects top border offset when a border label is shown, chips atomic, Esc cancels a drag, disabled/mouseEnabled=false ignore | prompt-mouse-selection.ts:82-169 | PI-70 | yes | C | T-MOUSE rows |


## 7. Clipboard, images and file mentions

Clipboard read/write backends and OSC 52, pasted image paths and image chips, `@` file and folder mentions and the workspace file listing.

Owner test files: `tests/input/clipboard-images.test.ts`; `tests/input/workspace-and-util.test.ts`; `tests/ui/prompt-input.test.tsx` (paste and chip tables). Rows: 39.

### Clipboard backends and OSC 52

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| IN-001 | POSIX image read uses wl-paste when WAYLAND_DISPLAY is set, xclip when DISPLAY is set, both if neither. ENOENT falls through to the next candidate. | src/input/clipboard.ts:52-57, :198-245 | CI › reads a PNG with wl-paste on Wayland; CI › reads a PNG with xclip on X11; CI › falls back to xclip when wl-paste is not installed or fails | yes | pure-unit (injected run) | NEW: per-platform clipboard matrix |
| IN-002 | The discovered backend is cached per env key (not on darwin/win32). | clipboard.ts:207-223 (:209 uncov) | CI › reuses the discovered clipboard backend for later reads in the same environment | yes | pure-unit | KEEP |
| IN-003 | Read error classes: maxBuffer→too_large, EACCES/EIO/killed/SIGTERM→failed, other→no_content, none found→no_tool. | clipboard.ts:184 | CI › reports typed codes for missing tools and unsupported clipboard content; CI › reports a missing image when the tool runs but the clipboard holds no PNG | yes | pure-unit | matrix rows |
| IN-004 | Error priority across fallbacks: hard errors beat no_content, and too_large is sticky. | clipboard.ts:262-292 | CI › preserves hard errors like maxBuffer and timeout when fallback does not succeed; CI › preserves %s when the alternate backend has no content | yes | pure-unit | matrix rows |
| IN-005 | PNG signature is required. The 20 MB cap applies to data and to maxBuffer. | clipboard.ts:48-50, :298-330 | CI › refuses clipboard images over 20 MB, including when the reader hits maxBuffer; CI › enforces MAX_IMAGE_BYTES, rejects non-PNG, and uses macOS-specific no_tool messages; CI › reads PNG image via base64 stdout and enforces PNG signature and size | yes | pure-unit | KEEP the 20 MB test (it.each over platform) |
| IN-006 | macOS: pngpaste, then osascript (base64). Text via pbpaste/pbcopy. | clipboard.ts:71-78 | CI › reads a PNG image with pngpaste first and falls back to osascript on ENOENT or failure; CI › reads and writes UTF-8 text with pbpaste and pbcopy | yes; real binaries no | pure-unit (+ fake bin) | matrix rows |
| IN-007 | Windows: powershell.exe, then pwsh. Image is base64. Text is UTF-8. | clipboard.ts:80-98 | CI › reads and writes UTF-8 text with powershell.exe and falls back to pwsh on ENOENT; CI › reads PNG image via base64 stdout and enforces PNG signature and size | yes; real no | pure-unit | matrix rows (stop asserting the PowerShell script text) |
| IN-008 | Text read on Wayland uses `--no-newline`. xclip fallback on ENOENT. Empty → error. | clipboard.ts:335 | CI › reads UTF-8 text with wl-paste --no-newline on Wayland; CI › reads UTF-8 text with xclip on X11 and falls back from wl-paste on ENOENT; CI › throws ClipboardImageError when clipboard is empty or no tool is installed | yes | pure-unit | matrix rows |
| IN-009 | `readClipboardContent`: image first, then text. too_large is rethrown. | clipboard.ts:362 | CI › returns { kind: 'image', image } when an image is on the clipboard; CI › falls back to { kind: 'text', text } when image read fails and text is present; CI › throws when both image and text fail or when image exceeds 20 MB | yes | pure-unit | one it.each |
| IN-010 | Write: wl-copy / xclip -selection clipboard. ENOENT falls through. Both ENOENT → no_tool with an install hint. | clipboard.ts:404-434 | CI › writes text with wl-copy when WAYLAND_DISPLAY is set; CI › writes text with xclip -selection clipboard when only DISPLAY is set; CI › falls back to xclip when wl-copy fails with ENOENT; CI › throws ClipboardWriteError with install hint when both fail with ENOENT | yes | pure-unit | matrix rows |
| IN-011 | OSC 52 fallback with tmux DCS wrapping. Default writer only when stdout is a TTY. | clipboard.ts:382-400 (:389 uncov) | CI › falls back to OSC 52 (and tmux DCS passthrough) when native tools are unavailable | yes | pure-unit | KEEP |
| IN-012 | A non-ENOENT write failure with no OSC writer throws `Failed to copy to clipboard: …`. | clipboard.ts:425-432 (uncov) | none | yes (verified with fake xclip, see TEST_WATCHLIST.md) | pure-unit | matrix row (gap) |
| IN-013 | `defaultWriteRunner` resolves on exit even if a background child holds stdio, rejects on non-zero exit, survives EPIPE, and kills after 5 s. | clipboard.ts:126-170 (:132, :143-148, :161 uncov) | CI › resolves when the command exits even if a background child keeps stdio open (xclip); CI › rejects on a non-zero exit and survives EPIPE on a command that ignores stdin | yes | real subprocess | KEEP both |
| IN-014 | `defaultRunner` (real execFile, maxBuffer, 5 s timeout) reads stdout as a Buffer. | clipboard.ts:116 (uncov) | none | yes (verified with fake bin, see TEST_WATCHLIST.md) | fake binary on PATH | NEW: real-runner smoke with fake xclip (skipIf win32) |
| UIV-185 | OSC 52 clipboard fallback, DCS-wrapped under tmux (other area: src/input/clipboard.ts:380-397) | src/input/clipboard.ts:380 | tests/input/clipboard-images.test.ts (input area) | sequence yes; real clipboard no | PU | input area (see TEST_WATCHLIST.md, possible bug) |

### Images and pasted paths

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| IN-015 | `parsePastedPath` accepts quoted, shell-escaped, `file://`, `~/`, `./`, `../`, Windows drive, UNC, `~\`, `.\` paths. Rejects ordinary text and multi-line input. A malformed `file://` gives null. | src/input/image-path.ts:36-80 (:61, :65, :73 uncov) | CI › accepts absolute, home, relative and file:// paths, quoted or shell-escaped; CI › parses Windows drive, UNC, relative, tilde, and file:// paths without corrupting backslashes; CI › recognizes quoted Windows drive and UNC paths on non-Windows platforms; CI › rejects ordinary text and multi-line pastes | yes | pure-unit | NEW: parsePastedPath it.each (accept + reject tables) |
| IN-016 | MIME comes from magic bytes (PNG, JPEG, WebP). The extension only marks a candidate. Truncated headers give null. | image-path.ts:13, :127 | CI › identifies PNG, JPEG and WebP by magic bytes; CI › returns null for plain text and truncated headers; CI › uses the detected MIME type instead of the extension; CI › rejects non-image bytes masquerading as an image | yes | pure-unit | detectImageMimeType it.each |
| IN-017 | Sync and async loading of a pasted path. Missing file, directory or other extension → null. A read error → ClipboardError. | image-path.ts:132-195 (:144, :147, :153, :187 uncov) | CI › loads .png, .jpg/.jpeg and .webp files with the right MIME type; CI › loads pasted image paths asynchronously and returns null for non-image text; CI › returns null for missing files, directories and other extensions | yes | fs-in-tmpdir | NEW: imageFromPastedText sync/async it.each |
| IN-018 | `imagesSupported === false` → throws without reading the file. | image-path.ts:132 | CI › does not read the file when images are unsupported | yes | fs-in-tmpdir | KEEP |
| IN-019 | 20 MB cap checked at stat and again after read (TOCTOU). | image-path.ts:91-115 | CI › refuses a pasted image file over 20 MB without reading it; CI › re-verifies buffer length after readFile to guard against TOCTOU growth | yes | fs-in-tmpdir | KEEP both |
| UIP-055 | Ctrl+V reads the clipboard: image → chip, text → inserted (with image-path detection), error → onAttachError, input untouched | PromptInput.tsx:322-363, 705-708 | PI-29, PI-35, PI-36, PI-37, PI-38 | yes | C | T-PASTE |
| UIP-056 | No image support: Ctrl+V does not read the image clipboard and reports "unsupported" | PromptInput.tsx:323-326, 342-346 | PI-34, PI-38 | yes | C | T-PASTE row |
| UIP-057 | Empty bracketed paste triggers the clipboard image read | PromptInput.tsx:760-764 | PI-44 | yes | C | T-PASTE row |
| UIP-058 | Single pasted image path (quoted/escaped) attaches as a chip; without support it pastes as text + explains | PromptInput.tsx:365-397 | PI-39, PI-40 | yes | C | T-PASTE rows |
| UIP-059 | Chip numbering `[Image #N]` restarts after send; image-only send has text "" | prompt-editing.ts:138-193 | PI-30 | yes | C | T-CHIP row |
| UIP-060 | Chip is atomic: Backspace/Delete remove chip + image; ←/→ jump over it; Ctrl+W/Ctrl+U/selection treat it as a unit | prompt-editing.ts:43-65, 276-330 | PI-31, PI-32, PI-46, PI-60, PI-62, PI-66 | yes | C | T-CHIP |
| UIP-061 | Sent attachments: text stripped of chips, `displayText` with labels, `imagesFirst` when prompt starts with a chip | prompt-editing.ts:170-193, PromptInput.tsx:398-407 | PI-29, PI-33, PI-56 | yes | C (+A wire order) | T-CHIP + C1 (wire: image block before text) |
| UIP-062 | Late clipboard/path results are dropped after clear, submit, slash run, Ctrl+C | PromptInput.tsx:247, 301, 336-339, 377 | PI-28, PI-41, PI-42, PI-43 | yes | C | T-RACE |

### @ file mentions and the workspace file list

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| IN-020 | `findActiveMention`: @ at start or after whitespace, empty query, quoted `@"…"` with spaces. Null for email, mid-word @, or after a closing space. | src/input/workspace-files.ts:45 | WU › finds mention at start of input; WU › finds mention after whitespace; WU › finds empty query right after @; WU › keeps a quoted mention with spaces active for folder drill-down; WU › returns null for email addresses and mid-word @; WU › returns null after a space closes the mention | yes | pure-unit | NEW: findActiveMention it.each |
| IN-021 | `formatMentionInsertion`: dirs get a trailing slash and no space; files get a trailing space; paths with whitespace are quoted. | workspace-files.ts:81 | WU › formats directories with trailing slash and no space; WU › formats files with trailing space; WU › quotes paths containing whitespace | yes | pure-unit | NEW: formatMentionInsertion it.each |
| IN-022 | `filterWorkspaceEntries`: a trailing `/` surfaces direct children first; a leading quote is stripped; an empty query with a limit slices. | workspace-files.ts:93-139 (:100 uncov) | WU › surfaces direct children first when query ends with /; WU › strips a leading quote when filtering; WU › filters 10,000 paths in a single fast pass for empty and multi-character queries | yes | pure-unit | it.each + REWRITE perf |
| IN-023 | Git listing applies inherited Git variables only when `GIT_DIR` has a work tree of its own (`GIT_WORK_TREE` or `core.worktree`; `GIT_DIR` alone is ignored) and it contains the folder (shared row table with ACP-142, `tests/helpers/git-override-rows.ts`). `ls-files --cached --others --exclude-standard`, so .gitignore is respected. Parent dirs are included. `.git` and node_modules are skipped. | workspace-files.ts, acp/workspace.ts `gitEnvForFolder` | WU › applies inherited Git variables only when their work tree contains the folder: $row; subprocess-policy › groups the folder under the work tree only when it contains the folder: $row… and respects .gitignore, skips .git and node_modules, and includes parent dirs in a git repo | yes | fs-in-tmpdir + git | KEEP |
| IN-024 | Readdir fallback in a non-git dir: BFS in batches of 16, skips .git and node_modules, deadline, symlinks not followed. | workspace-files.ts:224-295 (:247, :253, :264, :280 uncov) | WU › falls back to readdir in a non-git dir and still skips .git and node_modules; WU › unrefs readdir timeout timers and skips launching a batch when deadline has expired | yes | fs-in-tmpdir | KEEP fallback; REWRITE the Date.now-count test; add a symlink row |
| IN-025 | Cache key is resolved root + maxEntries, TTL 5 s. Timed-out partial listings are not cached. A cache hit returns a copy. An empty root gives []. Never throws. | workspace-files.ts:296-340 (:301, :309, :334 uncov) | WU › uses maxEntries as part of the workspace cache key; WU › uses the resolved workspace root as part of the cache key; WU › does not cache a timed-out partial listing | yes | fs-in-tmpdir | merge the 2 cache-key tests; KEEP timed-out; add copy/empty-root rows |
| IN-026 | maxEntries cap applies to the git listing too. | workspace-files.ts:170, :183 (uncov) | none | yes | fs-in-tmpdir | row in the cache-key it.each |
| UIP-079 | `@` opens a fuzzy file/dir dropdown (not for emails); Tab/Enter insert `@path ` (dirs: `@dir/` and stay open filtered); Esc dismisses | use-prompt-dropdown.ts:330-367, src/input/mentions | PI-24, PI-25, PI-26, PI-27 | yes | C | T-MENTION |
| UIP-080 | Mention with spaces is quoted | input/mentions (formatMentionInsertion) | OT (workspace-and-util) | yes | U | other area (input) |
| IN-027 | `listWorkspaceEntries` returns a listing with `complete` and `source`; a capped git listing keeps the eligible files past the cap in `rest`; a file that fits without its parents makes it incomplete; readdir is incomplete only when it skipped work. | workspace-files.ts `buildEntriesFromFiles`, `listViaReaddir` | WU › buildEntriesFromFiles rows (10,001 paths, exactly full, missing parent, skipped segments); WU › marks a capped git listing incomplete…; WU › marks a readdir listing incomplete only when it skipped work | yes | U + fs-in-tmpdir | KEEP |
| IN-028 | Over a partial git listing `@` ranks exact paths, exact file names, fuzzy matches, then the shortest substring matches from the rest (bounded selection, at most 50, no duplicates). Folder queries prioritize direct children; a complete listing matches as before. | workspace-files.ts `matchWorkspaceListing` | WU › matching a partial listing it.each | yes | U | KEEP |
| IN-029 | An exact-path probe for a readdir listing that stopped early finds files and folders and rejects empty, absolute, drive, `.`/`..`, skipped and managed-worktree paths, aliases into skipped folders and symlink escapes. | workspace-files.ts `probeWorkspacePath` | WU › probeWorkspacePath rows | yes | fs-in-tmpdir | KEEP |
| UIP-207 | The `@` dropdown uses the one matcher for render and keys, runs one probe at a time (newest waiting key kept, stale answers dropped) and says when a miss comes from an incomplete index. | use-prompt-dropdown.ts | PI › @ mentions over a partial index (late git match + Tab, partial vs complete miss, held probes across edits, Esc, refresh and root changes) | yes | C | KEEP |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-009 | D-173 | OSC 52 refused above 100 KB (falls through to ClipboardWriteError) | src/input/clipboard.ts:380, :392 | tests/input/clipboard-images.test.ts › falls back to OSC 52 (and tmux DCS passthrough) when native tools are unavailable | yes / pure | keep (owner of IN-011); add cap to IN-011's row |
| X-021 | D-507 | Ctrl+V on the no-session screen still gives feedback (attach or "unsupported" banner) | src/ui/App.tsx:806-807 (no-session PromptInput wires `imagesSupported` + `onAttachError`) | none | yes / app | uiprompt C1 "editing session": add no-session Ctrl+V step, or uiview C3 AGENTS-SCENARIO |


## 8. Running turn, queue and force-send

What keys do while a turn runs: Esc and Ctrl+X cancel, the prompt queue, ↑ recall from the queue, force-send, failed sends.

Owner test files: `tests/ui/prompt-queue.test.tsx`; `tests/ui/prompt-input.test.tsx` (turn-key table). Rows: 16.

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-003 | Enter on a fully empty input calls onSubmitEmpty (queue resume) | PromptInput.tsx:567-570 | PQ-02 | yes | A | C3 |
| UIP-034 | ↑ on empty prompt pops the newest queued prompt first (precedence over history) | PromptInput.tsx:593-601 | PI-57, PI-73, PQ-03 | yes | A | C3 |
| UIP-085 | Esc while running: first closes a dropdown, else cancels the turn (`session/cancel`), shows "Interrupting…", keeps the draft | PromptInput.tsx:497-509, use-prompt-submission.ts:427-441 | PI-16, PQ-07 | yes | C + A | T-TURNKEYS + C3 |
| UIP-086 | Esc when idle never cancels | PromptInput.tsx:505 | PI-16 | yes | C | T-TURNKEYS row |
| UIP-087 | Ctrl+X cancels while running even with a dropdown open; no-op idle | PromptInput.tsx:511-516 | PI-48, PQ-08 | yes | C + A | T-TURNKEYS + C3 |
| UIP-088 | Ctrl+G / Ctrl+Enter (Ink, kitty `CSI 13;5u`, keypad `57414`, lock modifiers, xterm `27;5;13~`) force-send the draft with attachments; empty + running sends "" (queue head) | PromptInput.tsx:409-420, 518-525, 453-456 | PI-49, PI-50, PI-51, PQ-09, PQ-10, PQ-11 | yes | C + A | T-TURNKEYS + T-SEQ + C3 |
| UIP-089 | Ctrl+Shift+G does not force-send | PromptInput.tsx:519 | PI-51 | yes | C | T-TURNKEYS row |
| UIP-090 | Enter while a turn runs queues the prompt in memory (verbatim, no wrapper) | use-prompt-submission.ts:375-378, use-prompt-queue.ts:208-215 | PQ-01 | yes | A | C3 |
| UIP-091 | Queue drains one prompt per turn on `done`/`idle`, per session (background sessions drain independently) | use-prompt-queue.ts:12, 128-151 | PQ-01, PQ-04 | yes | A | C3 + KEEP PQ-04 |
| UIP-092 | Queue pauses on interrupt/error/failed send; Enter on empty resumes | use-prompt-queue.ts:93-105, 227-237 | PQ-02, PQ-05, PQ-07 | yes | A | C3 |
| UIP-093 | A failed queued send goes back to the front and pauses with a banner | use-prompt-queue.ts:95-100, use-prompt-submission.ts:224-233 | PQ-05 | yes | A | C3 |
| UIP-094 | ↑ on empty pops the newest queued prompt into the input (restores chips; re-enqueues if the input refused it) | use-prompt-submission.ts:414-425 | PQ-03 | yes | A | C3 |
| UIP-095 | Force-send while busy cancels and waits for the turn to settle (no overlapping turns); a second force-send re-queues the earlier one; Esc/Ctrl+X drop a pending force-send | use-prompt-queue.ts:238-268, use-prompt-submission.ts:434 | PQ-12 | yes | A | C3 |
| UIP-096 | Pinned queue panel: count, ≤3 prompts, overflow row, "paused" | QueuedPrompts.tsx:8-52 | PQ-01, PQ-05, PQ-06 | yes | U + A | KEEP PQ-06 + C3 (regex only) |
| UIP-097 | A failed direct send restores draft + chips into the empty input with a banner | use-prompt-submission.ts:219-228, App onRestoreDraft | TA-13 | yes | A | C1 |
| UIP-099 | Quota refresh is notified after the active session finishes a turn | use-quota-after-turn.ts:1-27 | TA-15 | yes | A | C3 row (spy quotaManager) |


## 9. Slash commands and the slash menu

The `/` menu, routing local vs advertised commands, and what each local command does.

Owner test files: `tests/ui/slash-routing.test.ts`; `tests/e2e/tui-acp.test.tsx` (slash command matrix); `tests/ui/prompt-input.test.tsx` (slash menu keys). Rows: 39.

Routing rule: `/x` reaches agy only if agy advertised `x`. Mid-turn: local commands run at once; forwarded ones queue.

### Slash menu

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-070 | `/` opens a grouped menu Supergravity → agy → Skills; local wins over an advertised duplicate; unknown advertised → Skills | slash-commands.ts:52-101, 214-237 | SR-22, SR-23 | yes | U | T-SUGGEST |
| UIP-071 | Fuzzy match within groups; exact name hoisted to index 0 | slash-commands.ts:214-237 | SR-23, SR-24 | yes | U | T-SUGGEST |
| UIP-072 | `/mode` hidden from the menu (and an advertised `mode` suppressed) but still runs | slash-commands.ts:123-128, 171 | SR-25, PI-11 | yes | U + C | T-SUGGEST + T-SLASHMENU row |
| UIP-073 | Enter on a highlighted no-arg or picker command runs it immediately (never the partial text) and clears input | use-prompt-dropdown.ts:179-222 | PI-01, PI-02, PI-04, PI-05, PI-07 | yes | C | T-SLASHMENU |
| UIP-074 | Enter on a command with an argument hint inserts `/cmd ` and keeps editing | use-prompt-dropdown.ts:194-205 | PI-06 | yes | C | T-SLASHMENU |
| UIP-075 | Tab completes the highlighted command without submitting | use-prompt-dropdown.ts:224-255 | PI-08, PI-10 | yes | C | T-SLASHMENU |
| UIP-076 | ↑/↓ move the highlight; Enter/Tab use the arrow-highlighted row even when the input exactly matches another | use-prompt-dropdown.ts:257-322 | PI-09, PI-10, PI-57 | yes | C | T-SLASHMENU |
| UIP-077 | Esc dismisses the menu without changing text; the next keystroke reopens it; Enter after Esc submits the exact text | use-prompt-dropdown.ts:166-177 | PI-12, PI-21 | yes | C | T-SLASHMENU |
| UIP-078 | Menu shows at most 8 rows, shrinks with tight height, group headings only for visible groups | slash-menu-layout.ts:5, 108-153; PromptDropdown.tsx | PI-19, PI-20 | yes | C | T-DROPDOWN |

### Routing and commands

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-063 | Images refused on slash commands (incl. image-led advertised command), allowed for `/etc/hosts` | use-prompt-submission.ts:333-341 | TA-01 | yes | A | C2 rows |
| UIP-120 | Unadvertised `/x` (and bare `/`) → "Unknown command", nothing sent | slash-dispatch.ts:690-719, use-prompt-submission.ts:355-358 | SR-04, TA-01 | yes | U + A | T-DISPATCH + C2 |
| UIP-121 | Advertised `/x args` forwarded verbatim as one text block | use-prompt-submission.ts:361-382 | SR-04, TA-01 | yes | A | C2 |
| UIP-122 | Object-prototype names are not commands | slash-dispatch.ts:697-703 | SR-05 | yes | U | T-DISPATCH rows |
| UIP-123 | Picker command with args (`/model x`) or `/plan <task>` forwards only if advertised, else unknown | slash-dispatch.ts:682-688, 705-711 | SR-08, SR-11, TA-07 | yes | U + A | T-DISPATCH + C2 |
| UIP-124 | Sessionless commands work with no session (`/usage /quota /config /help /commands /resume /restart /logout /remote-control /new /clear`) | slash-dispatch.ts:649-664 | SR-26, TA-15, TA-17 | yes | U + A | T-DISPATCH + C2 |
| UIP-125 | Session-scoped local or agy built-in with no session → needs_session ("No active session"); other → unknown | slash-dispatch.ts:704, 714-717 | SR-27, TA-15 | yes | U | T-DISPATCH |
| UIP-126 | Every catalog entry has a handler; `/compact` is not local; every pickerKind opens its picker | slash-dispatch.ts:667-680 | SR-01, SR-02, SR-03, SR-13 | yes | U | T-CATALOG |
| UIP-127 | `/new` creates + activates a new session with saved defaults, previous stays open; failure → banner | slash-dispatch.ts:110-125 | SR-28, TA-02, TA-04, TA-05, TA-06 | yes | A | C2 rows (+ KEEP TA-02/04/05 in other owner) |
| UIP-128 | `/clear` resets in place (title/color kept, old closed and un-persisted); create failure keeps old session; sessionless `/clear` = `/new` | slash-dispatch.ts:127-145, new-session.ts | SR-29, SR-30, SR-31, TA-24, PM-21 | yes | A | KEEP TA-24 + C2 rows (failure, sessionless) |
| UIP-129 | `/model` `/effort` `/thought` `/permissions-mode` `/permissions` `/mode` `/color` open their pickers (lazy overlay) | slash-dispatch.ts:103-105, 406-411 | SR-02, SR-13, PI-01, PM-56, OT chrome tight tests | yes | A | C2 rows (+ C5 selections) |
| UIP-130 | `/color <name>` sets (aliases normalized), `default` resets, unknown lists colors | slash-dispatch.ts:197-229 | TA-06 (set only) | yes | U | T-DISPATCH rows (gap: default, unknown) |
| UIP-131 | `/rename <name>` sets local title (newlines collapsed); empty → usage | slash-dispatch.ts:178-195 | TA-06 | yes | U | T-DISPATCH rows (gap: empty) |
| UIP-132 | `/plan` no args → set mode `plan`; unavailable → banner | slash-dispatch.ts:385-395 | SR-09, SR-10, TA-01 | yes | U + A | T-DISPATCH + C2 row |
| UIP-133 | `/init`: no AGENTS.md → sends INIT_PROMPT; exists → y/N confirm; running → banner | slash-dispatch.ts:397-411, use-prompt-submission.ts:118-132 | SR-12, TA-01 | yes | U + A | T-DISPATCH + C2 |
| UIP-134 | `/usage` `/config` `/context` `/quota` open Settings tabs / Context panel | slash-dispatch.ts:147-176, 677 | SR-06, SR-26, TA-06 | yes | U | T-DISPATCH |
| UIP-135 | `/quota` (refresh when no snapshot), `refresh` (force), `on`, `off` (persist), bad arg → usage | slash-dispatch.ts:151-176 | SR-26 (off only) | yes | U | T-DISPATCH rows (gap: refresh/on/bad) |
| UIP-136 | `/config get <key>` / `/config set <key> <value>` for orchestrator keys + `subagents.maxParallel` alias, validation, `default` clears, builder xhigh warning, bad usage | slash-dispatch.ts:431-623 | SR-14 | yes | U | T-CONFIGCMD (it.each; gaps: bool false/off, unknown model, invalid effort, no updateConfig, bad usage) |
| UIP-137 | `/resume [text]` opens the sessions overlay with a filter | slash-dispatch.ts:92-101 | SR-07, TA-08 | yes | U | T-DISPATCH |
| UIP-138 | `/help` and `/commands` identical: grouped list + shortcuts; sessionless → status notice | slash-dispatch.ts:413-422, slash-commands.ts:239-301 | SR-18..21, SR-26, TA-06, TA-17 | yes | U | T-HELP + T-DISPATCH row |
| UIP-139 | `/focus` cycles chatDetail; `/focus minimal|focused|balanced|detailed`; bad arg → usage | slash-dispatch.ts:354-369 | TA-15 | yes | U | T-DISPATCH rows (gap: balanced, bad) |
| UIP-140 | `/copy`: nothing → notice; one target → copies at once; many → CopyPicker (256-char previews, full copy) | slash-dispatch.ts:371-383, copy-targets.ts:16-81 | TA-15 (picker), PM-15 | yes (see TEST_WATCHLIST.md) | A + U | C2 rows (gap: none/one) + T-COPYPREVIEW |
| UIP-141 | `/fork` (blocked mid-turn), `/reload` (blocked mid-turn), errors → banner | slash-dispatch.ts:231-243, session-lifecycle.ts:174, 223 | TA-15, protocol (fork guard) | yes | A | C2 rows mid-turn (gap: `/reload` guard untested anywhere) |
| UIP-142 | `/add-dir <path>`: quotes/escapes, `~`, relative, not-a-dir, already added, blocked mid-turn | slash-dispatch.ts:245-281 | TA-14, TA-15 | yes | U + A | T-DISPATCH rows (gaps: empty, not-a-dir) + KEEP TA-14 |
| UIP-143 | `/logout` unsupported/already logged out → banner; else y/N confirm | slash-dispatch.ts:283-294 | TA-15 | yes | A | C2 rows (gap: unsupported) |
| UIP-144 | `/remote-control [start|status|stop] [--name n] [--session]`; invalid → usage; bad name; unavailable; result to chat or status line | slash-dispatch.ts:296-351 | TA-15 (start ok) | yes | U | T-DISPATCH rows (gaps: usage, bad name, unavailable, sessionless notice) |
| UIP-145 | `/restart` immediate when idle, y/N with running-turn count, unavailable → banner | slash-dispatch.ts:625-639 | SR-32, SR-33, TA-27 | yes | U + A | T-DISPATCH + KEEP TA-27 |
| UIP-146 | `/compact` forwarded; after `done` appends before→after %, "updates on next turn", or nothing on cancel/error | use-prompt-submission.ts:181-238, slash-commands.ts:191-212 | SR-15, SR-16, SR-17, TA-01, TA-07, TA-25 | yes | U + A | T-COMPACTFB + C2 rows |
| UIP-147 | Local commands typed mid-turn run immediately; forwarded ones queue | use-prompt-submission.ts:350-378 | PI-07 (component only) | yes | A | C2 "running" column (gap) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-013 | D-328 | `/add-dir` on Windows keeps `\` as separator; only `\ ` is an escape; `~\` expands | src/ui/app/slash-dispatch.ts:251, :261 | none (branch reads `process.platform` directly; tests/e2e/tui-acp.test.tsx › adds a folder dropped with escaped shell characters is POSIX-only) | yes / unit, needs `platform` injected (or `vi.spyOn(process, "platform", "get")`) | uiprompt T-DISPATCH: add win32 rows |
| UIP-208 | `/view` opens the newest eligible call hiding retained content, falling back to the newest visible call; arguments show usage; with no calls it says so. | slash-dispatch.ts `viewHandler` | SR › /view rows; CS › tool call viewer (/view) over the real App | yes | U + APP | KEEP |


## 10. Pickers and the settings modal

Model, effort, mode, color, resume, copy and confirm pickers, the Orchestrator preset and custom views, and the `/config` settings modal tabs.

Owner test files: `tests/ui/pickers-and-modals.test.tsx`; `tests/e2e/tui-acp.test.tsx` (pickers through the App). Rows: 32.

### Pickers and modals

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-150 | One overlay at a time; opening replaces; lazy chunks; Esc closes even while the chunk is suspended | overlay.ts:9-23, OverlayHost.tsx:28-70, 367-388 | PM-56, PM-57 | yes | C + A | T-LAZYESC + C2 |
| UIP-151 | ModelPicker: select on empty session immediately; effort-only change no confirm; model change with history → confirm y/Enter, n/Esc back | ModelPicker.tsx:240-270 | PM-22, PM-23, PM-24 | yes | C | T-MODELSEL |
| UIP-152 | ModelPicker inline ←/→ effort slider; use-cases shown | ModelPicker.tsx:330-360 | PM-27, TA-22 | yes | C | T-MODELSEL row |
| UIP-153 | Orchestrator preset sub-view (Enter/→ in, ←/Esc out), read-only Planner/Executor, confirm mid-session, active indicator only for planner role | OrchestratorPresetView.tsx | PM-25, PM-26, PM-28 | yes | C | T-ORCHPRESET |
| UIP-154 | Custom Orchestrator: Tab rows, ←/→ models, `[`/`]` effort, Enter apply, `d` save as default, planner confirm mid-session, xhigh builder warning | CustomOrchestratorView.tsx:280-320 | PM-27, PM-29, PM-30, PM-31 | yes | C | T-ORCHCUSTOM |
| UIP-155 | Applying a model/effort: set_model then thought_level; role saved; failure → banner only (session and pending permission untouched) | use-session-actions.ts:37-73 | TA-12 | yes | A | C4 + C5 |
| UIP-156 | Applying Custom Orchestrator writes config (+ defaults) and switches the planner session; notice | use-session-actions.ts:217-266 | none at App level (uncovered) | yes | A | C5 row (gap) |
| UIP-157 | Default model picker from Settings saves default model/effort, reopens Config tab | use-session-actions.ts:267-295 | none (uncovered) | yes | A | C5 row (gap) |
| UIP-158 | EffortPicker: supported levels, ←/→, Enter session-only, `s`/`S` save default, fixed-effort notice for Orchestrator (Enter/Esc close) | EffortPicker.tsx:170-200 | PM-33, PM-34, PM-35, TA-13 | yes | C + A | T-EFFORTKEYS + C5 |
| UIP-159 | Effort multiplier `≈N×` only with ≥5 turns for both levels, hidden on the default level | EffortPicker.tsx:46-84, local-stats | PM-36 | yes | C | T-EFFORTMULT (rewrite as table) |
| UIP-160 | Mode picker selects via `session/set_config_option` mode | ConfigPicker.tsx, use-session-actions.ts:81-95 | PM-37 (component) | yes | A | C5 row (App path uncovered) |
| UIP-161 | Color picker: current marked (legacy alias resolved), select → local color | ConfigPicker.tsx, use-session-actions.ts:118-133 | PM-38 | yes | C + A | T-COLOR + C5 row (App path uncovered) |
| UIP-162 | ResumePicker excludes builder sessions; filter by title | ResumePicker.tsx:56-61 | PM-55 | yes | C | T-RESUME (+ filter row) |
| UIP-163 | CopyPicker lists targets with previews, Enter copies full text + notice | CopyPicker.tsx, App.tsx:638-655 | TA-15 | yes | A | C2 row |
| UIP-164 | ConfirmPrompt: `y`/`Y` (and Enter when confirmOnEnter) confirm; `n`/`N`/Esc (and Enter otherwise) cancel | ConfirmPrompt.tsx:26-43 | PM-16 | yes | C | T-CONFIRM (it.each) |
| UIP-165 | Windowed lists: ↑/↓ wrap, scroll into view, inactive list ignores keys | use-windowed-list.tsx:60-100 | PM-12, PM-17, PM-18 | yes | C | T-ASKWIN + T-WINLIST |
| UIP-167 | New-session settings: wait for model, then thought_level and mode concurrently | new-session.ts | PM-20 | yes | A (fake agy) | KEEP PM-20 |
| UIP-168 | All pickers fit `maxHeightRows` | ModelPicker, CustomOrchestratorView, OrchestratorPresetView, EffortPicker | PM-31, PM-32 | yes | C | T-PICKERFIT (it.each heights × views) |

### Settings modal (`/config`, `/usage`, `/quota`)

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-195 | Four tabs Status/Config/Usage/Stats, ←/→ switch (not while searching), Esc closes | SettingsModal.tsx:200-240 | PM-39, PM-51 | yes | C | T-SETNAV |
| UIP-196 | Stats loaded lazily on first visit; `t` cycles All/7d/30d | SettingsModal.tsx:228-236 | PM-40, PM-49 | yes | C | T-SETNAV + T-STATS |
| UIP-197 | Usage tab: quota buckets, session tokens, auto-compact %, `r` refreshes, compact/ultra-compact forms | SettingsModal.tsx:219-226, UsageTab.tsx | PM-47, PM-48, TA-15 | yes | C | T-USAGE |
| UIP-198 | Config tab search filtering; Esc clears search before closing; same-tick double Esc | use-config-tab.ts:300-360 | PM-42, PM-53, PM-54 | yes | C | T-SETNAV rows |
| UIP-199 | Config rows: Default model (opens picker), Default effort, Quota polling, Session header, Header size, File icons, Chat detail, Orchestrator enabled/maxParallel/builder effort/keepalive | use-config-tab.ts:160-245 | PM-43, PM-44, PM-45, PM-52 | yes | C | T-SETCONFIG (it.each row → patch; gaps: file icons, chat detail, maxParallel, builder effort, keepalive) |
| UIP-200 | Auto-compact inline edit: validates, rejects invalid, empty/`default` clears | use-config-tab.ts:255-300 | PM-46 | yes | C | T-AUTOCOMPACT (it.each) |
| UIP-201 | Status tab: global rows + "no session" for session rows | StatusTab.tsx | PM-51 | yes | C | T-SETNAV row |
| UIP-202 | Every tab fits tight heights (16…1) | SettingsModal.tsx, outer-layout.ts | PM-50 | yes | C | KEEP PM-50 as T-SETFIT |
| UIP-203 | NO_COLOR emits no color SGR | ContextPanel / theme | PM-41 | yes | C | T-NOCOLOR (rewrite; may belong to chrome area) |
| UIP-204 | Local config edits persist and flow to the App (`useLocalConfig`) | use-local-config.ts:24-84 | TA-13, TA-15 | yes | A | C5 |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-014 | D-363 | With no built-in presets, Enter on the Orchestrator row opens Custom Orchestrator directly | src/ui/ModelPicker.tsx:213-216 | partial: tests/ui/pickers-and-modals.test.tsx › renders gold [OR] badge, custom-only copy when no presets exist, and matches CustomOrchestratorView defaults in customSummary (asserts copy only, never presses Enter) | yes / component | uiprompt T-ORCHPRESET: add "no presets → Enter shows Custom view" row |
| X-016 | D-388 | No picker/modal writes `[system]` lines (only slash-dispatch and prompt-submission call `appendSystemMessage`) | invariant by construction: src/ui/app/slash-dispatch.ts, src/ui/app/use-prompt-submission.ts are the only callers | none | yes / app (assert transcript has no system entry after picker actions) | uiprompt C5 "pickers through the App": final assert "no system entries added" |
| X-017 | D-396 | Config tab "Default mode" row: Enter cycles through the session's advertised modes | src/ui/settings/use-config-tab.ts:178-183; src/ui/settings/ConfigTab.tsx:125 | tests/ui/pickers-and-modals.test.tsx › cycles Default model from the session catalog and shows the mode description | yes / component | uiprompt T-SETCONFIG (add row; UIP-199's text omits it though its src range covers it) |
| X-018 | D-403 | Config tab "Notifications" row toggles `notifications` | src/ui/settings/use-config-tab.ts:160-161; ConfigTab.tsx:183 (consumed at src/ui/App.tsx:459) | none | yes / component | uiprompt T-SETCONFIG (add row); effect owned by uiview C4 ATTENTION-SCENARIO step 6 |


## 11. Chat transcript, markdown, scrolling and selection

How the transcript renders (timeline, thoughts, tool calls, diffs, chat detail levels, Ctrl+O), markdown, code and tables, scrolling, virtualization, mouse selection and copy.

Owner test files: `tests/ui/chat-stream.test.tsx`. Rows: 59.

### Transcript rendering and detail levels

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-064 | Status notice auto-expires | src/ui/App.tsx:286-299 | none (expiry branch 292-294 uncovered) | yes | APP with fake timers or short wait | TRANSCRIPT-SCENARIO (assert Ctrl+O notice disappears) |
| UIV-070 | Thought, tool calls, text render in arrival order | src/ui/ChatEntryView.tsx:637 | CS-01; research prototype (transcript) | yes | APP | TRANSCRIPT-SCENARIO |
| UIV-071 | Thoughts in a separate Thinking block, never glued to answer | src/ui/ChatEntryView.tsx:526 | CS-02 | yes | APP | TRANSCRIPT-SCENARIO |
| UIV-072 | Only the trailing ThoughtBlock of a streaming turn animates | src/ui/ChatEntryView.tsx:526 | CS-16 | yes | RC | CS-16 |
| UIV-073 | ThinkingIndicator animates when active, static dot when inactive, no emoji | src/ui/ThinkingIndicator.tsx:23 | CS-14, CS-15 | yes | RC | CS-15 |
| UIV-074 | Detailed: execute shows raw command + first 3 output lines | src/ui/ChatEntryView.tsx:195 | CS-61; research prototype (transcript) | yes | APP | TRANSCRIPT-SCENARIO |
| UIV-075 | Inline diff: +N -M counts; collapsed at 8 lines (detailed) / 4 (balanced) / 200 (expanded) with "more diff lines" | src/ui/ChatEntryView.tsx:359-369 | CS-58; research prototype (transcript) | yes | RC + APP | CS-58 (REWRITE) + TRANSCRIPT-SCENARIO |
| UIV-076 | Diff context syntax-colored; intra-line emphasis | src/ui/ChatEntryView.tsx:359 | CS-58 | partly (style only) | RC | CS-58 asserts presence of emphasis via text segments, not SGR |
| UIV-077 | Minimal (focused): one tally line ("Read 2 files"), no thought text, final text kept | src/ui/ChatEntryView.tsx:705-710; :581 | CS-61, CS-62; research prototype (transcript) | yes | APP | TRANSCRIPT-SCENARIO |
| UIV-078 | Minimal while streaming: only active tool shown, one dim Thinking line | src/ui/ChatEntryView.tsx:705 | CS-63, CS-64 | yes | RC | CS-63 |
| UIV-079 | formatToolActivitySummary tallies visible tool calls with pluralization and failures | src/ui/ChatEntryView.tsx:581 | CS-65 | yes | PU | CS-65 |
| UIV-080 | Balanced: groups thoughts ("Thought"), reads/searches ("Explored N files"), commands ("Ran N commands"); keeps edits and failures visible | src/ui/transcript-groups.ts:207,83,113 | CS-59; research prototype (transcript) | yes | PU + APP | CS-59 + TRANSCRIPT-SCENARIO |
| UIV-081 | Balanced: run of >=4 grouped items collapses to "... N more actions (...) · ctrl+o to expand" | src/ui/transcript-groups.ts:142,166-191 | none | yes (probe verified) | PU | CS-59 new rows (gap) |
| UIV-082 | Balanced "other" tool group label | src/ui/transcript-groups.ts:122 | none | yes | PU | CS-59 row |
| UIV-083 | Command label truncated at 32 chars; thought duration formatting | src/ui/transcript-groups.ts:57,70 | partial (CS-59) | yes | PU | CS-59 rows |
| UIV-084 | Hidden transcript entries and hidden active turns are omitted | src/ui/ChatStream.tsx | CS-60 | yes | RC | CS-60 |
| UIV-085 | Ctrl+O toggles expanded details per session without changing config chatDetail; shows/clears a notice; second press collapses | src/ui/App.tsx:357-380 | none (uncovered); research prototype (transcript) | yes | APP | TRANSCRIPT-SCENARIO |
| UIV-086 | Kitty-encoded Ctrl+O (`\x1b[111;5u`) behaves like Ctrl+O and toggles once (Ink decodes it; no raw-byte match) | src/ui/App.tsx:374-381 | tests/ui/chat-stream.test.tsx › %s Ctrl+O toggles expanded details exactly once (legacy and kitty rows) | yes | APP | done |
| UIV-087 | Toggling detail while scrolled up keeps the viewport anchored | src/ui/chat-virtual.ts:543; ChatStream.tsx:175 | none | yes | PU + RC | new PU test of computeAnchoredScrollTop (gap) |
| UIV-088 | Tool pill categories (read/search/edit/execute/subagent/other) distinguished by icon/label; subagent pill shows role | src/ui/ChatEntryView.tsx:93,114,399; file-icons.ts:39 | CS-20, CS-22 | yes (labels), no (muted colors) | RC | CS-20 REWRITE |
| UIV-089 | Non-zero exit shows failure marker | src/ui/ChatEntryView.tsx:399 | CS-24 | yes | RC | CS-24 (assert marker + exit code text) |
| UIV-090 | Edit paths shown relative to workspace root | src/ui/ChatEntryView.tsx:182 | CS-25 | yes | RC | CS-25 |
| UIV-091 | update_steps pills hidden; frozen checklist block rendered in transcript | src/ui/ChatEntryView.tsx | CS-21, CL-16 | yes | RC | CS-21 |
| UIV-092 | User bubble right-aligned, max 80% width, clamps at width 24 without overflow | src/ui/ChatEntryView.tsx:32 | CS-11, CS-12, CS-13 | yes | RC | CS-13 it.each widths |
| UIV-093 | HH:MM timestamps on user and completed assistant entries, not on streaming/replayed/system; row estimate adjusts | src/ui/ChatEntryView.tsx:624 | CS-43, CS-44 | yes | PU + RC | CS-43, CS-44 |
| UIV-094 | Replayed assistant entry renders identically to live | src/ui/ChatEntryView.tsx:637 | CS-08 | yes | RC | CS-08 |
| UIV-095 | Historical entries not re-rendered while active turn streams | src/ui/ChatStream.tsx | CS-10 | yes | RC | CS-10 |
| UIV-096 | Trailing numbered choices hidden while an ask is pending, restored on Esc; [answered] pill after submit | src/ui/chat-markdown.tsx:49 | CS-06, CS-07, CS-67, CS-68 | yes | PU + RC | CS-68 it.each, CS-06, CS-07 |
| UIV-097 | Long assistant/system messages wrap inside viewport without clipping trailing chars | src/ui/ChatStream.tsx | CS-49 | yes | RC | CS-49 |
| UIV-188 | The tool call viewer pages the whole call (command, diff, output, loss markers) with ↑↓ PgUp/PgDn Home/End, steps calls with `[`/`]`, closes on Esc or q and when its call disappears, and closes on a permission, a question or a session switch. | src/ui/ToolCallViewer.tsx, tool-call-view.ts, App.tsx | CS › tool call viewer (/view) over the real App, including resize, streaming, completion, batched keys and takeover | yes | APP | KEEP |
| UIV-189 | A failing call's preview keeps its first line and the end of its output in every chat detail level; a gap row counts the hidden lines and says when the middle was not kept; an expanded run command wraps in full. | tool-output.ts, ToolCallRow.tsx | CS › failure reasons under tool rows (260-line rows, success head, command wrap, loss marker) | yes | RC | KEEP |
| UIV-190 | The diff hint names `/view` when Ctrl+O cannot show everything and says when lines were not kept. | ToolCallRow.tsx `diffHintText` | CS › tool call viewer rows | yes | RC | KEEP |

### Scrolling, virtualization and selection

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-016 | Wheel scroll moves 3 rows per notch, other mouse events ignored | src/ui/ChatStream.tsx:42,144-160 | CS-04, CS-27; PTY verified | yes | RC | CS-04 |
| UIV-100 | PgUp/PgDn scroll; tail-follow while streaming when at bottom; "↓ N more lines" when scrolled up | src/ui/ChatStream.tsx:360-364,470 | CS-03; PTY verified | yes | RC | CS-03 |
| UIV-101 | Scroll indicator on its own full-width row, no bleed-through; selection highlight stays above it | src/ui/ChatStream.tsx:470 | CS-51, CS-52 | yes | RC | CS-51 |
| UIV-102 | Virtualization only above 12 entries; mounts visible + overscan 2 | src/ui/chat-virtual.ts:26,413 | CS-45, CS-46 | yes | PU | CS-45 it.each (12/13/200) |
| UIV-103 | estimateEntryRows matches Ink wrap for text, markdown/code, thought, user, pills, checklists; cache invalidation | src/ui/chat-virtual.ts:187 | CS-47, CS-39, CS-57 | yes | PU + RC | CS-47 |
| UIV-104 | Width resize or chatDetail change invalidates cached heights, keeps tail pinned | src/ui/chat-virtual.ts; ChatStream.tsx:200 | CS-48 | yes | RC | CS-48 |
| UIV-105 | Copying across unmounted entries yields their plain text (assistant, fenced code blank lines, tables, links) | src/ui/chat-virtual.ts:667,808 | CS-38, CS-41, CS-42, CS-40 | yes | RC | CS-38 it.each over entry kinds |
| UIV-106 | Unmounted plain text for minimal/balanced/user/system entries | src/ui/chat-virtual.ts:667 (branches uncovered) | none | yes | RC | CS-38 new rows (gap) |
| UIV-107 | Selection normalize/extract strips ANSI and trailing spaces; minCol bounds respected | src/ui/chat-selection.ts:128,150,209 | CS-26, CS-34 | yes | PU | CS-26, CS-34 |
| UIV-108 | Content-space selection clipped to viewport | src/ui/chat-selection.ts:101 | CS-30 | yes | PU | CS-30 |
| UIV-109 | Drag-to-copy selection; plain clicks ignored | src/ui/chat-selection.ts:580 | CS-27 | yes | RC | CS-27 |
| UIV-110 | Selection anchored to content rows when wheeling down/up during a drag or while stationary | src/ui/chat-selection.ts:580 | CS-31, CS-32, CS-33 | yes | RC | CS-31 it.each direction |
| UIV-111 | Same-chunk wheel + drag/release uses committed visibleLines offset | src/ui/chat-selection.ts:580 | CS-36, CS-53 | yes | RC | CS-53 |
| UIV-112 | Right-aligned user bubble selection excludes empty left margin | src/ui/chat-selection.ts:209 | CS-35 | yes | RC | CS-35 |
| UIV-113 | Selection overlay aligns with Ink-wrapped indented markdown and wide Unicode cells | src/ui/chat-selection.ts:209 | CS-50 | yes | RC | CS-50 |
| UIV-114 | extractVisibleLinesFromViewport culls off-screen boxes | src/ui/chat-selection.ts:455 | CS-29 | yes | PU | CS-29 |
| UIV-115 | Content-line extraction from viewport | src/ui/chat-selection.ts:482 (uncovered) | none | yes | PU | CS-29 extra row (gap, low value) |
| UIV-116 | No redundant re-extract/re-render during drag over unchanged cells or while streaming | src/ui/chat-selection.ts:580 | CS-28, CS-37 | yes | RC | CS-28, CS-37 |

### Markdown, code and tables

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-120 | Headings h1-h6, italic, strike, blockquotes, lists; snake_case not italicized | src/ui/chat-markdown.tsx:195,292,421 | CS-55, CS-23 | yes | PU | CS-55 |
| UIV-121 | Plain lines fast-path in parseInlineSegments | src/ui/chat-markdown.tsx:195 | CS-66 | yes | PU | CS-66 |
| UIV-122 | Links emitted as OSC 8 when supported; file:// links shown relative to workspace | src/ui/chat-markdown.tsx:104,124,133 | CS-05 | yes | RC | CS-05 |
| UIV-123 | Fenced code tokenized per language; block comments threaded; colorMode none short-circuits | src/ui/syntax-highlight.ts:253,422 | CS-54, CS-57 | yes | PU | CS-54 it.each languages |
| UIV-124 | Language detection from fence tag/file path incl. dockerfile/makefile | src/ui/syntax-highlight.ts:152,158 | partial | yes | PU | CS-54 rows (gap) |
| UIV-125 | Tokenizer branches: # and -- comments, SQL keywords, config keys, JSON keys/literals, HTML tags, string escapes | src/ui/syntax-highlight.ts:253 | partial (~61% branches) | yes | PU (token kinds, not colors) | CS-54 rows (gap) |
| UIV-126 | Highlight cache eviction | src/ui/syntax-highlight.ts:141 | none | yes | PU | low value, skip |
| UIV-127 | GFM tables: Unicode grid on wide terminals, stacked cards on narrow | src/ui/markdown-table.ts:197 | CS-56, CS-57 | yes | PU | CS-56 |
| UIV-128 | Table column shrink with wrapping when grid barely does not fit | src/ui/markdown-table.ts:150,161-189 | none | yes | PU | CS-56 row (gap) |
| UIV-129 | Tool-call markdown uses semantic palette, not model accent | src/ui/ChatEntryView.tsx:230; semantic-colors.ts:128 | CS-23 | partly (color) | RC | CS-23 REWRITE (structure) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-004 | D-056 | Raw Esc matchers accept kitty CSI-u `\x1b[27u` (and `27;1u`, `27;1:1u`) | src/ui/chat-selection.ts:514; src/ui/prompt-mouse-selection.ts:37 | tests/ui/chat-stream.test.tsx › supports mouse wheel scrolling and drag-to-copy selection while ignoring plain clicks; tests/ui/prompt-input.test.tsx › handles borderLabel (borderTop=false), atomic [Image #N] chips, Esc cancel, disabled, and mouseEnabled=false; tests/ui/pickers-and-modals.test.tsx › advances through searchQuery and searchFocused and closes modal on same-tick double Esc | yes / renderTty | keep inside uiview C6 SELECTION-SCENARIO (Esc row) and uiprompt T-MOUSE; add a map row (UIV/UIP) for it |
| X-008 | D-165 | C0/C1 control characters stripped from OSC 8 link URLs | src/ui/chat-markdown.tsx:132 | tests/ui/chat-stream.test.tsx › renders markdown links with OSC 8 hyperlinks and shows file:// links relative to workspaceRoot (#46) | yes / pure | keep that test (CS-05, owner of UIV-122); add the behavior to UIV-122's row |


## 12. Layout, header, footer and activity dock

The row budget, header modes and model art, the welcome screen, footer segments, the checklist and subagent dock.

Owner test files: `tests/ui/chrome-and-layout.test.tsx`; `tests/e2e/tui-acp.test.tsx`. Rows: 44.

### Layout budget

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-020 | Layout budget never overcommits rows, never starves chat below minimum, never hides permission details (>=3 rows) | src/ui/app/use-layout-budget.ts:77-159 | CL-13, CL-29, CL-30, CL-31 | yes | PU | CL-13 grid (add headerSize dimension) |
| UIV-021 | Header goes compact (4 rows) when full header would leave chat < 8 rows; never flips back to compact on a taller terminal | src/ui/app/use-layout-budget.ts:96-105; src/ui/Header.tsx:21,23 | CL-13, CL-14 | yes | PU | CL-13 |
| UIV-186 | A tall draft gives up its rows to a permission request and gets them back after the answer | src/ui/app/use-layout-budget.ts (promptMaxRows) | `tests/e2e/tui-acp.test.tsx` › shows a permission request over a tall draft (it.each) | yes | APP | same |
| UIV-022 | headerSize "small" forces compact header on tall terminals | src/ui/app/use-layout-budget.ts:96-105 | CL-31 | yes | PU | CL-13 (headerSize column) |
| UIV-023 | Dock gets only leftover rows; never steals from permission modal; other overlays -> dock 0 | src/ui/app/use-layout-budget.ts:135-150 | CL-29, CL-30 | yes | PU | CL-13 |
| UIV-024 | Real App at small sizes keeps header, 3-row prompt box borders and status line on screen for each overlay (/model, /effort, /color, /mode, /context, /config, /usage) | src/ui/App.tsx:824-930 | CL-02..CL-09, CL-15 | yes | APP | LAYOUT-MATRIX (new) |
| UIV-025 | Sticky header (default) stays pinned while PgUp/PgDn scroll a long chat | src/ui/App.tsx:579,834 | CL-01 | yes | APP | LAYOUT-MATRIX |
| UIV-026 | stickyHeader=false: header renders as headerNode at top of scrollable chat once messages exist | src/ui/App.tsx:579,824; src/ui/ChatStream.tsx (headerNode) | CS-09, TA-15 (/config stickyHeader) | yes | APP | LAYOUT-MATRIX |
| UIV-027 | Effort shown once: on prompt border only when header scrolls; in header while fixed | src/ui/App.tsx:630-636 | TA-03 | yes | APP | LAYOUT-MATRIX |
| UIV-028 | Permission modal at 50x16 and 12 rows: title/prompt untruncated; short request -> one-line dock; long request -> dock hidden, compact modal keeps prompt and footer on screen and PgDn reaches the last detail line | src/ui/App.tsx:887-890; use-layout-budget.ts | CL-17, CL-32, CL-33 | yes | APP | LAYOUT-MATRIX |
| UIV-029 | Footer stays one row at 30 columns with a notice + Ctx | src/ui/Footer.tsx:171,265 | CL-59 | yes | APP | LAYOUT-MATRIX |

### Header, welcome screen and model art

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-030 | Full header shows Normal tile, title, folder basename, model, effort; computeFullHeaderRows | src/ui/Header.tsx:114,126 | CL-70, CL-71, CL-75 | yes | RC | HEADER-MODES it.each (CL-72 renamed) |
| UIV-031 | Compact header shows Small tile, model, basename; omits Mode/Thinking; fits 4 rows | src/ui/Header.tsx:23,126 | CL-72, CL-71 | yes | RC | HEADER-MODES |
| UIV-187 | The welcome title stays when the block centers on a half row | src/ui/Welcome.tsx | `tests/ui/chrome-and-layout.test.tsx` › `<Welcome />` table, half-row case | yes | RC | same |
| UIV-032 | Unnamed session shows "Current chat" | src/ui/Header.tsx:126; SessionLabel.tsx:18 | CL-74, SS-23 | yes | RC | HEADER-MODES row |
| UIV-033 | Orchestrator pair header: Orchestrator branding + pair label + Or tile | src/ui/Header.tsx:126 | CL-91 | yes | RC | HEADER-MODES row |
| UIV-034 | formatWorkspaceFolderName returns basename, handles root/empty/trailing slash | src/ui/Header.tsx:104 | CL-69 | yes | PU | CL-69 |
| UIV-035 | Header tile follows model switches | src/ui/Header.tsx:126 | CL-73, TA-08 | yes | APP | TA-08 (drop CL-73) |
| UIV-036 | Welcome screen (empty session) shows Big art at >=64 cols, Normal tile below, regardless of height fitting only Normal | src/ui/Welcome.tsx:41; src/mascot/ModelArt.tsx:115 | CL-76, TA-16 | yes | RC | CL-76 (it.each cols, + orchestrator row) |
| UIV-037 | Welcome with orchestrator pair renders Planner -> Executor tiles and subtitle | src/ui/Welcome.tsx:41 | CL-92 | yes | RC | CL-76 row |
| UIV-038 | Welcome updates art on /model switch | src/ui/App.tsx:845 | TA-16 | yes | APP | TA-16 |
| UIV-039 | ModelArt sizes: big 9 rows at >=64 cols, normal tile at >=40, plain symbol below 40; small 2x5; normal 3x11 with rounded mass | src/mascot/ModelArt.tsx:115,214 | CL-62, CL-63, CL-65 | yes | RC | MODELART-SIZES it.each (CL-65) |
| UIV-040 | resolveModelArtKey maps all 8 agy model IDs (with/without effort suffix); unknown -> safe fallback | src/mascot/ModelArt.tsx (resolveModelArtKey) | CL-60, CL-66 | yes | PU | CL-60 (add unknown row) |
| UIV-041 | Every art key has Big art for truecolor and ansi256 | generated art | CL-61 | partly (data) | RC | MODELART-SIZES iterates all keys (replaces CL-61) |
| UIV-042 | colorMode none: static art, no animation subscription, plain rail | src/mascot/ModelArt.tsx:214 | CL-67, CL-64 | yes | RC | CL-67 |
| UIV-043 | Working + high/xhigh effort subscribes to the animation clock; click inside triggers flicker burst | src/mascot/ModelArt.tsx:214 | CL-68 | yes (as subscription), no (frame content) | RC | CL-68 REWRITE |
| UIV-045 | Model art file stays small | generated file | CL-80 | no (not behavior) | lint/CI | none |

### Footer

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-050 | Footer drop order as width shrinks: cycle hint -> remote -> usage -> shortcuts hint; mode and Ctx always kept | src/ui/Footer.tsx:171,214-240 | CL-55, CL-57, CL-50, CL-51 | yes | PU | CL-55 it.each (widths) |
| UIV-051 | A notice is never dropped: replaces the mode, truncated only if needed | src/ui/Footer.tsx:171 | CL-56, CL-59 | yes | PU | CL-55 row |
| UIV-052 | Background attention badge outranks hints, remote, usage | src/ui/Footer.tsx:104,171 | CL-58 | yes | PU | CL-58 |
| UIV-053 | Mode labels/prefixes aligned with agy (default, accept edits, auto, plan, custom) | src/ui/Footer.tsx:44 | CL-77, CL-78 | yes | PU | CL-77 REWRITE (labels only) |
| UIV-055 | "Esc to interrupt" on the left while a turn runs and no notice; no rotating slash hints | src/ui/Footer.tsx:265 | CL-54, CL-52 | yes | RC | CL-51 (Footer render it.each) |
| UIP-112 | Exit notice fits the one-line footer at 30 cols | Footer | OT-09 | yes | A | other area (chrome) |

### Activity dock and checklist

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-130 | Checklist never exceeds maxRows; degenerate sizes safe; omitted steps indicated; trailing pending collapsed | src/ui/TaskChecklist.tsx:28 | CL-18, CL-20, CL-21, CL-22 | yes | PU/RC | CL-22 it.each |
| UIV-131 | In-progress step stays visible even when it does not fit | src/ui/TaskChecklist.tsx:28 | CL-19 | yes | RC | CL-19 |
| UIV-132 | Checklist progress summary, distinct markers per status (done/in_progress/failed/skipped/cancelled) | src/ui/TaskChecklist.tsx:68 | CS-17, CS-19, CL-26 | yes (markers), no (dim styling) | RC | CS-17 REWRITE |
| UIV-133 | Clock and running state forwarded through ChatStream and ActivityDock | src/ui/ActivityDock.tsx; ChatStream.tsx | CS-18 | yes | RC | CS-18 |
| UIV-134 | Dock: hidden at 0 rows, one summary line when short, windows checklist + subagent strip when >=3 rows | src/ui/ActivityDock.tsx:24,51,87 | CL-23, CL-24, CL-25 | yes | RC | CL-25 it.each maxRows |
| UIV-135 | Dock summary text variants | src/ui/ActivityDock.tsx:70-92 (partly uncovered) | partial | yes | PU | CL-25 rows (gap) |
| UIV-136 | Prompt queue rows take dock space first; dock max = budget - queue rows | src/ui/App.tsx:607-608,887-890 | indirect (prompt-queue area) | yes | APP | LAYOUT-MATRIX row (queue + checklist) |
| UIV-137 | 25 steps at 50x16 stay within dockMaxRows and keep >=3 chat rows | src/ui/app/use-layout-budget.ts:135-150 | CL-27, CL-16 | yes | APP | LAYOUT-MATRIX |
| UIV-138 | SubagentStrip: one line per running subagent, finished agents kept in swarm checklist, hides when all done | src/ui/SubagentStrip.tsx | CL-23, CL-28 | yes | RC | CL-28 |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-005 | D-112 | Header shows `+N dirs` when the session has extra directories | src/ui/Header.tsx:251-255 | none | yes / component (ink-testing-library) | NEW: row in uiview HEADER-MODES it.each (session with 2 additionalDirectories → "+2 dirs") |
| X-006 | D-116 | Compact header hides the small tile below 40 columns (`MODEL_ART_NORMAL_MIN_COLS`) | src/ui/Header.tsx:177; src/mascot/ModelArt.tsx:65 | none (App renders at 30 cols in layout tests never assert the tile) | yes / component | NEW: row in HEADER-MODES (compact, columns 39 vs 40) or a check in uiview C2 LAYOUT-MATRIX 30x12 row |


## 13. Agents view

The Agents view (session switcher): groups, navigation, hover preview, draft bar, `+ New session`, closing and lazily restoring sessions.

Owner test files: `tests/ui/session-switcher.test.tsx`; `tests/e2e/tui-acp.test.tsx`. Rows: 23.

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-150 | Left Arrow opens Agents view; Right Arrow (empty draft) re-enters highlighted session; Right ignored with non-empty draft | src/ui/AgentsDraftBar.tsx:85; SessionSwitcher.tsx:107 | TA-18, SS-25 | yes | APP | AGENTS-SCENARIO |
| UIV-151 | Arrow navigation; Enter activates session or + New session | src/ui/app/use-agents-selection.ts | SS-03 | yes | RC | SS-03 it.each keys |
| UIV-152 | Groups: needs input (waiting_input or error), working, idle; store order kept; empty groups omitted | src/ui/AgentsSessionList.tsx:67 | SS-07 | yes | PU | SS-07 |
| UIV-153 | Row labels: "· current", step progress, non-redundant badges; no [Working]/[Idle]/(active); "Current chat" for unnamed | src/ui/AgentsSessionList.tsx:171-281 | SS-24, SS-23 | yes | RC | SS-24 |
| UIV-154 | Ctrl+X: first cancels turn, second within 2 s closes and removes; expires after 2 s; Esc cancels pending confirm, else closes view | src/ui/app/use-agents-selection.ts:12,153-174 | SS-04, SS-05, SS-06, TA-08 | yes | RC (fake timers) + APP | SS-04 (3 phases) + AGENTS-SCENARIO |
| UIV-155 | Cursor stability when list mutates (insert above, removal clamps, last session closed -> + New, initial empty selection stays on New) | src/ui/app/use-agents-selection.ts | SS-08..SS-11 | yes | RC | SS-08 it.each |
| UIV-156 | Windowing keeps selected row, footer, prompt row in bounds when list shrinks/grows; frame never taller than the terminal from 9 to 24 rows, with and without a draft hint (optional rows drop first) | src/ui/SessionSwitcher.tsx:90,107 | SS-12, SS-13, SS-17, SS-22 | yes | RC | SS-12 it.each heights |
| UIV-157 | Hover preview: header shows hovered session model/effort/mode/folder without changing activeSessionId; + New or 0 sessions previews defaults | src/ui/AgentsHeader.tsx:59-113; use-agents-selection.ts:108,153 | SS-26, SS-27, SS-28, TA-21 | yes | RC + APP | SS-26 + AGENTS-SCENARIO |
| UIV-158 | Agents header: tile, title, workspace, agy version + tier, counts, quota line; tile hidden at 45 cols, truncates without wrap | src/ui/AgentsHeader.tsx:34,59 | SS-19, SS-20, SS-21, SS-32 | yes | RC | SS-20 it.each widths |
| UIV-159 | Draft bar: bordered, default-model placeholder, default mode + effort; previews agy model when no default; Enter submits non-blank draft else acts on row; Esc clears draft first | src/ui/AgentsDraftBar.tsx:23,74 | SS-14, SS-15, SS-28, TA-19, TA-20 | yes | RC + APP | SS-14, SS-15 + AGENTS-SCENARIO |
| UIV-160 | Draft ignores SGR mouse reports | src/ui/AgentsDraftBar.tsx:115 | SS-16 | yes | RC | SS-16 |
| UIV-161 | Sessionless slash routing: /usage, /config handled; session-scoped commands show hint | src/ui/app/use-agents-draft.ts:11,67 | SS-18, TA-17 | yes | RC | SS-18 |
| UIV-162 | Single + New session row pinned below divider, activated by Enter or Right | src/ui/AgentsSessionList.tsx | SS-29 | yes | RC | SS-29 |
| UIV-163 | + New session opens ModelPicker with inline effort; creates session with chosen model/effort; with 0 sessions ever, creates directly | src/ui/app/SessionsOverlay.tsx:79 | TA-22, TA-23 | yes | APP | TA-22, TA-23 |
| UIV-164 | Persisted unloaded sessions listed under Idle, preview, lazy session/load on Enter, Ctrl+X x2 removes without contacting agy; survive restart | src/ui/app/use-open-sessions.ts:35-105; SessionsOverlay.tsx | SS-33, TA-26 | yes | RC + APP | SS-33, TA-26 |
| UIV-165 | Nested child Builders under parent Planner, keyboard-selectable | src/ui/AgentsSessionList.tsx:55,201,225 | SS-34 | yes | RC | SS-34 |
| UIV-166 | Custom Orchestrator from + New session: saves config via callback, launches without touching old session; fixed-effort presets do not inherit default effort | src/ui/app/SessionsOverlay.tsx | SS-35, SS-36 | yes | RC | SS-35, SS-36 |
| UIV-167 | Orchestrator planner hover shows Or tile/branding in Agents header | src/ui/AgentsHeader.tsx:68-80 | SS-37 | yes (text), no (gold) | RC | SS-37 REWRITE |
| UIV-168 | Typing in draft does not re-render header/list | src/ui/SessionSwitcher.tsx | SS-02 | yes | RC | SS-02 |
| UIV-169 | SessionsOverlay error paths (load/create failures) | src/ui/app/SessionsOverlay.tsx:127-152,210-232,275-286,448-520 | none | yes | APP | AGENTS-SCENARIO error step (gap) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-007 | D-138 | No active session shows "No active session. Press ← to open Sessions…" screen | src/ui/App.tsx:144-160, :787 | incidental only: tests/e2e/tui-acp.test.tsx › supports /reload, /fork, /add-dir, /logout, /remote-control, /focus, /copy, /config stickyHeader, and reactive /usage (its `toContain("No active session")` also matches the banner) | yes / app | uiview C3 AGENTS-SCENARIO: add "close last session → empty screen shown, ← reopens Agents" |
| X-011 | D-311 | Agents/Resume restore joins every settings-restore warning into one banner (" · ") | src/ui/app/SessionsOverlay.tsx:225-229, :441-445 | none (protocol test only checks `restoreSessionSettings` returns []) | yes / app (session/load ok, set_model and set_config_option fail) | uiview C3 AGENTS-SCENARIO step 9 (error step): two failing settings → one banner with both |
| X-019 | D-429 | Agents view never calls `session/list` (only `/resume` does) | src/ui/app/use-open-sessions.ts (store + open-sessions only); session/list only at src/ui/app/SessionsOverlay.tsx:142 and slash-dispatch.ts:631 | tests/e2e/tui-acp.test.tsx › multiplexes parallel background sessions, switches via Agents view & /resume, handles double Ctrl+X and + New session picker; tests/e2e/tui-acp.test.tsx › persists non-closed Agents sessions across restart and lazily restores on select with original model/effort/mode | yes / app | uiview C3 AGENTS-SCENARIO (assert no session/list after step 2) |
| ST-143 | Checkout lookups beside the store: one read per folder (a refresh mid-read runs once more, including after a folder reopens), two at a time, late results dropped after removal or dispose, refreshed on turn completion and when Agents opens or gains a folder; no lookups without a reader. | src/store/checkout-cache.ts, session-store.ts `refreshCheckouts` | SS › checkout lookups | yes | pure-unit | KEEP |
| UIV-191 | Agents rows show the branch (or short SHA) and `⚠ shared` when another team (a Planner with its Builders counts as one) has a row in the same checkout; linked worktrees never share; the selected shared row adds a header line with the folder and count; narrow rows drop the branch, then shorten the tag to ⚠; restored rows use the same lookups. | checkout-sharing.ts, AgentsSessionList.tsx, AgentsHeader.tsx, SessionSwitcher.tsx, SessionsOverlay.tsx | SW › Agents rows that share a checkout (sharing it.each, branch and header, 9–30 rows, restored row) | yes | RC + fake | KEEP |


## 14. Orchestrator

Planner and Builder sessions: MCP attachment, `delegate_task`, the MCP bridge and shim, builder reuse and reaping, keepalive, and the Orchestrator footer and builder strip.

Owner test files: `tests/acp/protocol.test.ts`; `tests/ui/chrome-and-layout.test.tsx` (Orchestrator footer and live builders). Rows: 25.

### MCP attachment and the delegate_task bridge

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-068 | createSession attaches orchestrator MCP for planner role (or default when enabled) and unbinds the slot on session/new failure | client.ts:293, 309 | P › attaches MCP only to parent sessions…; P › keeps plain sessions non-planner…; failure unbind untested | yes | fake | NEW: MCP attachment by entry point table (+ failure row) |
| ACP-069 | createBuilderSession always sends mcpServers [] (Depth Cap = 1) | client.ts:325 | P › attaches MCP only to parent sessions (Depth Cap = 1)… | yes | fake | same table |
| ACP-121 | delegate_task tool schema: enum excludes orchestrator presets, fallback names, additionalProperties false | src/acp/mcp-server.ts:76 | P › builds dynamic delegate_task tool schema… | yes | unit | P › builds dynamic delegate_task tool schema… (REWRITE: drop description copy) |
| ACP-122 | delegate_task args validated: object only, allowed keys, non-empty task/session_id/model, effort enum | mcp-server.ts:130-160 | none (error paths) | yes | unit over raw socket | NEW: MCP raw frame table (verified rows) |
| ACP-123 | MCP bridge auth: first line `{type:"auth",token,sessionId}`, timing-safe compare, bad auth closes the socket | mcp-server.ts:173, 446 | P › round-trips MCP JSON-RPC over the real stdio shim… (one bad-auth case) | yes | fake / raw socket | MCP raw frame table (4 bad-auth rows, verified) |
| ACP-124 | Frame limits: 64 KiB unauthenticated, 1 MiB authenticated, oversized incomplete frame closes the socket | mcp-server.ts:12-13, 378 | P › closes authenticated sockets with oversized incomplete frames | yes | raw socket | MCP raw frame table |
| ACP-125 | JSON-RPC errors: -32700 parse, -32602 unknown tool / bad args, -32601 method not found; handler throw → isError result | mcp-server.ts:485-580 | none | yes | raw socket | MCP raw frame table (verified) |
| ACP-126 | tools/list_changed pushed on toggle; skipped for sockets whose writable ended | mcp-server.ts:322 | P › round-trips MCP JSON-RPC…; P › skips tool-change notifications… | yes | raw socket | P › skips tool-change notifications… |
| ACP-127 | Server start deduped; close mid-start rejects; getPort before start throws | mcp-server.ts:216-300 | P › deduplicates concurrent OrchestratorMcpServer.start() calls and rejects if closed mid-start | yes | unit | same |
| ACP-128 | Stdio shim: invalid env exits 1, auth line first, pipes stdin↔socket with backpressure, exits 0 when drained, 1 on socket error/reset | src/acp/mcp-shim.ts:11 | P › round-trips MCP JSON-RPC over the real stdio shim… (sub); P › exits with failure when the MCP socket resets after connecting | yes | sub + unit | P › round-trips MCP JSON-RPC… |
| ACP-145 | Bridge events (connect ok/rejected, initialize, tools/list readiness only for valid requests, every tools/call outcome including cancelled, escalated and completed-with-error Builder results, disconnect) go to the sink without the token. MCP replies also redact echoes. A throwing sink is ignored | src/acp/mcp-server.ts | NEW (v0.2.1) | yes | real stdio shim | P › reports bridge events to the sink, never the token: %s |
| ACP-146 | Attachment facts by slot through the client: early connect before session/new answers, disconnect, failed new, failed load, a same-ID retry with late connections before and after success, failed and successful resume, restart with a lingering socket; `mcp` lines in the debug log without the token | src/acp/orchestrator-links.ts, orchestrator.ts, client.ts | NEW (v0.2.1) | yes | fake | P › attachment facts through the client: $row |
| ACP-147 | Footer `Orch:` shows a builder count only for a listed Planner (`waiting for agy`, `not attached` otherwise); the Status tab's `Orchestrator:` row (off, not attached, attached, connected but not listed, listed), and the open tab follows attached → connected → listed → attached; live | src/ui/orchestrator-display.ts, Footer.tsx, settings/StatusTab.tsx | NEW (v0.2.1) | yes | fake + App | tui › Footer and Status tell a Planner's attachment: $row; tui › updates the Status tab's Orchestrator row while it is open… |
| ACP-148 | A mid-session Custom Orchestrator pick saves the config (Enter: defaults untouched; d: also the default) but keeps the session's role and model, with no cache confirm; `/new` then sends the shim | src/ui/app/use-session-actions.ts, ModelPicker.tsx | NEW (v0.2.1) | yes | fake + App | tui › applies every picker through the App…; pickers › Custom Orchestrator: … mid-session applies without a cache confirm… |
| ACP-149 | From a removed current folder: `--help`, `--version` and an absolute `--cwd` work; a relative `--cwd` is exit 2; non-TTY and unknown options keep exit 2; a TTY start exits 1 with the folder message before `Starting` or agy | src/cli.ts, src/cli-args.ts, src/util/workspace-path.ts | NEW (v0.2.1) | yes (POSIX spawn; in-process for the TTY row) | sub + inproc-main | cli-process › a current folder that no longer exists › $row; a TTY start with the folder gone… |
| ACP-150 | `npm run probe:mcp` refuses to run under `NODE_DEBUG` (exit 2) and prints no token or terminal control from the shim's stdout, stderr or exit | scripts/mcp-probe.mjs | NEW (v0.2.1) | yes (POSIX and Windows) | real stdio shim | S › mcp probe › never prints the token or raw control characters: $row |

### Builders: delegation, reuse, reaping and keepalive

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-129 | Delegation: fresh builder with model/effort/mode via ACP, compact payload (summary truncated to 2000 chars, changed files, failure inspection) | orchestrator.ts:75-130, 553 | P › attaches MCP only to parent sessions (Depth Cap = 1), applies model/effort/mode via ACP, and returns compact payload | yes | fake | same (add truncation/failure rows) |
| ACP-130 | Builder reuse when warm/idle; recycle when unknown, busy, cold or over maxBuilderTurnsBeforeRecycle | orchestrator.ts:532 | P › reuses warm builders and recycles unknown, busy, or max-turn builders; P › marks idle builder cold at 270s… | yes | fake | P › reuses warm builders… |
| ACP-131 | Setup failure (model unavailable, settings rejected, exception, ACP rejection) returns an error, sends no prompt, cleans up | orchestrator.ts:553-720 | P › returns an error and sends no prompt when a reused builder rejects settings; P › errors before prompting when the configured builder model is unavailable; P › cleans up failed builder setup after exception; P › cleans up failed builder setup after ACP rejection | yes | fake | NEW: builder setup failure table |
| ACP-132 | Hydrogen effort guard: reject requested xhigh, cap configured xhigh/max at high, reapply previous effort on model switch | orchestrator.ts:147, 517 | P › rejects explicit xhigh on the agy default Hydrogen…; P › accepts explicit xhigh on a warm Neon builder…; P › restores the previous builder effort…; P › guards Hydrogen effort when delegate_task uses the configured builder model | yes | fake | NEW: Hydrogen effort guard table |
| ACP-133 | maxParallel FIFO queue | orchestrator.ts:475-512 | P › enforces maxParallel concurrency limit with FIFO queueing | yes | fake | same |
| ACP-134 | Escalate after maxConsecutiveBuilderFailures | orchestrator.ts:553 | P › escalates after maxConsecutiveBuilderFailures consecutive failures | yes | fake | same |
| ACP-135 | Permission ceiling from parent; cancelled builder creation cleaned up; queue flushed on disable/restart; unbindSession | orchestrator.ts:301-390 | P › enforces permission ceiling, cleans up cancelled builder creation, flushes queue on disable/restart, and handles unbindSession | yes | fake | same |
| ACP-136 | Reaper: soft cutoff max(30, ttl−30) s marks cold; hard TTL closes and removes; exempts active, approval-pending, focused | orchestrator-reaper.ts:40-160 | P › marks idle builder cold at 270s…; P › hard-reaps idle builder at 300s…; P › never reaps builders that are active… | yes | fake + fake timers | NEW: C3 reaper timeline |
| ACP-137 | Planner keepalive: off by default, gates (onlyWhileBuildersActive, minContextTokens), interval, maxPings incl. failures, hidden "." entries, waits for idle planner | orchestrator-reaper.ts:111 | P › keeps planner cache keepalive off by default…; P › backs off failed planner keepalives… | yes | fake + fake timers | P › keeps planner cache keepalive off by default… |
| ACP-138 | Planner cache status warm / expiring (<60 s) / cold; builder warm remaining seconds | orchestrator-reaper.ts:73-110 | T › displays Orch: status in Footer only for planner sessions… (indirect) | yes | unit | NEW rows in C3 reaper timeline |

### Orchestrator in the UI

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-044 | CustomOrchestratorBigArt falls back to small tiles < 29 cols and "OR" < 13 cols | src/mascot/ModelArt.tsx:135 | CL-94 | yes | RC | CL-94 |
| UIV-062 | Orch: summary in footer for planner sessions only, live model/effort over static config, single-line when narrow | src/ui/Footer.tsx; src/ui/orchestrator-display.ts | CL-86, CL-89, CL-93, TA-28 | yes | PU + APP | CL-93 (PU), TA-28 (APP) |
| UIV-139 | Live child Builders: working / waiting approval / warm idle with TTL ("4m left") / cold; respects maxRows | src/ui/SubagentStrip.tsx:16; orchestrator-display.ts:100,137 | CL-87 | yes | PU + RC | CL-87 (add TTL-map rows, gap 113-125,142-146) |
| UIV-140 | subagentStripRows row accounting | src/ui/SubagentStrip.tsx:38 (uncovered) | none | yes | PU | CL-87 row |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-020 | D-504 | The `delegate_task` description steers the Planner from `invoke_subagent` to `delegate_task` (explicit user request excepted), under a `Builder routing` header; native `invoke_subagent` calls are shown and keep the normal permission flow, never cancelled or auto-answered | src/acp/mcp-server.ts `buildDelegateTaskTool`; only recognized for display at src/store/tool-call-model.ts:127-129 | protocol › builds the delegate_task schema from %s; protocol › X-020 (2 rows) | model behavior can't be proven with the fake agy; the live count is in TEST_WATCHLIST | the lifecycle part of D-504 (attachment after a mid-session switch, toggle, reload) is still open |


## 15. Quota, usage stats and context window

The `agy usage` quota probe and cache, `stats.jsonl` and its analytics, turn usage, the auto-compact window, and how quota and context show in the footer and context panel.

Owner test files: `tests/acp/quota.test.ts`; `tests/store/local-stats.test.ts`; `tests/ui/chrome-and-layout.test.tsx` (quota, usage and context display); `tests/store/persistence.test.ts` (auto-compact). Rows: 35.

### Quota probe and cache

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-112 | parseAgyUsageOutput: used = 100 − remaining, epoch resets normalized, overshoot clamped, window from id suffix ("unknown" fallback), malformed groups skipped, invalid payload → null | src/acp/quota.ts:68-120 | Q › inverts remaining into used percent…; Q › rejects invalid payloads; Q › clamps overshoot… | yes | unit | Q › inverts remaining… (it.each) |
| ACP-113 | probeAgyQuota: `agy usage --json`, policy env, 30 s timeout, 1 MiB cap; classifies too_old (version or stderr), auth, error | quota.ts:121-165 | Q › spawns agy usage --json with safe env; Q › enforces the policy limits…; Q › short-circuits too_old…; Q › classifies unknown-subcommand…; Q › classifies auth errors; Q › does not treat words like author…; Q › returns error on spawn failure… | yes | unit | Q › short-circuits too_old… (classification it.each) + Q › spawns agy usage --json… (spawn contract) |
| ACP-114 | Quota cache: validated load (null on any invalid shape), atomic save | quota.ts:169-216 | Q › loads null for … (9 tests); Q › survives a corrupt cache file; Q › persists a successful probe snapshot; Q › keeps quota state when the cache cannot be written | yes | unit | Q › loads null for missing file (it.each) |
| ACP-115 | QuotaManager windows: 5 min auto, 1 min post-turn floor, force; dedup of concurrent refreshes; throttle after error; old snapshot kept | quota.ts:269-330 | Q › deduplicates…; Q › honors the refresh windows and force; Q › tick respects the 1-minute floor…; Q › throttles plain refresh…; Q › keeps the old snapshot on error; Q › start() polls every 5 minutes | yes | unit + fake timers | Q › honors the refresh windows and force |
| ACP-116 | too_old is sticky (timer stops, force blocked) | quota.ts:269 | Q › too_old is sticky… | yes | unit | same |
| ACP-117 | setEnabled persists, aborts, clears loading; re-enable probes at once; disabled → no hydrate, no probe; dispose aborts and is idempotent | quota.ts:326-370 | Q › setEnabled(false)…; Q › setEnabled(true)…; Q › dispose() aborts…; Q › does not hydrate…; Q › start() with quota off… | yes | unit | Q › setEnabled(false) persists… |
| ACP-118 | Cache hydrates state synchronously when enabled | quota.ts:233 | Q › hydrates synchronously from cache when enabled | yes | unit | same |

### Turn usage, stats.jsonl and analytics

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-104 | normalizeTurnUsage / turnTotalTokens / resolveTurnTokens (non-record → null; totalTokens 0 handling differs between the two) | src/acp/usage.ts:14, 32, 40 | indirect (store/stats tests) | yes | unit | NEW: turn usage table (flag the near-duplicate functions to the stats area) |
| ST-060 | A record is sanitized only when: ts is finite and ≥0, sessionId is non-empty, modelId/effort are strings, at least one token field is present, and all token fields are finite and ≥0. totalTokens defaults to input + output + thought. | src/store/local-stats.ts:42-101 (:54 uncov) | LS › toTurnStatRecord clamps invalid counts and derives total tokens from usage | yes | pure-unit | LS › toTurnStatRecord … (REWRITE as it.each incl. sanitize rejects) |
| ST-061 | Load skips bad and truncated lines. Missing, empty or all-invalid input returns `[]` and never throws. | local-stats.ts:120, :193 | LS › returns [] without throwing when stats.jsonl is missing, empty, or has only invalid lines; LS › skips a truncated last line and loads the valid lines only | yes | fs-in-tmpdir | LS › returns [] … (it.each incl. truncated row) |
| ST-062 | Legacy `stats.json` (array or `{turns:[]}`) is imported once, only on ENOENT of stats.jsonl. The new file is 0600 and the legacy file is left byte-identical. | local-stats.ts:149-191 (:162 uncov) | LS › imports a legacy stats.json once, writes stats.jsonl 0o600, and leaves stats.json byte-identical; LS › does not import the legacy stats.json when stats.jsonl fails with a non-ENOENT error | yes | fs-in-tmpdir | KEEP both; add `{turns:[]}` row (gap) |
| ST-063 | An append after a truncated tail starts on a fresh line. Append mode is 0600 in a 0700 dir. | local-stats.ts:210-235 | LS › appends on a fresh line after a crash-truncated last line; LS › Review Focus #3: recordTurn + flushSync persists valid JSONL lines after truncated tail with mode 0600; LS › appendLocalStat appends one line with 0o700 dir and 0o600 file permissions | yes | fs-in-tmpdir | LS › Review Focus #3: recordTurn + flushSync … |
| ST-064 | The stats store reads lazily: no read until `getTurns()` or `subscribe()`. | local-stats.ts:247-270 | LS › Review Focus #5: createLocalStatsStore defers reading stats.jsonl until getTurns() or subscribe() | yes | fs-in-tmpdir | KEEP |
| ST-065 | `recordTurn` before the first lazy load merges pending records with the loaded ones (no loss, no duplicate). | local-stats.ts:261 (uncov) | none | yes | fs-in-tmpdir | NEW: recordTurn before lazy load merges pending (gap) |
| ST-066 | Flush runs on an unref'd `setTimeout 0`. `flushSync` writes every pending turn. On repeated failure, pending is capped at 500 and the oldest are dropped. | local-stats.ts:244-330 | LS › persists every turn in an oversized batch when the file is writable; LS › caps the pending retry buffer on repeated flushSync failures, dropping oldest | yes | fs-in-tmpdir | KEEP both |
| ST-067 | Two stores on one file keep every interleaved turn and notify subscribers. The in-memory view does not pick up other processes' appends until reload. | local-stats.ts:247 | LS › two stores on one file keep every interleaved turn and notify subscribers | yes | fs-in-tmpdir | KEEP |
| ST-068 | Cross-process appends do not lose lines (O_APPEND). Verified 0/5 runs lost, 4 procs × 200 (see TEST_WATCHLIST.md). | local-stats.ts:210 | none | yes | multi-process | optional NEW (cheap, deterministic) |
| ST-069 | `summarizeStats` covers ranges all/7d/30d, aggregates, 365-day heatmap, perModel tokensPerDay and spanDays. | src/store/stats-analytics.ts:103-260 | LS › filters all / 7d / 30d ranges, computes aggregates, favoriteModelId, heatmap, and perModel tokensPerDay | yes | pure-unit | KEEP |
| ST-070 | favoriteModelId picks the most turns, then the most tokens, then lexical order. perModel sort uses the same tie-breaks. | stats-analytics.ts:200-246 (:209-211, :245-246 uncov) | LS › tie-breaks favoriteModelId by highest totalTokens when turn counts are equal | yes | pure-unit | same test → it.each with a lexical row (gap) |
| ST-071 | Current streak ends today or yesterday. Longest streak. Future-dated days are skipped. No turns gives 0/0. | stats-analytics.ts:62-100 (:67, :85 uncov) | LS › computes currentStreakDays (ending today or yesterday) and longestStreakDays accurately | yes | pure-unit | same test + empty and future rows |
| ST-072 | `computeEffortMultiplier` returns null when the default level is null, target equals default, there are fewer than 5 turns, or default mean ≤0 / target mean 0. | stats-analytics.ts:273-330 | LS › returns null when defaultLevel is null, target equals default, fewer than 5 turns exist, or default mean <= 0; LS › returns null when the selected level averages 0 tokens | yes | pure-unit | merge into one it.each |
| ST-073 | Uses the ≤20 most recent turns per level on the same base model and stops scanning early once both levels have 20. | stats-analytics.ts:300-318 (:310 uncov) | LS › computes ratio over most recent up to 20 turns per level on matching base model, ignoring other models; LS › computeEffortMultiplier reverse-scans 20,000 turns in <10 ms | yes | pure-unit | KEEP ratio; REWRITE perf as a deterministic read-count check (Proxy) |

### Context window and auto-compact

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-130 | Auto-compact override parse: bare positive integer, K/M with decimals, integer percent 1..100. Rejects others. | src/store/auto-compact.ts:13 | P › parses bare positive integer token counts; P › parses K and M shorthand with optional decimals; P › parses integer percentages 1..100; P › rejects invalid, non-positive, fractional bare/percent, or non-string inputs | yes | pure-unit | NEW: parseAutoCompactOverride it.each (accept+reject) |
| ST-131 | Window: default 400K clamped to model window. Percent and token overrides are clamped. A non-positive model window uses the raw value. | auto-compact.ts:64 (:76 uncov) | P › uses default 400K clamped to model window when override is absent or invalid; P › resolves percent and token overrides and clamps to model window | yes | pure-unit | merge into it.each |
| ST-132 | Percent of window. A window ≤0 gives 0. | auto-compact.ts:88 | P › computes percent of the auto-compact window; P › returns 0 when the window is not positive | yes | pure-unit | merge into it.each |

### Quota, usage and context display

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-054 | Ctx shown in tokens relative to launchAutoCompact, no % suffix | src/ui/Footer.tsx:82 | CL-53 | yes | PU | CL-53 REWRITE (drop color part) |
| UIV-056 | Context level steps at 25/50/90% of auto-compact window; NaN/negative -> calm | src/ui/usage-color.ts:36 | CL-41, CL-42 | yes | PU | CL-41 it.each |
| UIV-057 | Usage color is monotonic over percent; 4 steps on ansi16; none without color | src/ui/usage-color.ts:15,58 | CL-39, CL-40, CL-43 | partly (colors) | PU | CL-40 (property, no hex) |
| UIV-058 | Quota bar fills by % used, never full below 100, never empty above 0 | src/ui/quota-format.ts:70 | CL-45 | yes | PU | CL-45 |
| UIV-059 | Status-line quota: active pool only, highest-used fallback, weekly, percent, staleness, null when unavailable | src/ui/quota-format.ts:82 | CL-46, CL-47, CL-48, CL-49 | yes | PU | CL-48 it.each |
| UIV-060 | Quota error text formatting | src/ui/quota-format.ts:48 | none | yes | PU | CL-48 row (gap) |
| UIV-061 | Agents Gemini quota line: Gemini group only, 5h Session + Weekly, max percent, dim stale, null for null/too_old/missing, "Quota off" when disabled, never Claude | src/ui/quota-format.ts:128-153 | CL-44, SS-30, SS-31, SS-32 | yes | PU | SS-31 it.each |
| UIV-063 | Cached-token formatting | src/ui/token-format.ts:31 | none in my files | yes | PU | add row to existing token-format test (owner: commands/usage area) |
| UIP-166 | ContextPanel: occupancy grid + real token numbers, Esc/Enter close | ContextPanel.tsx:238-260 | OT-08 (chrome) | yes | C | other area (chrome) |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-010 | D-221 | Unused quota bucket (null/epoch reset) shows "not started" instead of a countdown | src/ui/quota-format.ts:20-27 (`formatResetTime`) | tests/ui/pickers-and-modals.test.tsx › renders Usage tab with Gemini & Claude/GPT % used, session tokens, auto-compact %, and refreshes on r | yes / pure | NEW: `formatResetTime` it.each (null, epoch, <1m, m, h m, d h) next to UIV-058 bar test; doc copy "0% used (not started)" differs from code "N% used · not started" |


## 16. Persistence, config and state dir

Atomic writes, the state dir and its legacy migration, `config.json`, `sessions.json`, `open-sessions.json` and `history.json`.

Owner test files: `tests/store/persistence.test.ts`. Rows: 41.

### Atomic writes, state dir and legacy migration

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-001 | `writeFileAtomic` writes via an O_EXCL temp file and rename. The file is 0600 and the new dir is 0700 (POSIX). | src/store/atomic-file.ts:51 | P › creates a 0600 file in a fresh 0700 dir; P › overwrites an existing file | yes | fs-in-tmpdir | P › creates a 0600 file in a fresh 0700 dir (fold "overwrites" in as a second write) |
| ST-002 | On write failure the temp file is unlinked and the error rethrown. | atomic-file.ts:66-80 | P › leaves no tmp file when rename fails | yes | fs-in-tmpdir | P › leaves no tmp file when rename fails |
| ST-003 | A `writeSync` failure closes the open fd before unlinking. | atomic-file.ts:67-69 (uncov) | none | yes (spy `fs.writeSync`, verified, see TEST_WATCHLIST.md) | fs-in-tmpdir | NEW: write failure closes fd and leaves no tmp |
| ST-004 | A cached dir removed externally is recreated once on ENOENT. | atomic-file.ts:17 | P › recreates a cached directory if removed externally before a subsequent write | yes | fs-in-tmpdir | P › (same) |
| ST-005 | On win32 only, rename is retried up to 4 attempts on EPERM/EBUSY with no delay. Other codes and other platforms get a single attempt. | atomic-file.ts:32-45 (uncov branches 33, 40) | none | yes (verified, see TEST_WATCHLIST.md) | pure-unit with fs spy and platform override | NEW: win32 rename retry (it.each EPERM/EBUSY, gives up at 4, no retry on linux or EACCES) |
| ST-006 | An existing directory keeps its mode; only newly created dirs get 0700 (observed: a pre-existing 0755 dir stays 0755). | atomic-file.ts:12 | none | yes | fs-in-tmpdir | NEW row in the state-dir round trip (document the behavior, do not assert a tighten) |
| ST-007 | `readJsonRecord` returns `{}` for a missing, empty, invalid or array/non-object file. | atomic-file.ts:84 | P › returns {} when file is missing, empty, or malformed JSON (via loadSessionMeta) | yes | fs-in-tmpdir | P › returns {} when file is missing, empty, or malformed JSON (make it it.each incl. `[]`) |
| ST-008 | State home is an absolute `XDG_STATE_HOME`; otherwise `~/.local/state` (blank or relative XDG ignored). | src/store/state-dir.ts:16-36 | P › resolves under absolute XDG_STATE_HOME; P › falls back to ~/.local/state when unset, blank or relative | yes | pure-unit | NEW: state dir resolution table (it.each over platform × env) |
| ST-009 | On win32: absolute XDG, then absolute `LOCALAPPDATA`, then HOME/USERPROFILE/homedir + `AppData\Local`, all with `path.win32`. | state-dir.ts:26-32 | P › resolves Windows state dir via XDG_STATE_HOME, LOCALAPPDATA, or USERPROFILE fallback | yes (pure path math); real Windows FS: CI only | pure-unit | same table as ST-008 |
| ST-010 | `resolveStatsPath` / `resolveQuotaCachePath` / legacy dir are joined under the state dir. | state-dir.ts:48-72 (quota path uncov) | indirectly via LS | yes | pure-unit | row in the ST-008 table |
| ST-011 | Legacy `anti-friction` is migrated by rename when only it exists. Results: `migrated`, `already_new`, `none`, and `conflict` (touches neither, returns a warning). | state-dir.ts:78-109 | P › migrates old-only directory; P › leaves new-only directory untouched; P › reports conflict when both exist and touches neither; P › creates nothing when neither exists | yes | fs-in-tmpdir | NEW: legacy migration it.each (4 rows) |

### config.json

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-020 | Each config field defaults when missing or invalid. Fields: quotaEnabled true, stickyHeader true, headerSize full, defaultMode auto (applies to new sessions only; with nothing saved, new sessions start in auto when agy offers it), fileIcons, chatDetail, notifications, autoCompactOverride, defaultEffort, defaultModel, defaultRole. | src/store/local-config.ts:234 FIELDS, :284 | P › defaults to quotaEnabled true and stickyHeader true for missing/invalid content; P › loads invalid fileIcons/chatDetail as defaults and persists setters at 0600; P › defaults headerSize to full, ignores invalid values, and persists setHeaderSize at 0600; P › loads valid defaultEffort values and ignores invalid strings/numbers | yes | fs-in-tmpdir | NEW: config field table (it.each over FIELDS: default / valid / invalid / reset) |
| ST-021 | Legacy `chatDetail: "focused"` loads as `"minimal"`. | local-config.ts:75 | P › loads invalid fileIcons/chatDetail as defaults and persists setters at 0600 (check) | yes | pure-unit | row in ST-020 table |
| ST-022 | `notifications` and `defaultRole` (planner only) load and persist. | local-config.ts:253, :298, :301, :430 (uncov) | none | yes | fs-in-tmpdir | row in ST-020 table (gap) |
| ST-023 | A required field set to `undefined` resets to its default. An optional field set to `undefined` is deleted. An invalid value keeps the base value. | local-config.ts:307-330 (:317 uncov) | P › setDefaultEffort preserves quotaEnabled, setQuotaEnabled preserves defaultEffort, and undefined removes defaultEffort | yes | pure-unit | row in ST-020 table |
| ST-024 | `update` re-reads the latest file (read-merge-write), so sibling fields written by another instance survive. | local-config.ts:413 | P › store persists across reloads; P › persists stickyHeader and autoCompactOverride, ignores invalid overrides, and preserves all fields across read-merge-write; P › saves defaultModel and defaultMode, defaulting the mode to auto | yes | fs-in-tmpdir | P › store persists across reloads (rewrite as a two-instance RMW check) |
| ST-025 | A no-op patch skips the write. A commit failure keeps the previous in-memory state. | local-config.ts:413-440 | P › Review Focus #3: local-config.update keeps previous in-memory state on disk write failure and skips no-op writes | yes | fs-in-tmpdir | P › Review Focus #3: local-config.update … (KEEP) |
| ST-026 | Orchestrator config is normalized. Clamps: maxParallel ≥1, maxConsecutiveBuilderFailures ≥1, builderIdleTtlSeconds ≥60, maxBuilderTurnsBeforeRecycle ≥1, intervalSeconds ≥30, maxPings ≥0, minContextTokens ≥0. Role model is trimmed and effort validated. | local-config.ts:48, :90-180 | P › normalizes, clamps, persists orchestrator config and skips no-op writes | yes | pure-unit | same test, REWRITE as it.each of clamps without the `DEFAULT_ORCHESTRATOR_CONFIG` literal |
| ST-027 | Orchestrator patch `undefined` removes the key. A non-record orchestrator loads as the default. | local-config.ts:164, :348 (uncov) | none | yes | pure-unit | row in ST-026 table (gap) |
| ST-028 | The in-memory config store applies the same normalization without disk. | local-config.ts:444 | used by tests/e2e/tui-acp.test.tsx | yes | pure-unit | covered by ST-020 table run against both stores (`describe.each`) |

### sessions.json

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-030 | Entries are sanitized on load. Title, color and parentSessionId are trimmed. Settings values must be non-empty strings. Directories are filtered. Role must be planner or builder. Invalid entries are dropped. | src/store/local-session-meta.ts:70-106 | P › filters invalid entries and non-string fields while keeping valid title and color; P › round-trips session settings and drops non-string values; P › ignores malformed additionalDirectories entries; P › persists and sanitizes session role and parentSessionId and skips no-op writes | yes | pure-unit | NEW: session-meta sanitize table (it.each) |
| ST-031 | `__proto__`, `constructor` and `prototype` are never session keys, on load or on set. | local-session-meta.ts:52, :292 | P › never turns __proto__/constructor/prototype keys into session entries; P › guards session meta lookups against Object.prototype keys like toString and valueOf | yes | pure-unit | merge into one it.each "prototype-key guard" |
| ST-032 | Title/color/dirs/settings/role patches merge into the existing entry. Clearing one field keeps the siblings. An empty entry is deleted. | local-session-meta.ts:192-240 (:200, :222, :230 uncov) | P › persists title and color overrides across reloads without clobbering sibling fields; P › persists additionalDirectories at 0600 and survives color reset and reload | yes | fs-in-tmpdir | P › persists title and color overrides across reloads without clobbering sibling fields (extend with dirs/settings rows) |
| ST-033 | A blank title or color passed to the setter is ignored. Color `undefined` clears it. | local-session-meta.ts:322-336 (:324, :334 uncov) | none at meta level (store-level SS › stores and persists local session title overrides, notifies listeners, and updates badges (#33) partly) | yes | pure-unit | row in ST-032 |
| ST-034 | Read-merge-write keeps other instances' entries (same process, sequential). | local-session-meta.ts:287-315 | P › keeps edits from another instance when writing | yes | fs-in-tmpdir | KEEP |
| ST-035 | A no-op patch refreshes `currentMap` from disk when another instance changed it, without writing. | local-session-meta.ts:296-300 | P › refreshes currentMap from disk when a no-op patch sees concurrent updates from another instance | yes | fs-in-tmpdir | KEEP |
| ST-036 | `setSessionMeta` with a multi-field patch does exactly one rename. | local-session-meta.ts:287 | P › Review Focus #3: setSessionMeta batches full patch into 1 RMW rename while preserving another instance's entries | yes | fs-in-tmpdir | KEEP |
| ST-037 | Concurrent writers in separate processes do **not** keep each other's changes under overlapping writes (no lock). See TEST_WATCHLIST.md. | local-session-meta.ts:287 | none | yes (deterministic repro) | fake multi-process | NEW (optional): document as known limitation, or fix with a lock first |

### open-sessions.json and history.json

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ST-040 | Open sessions persist atomically at 0600 per workspace. Workspaces are isolated. Concurrent stores in one process keep each other's workspaces. | src/store/local-open-sessions.ts:134-180 | P › persists atomically at 0600, isolates workspaces, preserves concurrent writes, deduplicates, and handles malformed JSON | yes | fs-in-tmpdir | KEEP (split out the cap) |
| ST-041 | Upsert moves the entry to the front and dedupes by sessionId. An upsert of an unchanged entry already at the front is a no-op (no write). | local-open-sessions.ts:134-158 (:146-147 uncov) | same mega test (dedupe only) | yes | fs-in-tmpdir | NEW: open-sessions cap and no-op it.each |
| ST-134 | A failed write of `history.json`, `sessions.json` or `open-sessions.json` keeps the change in memory, reports once, and the next write saves everything; the App shows a banner and still sends the prompt | src/store/state-file.ts; src/ui/App.tsx | `tests/store/persistence.test.ts` › state files that cannot be written (it.each); `tests/e2e/tui-acp.test.tsx` › still sends a prompt when the state dir cannot be written | yes | fs-in-tmpdir | same |
| ST-135 | A settings change updates the session before it is saved | src/store/session-store.ts (applyConfig, applySessionUpdate) | `tests/store/session-store.test.ts` › changes the session before saving it (it.each) | yes | pure-unit | same |
| ST-042 | Cap of 50 per workspace, applied on load and on upsert (oldest dropped). | local-open-sessions.ts:24, :92, :150 (:92 uncov) | none | yes | fs-in-tmpdir | NEW: open-sessions cap and no-op (gap) |
| ST-043 | Removing the last entry deletes the workspace key. Unsafe workspace keys and invalid entries are ignored. | local-open-sessions.ts:161, :41-48, :136-140 (uncov) | partly in the mega test | yes | pure-unit | row in the NEW test |
| ST-044 | History records a prompt per cwd, trimmed. A blank prompt is ignored. | src/store/local-history.ts:123 | P › persists atomically at 0600, filters by cwd, deduplicates consecutive entries, caps at 500, and merges session prompts | yes | fs-in-tmpdir | KEEP |
| ST-045 | Dedup applies only when the **global** last entry has the same text and cwd. Interleaving workspaces defeats it. | local-history.ts:129-132 | same | yes | fs-in-tmpdir | row in KEEP test |
| ST-046 | Since PR #2 the cap is 500 entries per workspace, with a 5,000-entry overall ceiling, applied on record and on load. | local-history.ts:20, :71, :136 | P › history cap rows (load and save tables) | yes | fs-in-tmpdir | history cap rows in `persistence` |
| ST-047 | Invalid history entries and non-array JSON load as empty or filtered. | local-history.ts:29-61 (uncov 31, 34, 38, 61) | none | yes | pure-unit | row in KEEP test |
| ST-048 | `mergePromptHistory` dedupes consecutive duplicates, including at the persisted/session seam. | local-history.ts:90 | P › persists atomically at 0600, … merges session prompts | yes | pure-unit | KEEP |
| ST-049 | `record` re-reads disk, so two stores in one process don't clobber each other. | local-history.ts:128 | P › re-reads and merges history.json on record() so concurrent stores do not clobber each other | yes | fs-in-tmpdir | KEEP |
| ST-050 | Across processes, overlapping `record` calls lose entries (see TEST_WATCHLIST.md). | local-history.ts:123 | none | yes | multi-process | document (see TEST_WATCHLIST.md) |


## 17. Terminal, Ctrl+C, alerts and exit

Terminal capabilities, input and mouse decoding, resize, alt screen, Ctrl+C to copy, clear and exit, signals and teardown, background bell alerts.

Owner test files: `tests/ui/terminal-and-exit.test.tsx`; `tests/e2e/cli-process.test.ts` (signals and teardown); `tests/ui/chrome-and-layout.test.tsx` (background attention). Rows: 38.

### Terminal capabilities, input decoding and resize

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-001 | Color mode: non-empty NO_COLOR -> none; TERM=dumb -> none (even with COLORTERM); COLORTERM truecolor/24bit -> truecolor; otherwise ansi16 | src/ui/theme.ts:37 | TE-10..TE-15 | yes | PU | TE "terminal capability table" (it.each) |
| UIV-002 | supportsTruecolor recognizes WT_SESSION, iTerm.app, COLORTERM; Apple_Terminal stays on fallback | src/ui/terminal.ts:158 | CL-85 | yes | PU | TE capability table |
| UIV-003 | supportsHyperlinks: known terminals on, opt-outs honoured, truecolor alone does not imply OSC 8 | src/ui/terminal.ts:174 | TE-07, TE-08, TE-09 | yes | PU | TE capability table |
| UIV-004 | Animations only when color is on and stdout is a TTY | src/ui/animation-clock.ts:19 | TE-16..TE-19 | yes | PU | TE capability table |
| UIV-005 | AnimationClock shares one timer across subscribers, stops at last unsubscribe, never starts when disabled | src/ui/animation-clock.ts:48 | TE-20, TE-21 | yes | PU | TE-20 (absorbs TE-21 as 2nd phase, optional) |
| UIV-006 | useAnimationTick subscribes only while active; unsubscribes on toggle/unmount | src/ui/animation-clock.ts:127 | TE-22 | yes | RC | TE-22 |
| UIV-007 | SGR mouse decoding: isSgrMouseSequence; left click (ignores release, wheel, right click, text); pointer press/drag/release; wheel up/down ignoring Shift | src/ui/terminal.ts:37,63,90,104,133 | TE-03, TE-04, TE-05, TE-06 | yes | PU | TE "SGR decode table" (it.each sequence -> event) |
| UIV-008 | extractPrintableInput drops escapes, SGR reports, control chars, single-char ESC sequences; keeps surrounding text | src/ui/terminal.ts:45 | TE-32, TE-33, TE-34 | yes | PU | TE-32 as it.each |
| UIV-009 | subscribeSgrMouse: one shared stdin listener; buffers without ESC skipped | src/ui/mouse-events.ts:15 | TE-30, TE-31 | yes | PU | TE-30 (merge TE-31) |
| UIV-010 | Resize coalescing on a fixed ~34 ms cadence; unsynchronized clears suppressed; repaint inside BSU/ESU (DEC 2026) | src/ui/terminal.ts:26,260 | TE-01, TE-02 | partly (sequence yes, visual no) | PU with fake timers + RC | TE-01, TE-02 |
| UIV-011 | Final layout after a resize drag is correct (one footer on last row, nothing wider than terminal) | src/ui/terminal.ts:260, src/ui/text-layout.ts:173 | TE-02 (Ink fake stdout) | yes | PTY (verified 9/9 in tmux) | PTY-SMOKE (new) |
| UIV-012 | Fullscreen session enables alt screen, hides cursor, disables autowrap, enables SGR mouse ?1000/?1002/?1006; all restored on exit, 2x Ctrl+C exits 130 | src/ui/terminal.ts:2-26 (+ cli, other area) | TE-03 (constants only); cli-process (other area) | yes | PTY (verified) | PTY-SMOKE (new) |
| UIV-013 | Ink incremental rendering on | src/ui/terminal.ts (INK_RENDER_OPTIONS) | TE-29 | no (constant) | none | none (DROP TE-29) |
| UIV-014 | No color SGR at all under NO_COLOR / TERM=dumb in the real App | src/ui/theme.ts:37, src/ui/semantic-colors.ts:128 | CL-64 (ModelArt only), CL-43 (contextLevel only) | yes | APP (assert no `\x1b[3x`/`38;` in frames) or PTY | new "no-color contract" row in LAYOUT-MATRIX |
| UIV-015 | Cell width: truncateCells exact width in linear time; wrapCells wraps by cell width incl. wide chars | src/ui/text-layout.ts:16,24,128 | CL-81, CL-82 | yes | PU | CL-81, CL-82 |
| UIP-050 | Real terminals emit SGR mouse (`?1002h`/`?1006h` enabled) | src/cli.ts (mouse enable) | OT-12 (cli PTY contract) | partly | P + M | other area (terminal) |

### Alt screen, signals and teardown

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-014 | Render enters alt screen, disables autowrap, enables SGR mouse unless --no-mouse | src/cli.ts:458-469 | C › wires TTY alternate-screen…; C › supports --no-mouse… | yes | inproc-main + sub | C › wires TTY alternate-screen… |
| ACP-015 | A numeric Ink exit result becomes process.exitCode (double Ctrl+C → 130) | src/cli.ts:473 | C › wires TTY alternate-screen… | yes | inproc-main | C › wires TTY alternate-screen… |
| ACP-018 | SIGINT → exit 130, SIGTERM → exit 143, after restoring the terminal and async cleanup | src/cli.ts:394 | C › applies --process-per-session… (SIGTERM 143, sub) | yes | inproc-main | NEW: cli signal & fatal teardown table (verified) |
| ACP-019 | A second signal forces process.exit immediately | src/cli.ts:396-399 | none | yes | inproc-main | NEW: cli signal & fatal teardown table (verified) |
| ACP-020 | Teardown deadline: process exits after 5 s even if client.stop() hangs | src/cli.ts:402 | none | yes | inproc-main + fake timers | NEW: cli signal & fatal teardown table (verified) |
| ACP-021 | uncaughtException restores the terminal, prints "Supergravity crashed: …", flushes and exits 1 (an unhandled rejection no longer does: ACP-153) | src/cli.ts:410 | none | yes | inproc-main | NEW: cli signal & fatal teardown table (verified) |
| ACP-022 | process "exit" handler restores terminal (mouse off, autowrap on, Ink unmount) and runs cleanupSync (stats flush, debug log close, stopSync) | src/cli.ts:326, 366, 417 | C › wires TTY alternate-screen… (partially) | partly | inproc-main | C › wires TTY alternate-screen… |
| ACP-023 | Async cleanup disposes quota and remote-control before client.stop() | src/cli.ts:340 | C › wires TTY alternate-screen… | yes | inproc-main | C › wires TTY alternate-screen… |
| ACP-024 | All process listeners are removed in `finally` (no leak across main() calls) | src/cli.ts:483-490 | none (found by the experiment: leaked listeners only when a test never lets main() finish) | yes | inproc-main | NEW: cli signal & fatal teardown table (assert listener counts restored) |
| ACP-153 | An unhandled rejection shows `Internal error: …` in the banner (first line, stripped, redacted, 200 characters, repeats within 5 s dropped, up to 5 queued before the UI), is logged with its stack under `--debug`, and sessions keep running; `uncaughtException` stays fatal. | src/cli.ts `handleRejection`, src/ui/app/internal-errors.ts, use-internal-errors.ts | C › rejection rows with debug on and off; C › internal error channel including structured reasons; C › PTY SIGUSR2 banner then SIGTERM 143 | yes | inproc-main + PTY | KEEP |

### Ctrl+C

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIP-105 | First Ctrl+C copies a selection (legacy `\x03` terminals) without clearing | use-ctrl-c-exit.ts:55-57 | OT-04 | yes | C | T-CTRLC row |
| UIP-106 | Else clears a non-empty draft/images (and in-flight clipboard reads) | use-ctrl-c-exit.ts:57-60 | OT-02, PI-28 | yes | C | T-CTRLC row |
| UIP-107 | Else arms exit and shows the notice; second press within the window exits 130 | use-ctrl-c-exit.ts:62-72, cli.ts:96 | OT-01, OT-06, OT-11 | yes | C + P | T-CTRLC + cli-process (exit code) |
| UIP-108 | Second press after the window does not exit (re-arms) | use-ctrl-c-exit.ts:62, 69-71 | none | yes (Date.now spy) | C | T-CTRLC row (gap) |
| UIP-109 | With an overlay open Ctrl+C never clears the draft (arms instead) | use-ctrl-c-exit.ts:53-54, overlay.ts:20 | OT-01 | yes | C | T-CTRLC row |
| UIP-110 | With ask_question open, Ctrl+C clears the Other text first; with nothing typed it arms | use-ctrl-c-exit.ts:49-53, AskQuestionPicker clearOther | PM-19 (handle only) | yes | C | T-CTRLC row (lines 51-54 uncovered) |
| UIP-111 | Ctrl+Shift+C never clears or arms; kitty `CSI 99;5u` acts like `\x03` | use-ctrl-c-exit.ts:46 | OT-03, OT-05, OT-06 | yes | C | T-CTRLC rows |

### Background alerts

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| UIV-180 | Background session needing input/approval writes one `BEL + OSC 9` alert naming the session with control characters stripped from the title (PR #2) | src/ui/App.tsx:441-469 | none (uncovered); research prototype (bell) | yes (verified) | APP + stdout spy | ATTENTION-SCENARIO (new) |
| UIV-181 | Bell throttled to once per 5 s | src/ui/App.tsx:462 | none; research prototype (bell) | yes | APP | ATTENTION-SCENARIO |
| UIV-182 | No bell for the foreground session, when notifications are off, or when stdout is not a TTY | src/ui/App.tsx:458 | none; research prototype (bell) | yes | APP | ATTENTION-SCENARIO |
| UIV-183 | Background attention counts treat error as needing input | src/ui/App.tsx:430-439 | none | yes | APP | ATTENTION-SCENARIO row |
| UIV-184 | Footer shows background "needs approval" badge | src/ui/Footer.tsx:104 | CL-58 (pure); research prototype (bell) (APP) | yes | APP | ATTENTION-SCENARIO |

### Documented behaviors with no code row (X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-003 | D-055 | Ink kitty keyboard protocol in `auto` mode with `disambiguateEscapeCodes` | src/cli.ts:91 (`INK_RENDER_OPTIONS.kittyKeyboard`) | none | only as a constant check (AGENTS.md forbids) or PTY with a kitty-answering terminal; low value | NO TEST (keep the decoded-key tests T-KITTY instead) |


## 18. Shared helpers and policy checks

Small shared helpers (semver, fuzzy match, line diff, guards) and repo-wide policies checked statically or by the fake-agy spine.

Owner test files: `tests/input/workspace-and-util.test.ts`; `tests/acp/subprocess-policy.test.ts` (policy static checks); `tests/helpers/fake-agy.ts` (wire invariants). Rows: 17.

### Shared helpers

| ID | Behavior | src | Current tests | Testable? | Best level | Proposed owner |
|---|---|---|---|---|---|---|
| ACP-046 | compareSemver returns null for unparseable input (gates fail closed); extractVersion ignores unrelated numbers | src/utils (semver) used by agy-command/quota | S › compareSemver returns null…; S › extractVersion ignores…; I › compares numerically; I › parses and extracts | yes | unit | I › compares numerically / I › parses and extracts (absorb S rows) |
| UT-001 | `isRecord`, `isFiniteNonNegative`, `nonEmptyString`. | src/util/guards.ts:1-12 | indirect everywhere | yes | pure-unit | none needed (indirect) |
| UT-002 | `errorMessage`: Error.message, `{message}` shape, else `String(x)`. | guards.ts:14-22 (:21 uncov) | indirect | yes | pure-unit | NEW: guards/file-system tiny it.each (optional) |
| UT-003 | `isDirectorySync` / `fileExistsSync` return false on any error. | src/util/file-system.ts:3-16 (:7 uncov) | indirect only | yes | fs-in-tmpdir | same optional NEW |
| UT-004 | `parseSemver` allows a leading v and trailing text. `compareSemver` is numeric and returns null if either side is unparseable (fail closed). | src/util/semver.ts:1-26 | WU › compares numerically; SP › compareSemver returns null for unparseable versions so version gates fail closed | yes | pure-unit | WU › compares numerically (absorb SP case) |
| UT-005 | `extractVersion` takes the labelled agy banner, else a bare first line. Empty text gives null. | semver.ts:28-40 (:34 uncov) | WU › parses and extracts; SP › extractVersion ignores unrelated numbers before the labelled agy version | yes | pure-unit | WU › parses and extracts (+ empty row) |
| UT-006 | `fuzzyScore`: empty query → 0, case-insensitive subsequence, null on non-match. | src/util/fuzzy.ts:128 | WU › returns 0 for an empty query; WU › matches case-insensitive subsequences and returns null on non-match | yes | pure-unit | merge into it.each |
| UT-007 | Ranking: exact > prefix > boundary > contiguous > sparse. Boundary is `/ - _ . space` or a camelCase hump. | fuzzy.ts:8, :36 | WU › ranks exact > prefix > boundary > contiguous > sparse subsequence; WU › prefers word/slash/hyphen boundary matches over earlier non-boundary matches | yes | pure-unit | KEEP the ranking test (fold in boundary) |
| UT-008 | Lowercase expansions (e.g. İ) are sized correctly in scoring rows and ranking. | fuzzy.ts:36-60 | WU › sizes scoring rows for lowercase expansions; WU › ranks lowercase-expanding matches with their full folded length | yes | pure-unit | KEEP both |
| UT-009 | `fuzzyFilter`: an empty query keeps order; descending score with a stable tie-break; limit is floored; limit 0 → []; top-K heap. | fuzzy.ts:192 | WU › preserves input order on empty query; WU › filters and sorts by descending score with stable tie-breaking; WU › limits ranked results without changing order or empty-query behavior | yes | pure-unit | merge empty-query into limits; KEEP sort |
| UT-010 | `diffLines` trims common prefix/suffix, uses Myers, and puts removals before additions. Both sides can be rebuilt. | src/util/diff.ts:138 | PM › diffLines computes minimal diffs with removals before additions and reconstructs both sides | yes | pure-unit | NEW: diff edge cases it.each (move ownership to a util test) |
| UT-011 | Pure removal (m=0). Edit limit over 2000 falls back to full remove-then-add. Leading common-run backtrack. | diff.ts:34-36, :72-75, :105-108 (uncov) | none | yes | pure-unit | same NEW (gap) |
| UT-012 | `collapseDiffOps` keeps context and elides a run only if it is longer than head + tail + 1. `computeDiffStats`. | diff.ts:165-205 (:199-201 uncov) | SS › captures bounded tool call diffs and precomputes oversized diffs above 64KB (indirect) | yes | pure-unit | same NEW |
| UT-027 | The suite renders in color even when the developer's shell sets `NO_COLOR`, `FORCE_COLOR=0` or `TERM=dumb` (cleared in `tests/helpers/setup.ts`); CI runs the suite once more under `NO_COLOR=1`. | tests/helpers/setup.ts, .github/workflows/ci.yml | CL › renders in color even when the developer's shell disables it | yes | U | KEEP |

### Policy checks (documented behaviors with no code row, X-)

| X-ID | D-ID | Behavior | src | Current test | Testable? / level | Proposed owner |
|---|---|---|---|---|---|---|
| X-022 | D-542 | Never read agy tokens, keyring or `~/.gemini/antigravity*` | none (absence; grep of src finds no `.gemini`/keyring access) | none | yes / static (test that greps `src/` for `.gemini`, `keyring`) | NEW: "policy static checks" (one test: D-542, D-545, D-546) |
| X-023 | D-543 | Never send `_meta.antigravity.systemPrompt.append` / `autoReview` | none (absence; src never builds `_meta`) | none (fake-agy `checkWireInvariants` does not check `_meta`) | yes / spine | NEW: add a `_meta` rule to `checkWireInvariants` in tests/helpers/fake-agy.ts (then every fake-agy test covers it) |
| X-024 | D-545 | Layering: lower layers (store/acp/domain/util/input) never import `ui` | none (holds today: grep finds no `../ui` import below ui) | none | yes / static | NEW: "policy static checks" |
| X-025 | D-546 | Every src file under 1000 lines | none (largest today: src/ui/ChatEntryView.tsx 949, src/ui/App.tsx 947) | none | yes / static | NEW: "policy static checks" |


## Where the docs and the code disagree

Inside rows that do have a code row:

- D-087: settled by PR #2; the history cap is per workspace (ST-046).
- D-091: sessions.json read-merge-write keeps changes only within one process; overlapping cross-process writes lose changes (ST-037).
- D-176: README's `xsel` doesn't exist in src (only wl-paste/wl-copy, xclip).
- D-257/D-258: `isUnderRoot` has no production caller (ACP-111). Symlink and case-insensitive containment live in `filterSessionsByRoot` (the `/resume` filter, ACP-110), not in @mentions as the doc says.
- D-336: transcript restore on failed `/restart` reload is asserted in ACP-065's test but absent from the row text.
- D-444: `session/list` errors are inside UIV-169's src range, and UIV-169 has no test today.

Between the docs themselves, or the docs and `sgy --help`:



1. **`delegate_task` effort enum.** FE §10 says effort is "capped `low|medium|high`". PS › MCP bridge says `low|medium|high|xhigh`, and the code agrees with PS: `src/acp/mcp-server.ts:15` `DELEGATE_TASK_EFFORTS = ["low","medium","high","xhigh"]`, error text at :165. FEATURES.md is stale. Only Hydrogen rejects xhigh (`src/acp/orchestrator.ts:148`).
2. **"Concise 3-line routing guide"** (fixed in `PROJECT_SCOPE.md` for 0.2.0). PS › MCP bridge describes the `delegate_task` description that way. `src/acp/mcp-server.ts:87-97` builds a 9-line guide (header, 7 tiers, rules). The guide is also tool-description token overhead on every Planner turn while the orchestrator is enabled. It is opt-in, but it sits uneasily with the "No prompt overhead" invariant. The opt-in keepalive `.` turn and `/init`'s explicit prompt are similar documented exceptions.
3. **Config tab orchestrator rows.** PS › Settings › Config lists "planner/builder model & effort, `maxParallel`, `builderIdleTtlSeconds`, `plannerCacheKeepalive`". `src/ui/settings/ConfigTab.tsx:189-221` has only four rows: Orchestrator (enable), Max parallel builders, Builder effort, and Planner keepalive. No row exists for the Planner model, Planner effort, Builder model or idle TTL. Those are reachable only through `/config set` (`src/ui/app/slash-dispatch.ts:432-452`) or `/model` → Custom Orchestrator. PS's Config list also omits the **Notifications** row that exists (`ConfigTab.tsx:182`); PS mentions it only under Background attention.
4. **`/config get|set` scope.** PS says it "reads/updates `config.json` keys directly (including `orchestrator.*`...)", which implies any key. The code accepts only 8 `orchestrator.*` keys plus the alias `subagents.maxParallel` (`slash-dispatch.ts:432-452`). Keys like `quotaEnabled` and `chatDetail` are not settable that way.
5. **AGENTS.md map lists `src/acp/agy-process.ts`**, which doesn't exist. Spawn logic is in `transport.ts`/`client.ts`. The map also leaves out `local-history.ts`, `local-open-sessions.ts`, `session-transitions.ts`, `session-settings.ts`, `permissions.ts`, `transport.ts`. Its "State-dir files" list leaves out `history.json`, `open-sessions.json` and `quota-cache.json`.
6. **README Linux clipboard "`xclip`/`xsel`".** There is no `xsel` anywhere in `src/` (grep). PS mentions only `wl-paste`/`wl-copy` or `xclip`.
7. **PS `/copy` "via `wl-copy`/`xclip`"** is stale. Copy also uses `pbcopy` (macOS), PowerShell (Windows) and the OSC 52 fallback (`src/input/clipboard.ts:56,78,380`).
8. **Resize cadence.** BF #47 says "redraws are debounced 50 ms". PS says ~34 ms, and the code says `DEFAULT_RESIZE_THROTTLE_MS = 34` (`src/ui/terminal.ts:20`). BF is historical but now reads as a contradiction.
9. **Model-art sizes.** The old ROADMAP › Batch 8B says `small` 4×2 and `normal` 8×3. PS and Batch 19 say 5×2 and 11×3. BF #15–16 ("hidden below 70 columns") and #31 ("18×13 genie") describe removed genie behavior. These are historical, but a reader of ROADMAP/BF alone would test the wrong sizes.
10. **Old ROADMAP status line** (since merged into `PROJECT_SCOPE.md`) said "Batches 1–10 and the UI performance/code-size review are shipped". The Shipped table goes up to Batch 21 plus the bug audit.
11. **FE §7 PermissionModal "full unwrapped/scrollable"** contradicts PS "wrapped and scrollable". Both agree it is never truncated.
12. **`/focus` wording.** README calls it "Toggle compact focus mode". PS › Local commands says "toggles chat detail". PS › Chat detail and the code (`slash-commands.ts:151` "Cycle chat view (detailed | balanced | minimal)") say it cycles 3 levels and takes an optional level argument.
13. **`--help` vs docs.** `--help` advertises `-h` and `-v` short flags, which README, AGENTS and PS never mention. It also doesn't mention the `ANTI_FRICTION_DEBUG` fallback; that is minor. Otherwise the flags match: `--isolated`/`--process-per-session`, `--debug`, `--no-mouse`.
14. **Policy-invariant wording.** AGENTS says "Only the first-party subcommands `agy usage --json` and `agy remote-control`". PS › Startup also runs `agy acp --help` as the startup gate. That is probably intended (it is `acp` itself), but the invariant text should list it.
15. **FE §2 `config.json` key list** leaves out `defaultRole`, which PS lists.
16. **BF "Test-suite rethink"** says "20 files and about 410 tests". The baseline now has 828 tests in 20 files. This is historical, not a behavior.
17. **`/usage` slash description.** `slash-commands.ts:138` says "Show session token totals and context usage". PS says `/usage` opens the settings modal on the Usage tab, which also has quota. These are consistent but differently scoped; nothing to test.

## Out of scope (no tests needed)

From PS › What it is (Non-goals), Deferred, Unsupported Commands and Excluded Features:
- **Non-goals:** rebuilding agy's agent loop or context manager; LLM-facing commands; fs/terminal services for the agent (hence `clientCapabilities: {}`); file locking between sessions; in-TUI login.
- **Deferred:** `/native` (close the session, run `agy --conversation <id>`, then reload); "Show all projects" and a custom-directory picker for sessions; an inventory of native agy commands.
- **Unsupported commands:** `/memory` (not advertised; lives under `~/.gemini/antigravity*`); `/rewind` (not advertised; no public fork point; needs the `session.cursors` capability); `/permissions` per-tool rule editing (ACP has only 4 modes); `/login` (CLI-only by design). All of these fall through to normal routing: forwarded if agy advertises them, otherwise "Unknown command".
- **Excluded features:** reading `~/.gemini/antigravity*`, OAuth tokens, the keyring or daemon state (#57); `_meta.antigravity.systemPrompt.append`; `_meta.antigravity.autoReview`.
- **Rejected architecture:** client-spawned N agy processes (2.5× RAM, ~100× slower). Only agy's own `--process-per-session` is used.
- **Watch list (blocked on agy; no client behavior to test):** external-turn sync without restart; auto-compact notice; post-compaction `usage_update` timing; the ACP `plan` update (already accepted as a checklist, D-row in Activity).
- **Future Ideas (not implemented; now in `docs/PDCA/1-Pre-Plan/PENDING.md`):** macOS/Windows real-terminal verification; talking to the parent while builders run; `/handoff`; a `showHints` setting; voice input; a custom web remote-control UI.
- **Needs a person at a real terminal (now in `docs/PDCA/1-Pre-Plan/PENDING.md`):** Ctrl+V image paste on X11. Also the kitty-less Ctrl+Shift+C limit and the terminal's own Shift+mouse selection (PS › Ctrl+C › Limit).

## Appendix 1. Documented behavior → code rows

Every D-row from the docs, its code rows, and its status: COVERED-BY-MAP (owned through the code row), NO-TEST-NEEDED, or DOC-ONLY (see the X-row named in the note).

| D-ID | Behavior (short) | Code IDs | Status | Note |
|---|---|---|---|---|
| D-001 | sgy and supergravity-cli are both installed binaries running the same dist/cli.js | ACP-025 | COVERED-BY-MAP | bin names from package.json; e2e runs dist/cli.js directly |
| D-002 | Requires Node.js 22.15+ (engines.node >=22.15.0; proven by the CI floor job) and agy (Antigravity CLI) 1.5.0+ | ACP-044 | COVERED-BY-MAP | engines.node is a constant |
| D-003 | An unknown CLI argument exits with code 2 and prints usage | ACP-001 | COVERED-BY-MAP |  |
| D-004 | An unknown argument given together with --help/--version still reports usage and exits … | ACP-001 | COVERED-BY-MAP |  |
| D-005 | --help/-h prints help listing --isolated, --process-per-session, --debug (mentions SUPERGRAVITY_DEBUG=1), --no-mouse, -h, --help, … | ACP-002, ACP-005 | COVERED-BY-MAP |  |
| D-006 | --version/-v prints the package version and exits 0 | ACP-003 | COVERED-BY-MAP |  |
| D-007 | Valid --help/--version return before loading React/Ink or starting agy (fast path; --version … | ACP-004 | COVERED-BY-MAP |  |
| D-008 | Normal startup dynamically imports the UI and session helpers; large overlays are … | ACP-006, UIP-150 | COVERED-BY-MAP |  |
| D-009 | Startup gate runs agy acp --help to check presence, version and login | ACP-043 | COVERED-BY-MAP |  |
| D-010 | Missing agy exits 1 with a hint to run agy acp --login | ACP-007, ACP-045, ACP-017, ACP-016 | COVERED-BY-MAP |  |
| D-011 | agy older than 1.5.0 exits 1 with the login/upgrade hint | ACP-044, ACP-007 | COVERED-BY-MAP |  |
| D-012 | agy not logged in exits 1 with a hint to run agy … | ACP-103, ACP-053, ACP-017 | COVERED-BY-MAP |  |
| D-013 | Version gates accept v-prefixed versions (e.g. v1.5.25) | UT-004 | COVERED-BY-MAP |  |
| D-014 | Version detection ignores protocol versions and example versions in agy help text | ACP-046, UT-005 | COVERED-BY-MAP |  |
| D-015 | Windows: agy resolved on PATH/PATHEXT, preferring .exe/.com over .cmd/.bat | ACP-028 | COVERED-BY-MAP |  |
| D-016 | Windows: batch shims run via ComSpec with windowsHide: true, and batch paths … | ACP-029, ACP-030, ACP-031 | COVERED-BY-MAP |  |
| D-017 | The quota probe starts in parallel with agy startup | ACP-011 | COVERED-BY-MAP |  |
| D-018 | The ACP process is spawned with AGY_CLI_DISABLE_AUTO_UPDATE=true and BROWSER=false | ACP-027, ACP-048 | COVERED-BY-MAP |  |
| D-019 | The configured autoCompactOverride is passed to agy as AGY_CLI_AUTO_COMPACT_OVERRIDE | ACP-048, ACP-012 | COVERED-BY-MAP |  |
| D-020 | The rest of the parent environment is forwarded to the agy child | ACP-048 | COVERED-BY-MAP |  |
| D-021 | Windows: env overrides (auto-update, browser, auto-compact) replace existing env keys regardless of … | ACP-026 | COVERED-BY-MAP |  |
| D-022 | One agy acp process is shared by all sessions, multiplexed by sessionId | ACP-047, ACP-077 | COVERED-BY-MAP |  |
| D-023 | --isolated / --process-per-session passes agy's --process-per-session (one agy worker per session) | ACP-005, ACP-047 | COVERED-BY-MAP |  |
| D-024 | initialize parsing reads loadSession, sessionCapabilities, promptCapabilities, auth.logout, and plan tier _meta.antigravity.tier (also … | ACP-095, ACP-096, ST-112 | COVERED-BY-MAP |  |
| D-025 | The store coalesces active-session notifications during update bursts | ST-087 | COVERED-BY-MAP |  |
| D-026 | stats.jsonl is read lazily so startup does not parse the full history | ST-064, ST-065 | COVERED-BY-MAP |  |
| D-027 | ACP transport transitions (start/stop/respawn) are serialized | ACP-058, ACP-060, ACP-061, ACP-064 | COVERED-BY-MAP |  |
| D-028 | Incoming notifications are not mutated by the client | ACP-050 | COVERED-BY-MAP |  |
| D-029 | Late session/updates after a turn ended don't produce a wrong Interrupted status … | ST-098 | COVERED-BY-MAP |  |
| D-030 | Shutdown sends session/cancel for in-flight turns, then SIGTERM, then SIGKILL after ~2 … | ACP-056, ACP-033, ACP-034, ACP-035 | COVERED-BY-MAP |  |
| D-031 | Windows shutdown uses taskkill /PID <pid> /T /F for wrapped .cmd/.bat trees … | ACP-033, ACP-057 | COVERED-BY-MAP |  |
| D-032 | Synchronous teardown invokes taskkill only on Windows | ACP-057, ACP-062 | COVERED-BY-MAP | POSIX side tested by S › signals the child directly when batch wrapping is simulated on POSIX |
| D-033 | Shutdown waits for process-tree cleanup | ACP-061, ACP-033 | COVERED-BY-MAP |  |
| D-034 | Exit code 130 after Ctrl+C pressed twice; 143 on SIGTERM | ACP-015, ACP-018, UIP-107 | COVERED-BY-MAP |  |
| D-035 | On agy crash, in-flight turns become interrupted | ACP-086, ST-096 | COVERED-BY-MAP |  |
| D-036 | On crash, pending permission prompts of in-flight turns are cleared (aborted permissions … | ACP-086, ACP-102 | COVERED-BY-MAP |  |
| D-037 | agy is respawned and initialize runs again | ACP-086, ACP-054 | COVERED-BY-MAP |  |
| D-038 | session/load runs for every open, non-closed session | ACP-086, ST-099 | COVERED-BY-MAP |  |
| D-039 | Crash recovery never reloads closed sessions | ACP-086, ACP-066 | COVERED-BY-MAP |  |
| D-040 | Recovery load passes the session's additionalDirectories only when agy advertises it | ACP-071, ACP-086 | COVERED-BY-MAP |  |
| D-041 | After load, each session's previous model, effort and mode are restored via … | ACP-091 | COVERED-BY-MAP |  |
| D-042 | Each session waits for its own replay and settings restoration; per-session replay … | ACP-071, ACP-094 | COVERED-BY-MAP |  |
| D-043 | Recovery proceeds independently per session; a load failure marks only that session … | ACP-087 | COVERED-BY-MAP |  |
| D-044 | A start() call waiting on crash recovery receives any initialization failure | ACP-059 | COVERED-BY-MAP |  |
| D-045 | Starting after an explicit stop restores the Orchestrator bridge for new sessions | — | DOC-ONLY | X-001 |
| D-046 | The image-capability check uses the post-recovery initialize (not a stale pre-recovery value) | ACP-078 | COVERED-BY-MAP |  |
| D-047 | A completed session load clears only its own in-flight entry | — | DOC-ONLY | X-002 |
| D-048 | A failed session load clears the loading flag | ST-083 | COVERED-BY-MAP |  |
| D-049 | App runs in the alternate screen | ACP-014, UIV-012 | COVERED-BY-MAP |  |
| D-050 | Cursor hidden while running | UIV-012 | COVERED-BY-MAP |  |
| D-051 | Auto-wrap off while running | ACP-014, UIV-012 | COVERED-BY-MAP |  |
| D-052 | SGR mouse on (clicks, wheel, button-event drag ?1002h) unless --no-mouse | ACP-014, UIV-012, UIP-050 | COVERED-BY-MAP |  |
| D-053 | --no-mouse disables mouse reporting (no SGR mouse enable sequences) | ACP-005, ACP-014 | COVERED-BY-MAP |  |
| D-054 | Every exit path restores primary screen, cursor, auto-wrap and mouse (?1002l, ?1000l, … | ACP-018, ACP-021, ACP-022, UIV-012 | COVERED-BY-MAP |  |
| D-055 | Kitty keyboard protocol enabled in auto mode (disambiguateEscapeCodes) | — | DOC-ONLY | X-003 |
| D-056 | Raw Esc matchers accept kitty CSI-u 27u | — | DOC-ONLY | X-004 |
| D-057 | Ctrl+C (legacy \x03) with a prompt selection copies it and never clears … | UIP-105 | COVERED-BY-MAP |  |
| D-058 | Ctrl+C on non-empty input clears it (images included); clearing does not count … | UIP-106 | COVERED-BY-MAP |  |
| D-059 | Ctrl+C on empty input shows "Press Ctrl+C again to exit" for 2 … | UIP-107, UIP-112 | COVERED-BY-MAP |  |
| D-060 | After the 2 s window lapses, a further Ctrl+C re-arms instead of … | UIP-108 | COVERED-BY-MAP |  |
| D-061 | With an overlay open, Ctrl+C never clears the draft | UIP-109 | COVERED-BY-MAP |  |
| D-062 | With an AskQuestion "Other" field open, Ctrl+C clears that field first | UIP-110 | COVERED-BY-MAP |  |
| D-063 | Ctrl+Shift+C (CSI 99;6u) copies the prompt selection; no-op without a selection (never … | UIP-045, UIP-111, UIP-046, UIP-047 | COVERED-BY-MAP |  |
| D-064 | Known limit: without kitty protocol, Ctrl+Shift+C is indistinguishable from Ctrl+C (clears draft … | — | NO-TEST-NEEDED | known terminal limit; needs a real non-kitty terminal (doc §3) |
| D-065 | Resize events coalesced on ~34 ms (~30 fps) cadence through a synchronized … | UIV-010 | COVERED-BY-MAP | doc BF says 50 ms; code 34 ms |
| D-066 | After resize, repaint is atomic from cursor home inside DEC 2026 synchronized … | UIV-010 | COVERED-BY-MAP |  |
| D-067 | Debug log is off by default | ACP-105 | COVERED-BY-MAP |  |
| D-068 | --debug turns the debug log on | ACP-105, ACP-009 | COVERED-BY-MAP |  |
| D-069 | SUPERGRAVITY_DEBUG=1 turns the debug log on | ACP-105 | COVERED-BY-MAP |  |
| D-070 | ANTI_FRICTION_DEBUG=1 is still read as a fallback | ACP-105 | COVERED-BY-MAP |  |
| D-071 | Written under $XDG_STATE_HOME/supergravity/ (default ~/.local/state/supergravity/), directory mode 0700 | ACP-106 | COVERED-BY-MAP |  |
| D-072 | Each log file is created 0600 with O_EXCL (never chmod-ed after) and … | ACP-106 | COVERED-BY-MAP |  |
| D-073 | The log path is printed to stderr | ACP-009 | COVERED-BY-MAP |  |
| D-074 | Base64 image data in frames is redacted | ACP-108 | COVERED-BY-MAP |  |
| D-075 | Writes are batched; synchronous exit cleanup flushes pending frames in order before … | ACP-107, ACP-051 | COVERED-BY-MAP |  |
| D-076 | Shutdown finishes partial writes in order and tolerates write failures | ACP-107 | COVERED-BY-MAP |  |
| D-077 | POSIX state dir = $XDG_STATE_HOME/supergravity, fallback ~/.local/state/supergravity | ST-008, ST-010 | COVERED-BY-MAP |  |
| D-078 | Windows state dir = $XDG_STATE_HOME if set and absolute, else %LOCALAPPDATA%\supergravity, fallback … | ST-009 | COVERED-BY-MAP |  |
| D-079 | Legacy anti-friction/ directory migrated once to supergravity/ and never deleted | ST-011, ACP-008 | COVERED-BY-MAP |  |
| D-080 | If both anti-friction/ and supergravity/ exist, supergravity/ is left as is (no … | ST-011 | COVERED-BY-MAP |  |
| D-081 | All state files are mode 0600 and written atomically (temp + rename) | ST-001, ST-040, ST-063, ST-002, ST-003, ST-006 | COVERED-BY-MAP |  |
| D-082 | Windows atomic writes retry transient EPERM/EBUSY renames | ST-005 | COVERED-BY-MAP |  |
| D-083 | config.json keys: quotaEnabled, notifications, defaultModel, defaultEffort, defaultRole, defaultMode, stickyHeader, headerSize, autoCompactOverride, fileIcons, … | ST-020, ST-022 | COVERED-BY-MAP |  |
| D-084 | config.json defaults: defaultMode = auto, orchestrator.enabled = false, headerSize = full, stickyHeader … | ST-020, ST-023 | COVERED-BY-MAP |  |
| D-085 | defaultRole ("planner") is saved only when Custom Orchestrator is saved as default | ST-022, UIP-154, UIP-156 | COVERED-BY-MAP |  |
| D-086 | Legacy chatDetail: "focused" migrates silently to "minimal" | ST-021 | COVERED-BY-MAP |  |
| D-087 | history.json keeps per-workspace prompt history, up to 500 entries | ST-044, ST-046, ST-047 | COVERED-BY-MAP | settled by PR #2: per-workspace cap (ST-046) |
| D-088 | history.json dedupes consecutive duplicate prompts | ST-045, ST-048 | COVERED-BY-MAP | dedup only vs global last entry (ST-045) |
| D-089 | sessions.json stores local renames, colors, extra directories, optional role (planner/builder), parentSessionId, and … | ST-030, ST-032, ST-109 | COVERED-BY-MAP |  |
| D-090 | Settings replayed during session/load are never persisted as the session's own | ST-082 | COVERED-BY-MAP |  |
| D-091 | sessions.json saves read, merge, then write so concurrent instances keep each other's … | ST-034, ST-037 | COVERED-BY-MAP | MISMATCH: cross-process overlapping writes lose changes (ST-037) |
| D-092 | open-sessions.json stores per-workspace open (non-closed) Agents sessions, max 50 per workspace | ST-040, ST-042, ST-041 | COVERED-BY-MAP |  |
| D-093 | open-sessions.json is read-merge-write across concurrent workspaces | ST-040 | COVERED-BY-MAP |  |
| D-094 | quota-cache.json stores the last good quota snapshot so the first /usage is … | ACP-114, ACP-118 | COVERED-BY-MAP |  |
| D-095 | Quota cache is validated strictly before use (invalid cache ignored) | ACP-114 | COVERED-BY-MAP |  |
| D-096 | stats.jsonl is append-only, one record per visible ACP turn response | ST-063, ST-097, ACP-010, ST-068 | COVERED-BY-MAP |  |
| D-097 | Failed stats appends retain a bounded retry buffer; healthy bursts write every … | ST-066 | COVERED-BY-MAP |  |
| D-098 | Malformed or truncated stats.jsonl lines are skipped on read | ST-061, ST-060 | COVERED-BY-MAP |  |
| D-099 | An append after a truncated last line starts on a new line … | ST-063 | COVERED-BY-MAP |  |
| D-100 | Legacy stats.json imported once, only when stats.jsonl doesn't exist (ENOENT only, not … | ST-062 | COVERED-BY-MAP |  |
| D-101 | In-memory stats view doesn't pick up other processes' appends until next load | ST-067 | COVERED-BY-MAP |  |
| D-102 | Root box sized to terminal columns × rows | UIV-011, UIV-020 | COVERED-BY-MAP |  |
| D-103 | Prompt box and footer never shrink; only the chat viewport does (also … | UIV-020, UIV-024 | COVERED-BY-MAP |  |
| D-104 | Bottom chrome is always 4 rows (prompt 3 + footer 1) | UIV-020, UIV-024 | COVERED-BY-MAP |  |
| D-105 | Ink incremental rendering enabled | UIV-013 | COVERED-BY-MAP |  |
| D-106 | <ChatStream /> virtualizes the transcript and caches measured row heights per terminal … | UIV-102, UIV-103, UIV-104 | COVERED-BY-MAP |  |
| D-107 | stickyHeader: pinned (default) keeps the header above the chat | UIV-025 | COVERED-BY-MAP |  |
| D-108 | stickyHeader: scroll with chat puts the header at the top of the … | UIV-026 | COVERED-BY-MAP |  |
| D-109 | When the header scrolls with chat, effort is shown as a label … | UIV-027, UIP-024 | COVERED-BY-MAP |  |
| D-110 | Effort is shown exactly once (not twice) while the header is fixed | UIV-027 | COVERED-BY-MAP |  |
| D-111 | Full header shows Supergravity · <title>, status badge, <model> · <effort>, workspace … | UIV-030, UIV-034 | COVERED-BY-MAP |  |
| D-112 | Header shows +N dirs when extra directories are attached | — | DOC-ONLY | X-005 |
| D-113 | Status badge set: ○ Idle, ◐ Thinking, ● Working, ◆ Needs Approval, … | ST-080 | COVERED-BY-MAP | glyphs themselves are copy |
| D-114 | Full header uses normal 11×3 tile, 5 rows (6 with an error … | UIV-030, UIV-039 | COVERED-BY-MAP |  |
| D-115 | headerSize: small, or fewer than 8 chat rows, uses the 4-row compact … | UIV-021, UIV-022, UIV-031 | COVERED-BY-MAP |  |
| D-116 | Compact header hides the tile on narrow terminals | — | DOC-ONLY | X-006 |
| D-117 | Session title from agy, else first ~40 chars of the first prompt, … | ST-133, UIV-032, ST-104, ST-111 | COVERED-BY-MAP |  |
| D-118 | Transcript scrolls with PgUp/PgDn | UIV-100 | COVERED-BY-MAP |  |
| D-119 | Mouse wheel scrolls transcript 3 lines per notch | UIV-016 | COVERED-BY-MAP |  |
| D-120 | Transcript follows the tail while streaming (unless scrolled up) | UIV-100 | COVERED-BY-MAP |  |
| D-121 | Drag selection matches Ink's wrapping and terminal cell widths (indentation, wide Unicode) | UIV-113, UIV-015 | COVERED-BY-MAP |  |
| D-122 | Selection highlight is clipped strictly above the ↓ N more lines indicator | UIV-101, UIV-108 | COVERED-BY-MAP |  |
| D-123 | Shift-modified wheel events are ignored by the chat | UIV-007 | COVERED-BY-MAP |  |
| D-124 | Selection anchors to content rows synchronously across wheel/drag scrolling | UIV-110, UIV-111 | COVERED-BY-MAP |  |
| D-125 | Selection excludes empty left-margin spaces of right-aligned user bubbles | UIV-112 | COVERED-BY-MAP |  |
| D-126 | Mouse release auto-copies the plain selection and shows Copied selection | UIV-109, UIV-107 | COVERED-BY-MAP |  |
| D-127 | Click without drag and wheel scrolling work normally (no copy) | UIV-109 | COVERED-BY-MAP |  |
| D-128 | Copies from unmounted (virtualized) chat rows preserve table rows, code indentation, and … | UIV-105, UIV-106 | COVERED-BY-MAP |  |
| D-129 | Copies preserve blank lines in fenced code, including rows outside the rendered … | UIV-105 | COVERED-BY-MAP |  |
| D-130 | Narrow Markdown table record spacers occupy the same row in rendered transcript, … | UIV-127, UIV-103, UIV-105 | COVERED-BY-MAP |  |
| D-131 | Each turn renders in arrival order as a timeline (thoughts, text, tool … | UIV-070 | COVERED-BY-MAP |  |
| D-132 | Thoughts render as a dim "Thinking…" block, separate from the answer | UIV-071 | COVERED-BY-MAP |  |
| D-133 | Live thinking uses <ThinkingIndicator /> braille spinner ⠋–⠏; falls back to · … | UIV-073, UIV-072 | COVERED-BY-MAP | spinner frames not tested |
| D-134 | User messages are right-aligned in a rounded bubble up to 80% of … | UIV-092 | COVERED-BY-MAP |  |
| D-135 | HH:MM local timestamps under live user messages and completed assistant messages | UIV-093 | COVERED-BY-MAP |  |
| D-136 | Timestamps omitted on replayed history without timestamps, in-flight turns, and system notices | UIV-093, UIV-094 | COVERED-BY-MAP |  |
| D-137 | Empty session shows the <Welcome /> screen (big art, model/effort/workspace subtitle, 2-column … | UIV-036 | COVERED-BY-MAP |  |
| D-138 | No active session shows "No active session. Press ← to open Sessions … | — | DOC-ONLY | X-007 |
| D-139 | /focus cycles chatDetail (detailed → balanced → minimal) and persists to config.json | UIP-139 | COVERED-BY-MAP |  |
| D-140 | /focus minimal/balanced/detailed sets that level directly | UIP-139 | COVERED-BY-MAP |  |
| D-141 | chatDetail is also editable in /config (Chat view row) | UIP-199 | COVERED-BY-MAP |  |
| D-142 | Ctrl+O toggles per-session in-place expansion of collapsed thoughts, action groups, tool output … | UIV-085, UIV-087, UIV-086 | COVERED-BY-MAP |  |
| D-143 | minimal while running: shows live <ThinkingIndicator /> and only the currently active … | UIV-078 | COVERED-BY-MAP |  |
| D-144 | minimal after finishing: collapses finished tool activity into one summary line above … | UIV-077, UIV-079 | COVERED-BY-MAP |  |
| D-145 | balanced groups consecutive thoughts as ◦ Thought for Ns (thought duration tracked) | UIV-080, UIV-083, ST-092 | COVERED-BY-MAP |  |
| D-146 | balanced groups consecutive reads/searches as • Explored … | UIV-080 | COVERED-BY-MAP |  |
| D-147 | balanced groups consecutive commands as • Ran … | UIV-080 | COVERED-BY-MAP |  |
| D-148 | balanced collapses ≥4 consecutive middle action groups into one expandable summary | UIV-081 | COVERED-BY-MAP |  |
| D-149 | balanced keeps edits visible with +N −M stats and a 4-line diff … | UIV-075, UIV-080 | COVERED-BY-MAP |  |
| D-150 | balanced keeps active calls and failures visible (never grouped away) | UIV-080 | COVERED-BY-MAP |  |
| D-151 | detailed (default) shows every thought, tool call and raw command | UIV-074 | COVERED-BY-MAP |  |
| D-152 | detailed shows the first 3 output lines of a tool call | UIV-074 | COVERED-BY-MAP |  |
| D-153 | detailed shows up to 8 inline diff lines per edit (syntax-colored context … | UIV-075, UIV-076, UT-011, UT-012 | COVERED-BY-MAP |  |
| D-154 | Inline edit diffs have a 64 KB memory guardrail | ST-123 | COVERED-BY-MAP |  |
| D-155 | Zero-dependency syntax highlighting for JS/TS, Python, Shell, JSON, Go/Rust/C/C++/Java, YAML/TOML/SQL/CSS/HTML | UIV-123, UIV-124, UIV-125 | COVERED-BY-MAP |  |
| D-156 | Diff blocks are highlighted | UIV-123 | COVERED-BY-MAP | diff is one tokenizer language |
| D-157 | Headings #–###### rendered | UIV-120 | COVERED-BY-MAP |  |
| D-158 | Inline bold, italic, strikethrough rendered | UIV-120 | COVERED-BY-MAP |  |
| D-159 | Blockquotes and lists rendered | UIV-120 | COVERED-BY-MAP |  |
| D-160 | GFM tables render as aligned tables when they fit | UIV-127, UIV-128 | COVERED-BY-MAP |  |
| D-161 | GFM tables fall back to stacked ▎ Header: Value cards on narrow … | UIV-127 | COVERED-BY-MAP |  |
| D-162 | Fenced code bodies framed by a ▎ left rail; headings and code … | UIV-120 | COVERED-BY-MAP | neutral = identical frames across two model accents (chat-stream › renders markdown bodies with semantic colors, independent of the model accent) |
| D-163 | Markdown links become OSC 8 hyperlinks | UIV-122 | COVERED-BY-MAP |  |
| D-164 | Without OSC 8 support, links fall back to text (url) (not lost … | UIV-003, UIV-122 | COVERED-BY-MAP |  |
| D-165 | Control characters are stripped from link URLs (no escape injection) | — | DOC-ONLY | X-008 |
| D-166 | file:// link paths shown relative to the workspace | UIV-122, UIV-090 | COVERED-BY-MAP |  |
| D-167 | Footer shows background attention badge ◆ N needs approval / ◈ N … | UIV-052, UIV-184, UIV-183 | COVERED-BY-MAP |  |
| D-168 | A background session transitioning into waiting_approval/waiting_input emits a terminal bell + OSC … | UIV-180 | COVERED-BY-MAP |  |
| D-169 | Bell/OSC 9 alerts are throttled | UIV-181 | COVERED-BY-MAP |  |
| D-170 | notifications: false (Config tab Notifications row) disables bell/OSC 9 alerts | UIV-182 | COVERED-BY-MAP |  |
| D-171 | Clipboard writes fall back to OSC 52 on TTYs when native clipboard … | IN-011, UIV-185, IN-012 | COVERED-BY-MAP |  |
| D-172 | OSC 52 uses tmux DCS passthrough inside tmux | IN-011 | COVERED-BY-MAP |  |
| D-173 | OSC 52 payload capped at 100 KB | — | DOC-ONLY | X-009 |
| D-174 | Clipboard fallback retains timeout/oversize errors when a later backend has no content | IN-004, IN-003 | COVERED-BY-MAP |  |
| D-175 | Writing via xclip doesn't hang or crash on EPIPE | IN-013 | COVERED-BY-MAP |  |
| D-176 | Linux backends: wl-paste/wl-copy (Wayland) or xclip (X11; README also says xsel) | IN-001, IN-008, IN-010 | COVERED-BY-MAP | MISMATCH: README xsel not implemented (no xsel in src) |
| D-177 | macOS backends: pbpaste/pbcopy for text, pngpaste with osascript JXA fallback for PNG | IN-006 | COVERED-BY-MAP |  |
| D-178 | Windows backends: powershell.exe with pwsh fallback, windowsHide: true | IN-007 | COVERED-BY-MAP |  |
| D-179 | Active model + effort set accent, dim accent and intensity tokens; model … | — | NO-TEST-NEEDED | color constants |
| D-180 | Model accent scoped to identity/subtle chrome (ModelArt, header model/effort, ◆ gutter, user … | — | NO-TEST-NEEDED | accent scoping is color styling |
| D-181 | Semantic palette (theme.semantic) colors content by role with truecolor, ANSI16 and NO_COLOR … | — | NO-TEST-NEEDED | palette values |
| D-182 | /color offers 12 accents: coral, peach, amber, lime, mint, teal, sky, indigo, … | — | NO-TEST-NEEDED | constant list of names (setting a name is UIP-130) |
| D-183 | /color legacy aliases: cyan→teal, green→mint, yellow→amber, magenta→lavender, blue→sky, red→coral, white→sand | UIP-130, UIP-161 | COVERED-BY-MAP |  |
| D-184 | An explicit /color wins over model accent on prompt borders, session pills … | — | NO-TEST-NEEDED | color precedence (styling) |
| D-185 | Colors fall back under NO_COLOR, TERM=dumb and non-truecolor terminals | UIV-001, UIV-014, UIP-203 | COVERED-BY-MAP |  |
| D-186 | Truecolor enabled for COLORTERM=truecolor/24bit, WT_SESSION, TERM_PROGRAM=iTerm.app; Terminal.app falls back to ANSI16/256 | UIV-001, UIV-002 | COVERED-BY-MAP |  |
| D-187 | One shared auto-stopping AnimationClock drives every animation (stops when no subscribers) | UIV-005, UIV-006 | COVERED-BY-MAP |  |
| D-188 | Animations are static under NO_COLOR and without a TTY | UIV-004, UIV-042 | COVERED-BY-MAP |  |
| D-189 | Ctx: measures against min(model window, auto-compact window) | ST-131, UIV-054 | COVERED-BY-MAP |  |
| D-190 | Auto-compact window = 400K, or autoCompactOverride | ST-130, ST-131 | COVERED-BY-MAP |  |
| D-191 | autoCompactOverride is parsed once at launch and refreshed only on /restart (UI … | ACP-012, ACP-064, UIV-054 | COVERED-BY-MAP |  |
| D-192 | Editing auto-compact threshold in /config shows "Applies on next launch" | UIP-200 | COVERED-BY-MAP | notice copy itself not tested |
| D-193 | Footer, /context, /usage and /compact feedback share one context calculation (matching numbers) | ST-131, ST-132 | COVERED-BY-MAP |  |
| D-194 | Footer Ctx: color steps: ≤25% plain, ≤50% yellow, <90% orange, ≥90% red | UIV-056 | COVERED-BY-MAP | thresholds only, not colors |
| D-195 | A NaN context percent is shown calm (not as a warning) | UIV-056, ST-103 | COVERED-BY-MAP |  |
| D-196 | /context keeps 80% / 95% severity colors | — | NO-TEST-NEEDED | severity colors |
| D-197 | Footer is one row under the prompt, always shown, also with an … | UIV-024, UIV-029 | COVERED-BY-MAP |  |
| D-198 | Footer left shows mode: ▸ default, ▸▸ accept-edits, ▸▸ auto, ▸▸ plan | UIV-053 | COVERED-BY-MAP |  |
| D-199 | Footer left then shows (shift+tab to cycle), then the notice, or Esc … | UIV-055, UIV-050 | COVERED-BY-MAP |  |
| D-200 | Footer right shows Orch: only when orchestrator.enabled (planner → builder models/efforts, active/max … | UIV-062 | COVERED-BY-MAP |  |
| D-201 | Footer right shows ⇄ remote while remote control is active, cleared when … | UIV-050, ACP-120 | COVERED-BY-MAP |  |
| D-202 | Footer right shows quota then Ctx: | UIV-050, UIV-059 | COVERED-BY-MAP |  |
| D-203 | Narrow footer drops segments in order: cycle hint, remote, usage, default hint; … | UIV-050 | COVERED-BY-MAP |  |
| D-204 | A transient notice is never dropped: if it doesn't fit with the … | UIV-051, UIV-064 | COVERED-BY-MAP |  |
| D-205 | Effort is not shown in the footer | UIV-027 | COVERED-BY-MAP |  |
| D-206 | Shift+Tab cycles default → accept-edits → auto → plan via session/set_config_option | UIP-098 | COVERED-BY-MAP |  |
| D-207 | Shift+Tab is guarded against overlapping set-mode requests | UIP-098 | COVERED-BY-MAP |  |
| D-208 | Quota comes only from agy usage --json (agy 1.5.22+) | ACP-113 | COVERED-BY-MAP |  |
| D-209 | Quota probe: 30 s timeout, 1 MiB output cap, one probe in … | ACP-113, ACP-115 | COVERED-BY-MAP |  |
| D-210 | Quota polled every 5 min in background | ACP-115 | COVERED-BY-MAP |  |
| D-211 | Quota re-probed after a turn, with a 1-min floor | ACP-115, UIP-099 | COVERED-BY-MAP |  |
| D-212 | /quota off (or Config tab Quota polling) turns polling off and persists … | ACP-117, UIP-135, UIP-199, UIP-204 | COVERED-BY-MAP |  |
| D-213 | /quota on probes at once (not waiting for the 1-min floor) | ACP-117, UIP-135 | COVERED-BY-MAP |  |
| D-214 | /quota refresh forces a probe | UIP-135, ACP-115 | COVERED-BY-MAP |  |
| D-215 | Quota displayed as % used = 100 − remaining, for the Gemini … | ACP-112, UT-021 | COVERED-BY-MAP |  |
| D-216 | Usage tab shows a █░ bar per bucket (10–40 cells) plus % … | UIV-058, UIP-197 | COVERED-BY-MAP |  |
| D-217 | Compact layouts show a % used summary | UIP-197 | COVERED-BY-MAP |  |
| D-218 | Footer shows only the active model's pool as <Pool> <N>% ((wk) for … | UIV-059 | COVERED-BY-MAP |  |
| D-219 | Quota gradient blue → green → yellow → red (4 steps in … | UIV-057, UIV-059 | COVERED-BY-MAP |  |
| D-220 | Same gradient colors the Agents strip and /usage bars; /usage headers are … | — | NO-TEST-NEEDED | gradient colors |
| D-221 | Unused buckets show 0% used (not started) | — | DOC-ONLY | X-010 |
| D-222 | Invalid quota fractions are rejected | ACP-112 | COVERED-BY-MAP |  |
| D-223 | agy < 1.5.22 is classified too_old: Usage says run agy update, polling … | ACP-113, ACP-116, UIV-061, UIV-060 | COVERED-BY-MAP |  |
| D-224 | /usage shows fresh quota (not stale cache only) | UIP-197 | COVERED-BY-MAP | reactive Usage tab (useQuotaState) |
| D-225 | Prompt placeholder is /commands to see available commands | UIP-023 | COVERED-BY-MAP |  |
| D-226 | ? on an empty input with no images opens /help without inserting … | UIP-010 | COVERED-BY-MAP |  |
| D-227 | Shift+Enter inserts a line break | UIP-006 | COVERED-BY-MAP |  |
| D-228 | Alt+Enter inserts a line break | UIP-005 | COVERED-BY-MAP |  |
| D-229 | \ + Enter inserts a line break (backslash consumed) | UIP-004 | COVERED-BY-MAP |  |
| D-230 | ↑/↓ navigate soft-wrapped visual lines, accounting for [Image #N] chip widths, with … | UIP-030, UIP-031, UIP-032 | COVERED-BY-MAP |  |
| D-231 | Visual-line ↑/↓ applies only when no dropdown is open and not recalling … | UIP-034, UIP-076 | COVERED-BY-MAP |  |
| D-232 | At the top visual line ↑ jumps to position 0; at the … | UIP-033, UIP-020 | COVERED-BY-MAP |  |
| D-233 | ↑/↓ at the visual boundary recall per-workspace history (history.json), preserving the draft … | UIP-035, UIP-037, UIP-036 | COVERED-BY-MAP |  |
| D-234 | Ctrl+R opens inline reverse history search | UIP-038, UIP-039, UIP-040 | COVERED-BY-MAP |  |
| D-235 | Ctrl+A / Ctrl+E move to line start / end | UIP-012 | COVERED-BY-MAP |  |
| D-236 | Ctrl+U / Ctrl+K kill to line start / end | UIP-013, UIP-014 | COVERED-BY-MAP |  |
| D-237 | Ctrl+W, Alt+Backspace, Ctrl+Backspace delete previous word | UIP-015 | COVERED-BY-MAP |  |
| D-238 | Ctrl+Left/Ctrl+Right and Alt+B/Alt+F jump by word | UIP-017 | COVERED-BY-MAP |  |
| D-239 | Shift+Arrow extends selection; Ctrl+Shift+Left/Right extends by word | UIP-018, UIP-019 | COVERED-BY-MAP |  |
| D-240 | Typing, Backspace or Delete replaces the selection | UIP-018 | COVERED-BY-MAP |  |
| D-241 | Esc clears the prompt selection | UIP-021, UIP-086 | COVERED-BY-MAP |  |
| D-242 | Mouse click positions the cursor in the prompt | UIP-048 | COVERED-BY-MAP |  |
| D-243 | Mouse drag selects in the prompt and auto-copies on release | UIP-048 | COVERED-BY-MAP |  |
| D-244 | Prompt mouse handling is disabled with --no-mouse or when an overlay is … | UIP-049, UIP-027 | COVERED-BY-MAP |  |
| D-245 | Pastes use bracketed paste with newlines normalized (CRLF/CR → LF) | UIP-008 | COVERED-BY-MAP |  |
| D-246 | Forward Delete deletes at the cursor (not Backspace) | UIP-016 | COVERED-BY-MAP |  |
| D-247 | ← on an empty input with no selection opens the Agents view | UIP-011, UIV-150 | COVERED-BY-MAP |  |
| D-248 | SGR mouse reports never leak as text into prompt/draft inputs | UIP-022, UIV-160, UIP-189, UIV-008, UIV-009 | COVERED-BY-MAP |  |
| D-249 | @ opens a fuzzy <PromptDropdown /> over workspace files and folders | UIP-079, UT-006, UT-007, UT-008 | COVERED-BY-MAP |  |
| D-250 | Mention index respects .gitignore | IN-023 | COVERED-BY-MAP |  |
| D-251 | Mention index skips .git/ and node_modules/ | IN-023, IN-024 | COVERED-BY-MAP |  |
| D-252 | Tab or Enter inserts @rel/path (trailing space) | UIP-079, IN-021 | COVERED-BY-MAP |  |
| D-253 | Folders insert as @rel/dir/ (no trailing space) so you can drill in | UIP-079, IN-021 | COVERED-BY-MAP |  |
| D-254 | Paths containing spaces are inserted quoted | UIP-080, IN-021 | COVERED-BY-MAP |  |
| D-255 | A quoted @"folder with spaces/ keeps the dropdown open for drilling | IN-020, UIP-079 | COVERED-BY-MAP |  |
| D-256 | Esc dismisses the dropdown (without interrupting a turn) | UIP-079, UIP-085 | COVERED-BY-MAP |  |
| D-257 | A symlinked cwd still accepts workspace files (isUnderRoot resolves symlinks) | ACP-110, ACP-111 | COVERED-BY-MAP | MISMATCH: isUnderRoot has no prod caller; symlink handling lives in filterSessionsByRoot (/resume), not @mentions |
| D-258 | Windows path containment is case-insensitive | ACP-110 | COVERED-BY-MAP | applies to session filtering, not mentions |
| D-259 | Mentions are sent as plain @path text, no wrapper and no file … | UIP-079, UIP-002 | COVERED-BY-MAP |  |
| D-260 | Mention index handles 10k files quickly (perf: 10k mentions ~3 ms) | IN-022, UT-009, IN-026 | COVERED-BY-MAP | timing test exists (workspace-and-util) |
| D-261 | Esc (after dismissing any dropdown) interrupts the running turn via session/cancel | UIP-085, UIP-077 | COVERED-BY-MAP |  |
| D-262 | Ctrl+X in the prompt interrupts the running turn via session/cancel | UIP-087 | COVERED-BY-MAP |  |
| D-263 | Interrupt preserves the draft and shows Interrupting… | UIP-085 | COVERED-BY-MAP |  |
| D-264 | Interrupt cancels any pending force-send | UIP-095 | COVERED-BY-MAP |  |
| D-265 | Ctrl+G or Ctrl+Enter cancels the running turn and force-sends the draft once … | UIP-088, UIP-095, UIP-089 | COVERED-BY-MAP |  |
| D-266 | Ctrl+G/Ctrl+Enter on empty input force-sends the queued head | UIP-088 | COVERED-BY-MAP |  |
| D-267 | Enter during a running turn queues the prompt for that session | UIP-090 | COVERED-BY-MAP |  |
| D-268 | Local slash commands run immediately during a running turn (not queued) | UIP-147 | COVERED-BY-MAP |  |
| D-269 | The prompt queue is in memory only (not persisted) | UIP-090 | COVERED-BY-MAP |  |
| D-270 | Queued prompts pinned above the prompt (⏳ N queued · ↑ edit … | UIP-096, UIV-136 | COVERED-BY-MAP |  |
| D-271 | Queued prompts sent verbatim, one per turn, when that session's turn ends … | UIP-091 | COVERED-BY-MAP |  |
| D-272 | Each session drains its own queue independently, including background sessions | UIP-091 | COVERED-BY-MAP |  |
| D-273 | An interrupted or errored turn, or a failed send, pauses the queue … | UIP-092 | COVERED-BY-MAP |  |
| D-274 | A failed queued prompt goes back to the front of the queue | UIP-093 | COVERED-BY-MAP |  |
| D-275 | Enter on an empty prompt resumes a paused queue | UIP-092, UIP-003 | COVERED-BY-MAP |  |
| D-276 | ↑ on an empty prompt pulls the newest queued prompt back into … | UIP-094, UIP-034 | COVERED-BY-MAP |  |
| D-277 | A failed send restores the draft and its images, only into an … | UIP-097, UIP-025 | COVERED-BY-MAP |  |
| D-278 | A non-command prompt or session-only command with no active session shows "No … | UIP-125 | COVERED-BY-MAP |  |
| D-279 | Routing: /x reaches agy only if agy advertised x | UIP-120, UIP-121 | COVERED-BY-MAP |  |
| D-280 | Routing: local commands run locally and are never sent to agy (even … | UIP-070, UIP-126 | COVERED-BY-MAP |  |
| D-281 | Routing: unadvertised, non-local /x shows Unknown command: /x and sends nothing | UIP-120 | COVERED-BY-MAP |  |
| D-282 | Routing: a bare / never reaches the model | UIP-120 | COVERED-BY-MAP |  |
| D-283 | Routing: /usage, /quota, /config, /help, /commands, /resume, /restart, /logout, /remote-control, /new, /clear … | UIP-124 | COVERED-BY-MAP |  |
| D-284 | Routing: a typed no-arg command (e.g. /compact) is sent on the first … | UIP-073 | COVERED-BY-MAP |  |
| D-285 | Routing: advertised agy commands are forwarded verbatim (no wrapper text) | UIP-121 | COVERED-BY-MAP |  |
| D-286 | Menu: grouped under Supergravity (local), agy (built-ins in AGY_BUILTIN_COMMANDS) and Skills (other … | UIP-070, UIP-071 | COVERED-BY-MAP |  |
| D-287 | Menu: every advertised command is shown; hidden local aliases (e.g. /mode) are … | UIP-070, UIP-072 | COVERED-BY-MAP |  |
| D-288 | Menu: at most 8 rows, fixed aligned columns, no wrapping | UIP-078 | COVERED-BY-MAP |  |
| D-289 | Menu: Enter on highlighted suggestion opens a picker, runs a no-arg command, … | UIP-073, UIP-074 | COVERED-BY-MAP |  |
| D-290 | Menu: Tab completes the highlighted item | UIP-075 | COVERED-BY-MAP |  |
| D-291 | Menu: highlighted suggestion takes precedence over typed text on Enter/Tab | UIP-076 | COVERED-BY-MAP |  |
| D-292 | /clear resets the current session in place with a fresh underlying session, … | UIP-128 | COVERED-BY-MAP |  |
| D-293 | /clear closes and removes the old session without deleting disk history, and … | UIP-128 | COVERED-BY-MAP |  |
| D-294 | /clear with no session starts a fresh session | UIP-128 | COVERED-BY-MAP |  |
| D-295 | /new starts a new session alongside current ones with current new-session defaults | UIP-127 | COVERED-BY-MAP |  |
| D-296 | /model opens <ModelPicker /> | UIP-129 | COVERED-BY-MAP |  |
| D-297 | /effort and alias /thought open <EffortPicker /> | UIP-129 | COVERED-BY-MAP |  |
| D-298 | /permissions-mode (aliases /permissions, hidden /mode) opens the permission-mode <ConfigPicker /> | UIP-129, UIP-160 | COVERED-BY-MAP |  |
| D-299 | /color opens the color picker; /color <name> sets it directly (aliases accepted) | UIP-129, UIP-130 | COVERED-BY-MAP |  |
| D-300 | /plan with no args switches to ACP plan mode (set_config_option) | UIP-132 | COVERED-BY-MAP |  |
| D-301 | /plan <task> forwards /plan <task> to agy | UIP-123 | COVERED-BY-MAP |  |
| D-302 | /usage opens the settings modal on the Usage tab | UIP-134 | COVERED-BY-MAP |  |
| D-303 | /quota opens settings modal; /quota refresh/on/off act directly | UIP-134, UIP-135 | COVERED-BY-MAP |  |
| D-304 | /config with no args opens the settings modal | UIP-134 | COVERED-BY-MAP |  |
| D-305 | /config get <key> / /config set <key> <value> read/update config keys (implemented … | UIP-136 | COVERED-BY-MAP |  |
| D-306 | /config set orchestrator.builder.effort xhigh shows a warning | UIP-136 | COVERED-BY-MAP |  |
| D-307 | /context opens <ContextPanel /> | UIP-134 | COVERED-BY-MAP |  |
| D-308 | /help and /commands list commands and keyboard shortcuts | UIP-138 | COVERED-BY-MAP |  |
| D-309 | /rename <name> sets a local title stored only in sessions.json | UIP-131, ST-108, ST-033 | COVERED-BY-MAP |  |
| D-310 | /resume [text] opens the resume picker, filtered by text | UIP-137, UIP-162 | COVERED-BY-MAP |  |
| D-311 | /resume surfaces all session-setting restore warnings together | — | DOC-ONLY | X-011 |
| D-312 | /copy copies the last reply | UIP-140 | COVERED-BY-MAP |  |
| D-313 | /copy offers a picker for a code block or a recent reply | UIP-140, UIP-163 | COVERED-BY-MAP |  |
| D-314 | /copy picker previews limited to 256 chars; copied content is complete | UIP-140 | COVERED-BY-MAP |  |
| D-315 | /init sends an explicit prompt asking agy to write/update AGENTS.md | UIP-133 | COVERED-BY-MAP |  |
| D-316 | /init asks y/N first if AGENTS.md exists | UIP-133, UIP-164 | COVERED-BY-MAP |  |
| D-317 | /fork calls session/fork, titles the fork <title> (fork), then session/load to fill … | ACP-073 | COVERED-BY-MAP |  |
| D-318 | /fork requires advertised fork capability | ACP-073 | COVERED-BY-MAP |  |
| D-319 | /fork is blocked mid-turn | ACP-073, UIP-141 | COVERED-BY-MAP |  |
| D-320 | /fork of a closed source leaves the source closed | — | DOC-ONLY | X-012 |
| D-321 | A failed /fork cleans up the new session | ACP-073 | COVERED-BY-MAP |  |
| D-322 | Fork roles (builder/planner meta) are assigned after load | ACP-073 | COVERED-BY-MAP |  |
| D-323 | /add-dir <path> re-attaches via session/resume with the full additionalDirectories list (no replay) | ACP-074 | COVERED-BY-MAP |  |
| D-324 | /add-dir requires advertised resume and additionalDirectories | ACP-074 | COVERED-BY-MAP |  |
| D-325 | /add-dir is blocked mid-turn | UIP-142 | COVERED-BY-MAP |  |
| D-326 | /add-dir accepts quoted paths containing spaces and preserves leading spaces in names | UIP-142 | COVERED-BY-MAP |  |
| D-327 | /add-dir on POSIX decodes unquoted shell escapes from drag-and-drop | UIP-142 | COVERED-BY-MAP |  |
| D-328 | /add-dir on Windows keeps backslashes as separators; \ escapes a space | — | DOC-ONLY | X-013 |
| D-329 | /add-dir folders persist per session (sessions.json) and are passed on load, resume, … | ACP-071, ACP-073, ACP-074, ST-030 | COVERED-BY-MAP |  |
| D-330 | /reload clears the transcript and replays via session/load, restoring model, effort and … | ACP-072, ST-099 | COVERED-BY-MAP |  |
| D-331 | /reload is refused while a turn runs | ACP-072, UIP-141 | COVERED-BY-MAP |  |
| D-332 | A failed /reload keeps the old transcript | ACP-072, ST-107 | COVERED-BY-MAP |  |
| D-333 | /reload wording doesn't promise cross-process sync (other-window turns appear only after /restart) | — | NO-TEST-NEEDED | wording only |
| D-334 | /restart stops agy in place, respawns, re-initializes, and reloads every open non-closed … | ACP-065, ACP-066 | COVERED-BY-MAP |  |
| D-335 | /restart picks up updated autoCompactOverride, new skills/commands and external turns | ACP-066 | COVERED-BY-MAP |  |
| D-336 | /restart restores a session's prior transcript if its reload fails | ACP-065, ST-107 | COVERED-BY-MAP | asserted in ACP-065's test, not in the row text |
| D-337 | /restart works without an active session | UIP-124, UIP-145 | COVERED-BY-MAP |  |
| D-338 | /restart asks y/N when any session has a running turn; confirming cancels … | UIP-145, ACP-065, UIP-164 | COVERED-BY-MAP |  |
| D-339 | Restart requested during an explicit shutdown fails (rejects) | ACP-063 | COVERED-BY-MAP |  |
| D-340 | Override changes received after the replacement process spawned trigger a follow-up restart … | ACP-064 | COVERED-BY-MAP |  |
| D-341 | /logout available only when agy advertises auth.logout | ACP-075, UIP-143 | COVERED-BY-MAP |  |
| D-342 | /logout asks y/N, then sends ACP logout (once; no re-send) | ACP-075, UIP-143, UIP-164 | COVERED-BY-MAP |  |
| D-343 | After /logout every session becomes error and prompts are blocked with a … | ACP-075, ACP-076 | COVERED-BY-MAP |  |
| D-344 | /remote-control [start/status/stop] runs first-party agy remote-control; no prompt text sent | UIP-144, ACP-120, ACP-119 | COVERED-BY-MAP |  |
| D-345 | /remote-control subprocess: 30 s timeout, 64 KiB output cap that fails on … | ACP-120 | COVERED-BY-MAP |  |
| D-346 | Subcommand runner keeps collecting output after exit until both pipes close or … | ACP-042 | COVERED-BY-MAP |  |
| D-347 | Cancelling a subcommand releases inherited pipes after termination | ACP-040, ACP-042 | COVERED-BY-MAP |  |
| D-348 | /compact (agy) is forwarded unchanged | UIP-146, UIP-126 | COVERED-BY-MAP |  |
| D-349 | After /compact ends with end_turn, a local [system] line: Conversation compacted · … | UIP-146 | COVERED-BY-MAP |  |
| D-350 | Otherwise the line reads Conversation compacted · context updates on next turn | UIP-146 | COVERED-BY-MAP |  |
| D-351 | Excluded commands (/memory, /rewind, /login) are not implemented locally; they only work … | UIP-120 | COVERED-BY-MAP | out of scope beyond routing |
| D-352 | All pickers are height-aware and windowed with ↑ N more / ↓ … | UIP-165, UIP-168, UIP-191 | COVERED-BY-MAP |  |
| D-353 | Pickers use condensed chrome on 12–16 row terminals | UIP-168 | COVERED-BY-MAP |  |
| D-354 | A failed model/config change shows a banner; it doesn't mark the session … | UIP-155 | COVERED-BY-MAP |  |
| D-355 | Model/effort/mode/picker changes go only through session/set_model / session/set_config_option (no prompt text) | UIP-155, UIP-160, ACP-083 | COVERED-BY-MAP |  |
| D-356 | <ModelPicker /> lists models with official use-cases | UIP-152, UT-025 | COVERED-BY-MAP |  |
| D-357 | <ModelPicker /> has an inline effort slider (←/→) | UIP-152 | COVERED-BY-MAP |  |
| D-358 | Switching model in a session with history asks to confirm cache invalidation … | UIP-151 | COVERED-BY-MAP |  |
| D-359 | Orchestrator presets grouped under one row; sub-view lists Custom Orchestrator plus each … | UIP-153 | COVERED-BY-MAP |  |
| D-360 | Custom Orchestrator view: Planner model & effort, Builder model & effort | UIP-154 | COVERED-BY-MAP |  |
| D-361 | Custom Orchestrator: Enter applies; d applies and saves as default (defaultRole: planner) | UIP-154, UIP-156, UIV-166 | COVERED-BY-MAP |  |
| D-362 | Custom Orchestrator: switching the Planner model mid-session asks cache-invalidation confirm | UIP-154 | COVERED-BY-MAP |  |
| D-363 | With no built-in presets advertised, the Orchestrator row opens Custom Orchestrator directly | — | DOC-ONLY | X-014 |
| D-364 | /config → Default model opens the same picker in default-only mode (saves … | UIP-157 | COVERED-BY-MAP |  |
| D-365 | <EffortPicker /> shows only levels the model supports, with descriptions and default … | UIP-158, UT-022, UT-020, UT-024 | COVERED-BY-MAP |  |
| D-366 | <EffortBar /> shows filled dots and lowercase labels up to xhigh; high/xhigh … | — | NO-TEST-NEEDED | dots/shimmer animation |
| D-367 | /effort Enter applies to this session; s also saves defaultEffort | UIP-158 | COVERED-BY-MAP |  |
| D-368 | ≈N× vs <default> · your last K turns shown only with ≥5 … | UIP-159, ST-072, ST-073 | COVERED-BY-MAP |  |
| D-369 | For fixed-effort models (Orchestrator) the effort picker points to /model; stale levels … | UIP-158, ST-085 | COVERED-BY-MAP |  |
| D-370 | Effort picker fits in 12 rows | UIP-168 | COVERED-BY-MAP |  |
| D-371 | ConfigPicker (permission mode, color) doesn't overflow on short terminals | UIP-168 | COVERED-BY-MAP |  |
| D-372 | Permission modal shows agy's own options | UIP-179 | COVERED-BY-MAP |  |
| D-373 | Permission modal shows the full command, raw input and toolCall.content (text and … | UIP-175, UIP-176, UIP-178, ACP-101 | COVERED-BY-MAP |  |
| D-374 | Permission modal stays outside OverlayHost; permission/ask-question precedence over other overlays preserved | — | DOC-ONLY | X-015 |
| D-375 | Esc on the permission modal answers cancelled | UIP-179 | COVERED-BY-MAP |  |
| D-376 | Closing a session with a pending permission answers cancelled | ACP-082, ACP-102 | COVERED-BY-MAP |  |
| D-377 | Permission diff rendering is fast (22→0.9 ms perf budget) | UIP-177, UT-010, UIP-181 | COVERED-BY-MAP | perf budget itself not asserted (no timing test) |
| D-378 | ask_question picker supports single-select, multi-select and "Other" free text | UIP-185, UIP-186, UIP-187, UIP-188, ST-129 | COVERED-BY-MAP |  |
| D-379 | agy's numbered choice text is hidden while the picker is up | UIP-185, ST-094, UIV-096 | COVERED-BY-MAP |  |
| D-380 | SGR mouse reports and control characters are ignored in the "Other" field | UIP-189 | COVERED-BY-MAP |  |
| D-381 | ask_question submits only the chosen text, one line per question, no wrapper | UIP-185, UIP-186 | COVERED-BY-MAP |  |
| D-382 | Submitting marks the ask_question call answered | ST-094, UIV-096 | COVERED-BY-MAP |  |
| D-383 | Esc on ask_question shows the numbered text again and returns the session … | UIP-190 | COVERED-BY-MAP |  |
| D-384 | <ContextPanel /> shows model name and occupancy grid (█ used, ┆ auto-compact … | UIP-166 | COVERED-BY-MAP |  |
| D-385 | <ContextPanel /> shows used and window tokens, free space, auto-compact window | UIP-166 | COVERED-BY-MAP |  |
| D-386 | <ContextPanel /> shows real ACP token breakdowns for the last turn and … | UIP-166, ACP-104 | COVERED-BY-MAP |  |
| D-387 | Modal title rows are budgeted correctly (no double-counting) | UIP-180 | COVERED-BY-MAP |  |
| D-388 | No modal writes [system] lines to the transcript | — | DOC-ONLY | X-016 |
| D-389 | Settings modal (/config, /usage, /quota) has 4 tabs (Status, Config, Usage, Stats) … | UIP-195, UIP-202 | COVERED-BY-MAP |  |
| D-390 | Esc closes the settings modal | UIP-195 | COVERED-BY-MAP |  |
| D-391 | Settings works with no active session: global rows stay active, session fields … | UIP-201 | COVERED-BY-MAP |  |
| D-392 | Status tab: app & agy versions, login methods, plan tier, session title … | UIP-201 | COVERED-BY-MAP |  |
| D-393 | Config tab is searchable (filter rows by text) | UIP-198 | COVERED-BY-MAP |  |
| D-394 | Config row: Quota polling toggle | UIP-199 | COVERED-BY-MAP |  |
| D-395 | Config row: Default model (opens ModelPicker default-only) | UIP-199, UIP-157 | COVERED-BY-MAP |  |
| D-396 | Config row: Default mode (Enter cycles) | — | DOC-ONLY | X-017 |
| D-397 | Config row: Default effort | UIP-199 | COVERED-BY-MAP |  |
| D-398 | Config row: Session header (stickyHeader) | UIP-199 | COVERED-BY-MAP |  |
| D-399 | Config row: Header size (full / small) | UIP-199 | COVERED-BY-MAP |  |
| D-400 | Config row: Auto-compact threshold accepts tokens, K, M or %; no "off" | UIP-200, ST-130 | COVERED-BY-MAP |  |
| D-401 | Config row: File icons (unicode/nerd/off) | UIP-199 | COVERED-BY-MAP |  |
| D-402 | Config row: Chat detail | UIP-199 | COVERED-BY-MAP |  |
| D-403 | Config row: Notifications on/off | — | DOC-ONLY | X-018 |
| D-404 | Config rows: Orchestrator enable toggle, max parallel builders, builder effort (xhigh warning), … | UIP-199, UIP-136 | COVERED-BY-MAP |  |
| D-405 | Usage tab: session token totals, context and auto-compact %, quota bars | UIP-197 | COVERED-BY-MAP |  |
| D-406 | Usage tab: r refreshes quota | UIP-197 | COVERED-BY-MAP |  |
| D-407 | Stats tab (from stats.jsonl): year heatmap, favorite model, token totals & breakdown, … | ST-069, ST-070, ST-071, UIP-196 | COVERED-BY-MAP |  |
| D-408 | Stats tab: per-model tokens per day; t cycles All time / 7d … | ST-069, UIP-196 | COVERED-BY-MAP |  |
| D-409 | Background sessions update throttled badges only (no full re-render of active transcript) | ST-088, UIV-095 | COVERED-BY-MAP |  |
| D-410 | Status→badge: thinking/working→Working, waiting_approval→Needs Approval, waiting_input→Needs Input, idle/done→Idle, interrupted→Interrupted, error→Error | ST-080 | COVERED-BY-MAP |  |
| D-411 | /rename and /color are stored only in sessions.json (never sent to agy) | ST-108, UIP-130, UIP-131 | COVERED-BY-MAP |  |
| D-412 | ← opens the full-screen Agents view | UIV-150 | COVERED-BY-MAP |  |
| D-413 | Agents header bar is 5 rows: hovered session's normal tile, accent/session color, … | UIV-158, UIV-167 | COVERED-BY-MAP |  |
| D-414 | Hover preview never mutates activeSessionId | UIV-157 | COVERED-BY-MAP |  |
| D-415 | Default new-session preview = saved default model if still offered, else agy's … | UIV-157, UIV-159, ST-081 | COVERED-BY-MAP |  |
| D-416 | Sessions grouped under headings Needs input, Working, Idle | UIV-152 | COVERED-BY-MAP |  |
| D-417 | Redundant [Working]/[Idle] badges omitted under matching heading; [Needs Approval], [Needs Input], [Error], … | UIV-153 | COVERED-BY-MAP |  |
| D-418 | Active session marked · current | UIV-153 | COVERED-BY-MAP |  |
| D-419 | Active child builder sessions (role === "builder") nested under parent Planner with … | UIV-165 | COVERED-BY-MAP |  |
| D-420 | Cursor starts on the first item (selection never null before a keypress) | UIV-155 | COVERED-BY-MAP |  |
| D-421 | → (when draft empty) or Enter opens the highlighted session | UIV-150, UIV-151 | COVERED-BY-MAP |  |
| D-422 | A single + New session row is pinned below a divider at … | UIV-162 | COVERED-BY-MAP |  |
| D-423 | + New session opens <ModelPicker /> with inline effort to create the … | UIV-163 | COVERED-BY-MAP |  |
| D-424 | + New session creates directly with defaults when no models are known … | UIV-163 | COVERED-BY-MAP |  |
| D-425 | Gemini-only quota strip: Gemini · Session X% · Weekly Y%, or Quota … | UIV-061 | COVERED-BY-MAP |  |
| D-426 | Model-themed draft box New chat with <model>… · /commands to see available … | UIV-159 | COVERED-BY-MAP |  |
| D-427 | Typing a prompt in the Agents draft starts a new session with … | UIV-159 | COVERED-BY-MAP |  |
| D-428 | Typing a session-less account slash command in the Agents draft runs it … | UIV-161 | COVERED-BY-MAP |  |
| D-429 | Agents view never calls session/list | — | DOC-ONLY | X-019 |
| D-430 | Fresh launch shows previously open workspace sessions from open-sessions.json immediately as Idle … | UIV-164 | COVERED-BY-MAP |  |
| D-431 | Restored rows are lazily session/loaded only when selected, restoring their model, effort … | UIV-164, ACP-071 | COVERED-BY-MAP |  |
| D-432 | Agents list is windowed so the selection and footer stay visible | UIV-156 | COVERED-BY-MAP |  |
| D-433 | New-session defaults (defaultModel, defaultMode, defaultEffort) applied by every new-session path: startup, /new, … | UIP-127, UIP-167, UIV-163, ACP-013 | COVERED-BY-MAP |  |
| D-434 | Default mode auto applied only if agy advertises it; unadvertised mode skipped … | ACP-092 | COVERED-BY-MAP |  |
| D-435 | A saved default model agy no longer offers shows exactly one warning … | ACP-013 | COVERED-BY-MAP |  |
| D-436 | Defaults applied via session/set_model + session/set_config_option; the first failure shows a warning … | UIP-167, UIP-127, ACP-013 | COVERED-BY-MAP |  |
| D-437 | Agents view: 1st Ctrl+X on a session sends session/cancel (live sessions) and … | UIV-154 | COVERED-BY-MAP |  |
| D-438 | 2nd Ctrl+X within 2 s sends session/close (live sessions), removes from Agents … | UIV-154, ACP-082, ST-043, ST-091 | COVERED-BY-MAP |  |
| D-439 | Closing never deletes agy disk history; a closed session is findable via … | ACP-082 | COVERED-BY-MAP |  |
| D-440 | Esc keeps the session (cancels the armed close) | UIV-154 | COVERED-BY-MAP |  |
| D-441 | A failed close doesn't leave the Agents/Home view stuck | UIV-169 | COVERED-BY-MAP |  |
| D-442 | /resume calls session/list, filtered to the workspace, excluding role === "builder" sessions, … | ACP-070, ACP-110, UIP-162 | COVERED-BY-MAP |  |
| D-443 | Workspace = git rev-parse --show-toplevel, else cwd | ACP-109 | COVERED-BY-MAP |  |
| D-444 | session/list errors are surfaced, not swallowed | UIV-169 | COVERED-BY-MAP | SessionsOverlay.tsx:142 is inside UIV-169's src range; UIV-169 has no test |
| D-445 | /resume restores the session's own saved model, effort and mode from sessions.json; … | ACP-091, ACP-092 | COVERED-BY-MAP |  |
| D-446 | Typed tool-call model parses session/update; a malformed payload falls back to a … | ST-120, ST-122, ACP-085, ST-121 | COVERED-BY-MAP |  |
| D-447 | Tool pills show agy's summary and workspace-relative paths | UIV-088, UIV-090 | COVERED-BY-MAP |  |
| D-448 | Pills show exit N for failed commands (status completed with nonzero rawOutput.exit_code) | UIV-089, ST-120 | COVERED-BY-MAP |  |
| D-449 | Completed pills use category-differentiated muted styling (edits, commands, reads/searches, subagents), distinct from … | — | NO-TEST-NEEDED | muted category styling |
| D-450 | A tool with no known kind gets no glyph | UIV-088 | COVERED-BY-MAP |  |
| D-451 | fileIcons: unicode (default), nerd or off | UIV-088, ST-020, UIP-199 | COVERED-BY-MAP |  |
| D-452 | Activity dock is pinned above the prompt | UIV-134 | COVERED-BY-MAP |  |
| D-453 | Dock shows the live update_steps checklist with statuses pending, in_progress, done/completed, failed, … | ST-125, UIV-132 | COVERED-BY-MAP |  |
| D-454 | Unknown step statuses fall back to pending; optional id and description accepted | ST-125, ST-126 | COVERED-BY-MAP |  |
| D-455 | Checklist shows progress header n/m steps, muted ✓ completed steps, spinner on … | UIV-132 | COVERED-BY-MAP |  |
| D-456 | ACP plan updates are also accepted as a checklist | ST-127 | COVERED-BY-MAP |  |
| D-457 | Non-swarm subagents (invoke_subagent, args.Role) show ◇ <role> · working while running | ST-124, UIV-138 | COVERED-BY-MAP |  |
| D-458 | Orchestrated child builders show live status, model/effort and remaining warm TTL in … | UIV-139 | COVERED-BY-MAP |  |
| D-459 | /swarm calls render as checklist section swarm <done>/<total> done, keeping ✓ <role> … | UIV-138, ST-124 | COVERED-BY-MAP |  |
| D-460 | When the turn ends, the checklist is frozen into the transcript | ST-128, UIV-091 | COVERED-BY-MAP |  |
| D-461 | The update_steps tool pill is hidden when its steps parse | UIV-091 | COVERED-BY-MAP |  |
| D-462 | Long lists and narrow terminals truncate lines and collapse into bounded overflow … | UIV-130, UIV-131, UIV-137 | COVERED-BY-MAP |  |
| D-463 | With the permission modal open, the dock gets only leftover rows: ≤2 … | UIV-023, UIV-028 | COVERED-BY-MAP |  |
| D-464 | With any other overlay open, the dock gets no rows | UIV-023 | COVERED-BY-MAP |  |
| D-465 | Orchestrator is opt-in: orchestrator.enabled false by default | ST-020, ST-026, ACP-068 | COVERED-BY-MAP |  |
| D-466 | Config defaults: maxParallel 3, maxConsecutiveBuilderFailures 2, builderIdleTtlSeconds 300, maxBuilderTurnsBeforeRecycle 12 | ST-026 | COVERED-BY-MAP | default values are constants; clamps are behavior |
| D-467 | plannerCacheKeepalive defaults: enabled false, onlyWhileBuildersActive true, intervalSeconds 240, maxPings 2, minContextTokens 20000 | ST-026, ACP-137 | COVERED-BY-MAP |  |
| D-468 | subagents.maxParallel is an alias for orchestrator.maxParallel | UIP-136 | COVERED-BY-MAP |  |
| D-469 | Local MCP bridge + stdio shim attached to top-level sessions on session/new, … | ACP-068, ACP-071, ACP-073 | COVERED-BY-MAP |  |
| D-470 | Bridge exposes a single delegate_task tool: task, optional session_id, model, effort (low/medium/high/xhigh) | ACP-121, ACP-122, ACP-125 | COVERED-BY-MAP |  |
| D-471 | delegate_task description carries a 9-line routing guide under a `Builder routing` header | — | NO-TEST-NEEDED | description copy; the header is asserted in X-020's schema test |
| D-472 | Toggling the orchestrator emits notifications/tools/list_changed | ACP-126 | COVERED-BY-MAP |  |
| D-473 | Depth cap = 1: child builder sessions are created with mcpServers: [] | ACP-069 | COVERED-BY-MAP |  |
| D-474 | Bridge limits authenticated messages to 1 MiB | ACP-124, ACP-123 | COVERED-BY-MAP |  |
| D-475 | Bridge drains pending responses (and stdout) when shim stdin closes | ACP-128 | COVERED-BY-MAP |  |
| D-476 | Bridge skips writes after the socket's writable side ends | ACP-126 | COVERED-BY-MAP |  |
| D-477 | The stdio shim exits with an error status if the TCP connection … | ACP-128 | COVERED-BY-MAP |  |
| D-478 | Builders are spawned as child sessions in the shared agy process | ACP-069, ACP-129 | COVERED-BY-MAP |  |
| D-479 | Idle warm builders are reused by session_id | ACP-130 | COVERED-BY-MAP |  |
| D-480 | Busy, cold or over-turn (maxBuilderTurnsBeforeRecycle) builders are transparently recycled (recycled: true); busy … | ACP-130 | COVERED-BY-MAP |  |
| D-481 | Model/settings failures during fresh or reused builder setup are reported and the … | ACP-131 | COVERED-BY-MAP |  |
| D-482 | A configured/requested builder model not offered is an error, not a fallback … | ACP-131 | COVERED-BY-MAP |  |
| D-483 | Hydrogen rejects requested xhigh when it is the effective model, including when … | ACP-132 | COVERED-BY-MAP |  |
| D-484 | Hydrogen caps a configured xhigh or max effort at high | ACP-132 | COVERED-BY-MAP |  |
| D-485 | A warm builder switching models without explicit effort reapplies its previous effort … | ACP-132 | COVERED-BY-MAP |  |
| D-486 | maxParallel enforced via FIFO queueing of delegations | ACP-133 | COVERED-BY-MAP |  |
| D-487 | Builders get a permission ceiling derived from the parent session | ACP-135 | COVERED-BY-MAP |  |
| D-488 | After maxConsecutiveBuilderFailures consecutive failures, result is status: "escalated" | ACP-134 | COVERED-BY-MAP |  |
| D-489 | Parent cancellation cascades to child builders | ACP-081 | COVERED-BY-MAP |  |
| D-490 | Parent close cascades to child builders | ACP-082 | COVERED-BY-MAP |  |
| D-491 | Delegation returns a compact structured payload to the Planner | ACP-129 | COVERED-BY-MAP |  |
| D-492 | Failed builder setup closes the newly created session | ACP-131 | COVERED-BY-MAP |  |
| D-493 | Failed or cancelled builder setup clears the local metadata it wrote (sessions.json) | ACP-131, ACP-135 | COVERED-BY-MAP |  |
| D-494 | Reaper marks idle builders cold after builderIdleTtlSeconds − 30 s (default 270 … | ACP-136 | COVERED-BY-MAP |  |
| D-495 | Reaper closes idle builders after the hard TTL (default 300 s) | ACP-136 | COVERED-BY-MAP |  |
| D-496 | Reaper exempts active, approval-pending and user-focused builders | ACP-136 | COVERED-BY-MAP |  |
| D-497 | Opt-in plannerCacheKeepalive sends a hidden . turn to an idle Planner (consumes … | ACP-137, UIV-084 | COVERED-BY-MAP |  |
| D-498 | Keepalive attempts, including failures, count toward maxPings and are spaced by intervalSeconds | ACP-137 | COVERED-BY-MAP |  |
| D-499 | With onlyWhileBuildersActive, keepalive requires an active child Builder | ACP-137 | COVERED-BY-MAP |  |
| D-500 | During an active Planner turn awaiting delegation, the next keepalive waits until … | ACP-137 | COVERED-BY-MAP |  |
| D-501 | Keepalive skipped below minContextTokens (20000) | ACP-137 | COVERED-BY-MAP |  |
| D-502 | After setup succeeds, builders are tagged role: "builder" + parentSessionId in sessions.json | ST-109, ACP-129 | COVERED-BY-MAP |  |
| D-503 | Builders excluded from /resume, nested in Agents view, shown in <SubagentStrip /> … | UIP-162, UIV-165, UIV-139, UIV-062, ACP-138 | COVERED-BY-MAP |  |
| D-504 | Planner in Custom Orchestrator mode is steered to delegate_task by the tool description (guidance only; the attachment lifecycle part is open) | protocol › builds the delegate_task schema from %s | COVERED-BY-MAP | X-020 |
| D-505 | Ctrl+V reads clipboard: attaches PNG when present, else pastes UTF-8 text | UIP-055, IN-009, IN-005 | COVERED-BY-MAP |  |
| D-506 | An empty bracketed paste reads a clipboard image (counts as Ctrl+V) | UIP-057 | COVERED-BY-MAP |  |
| D-507 | Ctrl+V with no session still gives feedback | — | DOC-ONLY | X-021 |
| D-508 | A late clipboard read never revives a chip that was cleared | UIP-062, UIP-026 | COVERED-BY-MAP |  |
| D-509 | A paste that is a single path to a .png/.jpg/.jpeg/.webp file attaches … | UIP-058, IN-015, IN-017, UIP-009 | COVERED-BY-MAP |  |
| D-510 | Accepted path forms: absolute (incl. Windows drive and UNC), ~/, ~\, ./, … | IN-015 | COVERED-BY-MAP |  |
| D-511 | A bare a.png (no path prefix) stays text | IN-015 | COVERED-BY-MAP |  |
| D-512 | Multi-file drops are not split; they stay text | IN-015 | COVERED-BY-MAP |  |
| D-513 | MIME type comes from magic bytes, not extension | IN-016 | COVERED-BY-MAP |  |
| D-514 | When agy lacks promptCapabilities.image, nothing is read and a banner says images … | UIP-056, IN-018, ACP-078 | COVERED-BY-MAP |  |
| D-515 | Each image is an atomic [Image #N] chip (one private-use char); can't … | UIP-060, UIP-001, UIP-059 | COVERED-BY-MAP |  |
| D-516 | Images are kept on /resume (and in queue/draft restore) | ST-100, UIP-094, UIP-097 | COVERED-BY-MAP |  |
| D-517 | Images are sent as ACP image blocks after the text, chips removed … | UIP-061, ACP-078 | COVERED-BY-MAP |  |
| D-518 | If the prompt starts with a chip, images go first, so the … | UIP-061, ACP-078 | COVERED-BY-MAP |  |
| D-519 | Slash parsing uses the display text, chips included (images not dropped by … | UIP-063 | COVERED-BY-MAP |  |
| D-520 | A slash command with an image is refused: "Images can't be attached … | UIP-063 | COVERED-BY-MAP |  |
| D-521 | An image-first prompt whose text starts with an advertised command (e.g. [Image … | UIP-063 | COVERED-BY-MAP |  |
| D-522 | [Image #1] /etc/hosts is sent as a normal prompt | UIP-063 | COVERED-BY-MAP |  |
| D-523 | Generated ModelArt logo uses compact palette run-length encoding; genie removed | UIV-045 | NO-TEST-NEEDED | encoding is implementation; only file-size guard |
| D-524 | npm run generate:mascot regenerates src/mascot/model-art.generated.ts | — | NO-TEST-NEEDED | tooling script |
| D-525 | small 5×2 pill with left-rail ▎ (/ in NO_COLOR), atomic number and … | UIV-039, UIV-031 | COVERED-BY-MAP |  |
| D-526 | normal 11×3 badge: rail, atomic number + rounded mass (or tag), centered … | UIV-039, UIV-030, UIV-158, UIV-035, UIV-038 | COVERED-BY-MAP |  |
| D-527 | big 64×9 pixel-art from model-art.generated.ts (dedicated argon sprite) on the welcome screen | UIV-036, UIV-039, UIV-041, UIV-040 | COVERED-BY-MAP |  |
| D-528 | big falls back to the normal tile or plain symbol on narrower … | UIV-039 | COVERED-BY-MAP |  |
| D-529 | Uses calibrated model color in truecolor and ansi256 (by COLORTERM); Hydrogen keeps … | — | NO-TEST-NEEDED | calibrated colors |
| D-530 | Falls back to plain text (/ rail, no background) under NO_COLOR or … | UIV-042 | COVERED-BY-MAP |  |
| D-531 | Pulses rail and symbol while working (stronger at high/xhigh), tile background/metadata stable | UIV-043 | COVERED-BY-MAP | subscription only; pulse frames not tested |
| D-532 | Flickers when clicked (SGR mouse) | UIV-043 | COVERED-BY-MAP |  |
| D-533 | Art animation is static under NO_COLOR or without a TTY | UIV-042 | COVERED-BY-MAP |  |
| D-534 | initialize sends clientCapabilities: {} (no fs/terminal services) | ACP-049 | COVERED-BY-MAP | also enforced by fake-agy spine |
| D-535 | No prompt overhead: user prompts are sent verbatim, never with wrapper text | UIP-121, UIP-090, UIP-002 | COVERED-BY-MAP |  |
| D-536 | Never serialize sessions behind a global lock (parallel turns stream concurrently in … | ACP-077 | COVERED-BY-MAP |  |
| D-537 | Never delete agy's disk history (close, /clear never delete) | ACP-082, UIP-128 | COVERED-BY-MAP |  |
| D-538 | Only first-party subcommands agy usage --json and agy remote-control start/status/stop are run … | ACP-043, ACP-113, ACP-120 | COVERED-BY-MAP |  |
| D-539 | Subcommands run with AGY_CLI_DISABLE_AUTO_UPDATE=true and BROWSER=false | ACP-027 | COVERED-BY-MAP |  |
| D-540 | Subcommands are bounded by timeouts and output caps (runAgyCommand) | ACP-036, ACP-037, ACP-038, ACP-039, ACP-041 | COVERED-BY-MAP |  |
| D-541 | One call in flight per subcommand (usage, remote-control) | ACP-115, ACP-120 | COVERED-BY-MAP |  |
| D-542 | Never read agy tokens, keyring, or ~/.gemini/antigravity* | — | DOC-ONLY | X-022 |
| D-543 | Never send _meta.antigravity.systemPrompt.append or _meta.antigravity.autoReview | — | DOC-ONLY | X-023 |
| D-544 | No in-TUI login; login is CLI-only (agy acp --login) | UIP-120, UIP-126 | COVERED-BY-MAP | no local /login; unadvertised → Unknown command |
| D-545 | Layering: ui → store/acp → domain/util; lower layers never import ui | — | DOC-ONLY | X-024 |
| D-546 | Every src file stays under 1000 lines | — | DOC-ONLY | X-025 |
| D-547 | Every fake-agy test asserts server.invariantErrors is empty (spine records protocol invariant violations) | — | NO-TEST-NEEDED | test-suite convention, not product behavior |

