# Pending

Everything still to do on Supergravity, in one place: open bugs, decisions waiting on the owner, improvements, polish, manual checks, items blocked on `agy`, and ideas. `docs/PROJECT_SCOPE.md` › [Version history](../PROJECT_SCOPE.md#version-history) records what was built.

How to use this file:

- Each item has enough context to act on later. Check it against the code first; line numbers and file names drift.
- A concrete plan (for example `../2-Plan/v0.4.0.md`) lives in `docs/PDCA/2-Plan/` and may take items from here. Leave an item here until its PR is merged (see "PDCA workflow" in `AGENTS.md`).
- When an item ships, delete it here, add it to its version entry in [PROJECT_SCOPE.md](../PROJECT_SCOPE.md#version-history), record the behavior in `TEST_FEATURE_MAP.md`, and for a bug fix add one line to its version's Difficulties in `PROJECT_SCOPE.md` if it could come back.
- Every item must keep the invariants in `AGENTS.md`.
- Tags: **P1–P3** priority and **S/M/L** effort (S is under half a day, M one to three days, L a week or more) come from the 10 December 2026 review against the other agy TUIs. **[N/100 | Difficulty]** scores come from the old roadmap's Future Ideas list.

### Version batches

Two reviews feed this file (context in 9.1 and 9.2): the v0.2.0 TUI review (**TUI** IDs, priority) and the blind grade of 11 December 2026 (**Grade** IDs). **Extra** IDs are asks the blind grade made outside its numbered findings. Findings are split into five batches, one per minor version, most severe first; each item below carries its version, ID and points.

Sized by estimated difficulty in relative points (about 1 small, 3 medium, 8 large), not by count. These are estimates; re-check each finding against the code before planning it.

| Batch | Version | Theme | Findings | Points |
| --- | --- | --- | --- | --- |
| 2 | 0.4.0 | Reviewing changes; process lifecycle | TUI H5, Grade L1, Grade L2 | 13 |
| 2b | 0.4.1 | Recovering changes (split from 0.4.0, plan decision 9) | TUI H6 | 10 |
| 3 | 0.5.0 | Everyday friction and transcript safety | TUI M2, TUI M3, TUI M5, TUI M6, Grade L3, Grade L4, Grade L5, Grade L6 | 23 |
| 4 | 0.6.0 | Editor, shell, tooling and loose ends | TUI L1, Grade L7, Grade L8, Grade S1, Grade S2, Grade S3, Extra E5, Extra E1 | 21 |
| 5 | 0.7.0 | Engineering health and polish | Extra E2, Extra E3, Extra E4, Extra E6, Extra E7, Extra E8, Extra E9, Extra E10 | 23 |

Batch 1 (0.3.0: TUI H1–H4, Grade M1–M3, TUI M1, TUI M4) shipped in 0.3.0 and was removed; TUI H4's worktree creation is still open in 4.2. Not batched: vim mode (noted in area 2, never recommended) and the gaps ACP or policy rules out (area 8).

## 1. Bugs

- **Orchestrator never delegates** (top priority; found in 0.2.0 testing, 12 December 2026): with Custom Orchestrator (Neon low planning for Hydrogen low), 0 of 6 small prompts delegated and the Planner did all the work itself. 0.2.1 fixed one cause (H1: a mid-session pick labeled the session Planner without attaching `delegate_task`; the footer showed `0/3` anyway) and added the evidence: `--debug` `"mcp"` events (connect, initialize, tools/list, tools/call outcomes), attachment facts per session (attached, connected, listed) in the footer `Orch:` and the Status tab `Orchestrator:` row, and `npm run probe:mcp`. Still open, in order:
  1. **Live diagnosis (M2b):** the eight steps in `docs/MANUAL-TESTS.html` §1, the baseline for the measurement. Read the evidence in this order (a row applies only when the earlier ones are ruled out): no `connect` or no `tools/list` → **H2** (the tool never reaches the model; the probe says which side); `tools/call` came back `invalid-arguments`, `unknown-tool` or `handler-threw` → **invocation error** (fix our side, one row each in the real-stdio MCP test); listed but the model neither names the tool (step 4) nor calls it when asked (step 6) → **inconclusive** (rerun step 4 rephrased, then bring the log to Joao; agy may filter third-party tools); step 6 delegates but step 5 doesn't → **H3**; the tool is named, step 6 refuses, and another tier delegates → **H4** (a model-tier limit; record it in `PROJECT_SCOPE.md` and `TEST_FEATURE_MAP.md` §19). If it points at agy, move it to §7 with the log excerpts.
  2. **H2 fixes:** whatever the probe or log shows (shim path, `--import tsx` loader under `npm run dev`, env). The probe found the bridge answers MCP `initialize` with `2024-11-05` when asked for `2025-06-18` (spec-legal); negotiate the client's version if agy turns out to need it.
  3. **H3, only after the baseline is recorded:** rewrite the `delegate_task` description (`buildDelegateTaskTool`, `src/acp/mcp-server.ts`) to lead with "any task that creates or edits files or runs commands goes to a Builder; the Planner answers, plans and reviews", drop "multi-file … loops" and "Handle tiny 1-file edits yourself" (Joao's decision, 12 December 2026: small tasks delegate), keep the two `invoke_subagent` sentences, the `Builder routing` guide and the length. Test: `toContain`/`not.toContain` rows in `builds the delegate_task schema from %s` (`tests/acp/protocol.test.ts`).
  4. **Measure (M4):** rerun steps 2, 5 and 6 with the fix. Target 4 of 6 prompts and step 6 delegating; below that, bring the numbers to Joao.
- **Orchestrator Planner spawns native `invoke_subagent`:** in Custom Orchestrator mode the Planner can still call native `invoke_subagent` (shown as `◇ ... · working` in `<SubagentStrip />`) instead of `delegate_task` and the configured Builder model and effort. 0.2.0 named `invoke_subagent` in the `delegate_task` description (routing guidance, X-020); the only lever left is the description (no prompt overhead), so measure with the routing count in `docs/MANUAL-TESTS.html` §1. Lifecycle work left from the 0.2.0 Codex review (findings 11 to 13) and 0.2.1:
  - **Re-attach on a mid-session switch:** since 0.2.1 a mid-session Custom Orchestrator pick saves the config and applies to new sessions only (with a notice); the open session keeps its role. Re-attaching the live session (`session/load` or `session/resume` with `mcpServers`; the reload path already sends them) needs a live probe and a decision first.
  - **Off/on toggle:** `OrchestratorManager.updateConfig` closes the MCP server on disable, and the next start makes a new port and token, so existing Planners' shims point at a dead address. Keeping the listener for the life of the agy process fixes only that; define what happens to new, queued and in-flight delegations (disable currently drains queued work, started Builders continue), including a disable during bridge startup. The existing attachment-test helper (`tests/acp/protocol.test.ts` around `:1882`) drops notifications and the outer `isError`, so use the real-stdio MCP test (`:2124`) for `list_changed` and error behavior, and check live agy refreshes its tool list after re-enable.
  - **Attachment lifecycle:** 0.2.1 tracks attached, connected and listed per session (`src/acp/orchestrator-links.ts`, fresh slots per load and resume, reset on restart). Still open: loads hydrate persisted `planner` roles even with `mcpServers: []`, and `/clear` can copy the role to a session without a shim. Add attached-and-disabled as a UI state, keep the saved role for later restore, and define changes across `/add-dir`, close and connection replacement. Test a restart while disabled then re-enable, and `/clear` while disabled.
- **Concurrent writers can still lose updates:** `sessions.json` and `history.json` re-read before writing, but two processes writing at the same instant can still collide (the test redesign measured about 61–64% lost entries before the re-read fix). A lock file, or an append-only `.jsonl` like `stats.jsonl`, would close it. Related: `history.json` is still rewritten synchronously on submit (now capped); making the write asynchronous was left as an owner decision. Cut from 0.2.0 after Codex's review (findings 14 to 18) and not taken into 0.2.1. Measured with the repo's modules: 2 writers in a tight loop lose 50% of history entries, 4 lose 71%, 8 lose 86%; with realistic gaps and a 1.5 MB history, 2 writers lose 7.5%; no torn files. A second loss path: after a failed write, `state-file.ts` returns the in-memory snapshot, so a retry rewrites it over other instances' changes. The round-1 design (a `.lock` file with `O_EXCL`, stale-lock takeover by age or dead pid, a 1 s `Atomics.wait` budget, then write unlocked) was rejected. What a new design must answer:
  - **Ownership (blocker):** two waiters can both see a lock as stale; the second removes the first's replacement, and a blind `unlink` in `finally` can remove a third writer's lock. Age-based takeover lets a suspended live owner resume and write. Use ownership that ends on process death, or keep ambiguous locks and defer the write. Deterministic tests: two reapers, a resumed live holder, an old owner releasing after a successor acquired.
  - **Never block or fail open (blocker):** a timeout or filesystem error that falls back to an unlocked write loses entries exactly as today, and a synchronous wait delays Ctrl+C, SIGTERM, rendering and ACP events (on prompt submit and some agent updates). On contention keep changes pending and retry without blocking the event loop; keep config's save-error reporting; show with a held-lock test that prompts and shutdown still go through. State the guarantee for cooperating upgraded writers on local filesystems only (no network or synced folders).
  - **Replay and reads:** capture immutable operations at submission, save pending effects even when the current change is a no-op, clear them only after a successful commit, and don't give replayed `record()` calls new timestamps. Readers turn read errors into an empty value today (`local-history.ts`, `local-session-meta.ts`), so a locked write could overwrite valid state after a failed read; distinguish a missing file from a read failure, and define conflicts on one session field or an open-session delete. Tests: failed write → other writer succeeds → no-op retry; a read failure leaves the file intact.
  - **Crash and platform:** a killed writer can leave its temp file; nothing syncs file or directory metadata. On Windows another handle can block deletion; test real sharing and rename contention, not a mocked `EPERM`. Limit `0600` checks to POSIX. Split clean-run from crash guarantees. `stats.jsonl` is fine only for ordinary appends: the legacy stats import can replace the file, and the state-dir migration has a check-then-rename race between simultaneous launches (both can stay out of the fix). Also a 1–4 ms delay between the Windows rename retries in `atomic-file.ts`, which loop with no delay.
  - **Tests:** deterministic owner tests with explicit barriers and a separate holder in the default suite, plus one small barrier-driven multi-process test; the eight-writer, realistic-size and platform contention runs in a CI stress job. Account for history cap evictions in expected counts; reuse the regular-file-as-parent fixture (`tests/store/persistence.test.ts` around `:932`) for a portable write failure. Reword the `PROJECT_SCOPE.md` non-goal "File locking between sessions" to "Locking workspace files that agents edit" once this ships.
- **UI tests time out under full-suite load** (seen 12 December 2026 during 0.4.0): the layout matrix row "100x12 /config" in `tests/ui/chrome-and-layout.test.tsx` (default 1.5 s `waitForFrame`) and, once, `tests/ui/chat-stream.test.tsx` "tool call viewer (/view)… picks the newest call that hides content". Both pass alone. Check whether they need a longer wait or a lighter frame. Also once: `tests/input/workspace-and-util.test.ts` "reads a worktree under .sgy/worktrees from its own metadata…" and "applies inherited Git variables only when their work tree contains the folder" (the latter in a checkout under `/tmp`; details not captured; rerun with the output saved when they recur).
- **Ctrl+Backspace sent as `^H`:** VTE-style terminals send `\x08` for Ctrl+Backspace, and `PromptInput` deletes one character instead of a word, while `TEST_FEATURE_MAP.md` §6 promises word delete. No `\x08` handling was found in `src/ui/prompt-keys.ts` on 11 December 2026; reproduce first. Treat `\x08` as word delete, or document the limit.
- **OSC 52 under tmux:** `src/input/clipboard.ts` (about line 394) wraps OSC 52 in a DCS `tmux;` passthrough under `$TMUX`. tmux 3.3+ defaults drop the wrapped form but accept the raw one (verified in tmux 3.4). Emit raw OSC 52, or both. Check by hand with `set-clipboard` and `allow-passthrough` on and off (see `docs/TEST_FEATURE_MAP.md` §19).
- **`TERM=dumb` still gets the alternate screen and mouse reporting** (verified in tmux). Only color and hyperlink detection look at `TERM=dumb` (`theme.ts`, `terminal.ts`). Skip the alt screen and mouse for `TERM=dumb`, keeping the terminal-restore invariant.
- **No SIGHUP handling and no Ctrl+Z suspend** (0.4.0 · Grade L1 · 3 points):

  Confidence: traced in code. The consequence relies on Node's documented default for SIGHUP (terminate without `exit` handlers), which I did not re-fetch.

  - **Where:** `src/cli.ts:552-556` installs only SIGINT and SIGTERM handlers.
  - **Why it matters:** Closing the terminal window skips `statsStore.flushSync` and the graceful agy cancel and stop. agy and builders probably exit on stdin EOF, but that isn't guaranteed.
  - **Fix:** Handle SIGHUP like SIGTERM. The `Ctrl+Z` suspend half is still an owner decision (section 3).
- **The crash-loop guard only counts crashes less than 5 s apart** (0.4.0 · Grade L2 · 2 points):

  Confidence: suspected.

  - **Where:** `src/acp/client.ts:76-77, 658-661`.
  - **Why it matters:** If agy dies deterministically during the `session/load` replay and each respawn plus load takes more than 5 s, the counter resets to 1 each time, so the client respawns and replays forever.
  - **Fix:** Count crashes per recovery attempt, or use a longer decaying window, for example 3 crashes in 60 s.
- **OSC 8 links hide their target** (0.5.0 · Grade L3 · 2 points):

  Confidence: traced.

  - **Where:** `src/ui/chat-markdown.tsx:159-167` (`formatLinkText`) shows only the label when hyperlinks are enabled.
  - **Why it matters:** The label `[https://github.com/…](https://evil.example)` reads as the safe URL.
  - **Fix:** When the label differs from the URL and looks like a URL or host, append the real host dimmed.
- **Bidi and zero-width characters are stripped or spelled out only in the permission modal** (0.5.0 · Grade L4 · 2 points):

  Confidence: reproduced with the regex snippet (`U+202E` survives `stripTerminalControls`).

  - **Where:** `permission-details.ts:79-91` handles them; the transcript doesn't.
  - **Why it matters:** The transcript can visually reorder file names or commands in agent prose.
  - **Fix:** Reuse `HIDDEN_FORMAT_RE` in the transcript path and mark matches visibly, as the modal does.
- **An 8-bit CSI split across chunks leaks its parameters as text** (0.5.0 · Grade L5 · 1 point):

  Confidence: reproduced. Sending `"a\u009b3"` then `"1mb"` produced the visible text `"a31mb"`. This is cosmetic only.

  - **Where:** `UNFINISHED_ESCAPE_RE` in `session-updates.ts:235-236` holds back only 7-bit `ESC` prefixes.
  - **Fix:** Add `[\u009b\u009d]…$` alternatives to the hold-back regex.
- **Windows relative `PATH` entries (suspected, unverified)** (0.6.0 · Grade S1 · 1 point):

  On Windows, `resolveAgySpawn` (`agy-command.ts:79-112`) doesn't skip relative `PATH` entries, so a `.` entry would resolve `agy.exe` from the current directory.
- **Hidden keepalive turns can queue a user prompt (suspected, unverified)** (0.6.0 · Grade S3 · 2 points):

  Hidden planner keepalive turns (`orchestrator-reaper.ts:179-188`, opt-in) can collide with a user's Enter, so the user's prompt is queued behind a `"."` turn they can't see. The queue should cover this, but I did not trace it end to end.

## 2. Code and docs disagree

Found by the test redesign (PR #4; plan recoverable with `git show 34901f3:docs/future-plans/TEST_REDESIGN_PLAN.md`). Decide which side is right, fix the other, then write the owner test (see `docs/TEST_FEATURE_MAP.md`).

- **Balanced-view collapse:** it also collapses a leading run and counts thoughts as "actions" (`transcript-groups.ts`). Confirm the intent, then fix the code or the docs.
- **`delegate_task` effort:** `DELEGATE_TASK_EFFORTS` in `src/acp/mcp-server.ts` accepts `xhigh` (the old `FEATURES.md` said `low|medium|high`; `TEST_FEATURE_MAP.md` §14 now follows the code). Confirm `xhigh` is intended, or fix the code and the map.
- **`/config get|set` keys:** it accepts only 8 `orchestrator.*` keys (`src/ui/app/slash-dispatch.ts`), while the docs imply any key. Fix the doc or extend the command.
- **Dead code:** `SessionStore.flushActive` and `isUnderRoot` are only called from tests; `computeToolDiffStats` (`permission-details.ts`) has no callers. Delete them with their tests, or find a use.
- **README platform section uses internal jargon** (0.6.0 · Grade L8 · 1 point): `README.md` calls macOS and Windows "First-class support implemented in Batch 18". Rewrite the platform section without the batch name. (The other two L8 bullets are done: `docs/TEST_REDESIGN_PLAN.md` was deleted, and `TEST_FEATURE_MAP.md` no longer pins line numbers.)

## 3. Decisions waiting on the owner

Left out of the TUI UX overhaul on purpose. Each needs an owner decision before anyone builds it. Items that also need real work are in section 4 and marked "decision first".
- **Key remaps** (still open): make `Ctrl+C` interrupt a running turn, add `Ctrl+X Ctrl+E` / `Ctrl+X Ctrl+S` fallbacks. Today `Ctrl+C` keeps its meaning.
- **Esc Esc on the prompt:** clear the draft, or offer a rewind-style menu.
- **`Ctrl+D` on an empty prompt exits, `Ctrl+Z` suspends:** today `Ctrl+D` only deletes forward and does nothing on an empty prompt; `Ctrl+Z` needs a SIGTSTP/SIGCONT handler that keeps the restore invariant. Claude Code and Gemini CLI both document `Ctrl+Z`. Planned with 0.4.0 (section 1, Grade L1).
- **`←` on an empty prompt opens the Agents view,** and `←` means different things across overlays: keep it, or move it behind another key.
- **`Ctrl+W`** deletes a word like `Alt+Backspace` instead of readline's whitespace rubout.
- **`Ctrl+C` inside an overlay** arms exit instead of closing the overlay.
- **Booting phase:** a startup screen beyond the `Starting agy acp…` line.
- **ASCII / no-Unicode fallback** independent of `NO_COLOR`.
- **Width caps** for chrome and prose on very wide terminals.
- **File icons default:** `unicode` today; icons can read as cryptic at narrow widths.
- **Timestamp format:** `HH:MM`, one row per assistant turn.
- **A persistent mouse config key:** only `--no-mouse` exists today.
- **Exit code 1 always shows as failed:** any non-zero exit marks the call failed, so `grep` with no match reads as a failure. Kept on purpose; a per-command exception is open.
- **Collapsing runs of spaces in prose** so wrapped rows start flush: kept, but it also collapses spaces someone wrote on purpose outside code.

## 4. Improvements

### 4.1 Install and launch

- **Launch options** (P1 · M): `--cwd <dir>` shipped in 0.2.0 (`src/cli-args.ts`, a hand-written whole-token parser). Still missing: `-c`/`--continue` (reopen the latest session here; `agy` and OpenTUI have it), `-r`/`--resume <id>` (Rust TUI, OpenTUI; `agy` uses `--conversation`), `--model`/`--effort`/`--mode` for one launch (`agy`), and `sgy "prompt"` to start with a prompt (`agy -i`). Keep exit code 2 for unknown flags. Notes for **`-r`/`--resume <id>`**, cut from 0.2.0 after Codex's review (findings 7 to 9):
  - Skip `session/new`, find the id via `session/list` (the existing helper reads every page and copies `info.cwd` verbatim), fall back to an `open-sessions.json` row, then `session/load` with the stored cwd. Define precedence between a valid listed row and a usable cached row, tell a listing failure apart from a missing id, reject a missing or relative stored cwd before any RPC, and apply the picker's Builder eligibility (the picker hides Builders).
  - Extract only "load and restore saved settings" from `SessionsOverlay.tsx` (around `:224` and `:463`); lazy selection must keep its `stillWanted()` guard, and the cached Agents row has settings fallbacks the picker doesn't use. Test transcript replay, saved settings, advertised extra folders and no `session/new`; real-agy lookup and replay is a release check.
  - Errors: wrapping a `-32000` error drops its code, but login-like text still trips the startup auth classification (`startup-errors.ts`); report listing, loading and cwd-mismatch errors through a dedicated sanitized resume message. Hold `session/list` and `session/load` in PTY rows and assert exit 143, a cleared startup line and backend shutdown (see the SIGTERM bug in section 1).
  - Parser: decide `-rabc`, flag-looking ids and duplicates; print the exit hint `sgy --resume <id>` only for ids the parser accepts and a shell passes as one argument.
  - Cross-project ids (Codex's recommendation): follow the session's stored cwd when the id is given alone; with `--cwd` too, require both to resolve to the same project and reject a mismatch before loading.
  - `-c`/`--continue` and `--resume` with no id (the picker at launch) go with it.
- **Launch folder follow-ups:** 0.2.0 opens sessions in the launch folder (or `--cwd`) and groups them by project root. Still open: `/new <dir>` to open a session elsewhere, and a "start at repo root" setting for people used to the old behavior.
- **README install section is out of date:** `supergravity-cli` 0.1.0 is on npm, but `README.md` still says "recommended until published to npm" and "Once published to npm". Lead with `npm i -g supergravity-cli` and keep "from source" second.
- **Release process** (S): 0.1.0 was published by hand. The repo still has no git tags or GitHub releases, no `CHANGELOG.md` (the [Version history](../PROJECT_SCOPE.md#version-history) in `PROJECT_SCOPE.md` is most of the content) and only `ci.yml` as a workflow. Publish later versions from a tagged GitHub Actions workflow with npm provenance (`prepublishOnly` already runs typecheck, build and tests). The package also ships declaration and source-map files (`tsconfig.json` sets `declaration` and `sourceMap`, and `files` includes all of `dist`); drop them from the package.
- **GIF, demo mode and a comparison table** (P1 · M): the README now has screenshots (commit `30a9364`). Still missing: a short GIF at the top (two sessions running, one asks for approval, switch, approve); `sgy --demo`, which replays a scripted session with no login (the Rust TUI has one; `tests/helpers/fake-agy.ts` is a good start, and it can generate the screenshots too); and a short "Why not plain `agy`?" table that is honest that `agy` has rewind, voice and a diff viewer.
- **Orchestrator section in the README** (0.7.0 · Extra E7 · 1 point):

  Add it. From area 7 and recommendation 9, which also asked for npm publishing and README screenshots; both are done.

### 4.2 Parallel sessions

- **[85/100 | Medium] Talk to parent models while subagents or orchestrator builders run:** let the user chat with a parent or orchestrator model while it waits on delegated subagent or builder tasks, instead of queuing messages until the outer turn ends.
- **Worktree per session** (P1 · L): parallel sessions and the orchestrator's Builders all work in one folder, and file locking is a non-goal. 0.3.0 shipped the warning half: Agents rows show the branch and `⚠ shared` when another team uses the same checkout (`src/acp/git-checkout.ts` `readCheckout`, `src/store/checkout-cache.ts`, `src/ui/checkout-sharing.ts`). Worktree **creation** (0.3.0's §4b) was deferred because it depends on real-agy isolation checks (`docs/MANUAL-TESTS.html` §3: relative reads, writes and searches from a session in a linked worktree stay in its cwd, and main-checkout searches skip `.sgy/worktrees/`). Already in place for it: `@` listing and path probes skip `.sgy/worktrees`, a managed worktree is discovered from its own `.git` file even under an inherited parent `GIT_DIR` (`inheritedGitAssociation`), and `readCheckout` reports `missing`, `bare`, `git-dir` and `failed` as unavailable. The 0.3.0 design, decided by Joao:
  - **Entry points:** `/new --worktree [name]` (bare `/new` unchanged; other arguments → local usage error) and an Agents row `+ New session in a worktree` under `+ New session`, shown only when the launch checkout is eligible, with its own key (excluded from Ctrl+X) and both creation rows sharing one scrolling slot at the 9-row floor.
  - **Location and branch:** `<launch project>/.sgy/worktrees/<name>` on a new branch `sgy/<name>` (so resume and grouping keep working). Name: one component of letters, digits, `-`, `_`, starting alphanumeric, no Windows device names, checked with `git check-ref-format --branch`; unnamed → `sgy-<yyyymmdd-hhmmss>-<random>`. Never reuse a destination or overwrite a branch.
  - **Base:** the active session's checkout from the main prompt, the launch checkout from Agents or without a session; resolve HEAD to a SHA first (unborn → needs a first commit). Say that uncommitted changes and ignored files (`.env`, `node_modules`) stay behind.
  - **Git steps** (new `src/acp/git-worktree.ts`; argument arrays, folder-specific env, 15 s per command, bounded output): revalidate the launch checkout and require the same real common dir as the source; validate `.sgy/worktrees` one component at a time (no symlinks, junctions or tracked content), create missing parents without following links; append exactly `/.sgy/worktrees/` once to the common dir's `info/exclude` (serialized per common dir, links refused, other rules and line endings kept) and verify the destination is ignored; `git worktree add -b sgy/<name> <abs dest> <sha>`, then check toplevel, branch, common dir and commit before `session/new`. Never delete a file, worktree or branch, never retry a mutating command; on failure report the path and branch.
  - **Ownership:** one creation helper for `startFreshSession`, the Agents picker and `useAgentsDraft`; a request token per initiating view, invalidated on cancel, unmount, another selection or session switch, checked after every await; activation deferred until ownership is confirmed. Keep the draft until creation succeeds (an async completion path for slash commands; restore only into an unchanged empty composer). Git ok but `session/new` failed → keep the checkout and branch, report both, keep the draft. A session created after its request was superseded stays in Agents without switching or sending.
  - **Tests** (from the plan): `readCheckout`/worktree rows in `tests/input/workspace-and-util.test.ts` (unsafe names, existing name, redirected parents and exclude files, concurrent unnamed requests, timeout and partial failure, no `session/new` on Git failure); switcher rows for both creation rows at 9–30 rows; `/new --worktree` parsing in `tests/ui/slash-routing.test.ts`; RPC flows over fake agy in `tests/e2e/tui-acp.test.tsx` (cwd, defaults, one prompt for a draft and none for a command, history, held Git and ACP responses across repeated Enter, cancel and switch, different commits in launch and linked checkouts).
  - **Later, beyond creation:** a close flow offering **keep**, **merge** or **discard** (never discarding uncommitted work without asking), an optional setup command for new worktrees, a changed-file count on the row, and a warning when two live sessions edit the same file (edit paths are already parsed).
- **Git branch in the header** (P2 · S): the header shows only the folder name; the Agents rows show the branch since 0.3.0 (`readCheckout`, refreshed after each turn), so reuse that cache. Planned with the header row budget rework (0.5.0, TUI M5, section 4.4).

### 4.3 Reviewing changes and turns

- **`/diff` view** (P1 · L; 0.4.0 · TUI H5 · 8 points): edits show inline previews of up to 8 lines, but there is no place to review everything. Native `agy` has `/diff` for changes, turns and commits; neither agy TUI has a full-screen review. First version: a full-screen list of changed files from `git diff`, with the selected file's diff beside it, reusing `src/util/diff.ts` and the rendering in `permission-details.ts`. Later: filter to the current session, and comment on a line to add it to the prompt. It runs locally, so it keeps the invariants.

  No built-in way to review all working-tree changes. Inline tool previews make users reconstruct the result of a multi-file task from individual calls. They cannot reliably identify edits from other sessions or the user.

  **Improve and verify.** Add a read-only `/diff` browser with file and hunk navigation. Distinguish staged, unstaged and untracked changes. Label the view as working-tree changes unless attribution is available. Check a file with both staged and unstaged hunks, a rename, a deletion and a non-Git folder.

  See `src/ui/slash-commands.ts`, `src/ui/app/slash-dispatch.ts` and `src/ui/ToolCallRow.tsx`.
- **[60/100 | Medium] Clearer inline diffs in the unfocused transcript:** consistent file path and change counts on edit summaries; diff previews with aligned line numbers, explicit `+` and `−` markers, and distinct row backgrounds for additions and deletions. Keep wrapped lines aligned with the code column, and make omitted lines and the expand affordance easy to spot.
- **Per-turn stats** (P2 · S): OpenTUI ends each reply with a line like `Turn 3.2s   first text 420ms   96 out   30 tok/s avg   62.5% cache hit`. Token counts already arrive and are stored in `stats.jsonl`. Show duration and cache hits in `detailed` mode only, and show "n/a" for anything `agy` did not report, never a guess.
- **Inline images and diagrams** (P3 · L): the Rust TUI draws images, Mermaid, LaTeX and SVG, at the cost of heavy dependencies. Supergravity has five runtime dependencies (the ACP SDK, Ink, React, `string-width`, `wrap-ansi`), which is worth protecting. If you do one piece, make it image previews through the Kitty protocol, so people can check what they pasted.
- **No turn-based recovery for file edits** (0.4.1 · TUI H6 · 10 points; plan in `../2-Plan/v0.4.1.md`):

  Forking or reloading a conversation does not restore files. After a bad refactor, users may need to separate that turn’s edits from earlier uncommitted changes manually.

  **Improve and verify.** Explore before-and-after snapshots with a selective restore preview. Preserve pre-existing edits and flag conflicting changes made after the turn. Test with an already dirty file, an agent edit and a later user edit to the same file. Leave agy history untouched.
- **Large diffs fall back to "everything removed, everything added"** (0.6.0 · Grade L7 · 3 points):

  Confidence: reproduced. A 30k-line file with 3,000 scattered one-line edits produced 59,991 ops in about 40 ms. The bound protects responsiveness, but the preview is useless.

  - **Where:** `src/util/diff.ts:16, 39, 72-77`.
  - **Fix:** After the bound is hit, fall back to a patience or histogram diff over unique lines, or show stats only.

### 4.4 Everyday comfort

- **Light and colorblind themes** (P1 · M; 0.7.0 · Extra E6 · 6 points; **decided**: yes, a light theme plus a daltonized theme alongside it; Decided by Joao, 12 December 2026; also style key hints consistently; from blind grade area 3 and recommendation 10): one truecolor palette, tuned for dark backgrounds. On white most colors fall far below WCAG's 4.5:1 for text, measured at review time: `#86EFAC` strings 1.4, `#5EEAD4` paths 1.5, `#4ADE80` added lines 1.7, `#FBBF24` approval box and warnings 1.7, `#F87171` removed lines 2.8, `#E2F1FF` Hydrogen accent 1.2. The approval box matters most for safety. Add a light `SemanticPalette` and light model accents, detect the background with OSC 11 behind a `theme: auto | dark | light` setting, and test the contrast of every text color in both palettes. Skip a big theme catalogue; two correct palettes are worth more. The daltonized theme ships with it. Related polish: `borderSubtle` contrast of at least 3:1 and an `ansi256` color tier (section 5).
- **Alert when work finishes** (P1 · S, decision first): `use-attention.ts` rings the bell and sends OSC 9 only when a *background* session reaches `waiting_approval` or `waiting_input`. Alert when any turn longer than about 30 seconds ends; use focus reporting (`?1004h`) so the visible session alerts only when the window is unfocused; also set the window title with OSC 2. Make the setting three-way: off, needs me, needs me and finished.
- **Better resume picker** (P1 · S): `/resume` filters as you type but shows only title and folder. `updatedAt` is fetched (`src/acp/session-lifecycle.ts`) and typed in `ResumePicker.tsx`, yet never shown or used. Sort newest first and show relative time; `Tab` switches between this project and all projects; add an error state with `r` to retry when `session/list` fails.
- **One-key approvals** (P2 · S, decision first): `PermissionModal.tsx` handles only arrows and Enter. Use `y` for allow once, `n` for reject, and number keys for the rest (OpenTUI separates once `a`/`d` from always `A`/`D`). Match on the option's `kind`, not its position, and apply the same 250 ms guard that protects Enter.
- **External editor** (P2 · S; 0.6.0 · TUI L1 · 4 points; **decided**: yes, on `Ctrl+G`; Decided by Joao, 12 December 2026): open the draft in `$VISUAL`/`$EDITOR`. Native `agy` and the Rust TUI use `Ctrl+G`, which Supergravity uses for "send now"; force-send moves to the `Ctrl+X Ctrl+S` chord, as in Claude Code. Configurable keybindings were not part of the decision.

  Consider remappable shortcuts and an editor action using `VISUAL` or `EDITOR`. Check for conflicting bindings, update help from the active bindings and return edited text to the composer without sending it. Preserve the draft if launching the editor fails.
- **[45/100 | Medium] `/handoff [focus]` command:** distill the session's relevant context (goal, key decisions, touched files, next steps, optionally steered by `[focus]`) and start a fresh session (`session/new`) seeded with it. No hidden prompt overhead; local-only slash handling unless `agy acp` advertises it.
- **[40/100 | Easy] Setting to hide hints:** a `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).

### 4.5 Engineering

- **Release probe for new `agy` versions** (P1 · M): the verified baseline is agy 1.5.25, and one tracker counted 104 releases between 1 June and 3 December 2026, so manual checking won't hold. Turn the watch-list probe (section 7) into `npm run probe` (only `npm run bench` exists): run the steps, save the result as a fixture, and print what changed since the last version. Changes reported by a third-party tracker and not re-checked: 1.5.25 advertises `autoReview` metadata for auto-approved calls (re-check the "undocumented" ruling, then consider marking such calls); 1.5.26's default ACP mode accepts HTTP MCP servers (no action unless MCP servers are passed; the orchestrator passes `mcpServers: []`); 1.5.27 adds audio, video and PDF prompts over ACP (allow PDFs first, once `agy` advertises support).
- **Agents draft bar parity** with the main prompt editor (history, readline keys, selection) (0.5.0 · TUI M2 · 4 points; decision first):

  Agents drafts lack the main editor’s controls. The draft bar appends text and deletes from the end. It lacks in-place cursor editing, word navigation, history search, file completion and image attachments. Multiline pasted text appears on one row.

  **Improve and verify.** Share editing behavior with the main composer. Check that users can correct a typo in the middle of a draft, complete a file path relative to the launch folder and still navigate sessions when the draft is empty.

  See `src/ui/AgentsDraftBar.tsx` and `src/ui/PromptInput.tsx`.
- **Long transcripts are difficult to search and navigate** (0.5.0 · TUI M3 · 6 points):

  Ctrl+R searches prompts. Ctrl+O expands several categories across the transcript. Finding one old error or edit can require scrolling through unrelated output.

  **Improve and verify.** Add transcript search, next and previous matches, jumps to failures or edits, and per-call expansion. Test a match outside the rendered window and verify that leaving search restores the previous position. Consider bookmarks and transcript export separately.

  See `src/ui/ChatStream.tsx`, `src/ui/chat-virtual.ts` and `src/ui/shortcuts.ts`.
- **Header and input take nine rows at 80×24** (0.5.0 · TUI M5 · 3 points):

  The five-row header, three-row composer and one-row footer leave 15 rows for conversation before activity and queue indicators. Agents also uses nested borders.

  **Improve and verify.** Offer compact chrome independently of transcript detail. Compare usable rows at 80×24 and narrower split panes. Keep permission mode, session identity and pending approvals visible.
- **Shortcuts are difficult to discover** (0.5.0 · TUI M6 · 3 points):

  At 80×24, the first help screen showed nine commands with 54 more rows below. Queue editing, interrupt-and-send and transcript expansion are easy to miss.

  **Improve and verify.** Make help searchable across command names, shortcuts and action descriptions. Verify that searching for “queue” reveals the relevant editing and resume actions.

  See `src/ui/HelpOverlay.tsx` and `src/ui/shortcuts.ts`.
- **Local `!` shell mode and a native-scrollback dump** (0.6.0 · Extra E5 · 5 points):

  Run `!` commands locally without injecting output into context, and dump to native scrollback like Claude Code's `[`. From areas 2 and 8 and recommendation 6. 

  **Decided** (Decided by Joao, 12 December 2026): yes to `!` shell mode, run locally and never sent to agy. Injecting shell output into the context, and a rewind command, are rejected (prompt overhead, and no ACP RPC).
- **`@path#Lx-y` line ranges** (0.7.0 · Extra E8 · 2 points):

  Support line ranges in file mentions, locally, with no prompt overhead. From area 8.
- **The debug log is unbounded and never pruned** (0.5.0 · Grade L6 · 2 points):

  Confidence: traced.

  - **Where:** `src/acp/debug-log.ts:92-150`.
  - **Why it matters:** The log is opt-in and created 0600 with `O_EXCL`, which is good. But it holds full prompts and tool output, and old logs pile up in the state dir.
  - **Fix:** Cap the size, keep the last N logs, and print the path again on exit.
- **`heldEscapes` is a hidden global (suspected, unverified)** (0.6.0 · Grade S2 · 1 point):

  `heldEscapes` is a module-level `Map` (`session-updates.ts:233`) shared by every `SessionStore` instance. It is cleaned on reset and remove, but this is a hidden global for tests and future multi-store use.
- **Lint, stricter types and a coverage gate** (0.6.0 · Extra E1 · 4 points):

  Add ESLint or Biome and a formatter, enable `noUncheckedIndexedAccess` (214 non-null assertions today) and add a coverage gate in CI. From blind grade areas 5 and 6 and recommendation 8.
- **Property tests and shorter scenario tests** (0.7.0 · Extra E2 · 3 points):

  Add property or fuzz tests for the sanitizer and markdown parser covering every store ingress, and split the long multi-behavior tests (for example `tui-acp.test.tsx:101`). From areas 6 and 9 and recommendation 8.
- **Split `App.tsx` and near-cap files** (0.7.0 · Extra E3 · 4 points):

  Split `App.tsx` (905 lines, 54 hook calls) into controller and view; `chat-selection.ts` (914) and `PromptInput.tsx` (812) are also near the cap. From area 5.
- **Async history writes and recorded benchmarks** (0.7.0 · Extra E4 · 3 points):

  Write `history.json` asynchronously, record bench numbers in CI on a fixed runner, and publish green CI and bench output. From areas 1 and 4. The write race is tracked in section 1 ("Concurrent writers can still lose updates").
- **Hard-coded model catalog will drift** (0.7.0 · Extra E9 · 2 points):

  `src/domain/models.ts` hard-codes models that change with agy releases. From area 5.
- **One MCP bridge token for all sessions** (0.7.0 · Extra E10 · 2 points):

  An authenticated shim can claim any session ID. Low risk, since both ends are agy-spawned. From area 9.

## 5. Polish and follow-ups

Left from the TUI UX overhaul.

- Prompt undo (`Ctrl+_`) was not started.
- Prose rows can still start with one space when a word exactly fills the width; a full fix needs pre-wrapped lines in the renderer.
- Rows copied from virtualized (unmounted) entries copy one row per line, without soft-wrap joining.
- Drag-copy gives tabs back as spaces at the tab stops, not as tab characters.
- Copied code keeps the gutter indent.
- A shared `KeyHints` component; key hints are capitalised differently from one overlay to the next. Also sentence-case overlay titles (`Select Model`, `Resume Past Session`, …).
- The footer doesn't name the compaction threshold yet; the header title can jump when the model tile appears or hides; session titles are cut at a fixed character count instead of the render width.
- Agents view: a group heading can disagree with an `[Interrupted]` tag, and blank rows can sit above `+ New session`.
- One mode vocabulary (`auto` vs `default`) across Settings and the footer.
- `borderSubtle` contrast of at least 3:1, and an `ansi256` color tier.
- After the terminal shrinks below the too-small line and grows back, the permission modal's selection returns to its starting point (Allow, or nothing when the prompt holds a draft; the Enter guard still blocks an immediate approval).
- `ask_question` has no guard against an Enter typed ahead before the picker appeared.
- The `Ctrl+C` stash is lost after visiting the Agents view, because the prompt unmounts there.
- Nerd Font and other private-use glyphs are removed from typed text, because image and paste chips use that range.
- On `Ctrl+O` or a resize, the view keeps the entry and row offset but not the exact line inside a long entry.
- A Markdown table with only a header row shows nothing at narrow widths.
- Layout thresholds disagree at a few heights: at 2 chat rows the compact header is chosen but the transcript is hidden, and the queued-prompts line disappears at some heights while it shows at smaller ones.
- Cut from the 0.2.0 plan: a "Project root" line in the Status tab when it differs from the session folder, and `formatWorkspaceFolderName` (`Header.tsx` around `:115`) trimming only `/`, so a `C:\` root shows the raw string.
- Clicking the omission hint (`… +N lines (ctrl+o to expand · /view for all)`) to open `/view`: transcript clicks are tied to drag selection, which needs its own check (left from 0.3.0).
- Cut from the 0.2.0 plan, if asked for: project-wide prompt history (every entry whose cwd is under the project root; needs an ordering and cap rule), case-insensitive path keys for history and open sessions on macOS and Windows (see the path-case check in `docs/MANUAL-TESTS.html`), a friendly Node version gate in `src/cli.ts`, and bundling with esbuild if startup time becomes a goal.
- `formatChecklistSummary`, `summarizeToolActivity` and `systemGutter` still live in component files that `chat-virtual.ts` imports.

## 6. Needs a person at a real terminal

These can't be checked in a pty.

- Ctrl+V image paste on X11 (verified on Wayland).
- `Ctrl+S` in history search with terminal flow control, and `Alt+←`/`Alt+→` across terminals.
- Copy inside tmux (`load-buffer`, with `set-clipboard` and `allow-passthrough` on and off) and OSC 52 over SSH.
- The `Terminal too small` screen and header modes while resizing, and reduced motion in a live session.
- **[70/100 | Easy] macOS and Windows smoke checks** on macOS Terminal.app, macOS iTerm2 and Windows Terminal (PowerShell): `agy.cmd`/`agy.exe` launch, `%LOCALAPPDATA%\supergravity` state files, `WT_SESSION`/`iTerm.app` truecolor and the `Terminal.app` fallback, `Ctrl+V` text and image paste (`pbpaste`/`pngpaste`/`osascript`, PowerShell), `/copy` and drag-selection, drag-drop paths, OSC 8 `file://` links, and `Ctrl+C` twice for a clean exit and restore with no orphaned `agy` processes.

Already verified, so don't redo: on Konsole and Zed (Arch, Wayland), `Ctrl+V` image paste, dragging image files into the prompt (`[Image #N]` chip), the usage gradient in truecolor and 16-color (`COLORTERM= TERM=xterm sgy`), mouse wheel scrolling, clicking model art tiles, the footer at narrow and wide widths, `/resume` keeping model, effort and mode, `/config` default model with `/new`, the Agents view draft bar, the Konsole Kitty keyboard protocol (`Shift+Tab`, `Ctrl+Enter`, `Esc`, double `Ctrl+C`), and Konsole `Shift+Arrow` with `Ctrl+Shift+C` (in Zed, `Ctrl+Shift+C` is taken by Zed's `terminal::Copy`; `Ctrl+C` with a prompt selection copies without clearing the prompt). Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (the 1.5.25 live check, 7 December 2026). 0.2.0 with real agy (12 December 2026): a long paste, `--cwd` to another folder, relative file creation landing in the session's folder, and `/resume` listing only the current folder's sessions.

## 7. Blocked on agy

Re-check on every agy update with an ACP probe:

1. Run `initialize`, `session/new` and a short multi-step prompt.
2. Read `available_commands_update`, `sessionCapabilities` and every `session/update`.

- **External-turn sync:** pick up turns made in another agy window without a restart. A running `agy acp` caches conversations, so load and resume don't see turns made by other processes. A possible path is restarting one session's process in `--isolated` mode; restarting the shared process would disturb every session.
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **Post-compaction `usage_update`:** agy 1.5.25 emits `usage_update` for the summarization call during `/compact`, and the reduced count only on the next turn.
- **ACP `plan` update:** agy sends `update_steps` instead. The checklist already accepts both.
- **Excluded commands:** re-check the ACP-blocked entries in [PROJECT_SCOPE.md](../PROJECT_SCOPE.md#unsupported-commands-and-excluded-features).

## 8. Ideas

Not scheduled, and not decided.

- **[30/100 | Hard] Voice input (speech-to-text):** explore transcription in the TUI, weighing feasibility, startup weight, and local versus external dependencies.
- **[30/100 | Very Hard] Custom secure web remote-control UI:** our own web interface for remote control, replacing or supplementing `agy`'s, hosted from the user's PC and reachable from phones (with a good mobile UI) and other computers, with a strong focus on authentication, transport security and safe command exposure.
- **Later, from the TUI UX overhaul:** screen-reader or linear mode, mouse polish, rebindable keys, a `Ctrl+S` draft stash, vim mode, a configurable status line, a command palette, inline dimmed queued prompts.

### 8.1 Liked in T3 Code

Features Joao liked in T3 Code and wants in Supergravity (recorded 12 December 2026). Unstructured and not assigned to a version.

- **MCP server for `sgy`:** outside agents (Claude Duet, Claude Code, Codex, any MCP client) connect over MCP to list, start, read, message and settle `sgy` agent sessions, so an outside agent can coordinate the work. `src/acp/mcp-server.ts` serves only the Orchestrator's Planner (`delegate_task`) today. Needs decisions on how a client authenticates and what it may do without a person, such as answering approvals.
- **Multiple agent providers** (very low priority: P3 · L): run agents on Claude, Antigravity (`agy`) and Codex from the same TUI, choosing provider, model and approval mode per agent. This changes the product's scope: Supergravity is an ACP client for `agy` only, and section 9 lists "Support for every ACP agent" under "What not to copy". The owner has to revisit both, and the `agy`-specific invariants in `AGENTS.md` need a per-provider reading.

## 9. Reference: the other agy TUIs and the reviews

From a 10 December 2026 review, compared from source and docs without running them or testing against the real `agy`. Not re-checked since.

| Short name | Project | Commit reviewed | Stack | Licence |
|---|---|---|---|---|
| **Rust TUI** | [jswysnemc/agy-tui](https://github.com/jswysnemc/agy-tui) | `9aa3d04` | Rust, ratatui | AGPL-3.0 |
| **OpenTUI** | [Deepanshu-Khokhar/agy-tui](https://github.com/Deepanshu-Khokhar/agy-tui) | `4ec6733` | Bun, Solid, OpenTUI | No licence file |

Where Supergravity leads: parallel live sessions (OpenTUI has one at a time), account quota, fork, extra folders, recovery after `agy` crashes, usage stats over time, `NO_COLOR`, queued approvals, the full command shown before approval, and test depth. Where it trails: worktree isolation, one-key approvals, external editor, resume and folder launch flags, themes, git branch, per-turn stats, inline images and diagrams, other ACP agents, offline demo mode and prebuilt downloads. The Rust TUI also has a prompt "steer" mode next to its queue.

**What not to copy:**

- **WeChat bridge** (Rust TUI): a large area to maintain and secure, and Supergravity already wraps `agy remote-control`.
- **Third-party proxy on by default** (OpenTUI): its README says the proxy can see model requests and keep local history. The direct connection is a selling point.
- **Reading `~/.gemini` for subagent progress** (Rust TUI): richer subagent views, but it breaks the privacy invariant.
- **A custom default agent** (OpenTUI): changes `agy`'s behavior, which the invariants forbid.
- **Support for every ACP agent** (Rust TUI): Toad and T3 Code already do this with far more reach. Depth on `agy` is the niche.

**Licences:** take ideas, not code. The Rust TUI is AGPL, so copying its code into this MIT project would bring AGPL obligations. OpenTUI has no licence file, so there is no stated permission to reuse it.

**Positioning once worktrees, the diff view and the probe exist:** *the safest way to run several `agy` sessions at once.* Queued approvals, isolated sessions and a direct connection would back that up, and neither agy TUI offers all three.

### 9.1 v0.2.0 TUI review

Reviewed `feat/v0.2.0` at `ef22b10` against `origin/master`. Findings describe the app at that revision. Their presence here does not establish that the branch introduced them.

The review used source inspection, the automated suite and a Linux terminal with fake agy responses. Live agy and native Windows behavior remain unverified.

#### Triage

Severity reflects user impact. High findings can hide important information or put concurrent work at risk. Medium findings disrupt routine work. Low findings affect convenience. No confirmed critical data-loss bug emerged.

| Severity | ID | Finding | Evidence |
| --- | --- | --- | --- |
| High | H1 | Expanded diffs hide changes and give a misleading shortcut | Reproduced bug |
| High | H2 | Long tool output can hide the failure summary | Source inspection |
| High | H3 | File mentions report false negatives in large repositories | Reproduced bug |
| High | H4 | Concurrent sessions can edit the same working tree | Design risk |
| High | H5 | No built-in way to review all working-tree changes | Feature gap |
| High | H6 | No turn-based recovery for file edits | Feature gap |
| Medium | M1 | Agents drafts bypass persistent prompt history | Reproduced bug |
| Medium | M2 | Agents drafts lack the main editor’s controls | Feature gap |
| Medium | M3 | Long transcripts are difficult to search and navigate | Feature gap |
| Medium | M4 | Inherited `NO_COLOR` breaks display tests | Reproduced test issue |
| Medium | M5 | Header and input take nine rows at 80×24 | Terminal observation |
| Medium | M6 | Shortcuts are difficult to discover | Terminal observation |
| Low | L1 | No configurable keybindings or external prompt editor | Feature gap |

#### Suggested first pass

Start with H1’s misleading hint, H3’s incomplete-index reporting, M1 and M4. These are independently reproducible. Scope the full diff viewer, workspace isolation and restoration separately so each gets its own verification plan.

### 9.2 Blind grade (Supergravity CLI code review and competitive grade)

- **Reviewer:** Opus 5.5; Fable was unavailable for usage credits
- **Date:** 11 Dec 2026
- **Commit reviewed:** `3b22c073525b8307e7da97cc0b4f8a1f14f6720f` (master, "Update the roadmap after merging the open PRs")
- **Scope:** all of `src/` (39.6k lines), `tests/` (30.5k lines), `scripts/`, `docs/`, README, AGENTS.md, CI config.

#### Method, and what was and wasn't executed

- **Static reading** of the ACP layer (`transport`, `client`, `session-lifecycle`, `permissions`, `mcp-server`, `mcp-shim`, `orchestrator`), the store (`session-store`, `session-updates`, `session-transitions`, `session-title`, `tool-call-model`), the CLI entry and terminal restore, the sanitizer, the permission modal, markdown/link rendering, virtualization, config and debug log, plus samples of the test suite.
- **Executed (plain Node 22, no dependencies, in a scratch dir outside the repo):**
  - The `stripTerminalControls` regexes, copied verbatim, against escape edge cases and adversarial 400k–800k-char inputs. All ran in 4–6 ms, so they look linear.
  - The real `src/store/session-store.ts` and `src/util/diff.ts`, loaded with `--experimental-strip-types` and a `.js`→`.ts` resolve hook (they import no npm packages at runtime). This reproduced findings M1 and L5 and timed the diff fallback.
- **Not executed:** `npm test`, `tsc`, `npm run bench` and the TUI itself, because `node_modules` isn't installed and installing was out of scope. Nothing that needs React or Ink was rendered, so the visual and UX grades come from code and the repo's art assets, not from a live session. CI status on GitHub could not be read (the API refused access in this session).
- **Competitors:** checked only against official docs or pages fetched in this session (see Sources). Anything not on those pages is marked "not verified".

#### Summary

| Area | Score /10 | Verdict |
|---|---|---|
| Correctness and robustness | 7.0 | Very careful concurrency, recovery and teardown. The process-level failure policy is too strict. |
| TUI UX | 6.0 | Rich keyboard model and a good Agents view. Missing table-stakes features: `$EDITOR`, `!` shell, Ctrl+Z, a scrollback escape. |
| UI polish and visual design | 6.5 | Distinctive art and careful theming. No light or high-contrast palette; inconsistencies the authors admit to (not rendered here). |
| Performance | 6.0 | Virtualization, coalescing and lazy loading are real. Ships React's development build; Ink re-renders the whole tree. |
| Code quality and architecture | 7.5 | Clean layering, zero `any`, small modules. `App.tsx` is a 905-line hook hub; no linter. |
| Tests | 7.5 | Deep tests that drive the real client against a fake agy, 3-OS CI, recorded fixtures. Long multi-behavior scenario tests; no coverage gate. |
| Docs and developer experience | 6.0 | Excellent AGENTS.md and scope doc. The docs tree is heavy and partly stale; no screenshots; not on npm. |
| Feature set vs competitors | 5.5 | Strong on parallel sessions and quota visibility. ACP and the "no prompt overhead" rule rule out rewind, shell mode and more. |
| Security and safety | 7.0 | Best-in-class permission modal and a solid sanitizer, but one untrusted-text ingress path is not sanitized. |
| **Overall** | **6.5** | Engineered well above typical hobby TUIs. Behind Claude Code and Codex on features and user-facing polish. |

#### Findings by severity

There are no HIGH findings. The code is defensive throughout, and the issues below are gaps rather than systemic defects.

#### Areas in detail

##### 1. Correctness and robustness: 7.0

**Evidence for:**
- `AcpClient` serializes start, stop, restart and recovery through explicit promises and generations (`client.ts:150-305`, `waitForSessionRecovery` at 721-727).
- `sendPrompt` re-checks the turn guards after every await (`client.ts:476-505`).
- The prompt path races `session/prompt` against close, and every exit path settles permissions (`session-lifecycle.ts:395-443`).
- The permission broker keeps a FIFO queue per session, wires abort signals, and drops stale answers by `requestId` (`permissions.ts:46-140`).
- Crash recovery marks turns interrupted, respawns, reloads only sessions that are still open, and restores model, effort and mode (`client.ts:648-693`, `session-lifecycle.ts:476+`).
- Terminal restore covers normal exit, signals, fatal errors and `exit` (`cli.ts:470-560`).
- The orchestrator MCP bridge caps frame sizes before and after auth (`mcp-server.ts:410-425`).

**Against:** M3, L1 and L2. I could not run the suite, so this grade rests on reading.

**Compared with others:** the agy native TUI owns its own loop. Toad's PyPI page lists sessions as a roadmap item, so the comparison is not like for like. sgy's ACP lifecycle handling looks more thorough than most third-party ACP clients I could check, but I have no executed comparison.

**+1 point:** fix M3, L1 and L2, and publish green CI and bench output for the commit.

##### 2. TUI UX: 6.0

**Evidence for:**
- Readline-grade editing, `↑`/`↓` history and Ctrl+R search, a prompt queue with force-send, `@` fuzzy mentions over `git ls-files` (bounded at 10k entries and 5 s, `workspace-files.ts:9-13`), image paste and path drop.
- An Agents view on `←`, which mirrors Claude Code's documented `←` → agent view; double Ctrl+X to close; drag-select auto-copy with tmux and OSC 52 fallbacks.
- `/focus` and three chat-detail levels.
- The permission modal's Enter guard and safe default focus (`PermissionModal.tsx:51-69`).

**Against:**
- No external editor. agy, Gemini CLI, Claude Code, Codex and opencode all document one, and sgy uses Ctrl+G for "interrupt and send now" (`shortcuts.ts:45`), the key agy and Gemini use for the editor.
- No `!` shell mode (Gemini, Claude Code, opencode, Aider `/run`, Toad all have one).
- No Ctrl+Z.
- No rewind or undo. agy's own TUI has `/rewind`, but ACP does not expose it.
- No vim mode.
- Alternate screen only, with no route to native scrollback. Claude Code documents `[` to dump to scrollback; the old ROADMAP listed it as "later".
- The old ROADMAP admitted several of these: inconsistent key hints, no type-ahead guard on `ask_question`, `Ctrl+C` in overlays arming exit.

**+1 point:** add `$EDITOR` (with Ctrl+G freed), `!` local shell mode and Ctrl+Z.

##### 3. UI polish and visual design: 6.5 (not rendered; low confidence)

**Evidence for:**
- Per-model themes and a semantic palette (`theme.ts`, `semantic-colors.ts`).
- Truecolor, ANSI16 and `NO_COLOR` tiers that keep bold and inverse.
- A zero-dependency syntax highlighter (`syntax-highlight.ts`), GFM tables that stack on narrow widths, and `Thought for Ns` grouping.
- Synchronized-output resize coalescing (`terminal.ts`).
- High-quality pixel model art (`Mascot-look/models/gallery-big.png`, `src/mascot`).

**Against:**
- No light, daltonized or high-contrast palettes, and `borderSubtle` contrast is under 3:1 (all in the old ROADMAP, now this file).
- No screenshots anywhere, so a user can't judge it before installing.

**+1 point:** a light/high-contrast palette, consistent hint styling, and README screenshots or a GIF.

##### 4. Performance: 6.0

**Evidence for:**
- Store-level coalescing of active-session emits and throttled badges (`session-store.ts:700-750`).
- Entry virtualization with measured and estimated heights and a width-keyed cache (`chat-virtual.ts:28-30, 313-480`).
- Memoized markdown (`ChatEntryView.tsx:52`).
- Capped tool output: 4 KiB of stripped text with a doubling window bounded at 64×.
- Diffs precomputed above 64k chars (`tool-call-model.ts:100-180`).
- Lazy overlays, `--help`/`--version` before loading Ink, and a `bench` script.
- The sanitizer is linear (measured).

**Against:**
- M2.
- The alternate-screen Ink model reconciles and diffs the whole frame.
- `history.json` is rewritten synchronously on submit (old ROADMAP).
- The PROJECT_SCOPE memory figures (~274 MB peak) are self-reported and I didn't re-measure them.

**+1 point:** fix M2, add async history writes, and record bench numbers in CI on a fixed runner.

##### 5. Code quality and architecture: 7.5

**Evidence for:**
- Strict layering: `ui → store/acp → domain/util`. No lower layer imports `ui`; I checked.
- A 1,000-line cap per file.
- No `as any`, `@ts-ignore` or `eslint-disable`, and only 4 `as unknown` casts.
- A handler table for session updates (`session-updates.ts:480-530`).
- A single sanitizer, a single animation clock, and dependency injection for tests (`MainDeps`, `spawnFn`).
- Runtime dependencies are just three: the ACP SDK, Ink and React.

**Against:**
- `App.tsx` is 905 lines with 54 hook calls, and `chat-selection.ts` (914) and `PromptInput.tsx` (812) are near the cap. The cap has driven splitting into many `use-*` hooks, not a simpler design.
- No linter or formatter.
- 214 non-null assertions with `noUncheckedIndexedAccess` off.
- A hard-coded model catalog (`domain/models.ts`) that will drift with agy releases.

**+1 point:** add ESLint/Biome in CI, enable `noUncheckedIndexedAccess`, and split App into controller and view.

##### 6. Tests: 7.5

**Evidence for:**
- 20 files and about 30.5k lines: about 744 `it` calls plus 191 `it.each` tables.
- The spine runs the real `AcpClient` over NDJSON against `FakeAgyServer`, recording `invariantErrors` (`tests/helpers/fake-agy.ts`).
- The real `<App/>` runs over the real client (`tests/e2e/tui-acp.test.tsx`), and `cli.ts` is spawned with a fake `agy` on `PATH`.
- Fixtures were recorded from agy 1.5.25.
- Windows branches run on Linux through `withPlatform`, and CI runs on Ubuntu, macOS and Windows.
- The orchestrator MCP server is covered, including malformed arguments (`protocol.test.ts:1731-2170`).

**Against:**
- Several tests are long multi-behavior scenarios, for example `tui-acp.test.tsx:101` covers about 10 behaviors in one `it`, which makes failures slow to localize.
- No coverage measurement or gate, and no fuzzing of the sanitizer or markdown parser.
- The M1 gap shows the escape table misses user-side ingress.
- I could not execute any of it.

**+1 point:** a coverage gate, property tests for the sanitizer and markdown, and splitting the long scenarios.

##### 7. Docs and developer experience: 6.0

**Evidence for:**
- README covers install, flags, env vars and shortcuts.
- AGENTS.md is a model contributor guide: invariants, a map, and test rules.
- PROJECT_SCOPE records the verified agy baseline.
- `--help` lists the state-dir files.

**Against:**
- Docs total 4,249 lines and are partly stale (L8).
- The orchestrator, a large opt-in feature that adds an MCP server and a tool description to the model's context, isn't in the README.
- No screenshots.
- Not published to npm; install is from source with `npm link`.
- No CONTRIBUTING or CHANGELOG.

**+1 point:** publish to npm, add README screenshots and an orchestrator section, and prune the stale docs.

##### 8. Feature set vs competitors: 5.5

sgy adds real value over the agy native TUI:
- parallel sessions in one view
- an always-visible quota and context footer
- image paste
- the hardened approval modal
- the planner→builder orchestrator

It is boxed in by ACP and by its own invariant against prompt overhead:
- no rewind or checkpoints
- no `/mcp` or plugin management
- no `!` shell
- no non-interactive mode (agy's `-p` covers that)
- no MCP configuration UI
- no line-range mentions (opencode documents `@file#20-45`)
- no voice (Aider)
- no git auto-commit and undo (Aider)

See the comparison table below.

**+1 point:** `$EDITOR`, `!` shell and `@path#Lx-y`, all local and none adding prompt overhead.

##### 9. Security and safety: 7.0

**Evidence for:**
- The permission modal never truncates what is approved, spells out C0/C1, bidi and zero-width characters as escapes (`permission-details.ts:79-91`), never focuses "always allow", and has a 250 ms Enter guard that rearms on every early Enter (`PermissionModal.tsx:51-69`).
- The sanitizer covers 7-bit and 8-bit CSI, OSC, DCS, SOS, PM and APC, joins sequences split across chunks, and is linear (measured).
- Subprocesses use `spawn`/`execFile` with argument arrays only. A Windows `.cmd` shim refuses `cmd.exe` metacharacters (`agy-command.ts:92-103`).
- agy runs with auto-update and browser launch disabled.
- The localhost MCP bridge binds to `127.0.0.1`, requires a 256-bit random token checked with `timingSafeEqual`, and caps unauthenticated frames at 64 KiB (`mcp-server.ts:172-177, 410-470`).
- State files are written atomically with mode 0600, and the debug log uses `O_EXCL`.
- New sessions start in `auto` mode, which matches agy's own documented default where the account supports it, and agy requires its terminal sandbox for that mode.

**Against:** M1, L3, L4 and L6.

**Compared with others:**
- Codex documents OS-level sandboxing (Seatbelt; bwrap+seccomp) and network off by default.
- sgy rightly delegates sandboxing to agy, so it adds no isolation of its own.
- The token is shared by all sessions, so an authenticated shim can claim any session ID. Both ends are agy-spawned, which keeps the risk low.

**+1 point:** fix M1, L3 and L4, and add a sanitizer property test that covers every store ingress.

#### Feature comparison

Columns: Supergravity (sgy), agy native TUI, Claude Code, Gemini CLI, Codex CLI, opencode, Aider, Toad. "Yes" or "No" means documented on the cited page; "n/v" means not verified on an official page this session. sgy cells come from this repo.

| Feature | sgy | agy TUI | Claude Code | Gemini CLI | Codex CLI | opencode | Aider | Toad |
|---|---|---|---|---|---|---|---|---|
| External editor for prompt | No | Yes (Ctrl+G) [1] | Yes (Ctrl+G) [3] | Yes (Ctrl+G) [5] | Yes (VISUAL/EDITOR) [7] | Yes (Ctrl+X E) [9] | Yes (/editor) [10] | n/v |
| `!` shell mode | No | n/v | Yes [3] | Yes [6] | n/v | Yes [9] | Yes (/run, `!`) [10] | Yes [12] |
| Ctrl+R history search | Yes | n/v (Ctrl+R is artifact review) [1] | Yes [3] | Yes [5] | n/v | n/v | Yes [10] | n/v |
| Vim mode | No | n/v | Yes [3] | Yes [5] | n/v | n/v | Yes (--vim) [10] | n/v |
| Ctrl+Z suspend | No | n/v | Yes [3] | Yes [5] | n/v | n/v | n/v | n/v |
| Rewind / undo / checkpoints | No (not in ACP) | Yes (/rewind) [1] | Yes (Esc Esc rewind) [3] | Yes (/restore) [6] | n/v | Yes (/undo, /redo) [9] | Yes (/undo via git) [10][11] | n/v |
| Resume sessions | Yes (/resume, Agents view) | Yes (/resume) [1] | n/v on fetched page | Yes (/chat resume) [6] | Yes (`codex resume`) [7] | Yes (/sessions) [9] | n/v | Roadmap item on 0.5.25 page [13] |
| Parallel sessions in one view | Yes | n/v | Yes (agent view on ←) [3] | n/v | n/v | n/v | n/v | n/v |
| Image input | Yes (paste, path drop) | n/v | n/v | n/v | Yes [7] | n/v | Yes (/paste) [10] | n/v |
| `@` file mention | Yes | n/v | Yes [3] | n/v | n/v | Yes, with line ranges [9] | n/v | n/v |
| MCP management | No (agy-side) | Yes (/mcp) [1] | n/v | Yes (/mcp) [6] | Yes (`codex mcp`) [7] | n/v | n/v | n/v |
| OS sandbox | Delegated to agy | Yes (--sandbox) [1][2] | n/v | n/v | Yes (Seatbelt, bwrap+seccomp) [8] | n/v | n/v | n/v |
| Non-interactive / exec | No | Yes (-p) [1] | n/v | n/v | Yes (`codex exec`) [7] | n/v | n/v | n/v |
| Quota / usage panel | Yes (footer + /usage) | Yes (/usage) [1] | n/v | Yes (/stats) [6] | n/v | n/v | Yes (/tokens) [10] | n/v |
| Multiple agents over ACP | No (agy only) | No | No | No | No | n/v | No | Yes [12][13] |
| Copy last reply | Yes (/copy, drag-copy) | n/v | n/v | Yes (/copy) [6] | n/v | n/v | Yes (/copy) [10] | n/v |

Context: the Gemini CLI commands page says Gemini CLI was replaced by Antigravity CLI on 18 June 2026 [6].

#### Top 10 recommendations, by priority

1. **Sanitize user-side text at store entry (M1):** `userMessageChunk`, `applyBeginTurn` and `collapseAndTruncatePrompt`, plus test rows.
2. **Run React in production mode (M2)** without leaking `NODE_ENV` to agy. Re-bench afterwards.
3. **Stop exiting on `unhandledRejection` (M3).** Show it in the banner and the debug log; add `.catch` to the lazy preloads.
4. **Handle SIGHUP and add Ctrl+Z suspend/resume** that keeps the restore invariant (L1).
5. **Add `$EDITOR` editing** on a free key, and move force-send off Ctrl+G to match agy, Gemini and Claude Code.
6. **Add a local `!` shell mode** whose output is not injected into context, so the no-overhead rule holds, and a native-scrollback dump like Claude Code's `[`.
7. **Make the crash-loop guard time-independent (L2)** and show links' real hosts (L3) and bidi marks (L4) in the transcript.
8. **Add a linter and formatter, `noUncheckedIndexedAccess` and a coverage gate in CI,** and split the long scenario tests.
9. **Publish to npm, add README screenshots and an orchestrator section,** and delete or fold in the stale plan docs (L8).
10. **Add a light/high-contrast palette,** cap and rotate the debug log (L6), and replace the all-or-nothing diff fallback (L7).

#### Sources

Competitor and ecosystem pages read in this session:

- [1] Antigravity CLI command reference: https://antigravity.google/docs/cli/reference?authuser=0
- [2] Antigravity CLI execution modes: https://antigravity.google/docs/cli/modes.md
- [3] Claude Code interactive mode: https://code.claude.com/docs/en/interactive-mode (also fetched as `interactive-mode.md`)
- [5] Gemini CLI keyboard shortcuts: https://geminicli.com/docs/reference/keyboard-shortcuts/
- [6] Gemini CLI commands: https://www.geminicli.com/docs/reference/commands
- [7] Codex CLI features: https://learn.chatgpt.com/docs/codex/cli.md (redirected from developers.openai.com/codex/cli/features.md)
- [8] Codex agent approvals and security: https://learn.chatgpt.com/docs/agent-approvals-security.md
- [9] opencode TUI: https://opencode.ai/en/docs/tui
- [10] Aider in-chat commands: https://aider.chat/docs/usage/commands.html
- [11] Aider git integration: https://aider.chat/docs/git.html
- [12] InfoQ on Toad: https://infoq.com/news/2025/12/llm-agent-cli/
- [13] Toad on PyPI (batrachian-toad 0.5.25): https://pypi.org/project/batrachian-toad/0.5.25/
- [14] Trail of Bits, "Deceiving users with ANSI terminal codes in MCP": https://blog.trailofbits.com/2025/04/29/deceiving-users-with-ansi-terminal-codes-in-mcp/

Repository: github.com/JoaoPedroCS/Supergravity-cli at `3b22c07`. File and line references above are to that commit.
