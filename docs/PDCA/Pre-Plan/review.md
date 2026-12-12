# Reviews

Two reviews that feed `PENDING.md`: the v0.2.0 TUI review (**TUI** IDs, priority) and the blind grade of 11 December 2026 (**Grade** IDs). **Extra** IDs are asks the blind grade made outside its numbered findings. Findings are split into five batches, one per minor version, most severe first. The rest of each review follows the batches.

## Batches

Sized by estimated difficulty in relative points (about 1 small, 3 medium, 8 large), not by count. These are estimates; re-check each finding against the code before planning it.

| Batch | Version | Theme | Findings | Points |
| --- | --- | --- | --- | --- |
| 1 | 0.3.0 | Visibility and safety of concurrent work | TUI H1, TUI H2, TUI H3, TUI H4, Grade M1, Grade M2, Grade M3, TUI M1, TUI M4 | 22 |
| 2 | 0.4.0 | Reviewing and recovering changes; process lifecycle | TUI H5, TUI H6, Grade L1, Grade L2 | 23 |
| 3 | 0.5.0 | Everyday friction and transcript safety | TUI M2, TUI M3, TUI M5, TUI M6, Grade L3, Grade L4, Grade L5, Grade L6 | 23 |
| 4 | 0.6.0 | Editor, shell, tooling and loose ends | TUI L1, Grade L7, Grade L8, Grade S1, Grade S2, Grade S3, Extra E5, Extra E1 | 21 |
| 5 | 0.7.0 | Engineering health and polish | Extra E2, Extra E3, Extra E4, Extra E6, Extra E7, Extra E8, Extra E9, Extra E10 | 23 |

Not batched: vim mode (noted in area 2, never recommended) and the gaps ACP or policy rules out (area 8).

## Batch 1: 0.3.0

### TUI H1. Expanded diffs hide changes and give a misleading shortcut

*Points: 3*

Send a completed edit tool call adding 250 lines. In the detailed transcript the preview showed eight lines. Ctrl+O showed 200 and still offered Ctrl+O to reveal the remaining 50. Pressing it again returned to eight lines. This finding concerns the transcript preview, not the permission modal.

**Fix and verify.** Stop offering expansion once the preview reaches its cap. Provide a paged view of the retained diff and clearly identify any content omitted upstream. Check that line 250 is reachable for this fixture and that closing the viewer restores the scroll position.

See `src/ui/ToolCallRow.tsx` (`resolveInlineDiffMaxLines`, `diffOmittedText`), `src/ui/permission-details.ts` and `src/store/tool-call-model.ts`.

### TUI H2. Long tool output can hide the failure summary

*Points: 3*

`previewLines` keeps the first 200 nonempty lines in expanded mode. Output rows also truncate long lines horizontally. A failing test run can lose its final diagnostic from the visible transcript.

**Improve and verify.** Show an omission count, preserve the tail on failures and offer a scrollable view of retained output. Test with a unique failure message on line 251 and a long command whose distinguishing argument is at the end.

See `src/ui/ToolCallRow.tsx` (`previewLines`, `toolResultLines` and the output row renderer).

### TUI H3. File mentions report false negatives in large repositories

*Points: 3*

In a temporary Git repository with 10,000 numbered files and `z-last.ts`, Git listed the final file but typing `@z-last.ts` produced “No files match”. The initial index stops at 10,000 entries, including directories. The dropdown cannot tell a partial index from a complete one.

**Fix and verify.** Track whether indexing finished. On a miss in a partial index, run a bounded query against the current session folder or indicate that results are incomplete. Verify that an exact match beyond the cap is discoverable and a late result cannot appear after switching folders.

See `src/input/workspace-files.ts` and `src/ui/use-prompt-dropdown.ts`.

### TUI H4. Concurrent sessions can edit the same working tree

*Points: 8*

`--isolated` gives each session an agy process. Two sessions opened in the same checkout still share files. One can test or overwrite another’s unfinished work. No overwrite was reproduced during this review.

**Improve and verify.** Show the branch and working directory in Agents, flag sessions sharing a checkout and offer an optional separate Git worktree for new work. Keep parallel execution available. Verify that two sessions in different worktrees of the same repository do not trigger a shared-checkout warning.

