# Pending

Remove items when their PR merges. Keep live checks in [Manual tests](../../MANUAL-TESTS.html) and shipped work in [Version history](../../PROJECT_SCOPE.md#version-history).

## 1. Custom Orchestrator

- **Complete the delegation baseline before changing routing.** In 0.8.5 and 0.8.7 Neon low discovered all three MCP tools, then stopped on `run_command` and Planner `call_mcp_tool` with `blocked_input` (exit 3). PR #22 (`212d711`) landed opt-in supervised shell and allowlisted MCP permission prompting (one-time 6-hex TTY challenge, Builder-only writes to `hello.txt`, fail-closed unattended runs) and interactive TTY passthrough in `verify:live`. During 0.11.0 verification, 10 of 11 live routes passed (including `headless-lifecycle` and `agy-probe`), while `orchestrator-eval` stopped with `blocked_input` (exit 3) on `step5-todo-readme` and `step5-celsius-cli`. Run `npm run eval:orchestrator -- --lifecycle` (or `npm run verify:live`) in an interactive terminal to finish the delegation baseline and repeat the [delegation checks](../../MANUAL-TESTS.html#orchestrator). Keep Custom Orchestrator experimental until at least 4 of 6 tasks and the explicit request reach a Builder.
- **Follow Joao’s routing rule.** After recording the baseline, remove the one-file exception from `delegate_task`. Builders edit files and run commands, even for small tasks. The Planner answers, plans and reviews. Track native `invoke_subagent` calls separately.

## 2. Reliability and release

- **Release 0.8.0.** Tag the verified commit and publish to npm with provenance when authorized. The package includes the 0.7.0 changes.
- **Async `history.json` writes.** Now that per-file state locking is in place (0.8.0), move `history.json` persistence off the synchronous prompt-submit path (or onto an append-only `.jsonl` log) so large histories never block input. (Planned in [0.10.0](../plans/0.10.0.md).)
- **0.9.0 optional AST policy follow-ups.** Two non-blocking P3 notes from PR #26's Round 7 approval in `tests/acp/subprocess-policy.test.ts`: switch sibling/branch fixtures to `afterEach` with default `true` factory flags (`clearBranch*(false)`), and optionally transfer ownership for unconditional overwrites of provably fresh `vi.hoisted` object results. (Planned in [0.10.0](../plans/0.10.0.md).)
- **Intermittent test flakes under full-suite load.** Observed during 0.8.1 and 0.8.3 verification on unchanged code (each passed in isolation): a timeout in the `--cwd` launch-folder PTY test (`tests/e2e/cli-process.test.ts`, whose failure did not log the last completed step or PTY output), an incomplete exact-cap listing in the `readdir` test and a workspace timeout failure at the second listing of `present.txt` (`tests/input/workspace-and-util.test.ts`), and an incomplete file index in the Agents history test. Capture step and PTY diagnostics on recurrence before adjusting any deadlines. (Diagnostics planned in [0.10.0](../plans/0.10.0.md).)
- **Manual terminal checks for shipped features.** Run the unticked real-terminal and real-`agy` checks in [Manual tests](../../MANUAL-TESTS.html) (including 0.11.0 OSC 0/2 tab title and OSC 9;4 progress bar rendering, tmux `allow-passthrough` notifications, and `Ctrl+_` / `Alt+1..9` key delivery across real terminals).
- **Queued deterministic guardrail PRs.** Follow-up structural guardrails after PR #28: `DraftSnapshot` nesting + `DraftStash` invariants, pure `prompt-queue-machine.ts` state machine extraction, branded `SafeDisplayText` for terminal-safe display boundaries, and `scripts/lib/guardrails-policy.ts` self-approval hardening (separate owner-reviewed PR).

## 3. Everyday use

- **[Launch options][launch].** Add `-c`/`--continue` for the latest session here and `-r`/`--resume <id>` for a specific session. Restore the saved folder and settings without creating a session. Follow with `--model`, `--effort`, `--mode` and `sgy "prompt"`. (Planned in [0.12.0](../plans/0.12.0.md).)
- **Terminals.** Offer a transcript dump to native scrollback. See the [input](../../MANUAL-TESTS.html#input), [tmux](../../MANUAL-TESTS.html#tmux) and [macOS and Windows](../../MANUAL-TESTS.html#platforms) checks. (Planned in [0.10.0](../plans/0.10.0.md).)

## 4. Parallel sessions

After the [isolation checks](../../MANUAL-TESTS.html#worktrees) pass, add `/new --worktree [name]` and a matching Agents row. Keep ordinary `/new` unchanged. Create `.sgy/worktrees/<name>` on a fresh `sgy/<name>` branch. If startup fails, keep the draft and any new checkout. [Joao’s design][worktrees] (Planned in [0.13.0](../plans/0.13.0.md).)

## 5. Decisions for Joao

- **[File checkpoints][restore].** Allow opt-in, local `/restore`? Preview each turn’s writes, preserve earlier edits, leave ambiguous files unselected and block restoration during active work in that checkout. Leave conversation history untouched. (Owner decision in [0.12.0](../plans/0.12.0.md).)
- **Approvals.** Add `y` for allow once and `n` for reject? Match by option kind and keep the 250 ms guard. (Deferred from 0.11.0; currently `1`–`9` only.)
- **Notifications.** Offer completion alerts for long turns when the session is hidden or the terminal is unfocused? (Deferred from 0.11.0; currently scoped to `waiting_approval`/`waiting_input`.)
- **Keys.** Should Ctrl+C close an open overlay and interrupt a running turn in chat? Keep ← for Agents on an empty prompt? (Deferred from 0.11.0.)
- **Layout.** Default to compact in small panes unless the user chose standard? This frees five chat rows at 80×24. (Owner decision in [0.10.0](../plans/0.10.0.md).)

## 6. Owner requests and ideas

- **Account identity.** If agy exposes a supported identity field, show it in Status and the full header. Keep it in memory and clear it on logout or account change. (Blocked on agy; [0.10.0](../plans/0.10.0.md) only updates Status copy from `Account: unavailable` to `Auth: active`.)
- **Multi-account support and quota-aware `delegate_task` auto-balancing.** Support multiple logged-in Antigravity accounts in `sgy` with an in-TUI add-account / login flow similar to T3 Code—letting users log in directly from Supergravity and keep adding named accounts, each backed by its own isolated `agy` state/config directory (staying policy-safe: only through supported `agy` commands/isolation, never reading tokens, the keyring or `~/.gemini/antigravity*`). Persist a lightweight snapshot of each account’s current quota/limit usage (from `agy usage --json`) and use it to auto-route Custom Orchestrator `delegate_task` calls across accounts to balance usage with less manual switching. Expose account management, routing preferences and the auto-balancing toggle in the TUI’s `/settings` config.
- **Detailed usage and token breakdown.** Upgrade `/stats` to give dashboard-level visibility into token usage (inspired by T3 Code’s Usage view): switchable time windows (`24h`, `7d`, `30d`, `90d`, `all`) and views (Tokens, Cost estimate, Limits); clear totals and proportional splits for processed tokens, cached input (read), cache write, uncached input, output, and thought tokens (already recorded in `stats.jsonl`), plus cache savings; daily trend chart and a ranked breakdown by model or day with share % and session counts. Prioritize understanding the different token types; estimated API-equivalent pricing is a secondary nice-to-have.
- Offer `/handoff [focus]` to start a fresh session with a user-reviewed summary. (Planned in [0.13.0](../plans/0.13.0.md).)
- Expose `sgy` sessions over MCP so external agents can list, start, read, message and settle them. Define authentication and approval limits first.
- Explore voice input.
- **Recommendation prompt generator.** Explore generating suggested prompts if feasible, without adding hidden overhead to sent prompts.
- Let users control `sgy` from phones and other computers through a secure, self-hosted web UI.
- **Very low priority.** Choose provider (Claude, Antigravity or Codex), model and approval mode per agent. This requires revisiting the current agy-only scope.

## 7. Blocked on agy

**Native subagents.** In the [timing check](../../MANUAL-TESTS.html#orchestrator) on agy 1.5.25, `invoke_subagent` reported completion before the parent returned `end_turn`. Recheck whether a native child can outlive that turn and whether ACP supports steering a busy parent. Keep follow-ups queued until release in the meantime.

Use `npm run probe` to compare advertised models, commands and capabilities against the 1.5.25 baseline. Watch for cross-process conversation updates, automatic compaction notices, accurate post-compact usage and [ACP exclusions](../../PROJECT_SCOPE.md#unsupported-commands-and-excluded-features).

[launch]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L76-L82
[worktrees]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L94-L100
[restore]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L108-L120
