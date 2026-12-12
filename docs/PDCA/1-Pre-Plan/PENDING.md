# Pending

Everything still to do on Supergravity, in one place: open bugs, decisions waiting on the owner, improvements, polish, manual checks, items blocked on `agy`, and ideas. `docs/PROJECT_SCOPE.md` › [Version history](../PROJECT_SCOPE.md#version-history) records what was built.

How to use this file:

- Each item has enough context to act on later. Check it against the code first; line numbers and file names drift.
- A concrete plan (for example `../2-Plan/v0.4.0.md`) lives in `docs/PDCA/2-Plan/` and may take items from here. Leave an item here until its PR is merged (see "PDCA workflow" in `AGENTS.md`).
- When an item ships, delete it here, add it to its version entry in [PROJECT_SCOPE.md](../PROJECT_SCOPE.md#version-history), record the behavior in `TEST_FEATURE_MAP.md`, and for a bug fix add one line to its version's Difficulties in `PROJECT_SCOPE.md` if it could come back.
- Every item must keep the invariants in `AGENTS.md`.
- Tags: **P1–P3** priority and **S/M/L** effort (S is under half a day, M one to three days, L a week or more) come from the 10 December 2026 review against the other agy TUIs. **[N/100 | Difficulty]** scores come from the old roadmap's Future Ideas list.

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
- **SIGTERM during startup leaves the `Starting agy acp…` line:** after the full signal handlers are installed (`src/cli.ts` around `:551`) and before Ink mounts, `handleSignal` calls `restoreTerminal()` but not `clearStartingLine()`, which only `fail()` and the success path call. Found by Codex's review of the 0.2.0 plan (finding 9). Erase the line in the signal path, and add a PTY row that holds `session/new`, sends SIGTERM and asserts exit 143, a cleared line and the backend stopped.
- **Ctrl+Backspace sent as `^H`:** VTE-style terminals send `\x08` for Ctrl+Backspace, and `PromptInput` deletes one character instead of a word, while `TEST_FEATURE_MAP.md` §6 promises word delete. No `\x08` handling was found in `src/ui/prompt-keys.ts` on 11 December 2026; reproduce first. Treat `\x08` as word delete, or document the limit.
- **OSC 52 under tmux:** `src/input/clipboard.ts` (about line 394) wraps OSC 52 in a DCS `tmux;` passthrough under `$TMUX`. tmux 3.3+ defaults drop the wrapped form but accept the raw one (verified in tmux 3.4). Emit raw OSC 52, or both. Check by hand with `set-clipboard` and `allow-passthrough` on and off (see `docs/TEST_FEATURE_MAP.md` §19).
- **`TERM=dumb` still gets the alternate screen and mouse reporting** (verified in tmux). Only color and hyperlink detection look at `TERM=dumb` (`theme.ts`, `terminal.ts`). Skip the alt screen and mouse for `TERM=dumb`, keeping the terminal-restore invariant.

## 2. Code and docs disagree

Found by the test redesign (PR #4; plan recoverable with `git show 34901f3:docs/future-plans/TEST_REDESIGN_PLAN.md`). Decide which side is right, fix the other, then write the owner test (see `docs/TEST_FEATURE_MAP.md`).

- **Balanced-view collapse:** it also collapses a leading run and counts thoughts as "actions" (`transcript-groups.ts`). Confirm the intent, then fix the code or the docs.
- **`delegate_task` effort:** `DELEGATE_TASK_EFFORTS` in `src/acp/mcp-server.ts` accepts `xhigh` (the old `FEATURES.md` said `low|medium|high`; `TEST_FEATURE_MAP.md` §14 now follows the code). Confirm `xhigh` is intended, or fix the code and the map.
- **`/config get|set` keys:** it accepts only 8 `orchestrator.*` keys (`src/ui/app/slash-dispatch.ts`), while the docs imply any key. Fix the doc or extend the command.
- **Dead code:** `SessionStore.flushActive` and `isUnderRoot` are only called from tests; `computeToolDiffStats` (`permission-details.ts`) has no callers. Delete them with their tests, or find a use.

## 3. Decisions waiting on the owner

Left out of the TUI UX overhaul on purpose. Each needs an owner decision before anyone builds it. Items that also need real work are in section 4 and marked "decision first". Items marked **Decided** no longer wait on anything.

- **Decided: external editor on `Ctrl+G`** (Decided by Joao, 12 December 2026): yes. `Ctrl+G` opens the draft in `$VISUAL`/`$EDITOR`, and force-send moves to the `Ctrl+X Ctrl+S` chord, as in Claude Code. Planned for 0.6.0 (`review.md`, TUI L1).
- **Key remaps** (still open): make `Ctrl+C` interrupt a running turn, add `Ctrl+X Ctrl+E` / `Ctrl+X Ctrl+S` fallbacks. Today `Ctrl+C` keeps its meaning.
- **Esc Esc on the prompt:** clear the draft, or offer a rewind-style menu.
- **`Ctrl+D` on an empty prompt exits, `Ctrl+Z` suspends:** today `Ctrl+D` only deletes forward and does nothing on an empty prompt; `Ctrl+Z` needs a SIGTSTP/SIGCONT handler that keeps the restore invariant.
- **`←` on an empty prompt opens the Agents view,** and `←` means different things across overlays: keep it, or move it behind another key.
- **`Ctrl+W`** deletes a word like `Alt+Backspace` instead of readline's whitespace rubout.
- **`Ctrl+C` inside an overlay** arms exit instead of closing the overlay.
- **Agents draft bar parity** with the main prompt editor (history, readline keys, selection).
- **Booting phase:** a startup screen beyond the `Starting agy acp…` line.
- **ASCII / no-Unicode fallback** independent of `NO_COLOR`.
- **Width caps** for chrome and prose on very wide terminals.
- **File icons default:** `unicode` today; icons can read as cryptic at narrow widths.
- **Timestamp format:** `HH:MM`, one row per assistant turn.
- **A persistent mouse config key:** only `--no-mouse` exists today.
- **Decided: `!` shell mode** (Decided by Joao, 12 December 2026): yes, run locally and never sent to agy. Planned for 0.6.0 (`review.md`, Extra E5). Injecting shell output into the context, and a rewind command, are rejected (prompt overhead, and no ACP RPC).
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
- **Git branch in the header** (P2 · S): the header shows only the folder name; the Agents rows show the branch since 0.3.0 (`readCheckout`, refreshed after each turn), so reuse that cache. Planned with the header row budget rework (TUI M5, 0.5.0).

### 4.3 Reviewing changes and turns

- **`/diff` view** (P1 · L): edits show inline previews of up to 8 lines, but there is no place to review everything. Native `agy` has `/diff` for changes, turns and commits; neither agy TUI has a full-screen review. First version: a full-screen list of changed files from `git diff`, with the selected file's diff beside it, reusing `src/util/diff.ts` and the rendering in `permission-details.ts`. Later: filter to the current session, and comment on a line to add it to the prompt. It runs locally, so it keeps the invariants.
- **[60/100 | Medium] Clearer inline diffs in the unfocused transcript:** consistent file path and change counts on edit summaries; diff previews with aligned line numbers, explicit `+` and `−` markers, and distinct row backgrounds for additions and deletions. Keep wrapped lines aligned with the code column, and make omitted lines and the expand affordance easy to spot.
- **Per-turn stats** (P2 · S): OpenTUI ends each reply with a line like `Turn 3.2s   first text 420ms   96 out   30 tok/s avg   62.5% cache hit`. Token counts already arrive and are stored in `stats.jsonl`. Show duration and cache hits in `detailed` mode only, and show "n/a" for anything `agy` did not report, never a guess.
- **Inline images and diagrams** (P3 · L): the Rust TUI draws images, Mermaid, LaTeX and SVG, at the cost of heavy dependencies. Supergravity has five runtime dependencies (the ACP SDK, Ink, React, `string-width`, `wrap-ansi`), which is worth protecting. If you do one piece, make it image previews through the Kitty protocol, so people can check what they pasted.

### 4.4 Everyday comfort

- **Light and colorblind themes** (P1 · M, **decided**: yes, a light theme plus a daltonized theme alongside it; Decided by Joao, 12 December 2026; planned for 0.7.0, `review.md`, Extra E6): one truecolor palette, tuned for dark backgrounds. On white most colors fall far below WCAG's 4.5:1 for text, measured at review time: `#86EFAC` strings 1.4, `#5EEAD4` paths 1.5, `#4ADE80` added lines 1.7, `#FBBF24` approval box and warnings 1.7, `#F87171` removed lines 2.8, `#E2F1FF` Hydrogen accent 1.2. The approval box matters most for safety. Add a light `SemanticPalette` and light model accents, detect the background with OSC 11 behind a `theme: auto | dark | light` setting, and test the contrast of every text color in both palettes. Skip a big theme catalogue; two correct palettes are worth more. The daltonized theme ships with it. Related polish: `borderSubtle` contrast of at least 3:1 and an `ansi256` color tier (section 5).
- **Alert when work finishes** (P1 · S, decision first): `use-attention.ts` rings the bell and sends OSC 9 only when a *background* session reaches `waiting_approval` or `waiting_input`. Alert when any turn longer than about 30 seconds ends; use focus reporting (`?1004h`) so the visible session alerts only when the window is unfocused; also set the window title with OSC 2. Make the setting three-way: off, needs me, needs me and finished.
- **Better resume picker** (P1 · S): `/resume` filters as you type but shows only title and folder. `updatedAt` is fetched (`src/acp/session-lifecycle.ts`) and typed in `ResumePicker.tsx`, yet never shown or used. Sort newest first and show relative time; `Tab` switches between this project and all projects; add an error state with `r` to retry when `session/list` fails.
- **One-key approvals** (P2 · S, decision first): `PermissionModal.tsx` handles only arrows and Enter. Use `y` for allow once, `n` for reject, and number keys for the rest (OpenTUI separates once `a`/`d` from always `A`/`D`). Match on the option's `kind`, not its position, and apply the same 250 ms guard that protects Enter.
- **External editor** (P2 · S, **decided**: yes, on `Ctrl+G`; Decided by Joao, 12 December 2026; 0.6.0): open the draft in `$EDITOR`/`$VISUAL`. Native `agy` and the Rust TUI use `Ctrl+G`, which Supergravity uses for "send now"; force-send moves to `Ctrl+X Ctrl+S`, as in Claude Code.
- **[45/100 | Medium] `/handoff [focus]` command:** distill the session's relevant context (goal, key decisions, touched files, next steps, optionally steered by `[focus]`) and start a fresh session (`session/new`) seeded with it. No hidden prompt overhead; local-only slash handling unless `agy acp` advertises it.
- **[40/100 | Easy] Setting to hide hints:** a `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).

### 4.5 Engineering

- **Release probe for new `agy` versions** (P1 · M): the verified baseline is agy 1.5.25, and one tracker counted 104 releases between 1 June and 3 December 2026, so manual checking won't hold. Turn the watch-list probe (section 7) into `npm run probe` (only `npm run bench` exists): run the steps, save the result as a fixture, and print what changed since the last version. Changes reported by a third-party tracker and not re-checked: 1.5.25 advertises `autoReview` metadata for auto-approved calls (re-check the "undocumented" ruling, then consider marking such calls); 1.5.26's default ACP mode accepts HTTP MCP servers (no action unless MCP servers are passed; the orchestrator passes `mcpServers: []`); 1.5.27 adds audio, video and PDF prompts over ACP (allow PDFs first, once `agy` advertises support).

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
- **Later, from the TUI UX overhaul:** screen-reader or linear mode, mouse polish, a native-scrollback escape hatch, rebindable keys, a `Ctrl+S` draft stash, vim mode, a configurable status line, a command palette, `@path#L20-45` line ranges, inline dimmed queued prompts.

### 8.1 Liked in T3 Code

Features Joao liked in T3 Code and wants in Supergravity (recorded 12 December 2026). Unstructured and not assigned to a version.

- **MCP server for `sgy`:** outside agents (Claude Duet, Claude Code, Codex, any MCP client) connect over MCP to list, start, read, message and settle `sgy` agent sessions, so an outside agent can coordinate the work. `src/acp/mcp-server.ts` serves only the Orchestrator's Planner (`delegate_task`) today. Needs decisions on how a client authenticates and what it may do without a person, such as answering approvals.
- **Multiple agent providers** (very low priority: P3 · L): run agents on Claude, Antigravity (`agy`) and Codex from the same TUI, choosing provider, model and approval mode per agent. This changes the product's scope: Supergravity is an ACP client for `agy` only, and section 9 lists "Support for every ACP agent" under "What not to copy". The owner has to revisit both, and the `agy`-specific invariants in `AGENTS.md` need a per-provider reading.

## 9. Reference: the other agy TUIs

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