See `src/cli.ts`, `src/acp/workspace.ts` and `src/ui/app/SessionsOverlay.tsx`.

### Grade M1. User-message text reaches the terminal without escape stripping.

*Points: 1*

Confidence: reproduced at the store level with a snippet; render path traced end to end.

- **Where:**
  - Text enters the store unchanged in three places:
    - `src/store/session-updates.ts:175-216` (`userMessageChunk`) appends `u.content.text` as-is.
    - `src/store/session-transitions.ts:154-171` (`applyBeginTurn`) stores `userText` as-is.
    - `src/acp/orchestrator.ts:720` passes the model-written `delegate_task` `task` string to `sendPrompt`, which reaches `beginTurn`.
  - It is printed in three places:
    - `src/ui/ChatEntryView.tsx:348-361` prints it as `<Text bold>{displayText}</Text>`.
    - `Header.tsx:158-163` and `AgentsSessionList.tsx:120-126` print it through `firstPrompt` → `resolveSessionDisplayTitle` → `collapseAndTruncatePrompt` (`session-title.ts:101-102`), which only collapses whitespace.
- **Why it matters:** Every other untrusted string is stripped, either at store entry (agent chunks, titles, plans, diffs, tool results) or at render time (tool rows, permission modal). AGENTS.md calls `stripTerminalControls` "the one stripper for untrusted text". The snippet stored `"hi \u001b]52;c;cHduZWQ=\u0007\u001b[2J"` (an OSC 52 clipboard write followed by a screen clear) and a hidden OSC 8 link unchanged. The same run turned an agent chunk carrying OSC 52 into `"agent "`.
- **Realistic sources:**
  - Replayed history from another client's sessions (`session/load`).
  - With the opt-in orchestrator, a prompt-injected planner writing a `delegate_task` task. That text shows in the builder's bubble and, until agy sends a title, in its Agents-view row. Trail of Bits documents this attack class against coding agents (screen clears, overwrites, deceptive links).
- **Not executed:** Ink rendering itself. The codebase's own render-time stripping elsewhere shows it treats Ink as a pass-through.
- **Fix:**
  - Apply `stripTerminalControls(…, { keepLayout: true })` in `userMessageChunk` and `applyBeginTurn`, and in `collapseAndTruncatePrompt` as a belt-and-braces step.
  - Add rows to the existing "agent text reaching the store is free of terminal escapes" table in `tests/store/session-store.test.ts` (about line 1709) for `user_message_chunk` and `beginTurn`.

### Grade M2. The shipped CLI runs React's development build.

*Points: 0*

**Status:** shipped in 0.2.0 (`src/react-runtime.ts`); nothing left to build beyond the re-bench (see E4).

Confidence: traced. There is no `NODE_ENV` anywhere in `src/`, and the authors' own ROADMAP follow-up list says so. The slowdown was not measured here.

- **Where:** `src/cli.ts:349-367` dynamically imports `react` and `ink` with `NODE_ENV` unset.
- **Why it matters:** The development builds of React and the reconciler add validation work and warnings on every commit. This TUI re-renders on every coalesced stream flush across a large tree.
- **Fix:** Set `process.env.NODE_ENV ??= "production"` before the dynamic imports. Delete it from the env passed to agy (`transport.ts:254`, `agy-command.ts`) unless the user set it. `mergeEnv` already centralizes this. Then rerun `npm run bench` (it already measures streaming 500 chunks).

### Grade M3. Any unhandled promise rejection kills the whole multi-session app.

*Points: 2*

Confidence: traced. I found no concrete trigger; every UI `void` call site I checked catches.

- **Where:** `src/cli.ts:555-556` routes `unhandledRejection` to `handleFatal`, which calls `process.exit(1)`. Calls such as `void loadPermissionModal()` (`src/ui/App.tsx:235-236`) and `void this.orchestrator.stop()` (`src/acp/client.ts:201`) have no `.catch`.
- **Why it matters:** One stray rejection, for example a failed lazy import after an upgrade under a running process, ends every parallel session's in-flight turn with no chance to save.
- **Fix:** Keep the fatal path for `uncaughtException`. For `unhandledRejection`, log it to the debug log and show the error banner instead of exiting. Add `.catch` to the two preloads.

