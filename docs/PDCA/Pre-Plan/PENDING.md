# Pending

Everything still to do on Supergravity, in one place: open bugs, decisions waiting on the owner, improvements, polish, manual checks, items blocked on `agy`, and ideas. `docs/ROADMAP.md` only records what was built.

How to use this file:

- Each item has enough context to act on later. Check it against the code first; line numbers and file names drift.
- A concrete plan (for example `../Plan/v0.2.0.md`) lives in `docs/PDCA/Plan/` and may take items from here. Leave an item here until its PR is merged (see "PDCA workflow" in `AGENTS.md`).
- When an item ships, delete it here, add it to a shipped batch in `ROADMAP.md`, record the behavior in `PROJECT_SCOPE.md`, and record a bug fix in `BUGS_FIXED.md` with its commit.
- Every item must keep the invariants in `AGENTS.md`.
- Tags: **P1–P3** priority and **S/M/L** effort (S is under half a day, M one to three days, L a week or more) come from the 10 December 2026 review against the other agy TUIs. **[N/100 | Difficulty]** scores come from the old roadmap's Future Ideas list.

## 1. Bugs

- **Orchestrator never delegates** (top priority; found in 0.2.0 testing with real agy, 12 December 2026): with Custom Orchestrator on, Neon (low) planning for Hydrogen (low), and one new session per prompt in an empty folder, 0 of 5 prompts delegated. The status bar showed `0/3` builders every time, and the Planner did all the work itself with no `delegate_task` or `invoke_subagent` call. Prompts: a word-count script for `.txt` files; `README.md` + `package.json` for a to-do app; a Celsius-to-Fahrenheit Node CLI with tests; TCP vs UDP research saved to `notes.md`; a bash backup script to a dated zip. A sixth run with Neon (medium) planning a CSV + top-5 script also stayed at `0/3`, so planner effort is not the cause. Start by checking whether `delegate_task` reaches the Planner's tool list at all (MCP attachment, `--debug` log of `session/new`'s `mcpServers`), then the orchestrator instructions. Related: the native `invoke_subagent` item below and its "Planners that have no `delegate_task` at all" note.
- **Session name on a colored pill is hard to read:** the label (for example `sessao_teste` on peach) renders gray, not black. `src/ui/SessionLabel.tsx` draws the pill text `bold` with the foreground from `getSessionPillForeground` (`"black"`), and many terminals, GNOME Console included, render bold black as bright black, which is gray. Fix idea: an exact hex foreground (`#000000` / `#FFFFFF`) in truecolor and 256-color modes, or drop `bold` on the pill. Check by hand on GNOME Console and Konsole.
- **`sgy --version` and `--help` fail when the current folder was deleted:** `src/cli.ts` reads the launch folder (`let launchDir = process.cwd()`, around `:255`) before the `--help` and `--version` checks, and `process.cwd()` throws when the folder no longer exists. Master (before 0.2.0) printed the version there. Move the lookup below the help and version checks, keeping "argument errors win over `--help` and `--version`" (a relative `--cwd` still needs the current folder), and add a CLI row that runs both flags from a removed folder.
- **The `@` file mention ignores `GIT_DIR`** (minor, from the PR #6 review): `src/input/workspace-files.ts` (around `:216`) deletes `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_COMMON_DIR` before `git -C <root> ls-files`, while `resolveWorkspaceRoot` (`src/acp/workspace.ts`) honors an inherited `GIT_DIR`. With a separate git dir the mention index can miss the repo's files. Decide which behavior is right (the stripping was added for launches from a Git hook) and make the two agree.
- **Orchestrator Planner spawns native `invoke_subagent`:** in Custom Orchestrator mode (`Orchestrator · Planner → Builder`), the Planner can still call native `invoke_subagent` (shown as `◇ ... · working` next to `● Builder ...` in `<SubagentStrip />`) instead of staying on the `delegate_task` workflow and the configured builder model and effort. Make the orchestrator instructions and routing keep the Planner on `delegate_task` only, unless native subagents are explicitly requested. Its test (`X-020` in `docs/TEST_FEATURE_MAP.md`, doc row D-504) comes with the fix. The 0.2.0 plan (`../Plan/v0.2.0.md`, item 4) only renames `invoke_subagent` in the `delegate_task` description, as routing guidance. Still open after it: Planners that have no `delegate_task` at all. Notes from the 0.2.0 plan's research and Codex's review (11 December 2026, findings 11 to 13):
  - **Mid-session switch:** picking Custom Orchestrator mid-session (`src/ui/app/use-session-actions.ts`, `applyModelAndEffort`) sets `role: "planner"` but never sends the MCP server for that session; the shim is attached only when a session is created as a Planner or with the orchestrator on (`client.ts` around `:293-301`). Applying it without saving as default enables the global config but leaves `defaultRole` unset, so `/new` passes `role: null` and makes another unattached session; passing `undefined` through the role setter can erase a Builder's role and parent. Smallest fix: don't label it Planner, show a notice pointing to Agents → + New session → Custom Orchestrator (or `/new` when Custom Orchestrator is the saved default), keep Builder identity, test both save modes. Re-attaching via `session/resume` needs a live probe first.
  - **Off/on toggle:** `OrchestratorManager.updateConfig` closes the MCP server on disable, and the next start makes a new port and token, so existing Planners' shims point at a dead address. Keeping the listener for the life of the agy process fixes only that; define what happens to new, queued and in-flight delegations (disable currently drains queued work, started Builders continue), including a disable during bridge startup. The existing attachment-test helper (`tests/acp/protocol.test.ts` around `:1882`) drops notifications and the outer `isError`, so use the real-stdio MCP test (`:2124`) for `list_changed` and error behavior, and check live agy refreshes its tool list after re-enable.
  - **Attachment lifecycle:** loads hydrate persisted `planner` roles even when the request carries `mcpServers: []`, and `/clear` can copy the role to a new session without a shim. Track successful attachment per ACP connection, with UI states attached-and-enabled, attached-and-disabled and unattached, keeping the saved role for later restore. Define changes across new, load, fork, `/add-dir`, close and connection replacement. Test a restart while disabled then re-enable, a failed load, and `/clear` while disabled.
- **The shipped CLI runs React's development build:** there is no `NODE_ENV` anywhere in `src/`. It can't simply be set in the CLI, because `agy` and the commands it runs inherit the environment. Set it only around the React and Ink imports, or remove it from the environment passed to `agy`.
- **Concurrent writers can still lose updates:** `sessions.json` and `history.json` re-read before writing, but two processes writing at the same instant can still collide (the test redesign measured about 61–64% lost entries before the re-read fix). A lock file, or an append-only `.jsonl` like `stats.jsonl`, would close it. Related: `history.json` is still rewritten synchronously on submit (now capped); making the write asynchronous was left as an owner decision. Planned for 0.2.1 (cut from 0.2.0 after Codex's review, findings 14 to 18). Measured with the repo's modules: 2 writers in a tight loop lose 50% of history entries, 4 lose 71%, 8 lose 86%; with realistic gaps and a 1.5 MB history, 2 writers lose 7.5%; no torn files. A second loss path: after a failed write, `state-file.ts` returns the in-memory snapshot, so a retry rewrites it over other instances' changes. The round-1 design (a `.lock` file with `O_EXCL`, stale-lock takeover by age or dead pid, a 1 s `Atomics.wait` budget, then write unlocked) was rejected. What a new design must answer:
  - **Ownership (blocker):** two waiters can both see a lock as stale; the second removes the first's replacement, and a blind `unlink` in `finally` can remove a third writer's lock. Age-based takeover lets a suspended live owner resume and write. Use ownership that ends on process death, or keep ambiguous locks and defer the write. Deterministic tests: two reapers, a resumed live holder, an old owner releasing after a successor acquired.
  - **Never block or fail open (blocker):** a timeout or filesystem error that falls back to an unlocked write loses entries exactly as today, and a synchronous wait delays Ctrl+C, SIGTERM, rendering and ACP events (on prompt submit and some agent updates). On contention keep changes pending and retry without blocking the event loop; keep config's save-error reporting; show with a held-lock test that prompts and shutdown still go through. State the guarantee for cooperating upgraded writers on local filesystems only (no network or synced folders).
  - **Replay and reads:** capture immutable operations at submission, save pending effects even when the current change is a no-op, clear them only after a successful commit, and don't give replayed `record()` calls new timestamps. Readers turn read errors into an empty value today (`local-history.ts`, `local-session-meta.ts`), so a locked write could overwrite valid state after a failed read; distinguish a missing file from a read failure, and define conflicts on one session field or an open-session delete. Tests: failed write → other writer succeeds → no-op retry; a read failure leaves the file intact.
  - **Crash and platform:** a killed writer can leave its temp file; nothing syncs file or directory metadata. On Windows another handle can block deletion; test real sharing and rename contention, not a mocked `EPERM`. Limit `0600` checks to POSIX. Split clean-run from crash guarantees. `stats.jsonl` is fine only for ordinary appends: the legacy stats import can replace the file, and the state-dir migration has a check-then-rename race between simultaneous launches (both can stay out of the fix). Also a 1–4 ms delay between the Windows rename retries in `atomic-file.ts`, which loop with no delay.
  - **Tests:** deterministic owner tests with explicit barriers and a separate holder in the default suite, plus one small barrier-driven multi-process test; the eight-writer, realistic-size and platform contention runs in a CI stress job. Account for history cap evictions in expected counts; reuse the regular-file-as-parent fixture (`tests/store/persistence.test.ts` around `:932`) for a portable write failure. Reword the `PROJECT_SCOPE.md` non-goal "File locking between sessions" to "Locking workspace files that agents edit" once this ships.
- **SIGTERM during startup leaves the `Starting agy acp…` line:** after the full signal handlers are installed (`src/cli.ts` around `:551`) and before Ink mounts, `handleSignal` calls `restoreTerminal()` but not `clearStartingLine()`, which only `fail()` and the success path call. Found by Codex's review of the 0.2.0 plan (finding 9). Erase the line in the signal path, and add a PTY row that holds `session/new`, sends SIGTERM and asserts exit 143, a cleared line and the backend stopped.
- **Ctrl+Backspace sent as `^H`:** VTE-style terminals send `\x08` for Ctrl+Backspace, and `PromptInput` deletes one character instead of a word, while `FEATURES.md` promises word delete. No `\x08` handling was found in `src/ui/prompt-keys.ts` on 11 December 2026; reproduce first. Treat `\x08` as word delete, or document the limit.
- **OSC 52 under tmux:** `src/input/clipboard.ts` (about line 394) wraps OSC 52 in a DCS `tmux;` passthrough under `$TMUX`. tmux 3.3+ defaults drop the wrapped form but accept the raw one (verified in tmux 3.4). Emit raw OSC 52, or both. Check by hand with `set-clipboard` and `allow-passthrough` on and off (see `docs/TEST_WATCHLIST.md`).
- **`TERM=dumb` still gets the alternate screen and mouse reporting** (verified in tmux). Only color and hyperlink detection look at `TERM=dumb` (`theme.ts`, `terminal.ts`). Skip the alt screen and mouse for `TERM=dumb`, keeping the terminal-restore invariant.

## 2. Code and docs disagree

Found by the test redesign (PR #4; plan recoverable with `git show 34901f3:docs/future-plans/TEST_REDESIGN_PLAN.md`). Decide which side is right, fix the other, then write the owner test (see `docs/TEST_FEATURE_MAP.md`).

- **Balanced-view collapse:** it also collapses a leading run and counts thoughts as "actions" (`transcript-groups.ts`). Confirm the intent, then fix the code or the docs.
- **`delegate_task` effort:** `FEATURES.md` (section 10) says `effort` is capped `low|medium|high`, but `DELEGATE_TASK_EFFORTS` in `src/acp/mcp-server.ts` also accepts `xhigh`. Fix the doc, or the code if `xhigh` is a mistake.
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

- **Support Node 22** (P1 · S, reproduced): `package.json` requires Node `>=24` and CI runs only Node 24, but Ink 8 only needs 22. The built app started normally on Node 22.23.5. Set `engines` to `>=22` and add Node 22 to the CI matrix.
- **Launch options** (P1 · M, reproduced): `parseCliFlags` (`src/cli.ts`) knows only `--isolated`, `--process-per-session`, `--debug`, `--no-mouse`, `--help` and `--version`. Add `-c`/`--continue` (reopen the latest session here; `agy` and OpenTUI have it), `-r`/`--resume <id>` (Rust TUI, OpenTUI; `agy` uses `--conversation`), `--cwd <dir>` (Rust TUI), `--model`/`--effort`/`--mode` for one launch (`agy`), and `sgy "prompt"` to start with a prompt (`agy -i`). Keep exit code 2 for unknown flags. The 0.2.0 plan adds only `--cwd`, with a hand-written whole-token parser (`util.parseArgs` strict mode stops at the first error and non-strict swallows flag-looking values). Notes for **`-r`/`--resume <id>`**, cut from 0.2.0 after Codex's review (findings 7 to 9):
  - Skip `session/new`, find the id via `session/list` (the existing helper reads every page and copies `info.cwd` verbatim), fall back to an `open-sessions.json` row, then `session/load` with the stored cwd. Define precedence between a valid listed row and a usable cached row, tell a listing failure apart from a missing id, reject a missing or relative stored cwd before any RPC, and apply the picker's Builder eligibility (the picker hides Builders).
  - Extract only "load and restore saved settings" from `SessionsOverlay.tsx` (around `:224` and `:463`); lazy selection must keep its `stillWanted()` guard, and the cached Agents row has settings fallbacks the picker doesn't use. Test transcript replay, saved settings, advertised extra folders and no `session/new`; real-agy lookup and replay is a release check.
  - Errors: wrapping a `-32000` error drops its code, but login-like text still trips the startup auth classification (`startup-errors.ts`); report listing, loading and cwd-mismatch errors through a dedicated sanitized resume message. Hold `session/list` and `session/load` in PTY rows and assert exit 143, a cleared startup line and backend shutdown (see the SIGTERM bug in section 1).
  - Parser: decide `-rabc`, flag-looking ids and duplicates; print the exit hint `sgy --resume <id>` only for ids the parser accepts and a shell passes as one argument.
  - Cross-project ids (Codex's recommendation): follow the session's stored cwd when the id is given alone; with `--cwd` too, require both to resolve to the same project and reject a mismatch before loading.
  - `-c`/`--continue` and `--resume` with no id (the picker at launch) go with it.
- **Respect the launch folder** (P1 · M, reproduced): `resolveWorkspaceRoot` (`src/acp/workspace.ts`) maps the launch folder to the git toplevel, and `src/cli.ts` uses that as the session folder, so launching from `packages/api` opens the session at the repo root (a wider scope than chosen in a monorepo). Split the two ideas: the **session folder** is where the user launched, or `--cwd`; the **project root** is the git root, used to group sessions in `/resume` and the Agents view. Let `/new <dir>` open a session elsewhere, and offer a "start at repo root" setting for people used to the current behavior.
- **README install section is out of date:** `supergravity-cli` 0.1.0 is on npm, but `README.md` still says "recommended until published to npm" and "Once published to npm". Lead with `npm i -g supergravity-cli` and keep "from source" second.
- **Release process** (S): 0.1.0 was published by hand. The repo still has no git tags or GitHub releases, no `CHANGELOG.md` (the shipped batches in `ROADMAP.md` are most of the content) and only `ci.yml` as a workflow. Publish later versions from a tagged GitHub Actions workflow with npm provenance (`prepublishOnly` already runs typecheck, build and tests). The package also ships declaration and source-map files (`tsconfig.json` sets `declaration` and `sourceMap`, and `files` includes all of `dist`); drop them from the package.
- **GIF, demo mode and a comparison table** (P1 · M): the README now has screenshots (commit `30a9364`). Still missing: a short GIF at the top (two sessions running, one asks for approval, switch, approve); `sgy --demo`, which replays a scripted session with no login (the Rust TUI has one; `tests/helpers/fake-agy.ts` is a good start, and it can generate the screenshots too); and a short "Why not plain `agy`?" table that is honest that `agy` has rewind, voice and a diff viewer.

### 4.2 Parallel sessions

- **[85/100 | Medium] Talk to parent models while subagents or orchestrator builders run:** let the user chat with a parent or orchestrator model while it waits on delegated subagent or builder tasks, instead of queuing messages until the outer turn ends.
- **Worktree per session** (P1 · L): parallel sessions and the orchestrator's parallel builders all work in one folder, and file locking is a non-goal, so two agents editing one file can overwrite each other. Nothing in `src/` creates a worktree. The Rust TUI does it only for the workers it spawns, so doing it for ordinary sessions would put Supergravity ahead. First version: `/new --worktree [name]` plus a toggle in the `+ New session` picker; create the worktree in the state folder on a branch such as `sgy/<name>`; show the branch and changed-file count on the session's row; on close offer **keep**, **merge** or **discard**, never discarding uncommitted work without asking. Watch for ignored files (`.env`, `node_modules`) missing in a new worktree: offer an optional setup command and say so in the UI. It creates branches in the user's repo, so it must be opt-in. Cheaper step now: warn when two live sessions edit the same file (edit paths are already parsed). Done when two sessions can edit the same file at once and both results survive.
- **Git branch in the header** (P2 · S): the header shows only the folder name; the Rust TUI shows the branch. Essential once worktrees exist. Read `.git/HEAD` directly, handle worktrees (where `.git` is a file), and refresh after each turn.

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
- **PTY e2e test can type before raw mode** (minor, from the PR #6 review): in `tests/e2e/cli-process.test.ts`, the second wait in `waitForPrompt(proc, draft)` can pass on the terminal's own echo of the draft before Ink enables raw mode, so later keys may be cooked by the line discipline. Before sending keys, poll the PTY's termios until `ECHO` and `ICANON` are off.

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
- `formatChecklistSummary`, `summarizeToolActivity` and `systemGutter` still live in component files that `chat-virtual.ts` imports.

## 6. Needs a person at a real terminal

These can't be checked in a pty.

- Ctrl+V image paste on X11 (verified on Wayland).
- `Ctrl+S` in history search with terminal flow control, and `Alt+←`/`Alt+→` across terminals.
- Copy inside tmux (`load-buffer`, with `set-clipboard` and `allow-passthrough` on and off) and OSC 52 over SSH.
- The `Terminal too small` screen and header modes while resizing, and reduced motion in a live session.
- **[70/100 | Easy] macOS and Windows smoke checks** on macOS Terminal.app, macOS iTerm2 and Windows Terminal (PowerShell): `agy.cmd`/`agy.exe` launch, `%LOCALAPPDATA%\supergravity` state files, `WT_SESSION`/`iTerm.app` truecolor and the `Terminal.app` fallback, `Ctrl+V` text and image paste (`pbpaste`/`pngpaste`/`osascript`, PowerShell), `/copy` and drag-selection, drag-drop paths, OSC 8 `file://` links, and `Ctrl+C` twice for a clean exit and restore with no orphaned `agy` processes.

Already verified, so don't redo: on Konsole and Zed (Arch, Wayland), `Ctrl+V` image paste, dragging image files into the prompt (`[Image #N]` chip), the usage gradient in truecolor and 16-color (`COLORTERM= TERM=xterm sgy`), mouse wheel scrolling, clicking model art tiles, the footer at narrow and wide widths, `/resume` keeping model, effort and mode, `/config` default model with `/new`, the Agents view draft bar, the Konsole Kitty keyboard protocol (`Shift+Tab`, `Ctrl+Enter`, `Esc`, double `Ctrl+C`), and Konsole `Shift+Arrow` with `Ctrl+Shift+C` (in Zed, `Ctrl+Shift+C` is taken by Zed's `terminal::Copy`; `Ctrl+C` with a prompt selection copies without clearing the prompt). Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (L2 in `BUGS_FIXED.md`). 0.2.0 with real agy (12 December 2026): a long paste, `--cwd` to another folder, relative file creation landing in the session's folder, and `/resume` listing only the current folder's sessions.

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
- **[30/100 | Very Hard] Custom secure web remote-control UI:** our own web interface for remote control, replacing or supplementing `agy`'s, hosted from the user's PC and reachable from phones, with a strong focus on authentication, transport security and safe command exposure.
- **Later, from the TUI UX overhaul:** screen-reader or linear mode, mouse polish, a native-scrollback escape hatch, rebindable keys, a `Ctrl+S` draft stash, vim mode, a configurable status line, a command palette, `@path#L20-45` line ranges, inline dimmed queued prompts.

### 8.1 Liked in T3 Code

Features Joao liked in T3 Code and wants in Supergravity (recorded 12 December 2026). Unstructured and not assigned to a version.

- **MCP server for `sgy`:** outside agents (Claude Duet, Claude Code, Codex, any MCP client) connect over MCP to list, start, read, message and settle `sgy` agent sessions, so an outside agent can coordinate the work. `src/acp/mcp-server.ts` serves only the Orchestrator's Planner (`delegate_task`) today. Needs decisions on how a client authenticates and what it may do without a person, such as answering approvals.
- **Multiple agent providers:** run agents on Claude, Antigravity (`agy`) and Codex from the same TUI, choosing provider, model and approval mode per agent. This changes the product's scope: Supergravity is an ACP client for `agy` only, and section 9 lists "Support for every ACP agent" under "What not to copy". The owner has to revisit both, and the `agy`-specific invariants in `AGENTS.md` need a per-provider reading.
- **Remote control:** connect to a running `sgy` from a phone, with a good mobile UI, and from another computer. Overlaps the custom web remote-control UI idea above; `sgy` only wraps `agy remote-control` today. Authentication and transport security come first.
- **T3-style thread management:** one list of all agent threads with status, a worktree per thread, and marking a thread settled or archived when done. Overlaps the 0.3.0 plan (`../Plan/v0.3.0.md`): its §4 marks shared checkouts in the Agents view and §4b creates a worktree on request. Also overlaps "Worktree per session" in section 4.2. Not covered there: a worktree for every thread by default, settle and archive, and the worktree close flow (left for later in the plan's §12).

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
