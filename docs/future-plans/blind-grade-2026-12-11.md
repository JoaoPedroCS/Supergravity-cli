# Supergravity CLI (`sgy`): code review and competitive grade

- **Reviewer:** Opus 5.5; Fable was unavailable for usage credits
- **Date:** 11 Dec 2026
- **Commit reviewed:** `3b22c073525b8307e7da97cc0b4f8a1f14f6720f` (master, "Update the roadmap after merging the open PRs")
- **Scope:** all of `src/` (39.6k lines), `tests/` (30.5k lines), `scripts/`, `docs/`, README, AGENTS.md, CI config.

## Method, and what was and wasn't executed

- **Static reading** of the ACP layer (`transport`, `client`, `session-lifecycle`, `permissions`, `mcp-server`, `mcp-shim`, `orchestrator`), the store (`session-store`, `session-updates`, `session-transitions`, `session-title`, `tool-call-model`), the CLI entry and terminal restore, the sanitizer, the permission modal, markdown/link rendering, virtualization, config and debug log, plus samples of the test suite.
- **Executed (plain Node 22, no dependencies, in a scratch dir outside the repo):**
  - The `stripTerminalControls` regexes, copied verbatim, against escape edge cases and adversarial 400k–800k-char inputs. All ran in 4–6 ms, so they look linear.
  - The real `src/store/session-store.ts` and `src/util/diff.ts`, loaded with `--experimental-strip-types` and a `.js`→`.ts` resolve hook (they import no npm packages at runtime). This reproduced findings M1 and L5 and timed the diff fallback.
- **Not executed:** `npm test`, `tsc`, `npm run bench` and the TUI itself, because `node_modules` isn't installed and installing was out of scope. Nothing that needs React or Ink was rendered, so the visual and UX grades come from code and the repo's art assets, not from a live session. CI status on GitHub could not be read (the API refused access in this session).
- **Competitors:** checked only against official docs or pages fetched in this session (see Sources). Anything not on those pages is marked "not verified".

## Summary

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

## Findings by severity

There are no HIGH findings. The code is defensive throughout, and the issues below are gaps rather than systemic defects.

### MEDIUM

**M1. User-message text reaches the terminal without escape stripping.** Confidence: reproduced at the store level with a snippet; render path traced end to end.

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

**M2. The shipped CLI runs React's development build.** Confidence: traced. There is no `NODE_ENV` anywhere in `src/`, and the authors' own ROADMAP follow-up list says so. The slowdown was not measured here.

- **Where:** `src/cli.ts:349-367` dynamically imports `react` and `ink` with `NODE_ENV` unset.
- **Why it matters:** The development builds of React and the reconciler add validation work and warnings on every commit. This TUI re-renders on every coalesced stream flush across a large tree.
- **Fix:** Set `process.env.NODE_ENV ??= "production"` before the dynamic imports. Delete it from the env passed to agy (`transport.ts:254`, `agy-command.ts`) unless the user set it. `mergeEnv` already centralizes this. Then rerun `npm run bench` (it already measures streaming 500 chunks).

**M3. Any unhandled promise rejection kills the whole multi-session app.** Confidence: traced. I found no concrete trigger; every UI `void` call site I checked catches.

- **Where:** `src/cli.ts:555-556` routes `unhandledRejection` to `handleFatal`, which calls `process.exit(1)`. Calls such as `void loadPermissionModal()` (`src/ui/App.tsx:235-236`) and `void this.orchestrator.stop()` (`src/acp/client.ts:201`) have no `.catch`.
- **Why it matters:** One stray rejection, for example a failed lazy import after an upgrade under a running process, ends every parallel session's in-flight turn with no chance to save.
- **Fix:** Keep the fatal path for `uncaughtException`. For `unhandledRejection`, log it to the debug log and show the error banner instead of exiting. Add `.catch` to the two preloads.

### LOW

**L1. No SIGHUP handling and no Ctrl+Z suspend.** Confidence: traced in code. The consequence relies on Node's documented default for SIGHUP (terminate without `exit` handlers), which I did not re-fetch.

- **Where:** `src/cli.ts:552-556` installs only SIGINT and SIGTERM handlers.
- **Why it matters:** Closing the terminal window skips `statsStore.flushSync` and the graceful agy cancel and stop. agy and builders probably exit on stdin EOF, but that isn't guaranteed.
- **Fix:** Handle SIGHUP like SIGTERM. Ctrl+Z is listed as an open decision in ROADMAP. Claude Code and Gemini CLI both document it.