### TUI M1. Agents drafts bypass persistent prompt history

*Points: 1*

Submit a prompt from Agents to start a session, then send another from the main composer. Both reached fake agy. Only the second appeared in `history.json`. The first remained in the session transcript.

**Fix and verify.** Use the same workspace history recording path for both composers. In a fresh session in the same folder, confirm Ctrl+R finds both prompts once, in order, without reopening the original transcript.

See `src/ui/app/use-agents-draft.ts`, `src/ui/app/use-prompt-submission.ts` and `src/store/local-history.ts`.

### TUI M4. Inherited NO_COLOR breaks display tests

*Points: 1*

On Node 24.22.3, `NO_COLOR=1 npm test` produced 10 failures across `tests/ui/chrome-and-layout.test.tsx` and `tests/e2e/tui-acp.test.tsx`. With `env -u NO_COLOR npm test`, 2,158 passed and 3 were skipped. Type checking passed. This establishes an environment-sensitive test failure, not a confirmed runtime rendering defect.

**Fix and verify.** Explicitly set and restore the color environment for tests that depend on it. Keep dedicated no-color coverage and run the suite under both environments.

## Batch 2: 0.4.0

### TUI H5. No built-in way to review all working-tree changes

*Points: 8*

Inline tool previews make users reconstruct the result of a multi-file task from individual calls. They cannot reliably identify edits from other sessions or the user.

**Improve and verify.** Add a read-only `/diff` browser with file and hunk navigation. Distinguish staged, unstaged and untracked changes. Label the view as working-tree changes unless attribution is available. Check a file with both staged and unstaged hunks, a rename, a deletion and a non-Git folder.

See `src/ui/slash-commands.ts`, `src/ui/app/slash-dispatch.ts` and `src/ui/ToolCallRow.tsx`.

### TUI H6. No turn-based recovery for file edits

*Points: 10*

Forking or reloading a conversation does not restore files. After a bad refactor, users may need to separate that turn’s edits from earlier uncommitted changes manually.

**Improve and verify.** Explore before-and-after snapshots with a selective restore preview. Preserve pre-existing edits and flag conflicting changes made after the turn. Test with an already dirty file, an agent edit and a later user edit to the same file. Leave agy history untouched.

### Grade L1. No SIGHUP handling and no Ctrl+Z suspend.

*Points: 3*

Confidence: traced in code. The consequence relies on Node's documented default for SIGHUP (terminate without `exit` handlers), which I did not re-fetch.

- **Where:** `src/cli.ts:552-556` installs only SIGINT and SIGTERM handlers.
- **Why it matters:** Closing the terminal window skips `statsStore.flushSync` and the graceful agy cancel and stop. agy and builders probably exit on stdin EOF, but that isn't guaranteed.
- **Fix:** Handle SIGHUP like SIGTERM. Ctrl+Z is listed as an open decision in ROADMAP. Claude Code and Gemini CLI both document it.

### Grade L2. The crash-loop guard only counts crashes less than 5 s apart.

*Points: 2*

Confidence: suspected.

- **Where:** `src/acp/client.ts:76-77, 658-661`.
- **Why it matters:** If agy dies deterministically during the `session/load` replay and each respawn plus load takes more than 5 s, the counter resets to 1 each time, so the client respawns and replays forever.
- **Fix:** Count crashes per recovery attempt, or use a longer decaying window, for example 3 crashes in 60 s.

## Batch 3: 0.5.0

### TUI M2. Agents drafts lack the main editor’s controls

*Points: 4*

The draft bar appends text and deletes from the end. It lacks in-place cursor editing, word navigation, history search, file completion and image attachments. Multiline pasted text appears on one row.

**Improve and verify.** Share editing behavior with the main composer. Check that users can correct a typo in the middle of a draft, complete a file path relative to the launch folder and still navigate sessions when the draft is empty.

See `src/ui/AgentsDraftBar.tsx` and `src/ui/PromptInput.tsx`.

### TUI M3. Long transcripts are difficult to search and navigate

*Points: 6*

Ctrl+R searches prompts. Ctrl+O expands several categories across the transcript. Finding one old error or edit can require scrolling through unrelated output.

