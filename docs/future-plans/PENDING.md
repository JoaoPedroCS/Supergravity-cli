# Pending

Leftover items from plans that were mostly carried out and then deleted. Each item has enough context to act on later. Delete an item when it is done, and record the behavior in `PROJECT_SCOPE.md` (and a fix in `BUGS_FIXED.md`). Larger plans stay in their own file in this folder.

## From the test redesign (plan deleted; recover it with `git show 34901f3:docs/future-plans/TEST_REDESIGN_PLAN.md`)

The rewrite shipped (PR #4). These findings were left undecided. Each is a place where the code and the docs disagree, or where the code looks wrong; decide which side is right, then write the owner test (see `TEST_FEATURE_MAP.md`).

- **Ctrl+Backspace as `^H`:** VTE-style terminals send `\x08` for Ctrl+Backspace, and `PromptInput` deletes one character instead of a word. `FEATURES.md` promises word delete. Treat `\x08` as word delete, or document the limit. (No `\x08` handling was found in `src/ui/prompt-keys.ts` on 11 December 2026; reproduce first.)
- **OSC 52 under tmux:** `src/input/clipboard.ts` (~line 394) wraps OSC 52 in a DCS `tmux;` passthrough under `$TMUX`. tmux 3.3+ defaults drop the wrapped form but accept the raw one (verified in tmux 3.4). Emit raw OSC 52, or both. Check by hand with `set-clipboard` and `allow-passthrough` on and off (see `TEST_WATCHLIST.md`).
- **`TERM=dumb`:** `sgy` still enters the alternate screen and turns on mouse reporting (verified in tmux). Only color and hyperlink detection look at `TERM=dumb` (`theme.ts`, `terminal.ts`). Skip the alt screen and mouse for `TERM=dumb`, keeping the terminal-restore invariant.
- **Balanced-view collapse:** it also collapses a leading run and counts thoughts as "actions" (`transcript-groups.ts`). Confirm the intent, then fix the code or the docs.
- **`delegate_task` effort doc:** `FEATURES.md` line 76 says `effort` is capped `low|medium|high`, but `DELEGATE_TASK_EFFORTS` in `mcp-server.ts` also accepts `xhigh`. Fix the doc (or the code, if `xhigh` is a mistake).
- **`/config get|set` keys:** it accepts only 8 `orchestrator.*` keys (`slash-dispatch.ts`), while the docs imply any key. Fix the doc or extend the command.
- **Dead code:** `SessionStore.flushActive` and `isUnderRoot` are only called from tests; `computeToolDiffStats` (`permission-details.ts`) has no callers. Delete them with their tests, or find a use.
- **Concurrent writers can still lose updates:** `sessions.json` and `history.json` now re-read before writing, but two processes writing at the same instant can still collide (the review measured about 61–64% lost entries before the re-read fix). A lock file, or an append-only `.jsonl` like `stats.jsonl`, would close it. `ROADMAP.md` already lists asynchronous history writes as an open decision.
- **Test for the orchestrator bug D-504:** the Planner can still call native `invoke_subagent`. The bug is tracked in `ROADMAP.md` (Open Bugs); its test (`X-020` in `TEST_FEATURE_MAP.md`) comes with the fix.