**L2. The crash-loop guard only counts crashes less than 5 s apart.** Confidence: suspected.

- **Where:** `src/acp/client.ts:76-77, 658-661`.
- **Why it matters:** If agy dies deterministically during the `session/load` replay and each respawn plus load takes more than 5 s, the counter resets to 1 each time, so the client respawns and replays forever.
- **Fix:** Count crashes per recovery attempt, or use a longer decaying window, for example 3 crashes in 60 s.

**L3. OSC 8 links hide their target.** Confidence: traced.

- **Where:** `src/ui/chat-markdown.tsx:159-167` (`formatLinkText`) shows only the label when hyperlinks are enabled.
- **Why it matters:** The label `[https://github.com/…](https://evil.example)` reads as the safe URL.
- **Fix:** When the label differs from the URL and looks like a URL or host, append the real host dimmed.

**L4. Bidi and zero-width characters are stripped or spelled out only in the permission modal.** Confidence: reproduced with the regex snippet (`U+202E` survives `stripTerminalControls`).

- **Where:** `permission-details.ts:79-91` handles them; the transcript doesn't.
- **Why it matters:** The transcript can visually reorder file names or commands in agent prose.
- **Fix:** Reuse `HIDDEN_FORMAT_RE` in the transcript path and mark matches visibly, as the modal does.

**L5. An 8-bit CSI split across chunks leaks its parameters as text.** Confidence: reproduced. Sending `"a\u009b3"` then `"1mb"` produced the visible text `"a31mb"`. This is cosmetic only.

- **Where:** `UNFINISHED_ESCAPE_RE` in `session-updates.ts:235-236` holds back only 7-bit `ESC` prefixes.
- **Fix:** Add `[\u009b\u009d]…$` alternatives to the hold-back regex.

**L6. The debug log is unbounded and never pruned.** Confidence: traced.

- **Where:** `src/acp/debug-log.ts:92-150`.
- **Why it matters:** The log is opt-in and created 0600 with `O_EXCL`, which is good. But it holds full prompts and tool output, and old logs pile up in the state dir.
- **Fix:** Cap the size, keep the last N logs, and print the path again on exit.

**L7. Large diffs fall back to "everything removed, everything added".** Confidence: reproduced. A 30k-line file with 3,000 scattered one-line edits produced 59,991 ops in about 40 ms. The bound protects responsiveness, but the preview is useless.

- **Where:** `src/util/diff.ts:16, 39, 72-77`.
- **Fix:** After the bound is hit, fall back to a patience or histogram diff over unique lines, or show stats only.

**L8. Process docs violate the repo's own rules.** Confidence: traced.

- **Where:**
  - `docs/TEST_REDESIGN_PLAN.md` (1,432 lines) says the redesign is done and that the file is to be deleted.
  - `docs/TEST_FEATURE_MAP.md` pins line numbers to old commit `5146ad6`.
  - README calls macOS and Windows "first-class … implemented in Batch 18", which is internal jargon.
- **Fix:** Fold in and delete the plan, drop the line numbers, and rewrite the README platform section.

### Suspected, unverified

- On Windows, `resolveAgySpawn` (`agy-command.ts:79-112`) doesn't skip relative `PATH` entries, so a `.` entry would resolve `agy.exe` from the current directory.
- `heldEscapes` is a module-level `Map` (`session-updates.ts:233`) shared by every `SessionStore` instance. It is cleaned on reset and remove, but this is a hidden global for tests and future multi-store use.
- Hidden planner keepalive turns (`orchestrator-reaper.ts:179-188`, opt-in) can collide with a user's Enter, so the user's prompt is queued behind a `"."` turn they can't see. The queue should cover this, but I did not trace it end to end.

## Areas in detail

### 1. Correctness and robustness: 7.0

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

### 2. TUI UX: 6.0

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

### 3. UI polish and visual design: 6.5 (not rendered; low confidence)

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

### 4. Performance: 6.0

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

### 5. Code quality and architecture: 7.5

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

### 6. Tests: 7.5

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

### 7. Docs and developer experience: 6.0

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

### 8. Feature set vs competitors: 5.5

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

### 9. Security and safety: 7.0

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

## Feature comparison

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

## Top 10 recommendations, by priority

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

## Sources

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