**Improve and verify.** Add transcript search, next and previous matches, jumps to failures or edits, and per-call expansion. Test a match outside the rendered window and verify that leaving search restores the previous position. Consider bookmarks and transcript export separately.

See `src/ui/ChatStream.tsx`, `src/ui/chat-virtual.ts` and `src/ui/shortcuts.ts`.

### TUI M5. Header and input take nine rows at 80×24

*Points: 3*

The five-row header, three-row composer and one-row footer leave 15 rows for conversation before activity and queue indicators. Agents also uses nested borders.

**Improve and verify.** Offer compact chrome independently of transcript detail. Compare usable rows at 80×24 and narrower split panes. Keep permission mode, session identity and pending approvals visible.

### TUI M6. Shortcuts are difficult to discover

*Points: 3*

At 80×24, the first help screen showed nine commands with 54 more rows below. Queue editing, interrupt-and-send and transcript expansion are easy to miss.

**Improve and verify.** Make help searchable across command names, shortcuts and action descriptions. Verify that searching for “queue” reveals the relevant editing and resume actions.

See `src/ui/HelpOverlay.tsx` and `src/ui/shortcuts.ts`.

### Grade L3. OSC 8 links hide their target.

*Points: 2*

Confidence: traced.

- **Where:** `src/ui/chat-markdown.tsx:159-167` (`formatLinkText`) shows only the label when hyperlinks are enabled.
- **Why it matters:** The label `[https://github.com/…](https://evil.example)` reads as the safe URL.
- **Fix:** When the label differs from the URL and looks like a URL or host, append the real host dimmed.

### Grade L4. Bidi and zero-width characters are stripped or spelled out only in the permission modal.

*Points: 2*

Confidence: reproduced with the regex snippet (`U+202E` survives `stripTerminalControls`).

- **Where:** `permission-details.ts:79-91` handles them; the transcript doesn't.
- **Why it matters:** The transcript can visually reorder file names or commands in agent prose.
- **Fix:** Reuse `HIDDEN_FORMAT_RE` in the transcript path and mark matches visibly, as the modal does.

### Grade L5. An 8-bit CSI split across chunks leaks its parameters as text.

*Points: 1*

Confidence: reproduced. Sending `"a\u009b3"` then `"1mb"` produced the visible text `"a31mb"`. This is cosmetic only.

- **Where:** `UNFINISHED_ESCAPE_RE` in `session-updates.ts:235-236` holds back only 7-bit `ESC` prefixes.
- **Fix:** Add `[\u009b\u009d]…$` alternatives to the hold-back regex.

### Grade L6. The debug log is unbounded and never pruned.

*Points: 2*

Confidence: traced.

- **Where:** `src/acp/debug-log.ts:92-150`.
- **Why it matters:** The log is opt-in and created 0600 with `O_EXCL`, which is good. But it holds full prompts and tool output, and old logs pile up in the state dir.
- **Fix:** Cap the size, keep the last N logs, and print the path again on exit.

## Batch 4: 0.6.0

### TUI L1. No configurable keybindings or external prompt editor

*Points: 4*

**Decided** (Decided by Joao, 12 December 2026): yes to the external editor. `Ctrl+G` opens `$VISUAL`/`$EDITOR` and force-send moves to the `Ctrl+X Ctrl+S` chord, as in Claude Code. Configurable keybindings were not part of the decision.

Consider remappable shortcuts and an editor action using `VISUAL` or `EDITOR`. Check for conflicting bindings, update help from the active bindings and return edited text to the composer without sending it. Preserve the draft if launching the editor fails.

### Grade L7. Large diffs fall back to "everything removed, everything added".

*Points: 3*

Confidence: reproduced. A 30k-line file with 3,000 scattered one-line edits produced 59,991 ops in about 40 ms. The bound protects responsiveness, but the preview is useless.

- **Where:** `src/util/diff.ts:16, 39, 72-77`.
- **Fix:** After the bound is hit, fall back to a patience or histogram diff over unique lines, or show stats only.

### Grade L8. Process docs violate the repo's own rules.

*Points: 1*

**Status:** partly stale: `docs/TEST_REDESIGN_PLAN.md` is gone. Check the other two bullets.

