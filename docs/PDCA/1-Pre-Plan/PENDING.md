# Pending

Remove items when their PR merges. Keep live checks in [Manual tests](../../MANUAL-TESTS.html) and shipped work in [Version history](../../PROJECT_SCOPE.md#version-history).

## 1. Custom Orchestrator

- **Measure delegation first.** In 0.2.0, Neon delegated 0 of 6 small tasks to Hydrogen. Use the [delegation checks](../../MANUAL-TESTS.html#orchestrator) to check tool discovery, MCP handshake/version negotiation, invocation and routing. Label Custom Orchestrator experimental until at least 4 of 6 tasks and the explicit request reach a Builder, before adding README instructions.
- **Follow Joao’s routing rule.** After recording the baseline, remove the one-file exception from `delegate_task`. Builders edit files and run commands, even for small tasks. The Planner answers, plans and reviews. Track native `invoke_subagent` calls separately.
- **Keep live Planners connected.** Toggling orchestration off and on replaces the bridge and strands existing sessions. Show whether a Planner actually has the tool after reload or `/clear`.

## 2. Reliability and release

- **[Concurrent writes][writes].** Separate `sgy` processes can overwrite each other’s changes in `history.json`, `sessions.json` and `open-sessions.json`. Retry pending changes against fresh state without blocking input (or move `history.json` to an append-only `.jsonl` log like `stats.jsonl`). Fix this before making history writes asynchronous.
- **Version mismatch.** The package and CLI report 0.6.0 after the 0.7.0 merge. Align the version and lockfile, drop `.d.ts`/`.map` files from the published `dist/` tarball, add a `CHANGELOG.md`, publish a tagged npm release with provenance, and refresh and trim the README’s install steps, release notes and screenshots.

## 3. Everyday use

- **`/resume`.** Show newest first using `updatedAt`, with relative times and short IDs to break ties. Give failed listings a retry action instead of showing empty history.
- **[Launch options][launch].** Add `-c`/`--continue` for the latest session here and `-r`/`--resume <id>` for a specific session. Restore the saved folder and settings without creating a session. Follow with `--model`, `--effort`, `--mode` and `sgy "prompt"`.
- **Small panes.** At 54×14, show both quota percentages before reset times and give a focused `/diff` enough room for both sides of a replacement.
- **Agents view density.** On wide terminals (e.g. 120×36), use spare row width to show model, last activity/latest action, or token usage per session.
- **Input.** Guard `ask_question` against an Enter typed before the picker opens.
- **Terminals.** Skip mouse reporting and the alternate screen under `TERM=dumb`. Offer a transcript dump to native scrollback. See the [input](../../MANUAL-TESTS.html#input), [tmux](../../MANUAL-TESTS.html#tmux) and [macOS and Windows](../../MANUAL-TESTS.html#platforms) checks.

## 4. Parallel sessions

### 4.1 Shared checkouts

Warn in chat before the first prompt when another team shares the checkout. Today the warning appears only in Agents. `--isolated` gives sessions separate processes but leaves files shared.

### 4.2 Worktree creation

After the [isolation checks](../../MANUAL-TESTS.html#worktrees) pass, add `/new --worktree [name]` and a matching Agents row. Keep ordinary `/new` unchanged. Create `.sgy/worktrees/<name>` on a fresh `sgy/<name>` branch. If startup fails, keep the draft and any new checkout. [Joao’s design][worktrees]

## 5. Decisions for Joao

- **[File checkpoints][restore].** Allow opt-in, local `/restore`? Preview each turn’s writes, preserve earlier edits, leave ambiguous files unselected and block restoration during active work in that checkout. Leave conversation history untouched.
- **Approvals.** Add `y` for allow once and `n` for reject? Match by option kind and keep the 250 ms guard.
- **Notifications.** Offer completion alerts for long turns when the session is hidden or the terminal is unfocused?
- **Keys.** Should Ctrl+C close an open overlay and interrupt a running turn in chat? Keep ← for Agents on an empty prompt?
- **Layout.** Default to compact in small panes unless the user chose standard? This frees five chat rows at 80×24.

## 6. Owner requests and ideas

- **First launch.** Design a beautiful welcome screen with Supergravity’s model art and a live preview of themes, layout and accessibility settings. Let users revisit setup from `/config`.
- **Antigravity account and version.** Show the signed-in account and `agy` version in the header and together in `/config` → Status. Use only supported account data and show “unavailable” if `agy` omits it.
- Let users talk to the parent while subagents or Builders run.
- Show paths, change counts, aligned line numbers and clear omissions in inline diffs.
- Add a `$` skills picker. Hint at `@` files, `$` skills and `/` commands in the empty prompt. Send skills as advertised `/name` commands.
- Let `showHints` hide routine hints while keeping interrupts and notices visible.
- Offer `/handoff [focus]` to start a fresh session with a user-reviewed summary.
- Expose `sgy` sessions over MCP so external agents can list, start, read, message and settle them. Define authentication and approval limits first.
- Explore voice input.
- Let users control `sgy` from phones and other computers through a secure, self-hosted web UI.
- **Very low priority.** Choose provider (Claude, Antigravity or Codex), model and approval mode per agent. This requires revisiting the current agy-only scope.

## 7. Blocked on agy

**Native subagents.** In the [timing check](../../MANUAL-TESTS.html#orchestrator) on agy 1.5.25, `invoke_subagent` reported completion before the parent returned `end_turn`. Recheck whether a native child can outlive that turn and whether ACP supports steering a busy parent. Keep follow-ups queued until release in the meantime.

Add `npm run probe` to compare advertised models, commands and capabilities against the 1.5.25 baseline. Watch for cross-process conversation updates, automatic compaction notices, accurate post-compact usage and [ACP exclusions](../../PROJECT_SCOPE.md#unsupported-commands-and-excluded-features).

[writes]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L34-L39
[launch]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L76-L82
[worktrees]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L94-L100
[restore]: https://github.com/JoaoPedroCS/Supergravity-cli/blob/894e027dfb73cdf8285d8bdc535fbc78e474cbcb/docs/PDCA/1-Pre-Plan/PENDING.md?plain=1#L108-L120