Confidence: traced.

- **Where:**
  - `docs/TEST_REDESIGN_PLAN.md` (1,432 lines) says the redesign is done and that the file is to be deleted.
  - `docs/TEST_FEATURE_MAP.md` pins line numbers to old commit `5146ad6`.
  - README calls macOS and Windows "first-class … implemented in Batch 18", which is internal jargon.
- **Fix:** Fold in and delete the plan, drop the line numbers, and rewrite the README platform section.

### Grade S1. Windows relative `PATH` entries (suspected, unverified)

*Points: 1*

On Windows, `resolveAgySpawn` (`agy-command.ts:79-112`) doesn't skip relative `PATH` entries, so a `.` entry would resolve `agy.exe` from the current directory.

### Grade S2. `heldEscapes` is a hidden global (suspected, unverified)

*Points: 1*

`heldEscapes` is a module-level `Map` (`session-updates.ts:233`) shared by every `SessionStore` instance. It is cleaned on reset and remove, but this is a hidden global for tests and future multi-store use.

### Grade S3. Hidden keepalive turns can queue a user prompt (suspected, unverified)

*Points: 2*

Hidden planner keepalive turns (`orchestrator-reaper.ts:179-188`, opt-in) can collide with a user's Enter, so the user's prompt is queued behind a `"."` turn they can't see. The queue should cover this, but I did not trace it end to end.

### Extra E5. Local `!` shell mode and a native-scrollback dump

*Points: 5*

Run `!` commands locally without injecting output into context, and dump to native scrollback like Claude Code's `[`. From areas 2 and 8 and recommendation 6. 

**Decided** (Decided by Joao, 12 December 2026): yes to `!` shell mode, run locally and never sent to agy.

### Extra E1. Lint, stricter types and a coverage gate

*Points: 4*

Add ESLint or Biome and a formatter, enable `noUncheckedIndexedAccess` (214 non-null assertions today) and add a coverage gate in CI. From blind grade areas 5 and 6 and recommendation 8.

## Batch 5: 0.7.0

### Extra E2. Property tests and shorter scenario tests

*Points: 3*

Add property or fuzz tests for the sanitizer and markdown parser covering every store ingress, and split the long multi-behavior tests (for example `tui-acp.test.tsx:101`). From areas 6 and 9 and recommendation 8.

### Extra E3. Split `App.tsx` and near-cap files

*Points: 4*

Split `App.tsx` (905 lines, 54 hook calls) into controller and view; `chat-selection.ts` (914) and `PromptInput.tsx` (812) are also near the cap. From area 5.

### Extra E4. Async history writes and recorded benchmarks

*Points: 3*

Write `history.json` asynchronously, record bench numbers in CI on a fixed runner, and publish green CI and bench output. From areas 1 and 4. The write race is tracked in `PENDING.md` section 1.

### Extra E6. Light and colorblind themes and consistent hints

*Points: 6*

Add a light theme and a daltonized theme, fix `borderSubtle` contrast and style key hints consistently. From area 3 and recommendation 10. 

**Decided** (Decided by Joao, 12 December 2026): yes to a light theme, plus a colorblind (daltonized) theme alongside it.

### Extra E7. Orchestrator section in the README

*Points: 1*

Add it. From area 7 and recommendation 9, which also asked for npm publishing and README screenshots; both are done.

### Extra E8. `@path#Lx-y` line ranges

*Points: 2*

Support line ranges in file mentions, locally, with no prompt overhead. From area 8.

### Extra E9. Hard-coded model catalog will drift

*Points: 2*

`src/domain/models.ts` hard-codes models that change with agy releases. From area 5.

### Extra E10. One MCP bridge token for all sessions

*Points: 2*

An authenticated shim can claim any session ID. Low risk, since both ends are agy-spawned. From area 9.

## Context: v0.2.0 TUI review

Reviewed `feat/v0.2.0` at `ef22b10` against `origin/master`. Findings describe the app at that revision. Their presence here does not establish that the branch introduced them.

The review used source inspection, the automated suite and a Linux terminal with fake agy responses. Live agy and native Windows behavior remain unverified.

### Triage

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

### Suggested first pass

Start with H1’s misleading hint, H3’s incomplete-index reporting, M1 and M4. These are independently reproducible. Scope the full diff viewer, workspace isolation and restoration separately so each gets its own verification plan.

## Context: blind grade (Supergravity CLI code review and competitive grade)

- **Reviewer:** Opus 5.5; Fable was unavailable for usage credits
- **Date:** 11 Dec 2026
- **Commit reviewed:** `3b22c073525b8307e7da97cc0b4f8a1f14f6720f` (master, "Update the roadmap after merging the open PRs")
- **Scope:** all of `src/` (39.6k lines), `tests/` (30.5k lines), `scripts/`, `docs/`, README, AGENTS.md, CI config.

### Method, and what was and wasn't executed

- **Static reading** of the ACP layer (`transport`, `client`, `session-lifecycle`, `permissions`, `mcp-server`, `mcp-shim`, `orchestrator`), the store (`session-store`, `session-updates`, `session-transitions`, `session-title`, `tool-call-model`), the CLI entry and terminal restore, the sanitizer, the permission modal, markdown/link rendering, virtualization, config and debug log, plus samples of the test suite.
- **Executed (plain Node 22, no dependencies, in a scratch dir outside the repo):**
  - The `stripTerminalControls` regexes, copied verbatim, against escape edge cases and adversarial 400k–800k-char inputs. All ran in 4–6 ms, so they look linear.
  - The real `src/store/session-store.ts` and `src/util/diff.ts`, loaded with `--experimental-strip-types` and a `.js`→`.ts` resolve hook (they import no npm packages at runtime). This reproduced findings M1 and L5 and timed the diff fallback.
- **Not executed:** `npm test`, `tsc`, `npm run bench` and the TUI itself, because `node_modules` isn't installed and installing was out of scope. Nothing that needs React or Ink was rendered, so the visual and UX grades come from code and the repo's art assets, not from a live session. CI status on GitHub could not be read (the API refused access in this session).
- **Competitors:** checked only against official docs or pages fetched in this session (see Sources). Anything not on those pages is marked "not verified".

### Summary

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

### Findings by severity

There are no HIGH findings. The code is defensive throughout, and the issues below are gaps rather than systemic defects.

### Areas in detail

#### 1. Correctness and robustness: 7.0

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

#### 2. TUI UX: 6.0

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
- Alternate screen only, with no route to native scrollback. Claude Code documents `[` to dump to scrollback; the ROADMAP lists it as "later".
- The ROADMAP admits several of these: inconsistent key hints, no type-ahead guard on `ask_question`, `Ctrl+C` in overlays arming exit.

**+1 point:** add `$EDITOR` (with Ctrl+G freed), `!` local shell mode and Ctrl+Z.

#### 3. UI polish and visual design: 6.5 (not rendered; low confidence)

**Evidence for:**
- Per-model themes and a semantic palette (`theme.ts`, `semantic-colors.ts`).
- Truecolor, ANSI16 and `NO_COLOR` tiers that keep bold and inverse.
- A zero-dependency syntax highlighter (`syntax-highlight.ts`), GFM tables that stack on narrow widths, and `Thought for Ns` grouping.
- Synchronized-output resize coalescing (`terminal.ts`).
- High-quality pixel model art (`Mascot-look/models/gallery-big.png`, `src/mascot`).

**Against:**
- No light, daltonized or high-contrast palettes, and `borderSubtle` contrast is under 3:1 (all in the ROADMAP).
- No screenshots anywhere, so a user can't judge it before installing.

**+1 point:** a light/high-contrast palette, consistent hint styling, and README screenshots or a GIF.

#### 4. Performance: 6.0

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
- `history.json` is rewritten synchronously on submit (ROADMAP).
- The PROJECT_SCOPE memory figures (~274 MB peak) are self-reported and I didn't re-measure them.

**+1 point:** fix M2, add async history writes, and record bench numbers in CI on a fixed runner.

#### 5. Code quality and architecture: 7.5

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

#### 6. Tests: 7.5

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

#### 7. Docs and developer experience: 6.0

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

#### 8. Feature set vs competitors: 5.5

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

#### 9. Security and safety: 7.0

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

### Feature comparison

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

### Top 10 recommendations, by priority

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

### Sources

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
