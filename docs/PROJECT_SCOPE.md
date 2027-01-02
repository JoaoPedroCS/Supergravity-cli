# Supergravity — Scope, Decisions and History

What sgy is, what it refuses to be and why, then what each version shipped and what bit us. Invariants are in `AGENTS.md`; the per-feature checklist with its tests is in [TEST_FEATURE_MAP.md](./TEST_FEATURE_MAP.md); fix commits are in `git log`; open work is in [workflow/define/PENDING.md](./workflow/define/PENDING.md) and future versions in `workflow/plans/`. The full behavior spec this file replaced is at `git show 6ea57f7:docs/PROJECT_SCOPE.md`.

## Scope

**What it is:** a Claude Code-style TUI (`sgy`, package `supergravity-cli`, formerly Anti-Friction) for Google's **unmodified** `agy acp` (Antigravity CLI 1.5.0+), over ACP JSON-RPC on stdio. It adds keyboard-first pickers and approvals, parallel background sessions, token/context/quota visibility, images, per-model art and an opt-in orchestrator.

**What it is not, and why:**
| Not | Why |
|---|---|
| A new agent loop, context manager or prompt layer | agy already does this; sgy must stay a thin client so agy updates just work |
| A source of extra tokens (no wrapper text, no `systemPrompt.append`) | Every added word costs tokens on every turn; pickers use `session/set_model` / `set_config_option` |
| An fs/terminal service for the agent (`clientCapabilities: {}`) | agy has its own tools; adding capabilities changes agy's behavior |
| A reader of agy tokens, keyring or `~/.gemini/antigravity*` | Privacy and agy policy. Only `agy usage --json` (30 s timeout, 1 MiB cap, one in flight, polled every 5 min with a 1-min floor after a turn, off with `/quota off`) and `agy remote-control` (30 s, 64 KiB cap) are called |
| An in-TUI login | Login stays CLI-only (`agy acp --login`) |
| A file locker between sessions | Out of scope; parallel sessions share the folder (0.3.0 shows `⚠ shared` instead) |
| Something that sends unknown `/text` to agy | Only commands agy advertised reach it; a path like `/etc/hosts …` is a prompt |

**Stack:** Node 22.15+ (CI: 22.15.0 floor, latest 22 and 24; review before Node 22 EOL on 30 April 2027, changing `engines.node`, the `@types/node` pin and the CI floor job together), TypeScript 7 (ESM), React 19, Ink 8, `@agentclientprotocol/sdk` 2.12+ (`unstable` `client()`, `ndJsonStream`), `pngjs` (build-time sprites only), vitest.

**Architecture:** one `agy acp` process shared by all sessions, multiplexed by `sessionId`, with an external `SessionStore` outside React. `--isolated` opts in to agy's `--process-per-session`. The client spawning N processes was rejected: about 2.5× the RAM and session creation about 100× slower.

| Mode | Memory | Session start |
|---|---|---|
| Shared (default) | about 274 MB peak; +12 ms per extra session | about 1.2 s for the 1st |
| `--process-per-session` | about 183 MB front + about 249 MB per worker | about 1.3 s each |

## Verified agy baseline (1.5.25) and its traps
- **`initialize`:** `loadSession`; `sessionCapabilities` resume, close, load, list, fork, additionalDirectories; `promptCapabilities` `image: true`, `audio: false`, `embeddedContext: true`; `auth.logout`; `_meta.antigravity.tier` (also on new/load/fork).
- **`session/new`:** `availableModels` lists expanded (model, effort) pairs; modes `default`, `accept-edits`, `auto`, `plan`; `configOptions` `model` (8 base models incl. Orchestrator presets Neon, Carbon, Argon), `thought_level` (low to xhigh, omitted for presets, no Planner/Executor controls over ACP), `mode`. Then `available_commands_update` (flat `{ name, description }`, no source) and `usage_update`.
- **Model catalog update (agy 1.5.28).** The [session/new capture](../tests/fixtures/acp/models-1.5.28.json) lists Gemini Helium (`gemini-helium`) with low, medium, high and xhigh effort. Switching models can carry over the previous effort, so Supergravity leaves the default unlabeled. Helium uses the Gemini quota pool and a teal He tile. The capture omits the Argon preset. Keep its older ID recognizable and retain the 1.5.25 source for preset roles.
- **`session/prompt`** returns `stopReason` and `usage` (input, output, cachedRead, cachedWrite, thought, total).
- **Traps:**
  - `/compact` reports the summarization call's usage during its turn (often ≥ before); the reduced count arrives only on the next turn. sgy says "context updates on next turn" instead of lying.
  - **Stale cache:** a running `agy acp` caches conversations; `session/load`/`resume` never see turns from another agy process. Only a fresh process (`/restart`) does.
  - `ask_question` is not ACP elicitation: a `tool_call` named `ask_question` set to `pending`, numbered choices as text, then `end_turn`.
  - A failing command reports `status: completed` with a nonzero `rawOutput.exit_code`. sgy treats any nonzero exit as failed (so `grep` with no match shows failed).
  - Checklists arrive as `update_steps` tool calls, not ACP `plan`. Subagents use `invoke_subagent` (`args.Role`, `args.TypeName`).
  - `/model` and `/mode` are native-TUI-only, not advertised. Quota is not on ACP; `agy usage --json` (1.5.22+) has it.
  - agy runs an advertised `/command` even from text after an image (`[Image #1] /compact` dropped the image), so sgy refuses slash commands with images.
  - Plain `@path` text works for mentions with no wrapper; ACP session IDs equal `agy --conversation <id>`.

## Rulings
| Ruling | Why | Cost |
|---|---|---|
| Clearing input with Ctrl+C doesn't count toward exit | A habitual double-tap can't lose a draft and quit | One extra press |
| Only path-like pastes become images | A filename in text isn't an attachment | Multi-file drops arrive as text |
| Image chips are removed from text sent to agy | Zero prompt overhead | Model can't tell where each image was referenced |
| A typed no-arg command (`/compact`) runs on the first Enter | No double Enter | — |
| File icons default to Unicode | No tofu without a Nerd Font | Nerd Font users opt in |
| New sessions default to mode `auto` (owner's call) | Matches daily use | Skipped silently if agy doesn't advertise it |
| A one-line chunk ending in lone `\r` submits; a chunk with a line break then text is a paste | Fast typing and key replay submit; multi-line raw pastes never do | A non-bracketed one-line paste ending in `\r` is sent |
| Plain Home/End belong to the prompt, Ctrl+Home/End to the transcript | Editing keys stay with the caret | — |
| Overlapping permission requests queue FIFO, 250 ms Enter guard re-armed on every early Enter | No cancelled requests; held Enter can't approve | — |
| Non-TTY runs exit 2 | Needs raw mode and the alternate screen | Piping `sgy` fails |
| Mid-session Custom Orchestrator applies to new sessions only (0.2.1) | The open session can't get `delegate_task` without a re-attach | User must open a new session |
| Native `invoke_subagent` is never blocked | agy has no switch; only the tool description steers the Planner | Planner may still use native subagents |
| `/diff` stays local. Opening, preview and refresh are read-only. Space stages or unstages one selection. Discard requires explicit confirmation with Cancel focused and restores only tracked unstaged changes from the index. Ref comparisons stay read-only (0.4.0 amended for 0.12.0) | Native agy has `/diff` but 1.5.25 doesn't advertise it over ACP; a local command shadows an advertised one of the same name | A future advertised agy `/diff` isn't reachable as `/diff` (rename ours then); work-tree sides of files under a configured Git filter aren't shown, since the filter would run a program; files whose names aren't valid UTF-8 are listed but not shown |

## Deferred
- `/native`: close the session, leave the alternate screen, run `agy --conversation <id>`, then reload on return.
- "Show all projects" and a custom-directory picker; an inventory of native agy commands.

## Unsupported Commands and Excluded Features
Left out on purpose because of ACP limits or policy. Re-check the ACP-blocked rows on each agy update ("Blocked on agy" in [PENDING.md](./workflow/define/PENDING.md#7-blocked-on-agy)).

| Command or feature | Why not | Unblocked by |
|---|---|---|
| `/memory` | Not advertised; memory lives under `~/.gemini/antigravity*`, which we never read | agy advertising it or an ACP memory API |
| `/rewind` | Not advertised in 1.5.25; `session/fork` has no documented fork point (`forkAtStepIndex` is internal; the SDK draft `cursorId` needs the `session.cursors` capability) | A documented fork point needing no client capability |
| `/permissions` rule editing | ACP exposes only the 4 modes, not per-tool rules | An ACP permission-rules API |
| `/login` | CLI-only on purpose | A product decision |
| Reading `~/.gemini/antigravity*`, tokens, keyring, daemon state | Privacy and policy | Never |
| `_meta.antigravity.systemPrompt.append` | Tokens on every turn | Never |
| `_meta.antigravity.autoReview` | Undocumented internal field | A documented field |

## Version history

### 0.1.0 — first build to npm (4–11 December 2026)
Built in batches (commits `c1e9535`..`753765b`, PRs #1–#5), published to npm by hand.
- **Core:** ACP client with parallel turns, crash recovery (respawn, reload open sessions, restore model/effort/mode), shutdown (`session/cancel` → SIGTERM → SIGKILL, `taskkill /T /F` on Windows); slash gating; images; scrolling transcript; per-model themes and pixel-art tiles; rename from Anti-Friction (state dir `anti-friction/` migrated once, never deleted).
- **Account and visibility:** `agy usage --json` quota (cached, polled every 5 min, `/quota off`), footer `Ctx:` against `min(model window, auto-compact window)`, `/context`, tabbed settings (`/config`, `/usage`, Stats from `stats.jsonl`).
- **Pickers:** `/model` with inline effort and a cache-invalidation confirm, `/effort`, `/permissions-mode`, `/color`; default model/effort/mode saved in `config.json`.
- **Sessions:** Agents view (`←`), `/resume`, `/reload`, `/fork`, `/add-dir`, `/restart`, `/logout`, `/remote-control`, `/clear` vs `/new`, `open-sessions.json` lazy restore, background attention badges and bell.
- **Prompt:** fuzzy slash menu, `@` mentions, prompt queue, persistent `history.json` with `Ctrl+R`, readline keys, grapheme-aware editing, mouse selection with auto-copy, OSC 52 fallback.
- **Transcript:** markdown, tables, syntax highlighting, inline diffs, `/focus` detail levels, `update_steps` checklists, interrupted/failed turn markers.
- **Orchestrator (opt-in):** localhost MCP bridge + stdio shim exposing `delegate_task`; Builders in the shared process with warm reuse, recycling, `maxParallel` queue, escalation after 2 failures, idle reaper, optional Planner keepalive (spends tokens, writes history).
- **Platforms:** macOS and Windows clipboard backends, Windows `PATH`/`PATHEXT` spawn via `ComSpec`, `%LOCALAPPDATA%\supergravity`, 3-OS CI.
- **Engineering:** every `src` file under 1000 lines; fake-agy test spine over the real client; performance pass (`--version` 8×, streaming 33× faster, `dist` −801 KB).
- **Difficulties:**
  - Concurrent `sgy` instances can still lose an update to `history.json`, `sessions.json` or `open-sessions.json` (read-merge-write only; a lock is planned and hard, see PENDING).
  - A failed state-file write used to crash on Enter; now the change stays in memory with a banner and retries.
  - A tall draft plus a permission request locked the app in a `Terminal too small` swap loop; the draft now yields rows.
  - A prompt sent during `/reload` raced the replay; it now waits.
  - Backspace split emoji into lone surrogates that reached agy; editing is grapheme-aware now.
  - Without the kitty keyboard protocol, Ctrl+Shift+C is Ctrl+C (clears the draft). `Ctrl+S` in `Ctrl+R` needs flow control off (raw mode does it; tmux/screen may not).
  - macOS Terminal.app gets no truecolor (falls back to 256/16 colors).
  - **Escape injection:** agy text (titles, tool output, approvals, link targets, pastes) carried terminal escapes to the screen. All of it is now stripped as it enters the store, in linear time (an unterminated OSC was quadratic), with escapes split across streamed chunks held and joined. Any new path for agy text must go through `stripTerminalControls`.
  - **Keys in one chunk** (`↓` then Enter, text plus Enter, CRLF) acted on stale state or were lost; selection is updated synchronously (`use-chunk-safe-state.ts`). Type-ahead or a held Enter could approve a permission, hence the re-armed Enter guard.
  - Tool calls kept spinning after a cancel, crash or history replay, and late updates revived them; unfinished calls are now marked interrupted. Replies cut off by limits or refusals showed as done.
  - Concurrent `stats.json` rewrites lost turns, hence append-only `stats.jsonl` (an append after a truncated line used to glue lines).
  - The UI used the live auto-compact value while agy used the launch value, hence "Applies on next launch". Settings replayed by `session/load` were once saved as the session's own; a late load could replace the session just picked.
  - Version gates rejected `v1.5.x`, and version detection matched example versions in `agy --help`. `--process-per-session` once silently did nothing.
  - Windows: environment overrides must replace keys case-insensitively, and `.cmd` shims need `ComSpec` and a `taskkill /T` tree kill. A background child of `agy remote-control` can hold the pipes open after agy exits, so the runner drains with an idle timeout.
  - Piped stdin/stdout used to start the UI and write escapes (now exit 2). Copying inside tmux missed the system clipboard, and an OSC 52-only copy can't be confirmed.
  - Early UX decisions from bugs: a single Ctrl+C quit (now a double press), the first Ctrl+X closed a session (now cancel, then close), a bare `/` or partial `/clear` ran a command (now it only completes).

### 0.2.0 — launch folder, Node 22, production React (PR #6, `a537216`, 12 December 2026)
- Sessions open in the launch folder (or `--cwd <dir>`), grouped by project root; the `agy acp` process keeps the shell's folder. Before, they opened at the repo root.
- Node 22.15+ with a CI floor job.
- React's production build unless `NODE_ENV` is set, set and removed in one synchronous step so agy and its children see the user's environment. Why: the shipped CLI ran React's dev build.
- `delegate_task` description names `invoke_subagent` (guidance only).
- **Difficulties:** an inherited `GIT_DIR`/`GIT_WORK_TREE` made `@` list another repository; a job-level CI guard used `runner.os`, which isn't available there.

### 0.2.1 — orchestrator diagnostics (PR #7, `b398cc1`, 12 December 2026)
- Bridge token redacted everywhere (`--debug` had written it); `"mcp"` debug events; `npm run probe:mcp`.
- Planner attachment facts per slot (attached / connected / listed) in footer `Orch:` and Status; mid-session Custom Orchestrator applies to new sessions only.
- `--version`/`--help` work from a removed folder; one rule for inherited Git variables; literal black/white pill labels (bold palette black renders gray).
- **Difficulties:** the "orchestrator never delegates" report is still open (0 of 6 prompts delegated in testing); live diagnosis in [the delegation checks](MANUAL-TESTS.html#orchestrator). Shim retries needed a separate slot per attempt so late connections from a failed attempt cannot bind to the retry. PTY tests could type before raw mode was on.

### 0.3.0 — viewer, long output, mentions, shared checkouts (PR #8, `bc14f71`, 12 December 2026)
- `/view` tool-call pager and honest expand hints; long failing output keeps head and tail.
- `@` mentions work past the 10,000-entry index (exact path, then name, then fuzzy).
- Agents view shows branch and `⚠ shared` when two teams work in one checkout (bounded Git lookups, never persisted).
- User-message escape sequences stripped; unhandled rejections show a banner instead of killing all sessions; Agents drafts recorded in history; tests independent of inherited `NO_COLOR`/`FORCE_COLOR=0`/`TERM=dumb`.
- **Difficulties:** a partial OSC payload in a kept tail could reach the screen; pager anchoring through resize and batched keys; folders reopened mid-lookup stayed unknown.

### 0.4.0 — `/diff`, SIGHUP and Ctrl+Z, crash-loop guard (PR #9, `39997f9`, 12 December 2026)
- `/diff`: a local, read-only working-tree browser (staged, unstaged, untracked; hunk jumps), reading Git through `src/git/` with plumbing diffs that never rewrite the index, literal pathspecs and configured clean filters switched off. Files whose names aren't valid UTF-8 are listed but not shown.
- SIGHUP exits 129 like SIGTERM (stats flushed, agy stopped); a signal during startup owns shutdown. `Ctrl+Z` suspends through Ink's `suspendTerminal` and stops the whole job (agy too); Windows shows a notice.
- The crash-loop guard counts crashes per recovery episode (a settle less than 60 s ago), not per 5 s window.
- File checkpoints and `/restore` (TUI H6) moved to 0.4.1.
- **Difficulties:** `git diff` refreshes `.git/index` even with `--no-optional-locks`, so the reader uses `diff-files`/`diff-index`; `--no-ext-diff --no-textconv` don't stop clean filters; a failed filter query must fail closed (only exit 1 means none). Node queues a signal only while it has a listener, so the SIGCONT listener goes in before `kill(0, SIGTSTP)`. Ink resumes raw mode before writing, so sgy's own modes are re-entered after `suspendTerminal` returns (else `bg` writes them to the shell). `stripVTControlCharacters` in tests hides raw C1 sequences: assert on `getLastRawFrame()`. Without `openat`, the untracked-file read is not race-free against an adversary flipping folders.

### 0.5.0 — transcript search, compact chrome, Agents editor, safer text (PR #10, `c0db1a8`, 12 December 2026)
- **Transcript search** (`Ctrl+T`, `/find [text]`): text, failures and edits in one ordered index (session-local LRU, bounded by entries and document size), `Enter`/`↑`/`↓` between hits, `Tab` changes scope, `→` opens the matched call in `/view` at a wrapped offset, `Ctrl+O` toggles that entry. `Esc` restores the saved anchor (entry plus row, or tail); `Ctrl+T` stays at the match. Yields at once to permissions and questions.
- **Searchable help:** one shortcut catalog keyed by action id (`shortcuts.ts`) feeds help, hints and the queue line. `q` types into the filter; `Esc` clears, then closes. Shortcuts come before commands in the overlay.
- **Compact chrome** (Settings › Config › Chrome, default standard): a one-line header and a top rule above the prompt; 20 resting chat rows at 80×24 against 15. The header shows the branch or a detached short commit in both modes, dropped first when narrow.
- **Agents draft = the main editor:** `PromptInput` with history arrows off, idle-only `↑`/`↓` session navigation, sessionless slash filter, launch-folder `@` and `Ctrl+R`. The draft stays until creation is accepted; a failed send restores text and image chips.
- **Untrusted text:** split 8-bit CSI and OSC/DCS/SOS/PM/APC strings are held across chunks (Grade L5); bidi overrides, isolates and zero-width marks are spelled `\uXXXX` in the transcript, tool rows, `/view` and titles, while recall and answers keep the original (Grade L4; ALM, ZWNJ, LRM and RLM stay in prose); an OSC 8 link whose label names another host shows the real host (Grade L3, canonical `new URL` hosts, no `www.` folding).
- **Bounded debug log** (Grade L6): two 10 MiB parts per run, an oversize record replaced by a `debug_record_omitted` event, pruning keeps the newest five runs and protects recent, live and indeterminate owners; surviving paths printed again on exit (not after SIGHUP).
- **Difficulties:**
  - Rotation must not overwrite a file it did not create: it hard-links the current part to `.1` before unlinking the old name, and stops logging where hard links are refused (to verify on the target systems).
  - A path found at shutdown can belong to another run, so the logger tracks the identity of each part it created.
  - An Agents send can outlast a second edit; the draft is cleared only if unchanged since submission. The main prompt's `Ctrl+C` stash must outlive the editor.
  - A viewport can end inside an entry: search uses the visible prefix to place the first hit, and a single-row highlight uses text measured at the destination (the viewport can still hold the previous frame).
  - Full-suite load made `waitForFrame` time out with the expected frame already drawn; the helper now evaluates the last frame before failing.
  - A link labelled `README.md` that points at GitHub shows `(github.com)` (`.md` is a TLD). Accepted.

### 0.6.0 — external editor, local commands and reliability (PR #11, `7bc837f`, 13 December 2026)

- Ctrl+G opens the chat or Agents draft in the external editor on Linux and macOS. Keep image labels intact and discard stale edits. Windows editing awaits console verification. Ctrl+X Ctrl+S and Ctrl+Enter force-send.
- A standalone `!` in an empty chat prompt enters local command mode. Each session can run one command alongside agy. Command history and output stay local. Transcript replacement stops the child and removes its rows.
- Windows resolves agy only from absolute drive or UNC folders. The README documents platform limits. Large diffs use patience anchors when bounded Myers runs out of work.
- Enabled Biome, strict indexed access and a coverage gate on Ubuntu with Node 24.
- **Difficulties**
  - A partial terminal escape leaked between stores with matching turn IDs. Each session now owns its pending escape.
  - A late Planner ping could dispatch a waiting prompt after a session error. Recheck the session after cancellation before sending.
  - Startup RPCs can precede mouse reporting. The SIGTERM test now waits for both. On Windows, relative fixtures must share the checkout drive and cleanup retries transient locks on `agy.cmd`.

### 0.7.0 — themes, mention ranges, model drift and session isolation (PR #12, 13 December 2026)

- **Light and colorblind themes:** added light, dark-colorblind and light-colorblind `SemanticPalette`s (WCAG ≥ 4.5:1 text, ≥ 3:1 borders, Okabe-Ito / Machado 2009 ΔE ≥ 25 status separation, HSL contrast adjustment for light model accents), startup `OSC 11` background detection with `COLORFGBG` fallback, and live `theme` (`auto`/`dark`/`light`) and `colorblind` settings in `config.json`, Settings › Config and `/config get|set`.
- **Unified overlay hints and titles:** added a shared `KeyHints` component backed by centralized `KEYS` in `shortcuts.ts` that drops lowest-priority hints whole at narrow widths, and standardized overlay titles to sentence case.
- **`@path#Lx-y` mention line ranges:** local range completion with lazy bounded (1 MiB) line counts and out-of-range warnings, literal filenames taking precedence over range probes, and zero prompt overhead.
- **Model catalog drift:** exact-ID catalog comparison against `CATALOG_VERIFIED_AGY` (`1.5.25`) logged once per connection in `--debug`, Status tab unknown-model notices derived from active session models, and version-gated effort defaults and preset labels.
- **Per-session MCP bridge isolation:** per-session `HMAC-SHA256` tokens from a private 32-byte key, discovery before binding, live binding required for `delegate_task`, socket teardown on `unbindSession`/`resetLinks`, and persistent redaction of issued and revoked tokens in logs and echoed payloads.
- **Engineering health:** split `App.tsx`, `chat-selection.ts` and `PromptInput.tsx` by concern; added `fast-check` property tests across all `SESSION_UPDATE_HANDLERS` ingresses and Markdown rendering and split the remaining long scenario tests; added recorded CI benchmarks (`.github/workflows/bench.yml`) with machine metadata and `historyRecordMs` timing.
- **Deferred:** async `history.json` writes await the state-file locking fix; the README orchestrator section awaits live real-agy delegation passing [the delegation checks](MANUAL-TESTS.html#orchestrator).
- **Difficulties:**
  - Property tests caught unsanitized `available_commands_update` fields (`name`, `description`, `input.hint`) and `tool_call` display fields (`title`, `summary`, `command`, `subagent.role`, diff paths); command identifiers that would change during sanitization are now rejected rather than rewritten into another routable command.
  - Startup `OSC 11` probing can receive oversized or split chunks; non-reply bytes are retained in order and pending OSC input is filtered before Ink reads stdin, with stream restoration on timeout, failure or early SIGINT.
  - Unclosed quoted `@` mentions stop at the next word boundary after the cursor so mid-line completion preserves following prose, and literal filenames like `x#L1` win over range probes even in partial indexes.
  - Live theme changes must pass the active palette into effort previews and keep pill fills separate from light foregrounds; inline editors must budget `KeyHints` against remaining row width rather than full terminal width.

### 0.8.0 — concurrent writes, background Builders and terminal layout ([PR #13](https://github.com/JoaoPedroCS/Supergravity-cli/pull/13), `f2ed07e`, 14 December 2026)

- Merged the 0.7.0 changes into the 0.8.0 package history. There was no separate npm release for 0.7.0. Both CLI names report 0.8.0. The tarball contains runtime JavaScript without declarations or source maps.
- History, session metadata and open sessions replay pending operations against fresh disk state under per-file locks. Strict reads preserve invalid files and dangling links and keep private JSON out of errors.
- Planners can delegate background work and receive follow-ups while Builders run. Existing attachments survive toggles. Routing remains experimental, and busy native parents still queue follow-ups.
- First launch previews appearance settings. Config can reopen setup and hide routine hints. The full header shows the agy version when space permits. Status reports the available tier and indicates missing account identity.
- Resume lists sort newest first, distinguish similar IDs and retry failed listings. Chat warns about shared checkouts. Wide Agents rows show activity and model. Narrow panes prioritize quota percentages and focused patches. Inline edits include filenames, counts, line numbers and gaps. Basic terminals skip mouse reporting and the alternate screen.
- **Difficulties**
  - A blocking task could escape cancellation after dequeue. Register it before awaiting capacity, and publish background events only once listeners can cancel the work.
  - Duplicate folder additions need no new attachment. Revoke the parent bridge before closing children, ignore retired bridge events and keep reload guarded until reset finishes.
  - A Windows owner handle can outlast immediate release retries. Deferred attempts recheck ownership. Lock inspection treats symlinks as corrupt and file type changes as transient.
  - Multiple keys can arrive before a render. Question submission uses current edits and a 250 ms Enter guard. Back derives its position from answer history. Resume IDs keep graphemes intact.
  - Late native tool updates belong to their original turn. Disposing the store cancels activity timers and listeners.

### 0.8.1 — shared engine startup, teardown and offline CI (internal milestone, [PR #14](https://github.com/JoaoPedroCS/Supergravity-cli/pull/14), `6a5db94`, 15 December 2026)

- Internal PDCA milestone; package and CLI versions stay at 0.8.0 with no new public flags or entrypoints.
- Extracted non-UI startup, session creation and teardown into `src/engine/` (`bootstrapEngine`, `new-session.ts`), keeping Ink mounting, resize, terminal modes and remote-control probes in `src/ui/run-tui.ts`. Startup registers cancellation before preflight, isolates cleanup failures, falls back to authoritative `stopSync()`, and tracks availability, Git, quota and ACP children through bounded termination (including after `/quota off` or a second SIGINT).
- Enforced a 5-level source dependency boundary (`cli-args.ts`/domain/util at 0 through `cli.ts` at 4) and banned React/Ink runtime packages below level 3 using Babel's TS/JSX AST parser across all JS/TS extensions, counting implicit JSX runtime imports and failing closed on unclassifiable dynamic imports. Enabled Biome `useHookAtTopLevel`, `noSwitchDeclarations`, `noConstAssign` and `noShadowRestrictedNames` as errors (`preset: none`), fixing `ConfigTab`'s hook order and extracting pure `computeLayoutBudget`.
- Added `npm run verify` (`lint`, `typecheck`, `build`, `test`, `probe:mcp`) while keeping `npm test` independent of `dist/`. Updated CI with `fetch-depth: 0` and single-pass coverage on Ubuntu/Node 24, and added an async Node import probe confirming `src/engine/` loads without React, Ink or UI modules.
- **Difficulties**
  - Early signals and timeouts could orphan availability, Git or quota children when handles were dropped before termination settled or cleared once async stop began; handles now stay tracked for synchronous fallback until bounded termination finishes, and `AgyTransport` retains child ownership through escalation on handshake failure.
  - Synchronous aborts inside startup callbacks could still start a client or activate a session after rollback began, and a held async `stop()` could flush stores after `stopSync()` disposed them; cancellation is now terminal across callbacks and awaits, cleanup steps are isolated, and `stopSync()` is authoritative.
  - A static `AcpClient` import in `bootstrapEngine` serialized ACP SDK loading ahead of preflight; switching to a type-only import with a parallel dynamic import restored cold-startup overlap.
  - A handwritten layer scanner missed regexes after `=>`, parenthesized or asserted dynamic specifiers, inherited `Object.prototype` names, and implicit JSX `react/jsx-runtime` imports; parsing with `@babel/parser` and `@babel/types` before type erasure closed those gaps.
  - Cold isolated runs exposed OSC 11 split-reply ordering races in the alternate-screen test and late exits in preflight signal tests; fixtures now synchronize on OSC 11 fallback or the rendered exit notice and await `main` before restoring spies.

### 0.8.2 — internal headless session driver ([PR #15](https://github.com/JoaoPedroCS/Supergravity-cli/pull/15), `60654a7`, 15 December 2026)

- `npm --silent run headless -- -p "ping" --json` runs one prompt through the shared engine from a source checkout. The scripts stay outside the npm package. Both installed CLI names remain TTY-only at 0.8.0.
- The driver creates a private state home before migration and a disposable workspace unless given `--cwd`. It supports parallel sessions, restart, resume, cancellation, named event waits and a Planner follow-up while a Builder runs.
- Unattended runs default to `default` or `plan`. The driver verifies requested settings and checks the effective mode before sending. Builders must match the Planner's mode. Only a direct supervisor callback can approve an unambiguous `allow_once` option for the current request.
- The internal v1 NDJSON stream ends with one result. Exit 0 requires a clean turn with no outstanding work or input. Runtime failures exit 1, invocation or preflight failures exit 2, and blocked permissions or questions exit 3.
- **Difficulties**
  - Settings RPCs can stall after engine startup. Keep the deadline through verification and reserve each session during prompt preparation.
  - A bridge token can span multiple output updates. Combine bounded text per session before redaction and keep a UTF-8 prefix when truncating.
  - Resolving a permission request only queues the SDK reply. Cancel the turn after dispatch and await its bounded result before teardown. Preserve the original blocked input, including questions from unfocused Builders.
  - A Git process refreshing the Agents view could hold a temporary folder open on Windows. Headless sessions skip those lookups.
  - A single event-loop yield cannot establish that a delegation reached the queue. Cancellation tests wait for a subsequent response on the same MCP socket.

### 0.8.3 — typed boundaries, store invariant checks and ownership models ([PR #16](https://github.com/JoaoPedroCS/Supergravity-cli/pull/16), `8fd073e`, 16 December 2026)

- Internal PDCA milestone; package and CLI versions stay at 0.8.0 with no wire or disk format changes.
- Added opaque branded types (`SessionId`, `PlannerSessionId`, `BuilderSessionId`, `TaskId`, `SlotId`, `AbsolutePath`, `WorkspaceRoot`) in `src/domain/ids.ts` with `parse*`/`require*` boundary constructors and `asPlannerSessionId`/`asBuilderSessionId` role narrowers, applied across CLI/workspace resolution, ACP decoding, saved-state stores, and orchestrator delegation/reuse. An AST-based static policy and `tsc --noEmit` negative fixture reject unchecked brand casts outside `src/domain/ids.ts`.
- Added `SessionStore.assertInvariants()` and a UI-free diagnostic interface (`src/store/session-invariants.ts`) checking committed state, active-ID validity on removal, permission ownership, and effective `toolCallOutcome` on interrupted, cut-short, and applied-replay turns while keeping local commands independent and normal interactive runs overhead-free. Vitest wires soft assertions across all tests, headless runs emit a sanitized `invariant_violation` and exit 1, and interactive debug runs log and notify the internal error channel.
- Added 50-run seeded `fast-check` command models with deterministic replay helpers (`tests/helpers/model-runs.ts`) for `SessionStore` (open, switch, send, permission, answer, cancel, replay, crash, and close) and `state-lock.ts` (busy/dead/unknown PIDs, grace expiry, replacement during reclaim, wrong-token release, and concurrent atomic writes).
- **Difficulties**
  - Opaque IDs must be preserved byte-for-byte (including adversarial escape sequences tested by `ResumePicker`) while rejecting empty/whitespace, NUL/CR/LF, and prototype-polluting keys; `SlotId` and `SessionId` unbinding were split so failed slot cleanups never mix types, and `createSession` now validates `sessionId` inside the `try` block so invalid `session/new` responses still unbind the allocated slot.
  - A normal `end_turn` can leave an outstanding call for a late update or a pending `ask_question` for `waiting_input`, so full-history tool checks run only on applied replay (`replayed: false`) and streaming updates skip historical scans.
  - Reading generated `fast-check` command lists through a cloning accessor during length checks dropped execution flags; length checks now inspect the original iterable and each command clones its own label to preserve shrink traces.

### 0.8.4 Orchestrator concurrency and shared checkouts ([PR #17](https://github.com/JoaoPedroCS/Supergravity-cli/pull/17), `8572197`, 17 December 2026)

- The Orchestrator tracks slot grants through Builder startup and cleanup. Lowering the parallel limit lets existing work finish before queued tasks can use the freed slots.
- The headless runner correlates bridge calls with tasks and child sessions without enabling raw debug logs. Offline tests exercise competing parents, cancellation, restart and late replies.
- Agents warns when a session outside the team has an active turn on the same checkout. Chat no longer shows the warning. Settings > Config and `/config set sharedCheckoutWarning off` hide the warning and keep Git branch labels visible.
- **Difficulties**
  - Cancellation can finish a task before its Builder stops. A late reply must preserve the cancelled result, and shutdown must wait for the grant to return.

### 0.8.5 ACP compatibility and delegation evaluation ([PR #18](https://github.com/JoaoPedroCS/Supergravity-cli/pull/18), `541a984`, 18 December 2026)

- Offline checks validate recorded ACP payloads and fake agy replies. `npm run probe` compares the installed agent with the 1.5.25 baseline without sending a prompt. The live `--check-files` run placed each write in the expected repository root, subfolder or linked worktree.
- `npm run eval:orchestrator` tracks tool discovery, delegation and completion separately. Neon low discovered all three bridge tools. The supervisor blocked a shell request in the first scored case and a Planner MCP request in a separate explicit case. Both runs exited 3. The delegation baseline remains incomplete and routing is unchanged.
- The OSC 11 handoff drains buffered input before Ink starts so a split terminal reply does not enter the prompt.
- **Difficulties**
  - A real terminal can retain input outside Node's buffer. Each supervised approval requires a fresh challenge and restores stdin afterward.
  - Git can expand a Windows short path. The file probe resolves the temporary root with `realpathSync.native` before creating the checkout.

### 0.8.6 Persistent PTY pilot and screen checks (internal milestone, 19 December 2026)

- Extracted the Python 3 PTY relay into `scripts/lib/pty-relay.ts` with named polling/pacing helpers (`scripts/lib/pty-timing.ts`), isolated `@xterm/headless` under NodeNext in `scripts/lib/xterm-terminal.ts`, and added `scripts/lib/pty-session.ts` for ordered byte feeding, synchronized resize, DEC 2026 and non-sync idle waits, stale pre-key frame rejection, and terminal restoration checks.
- Built `scripts/lib/pilot-driver.ts` and `scripts/sgy-pilot.ts` to expose one persistent PTY session over both MCP stdio (`scripts/lib/pilot-mcp.ts`) and an owner-only local Unix-socket daemon (`scripts/lib/pilot-socket.ts`), restricted to the project's `src/cli.ts` or `dist/cli.js` with fake agy, 0700 private state, disposable workspaces, per-PTY serialization, allowlisted signals, bounded redacted debug-log reads, idle expiry, and forced teardown. Both remain outside the npm package.
- Extended `tests/e2e/cli-process.test.ts` with `@xterm/headless` cell-region assertions across `80×24`, `54×14`, and `40×12` shrink/grow, `Ctrl+X Ctrl+S` chord, setup/overlays, `/find`, disposable `/diff`, non-truncated permission approvals, traced `Ctrl+G` editor handoff, full mode/attribute restoration across job control and signals (plus deliberately broken restore failures), and a matched headless-engine vs persistent-PTY replay. Added `npm run smoke:pilot` to `verify` and CI (with `SGY_REQUIRE_PTY=1` on Linux/macOS and a clean skip on native Windows).
- **Difficulties**
  - Closing the PTY slave fd in the non-job-control relay left zero open slave descriptors when the child died in raw mode, which lets macOS `ptsopen` reset `termios` back to cooked defaults; keeping the slave open until after `exit_attrs` is read preserves raw-mode failure detection across Linux and macOS.
  - Exiting the relay `select` loop right after handling a stdin command could drop trailing restore escape sequences or leave `exit_rc` unset under job control; draining `master` and `stderr` before closing and blocking-reaping remaining job-control exits closes the race.
  - Sending two back-to-back `Ctrl+C` bytes after `Ctrl+G` returned a draft risked coalescing or missing the exit window under load; waiting for the draft to clear after the first `Ctrl+C` and tracing each step with sanitized screen diagnostics eliminated the 30 s timeout flake.
  - Disposing only the Python relay orphaned the CLI's session/process group, and an in-flight `launch()` during `disposeAll()` could leak children and temp dirs; tracking the child PID for process-group teardown and aborting/awaiting active launches on disposal keeps teardown leak-free.

### 0.8.7 Verification guardrails and receipts ([PR #20](https://github.com/JoaoPedroCS/Supergravity-cli/pull/20), `e30a668`, 24 December 2026)

- `npm run verify` checks changes to verification rules and validates new or edited receipts. `npm run verify:live` selects scenarios by changed path and records results in the milestone review. CI runs offline.
- [PR #21](https://github.com/JoaoPedroCS/Supergravity-cli/pull/21) (`bd09824`) checks the Node floor flag in each CI job and requires evidence for every part of a verification scenario. The standalone MCP probe measures its own commit and input hash. A source probe cannot satisfy the built probe check.
- [PR #22](https://github.com/JoaoPedroCS/Supergravity-cli/pull/22) (`212d711`) adds opt-in supervised shell and allowlisted MCP permission handling with one-time 6-hex TTY challenge consent (`scripts/lib/live-session.ts`), least-privilege per-role policies across all Orchestrator evaluation and lifecycle cases (`scripts/eval-orchestrator.ts`, preserving Builder-only writes to `hello.txt` and read-only `README.md` review), and interactive TTY `stdin`/`stderr` passthrough in `verify:live` only for `agy-probe` and `orchestrator-eval` while unattended runs stay fail-closed.
- [PR #23](https://github.com/JoaoPedroCS/Supergravity-cli/pull/23) (`b4aa9a5`) cuts test, CI, and verification wait times with built-CLI caching, faster PTY readiness waits, deterministic LPT test sharding (`scripts/test-shard.mjs`), parallel `NO_COLOR` CI runs, an async DAG and single Vitest JSON report reuse in `verify:live`, and bounded parallel pools (`scripts/lib/async-pool.ts`) with serialized interactive permission locks.
- Nine of ten [live scenarios](https://github.com/JoaoPedroCS/Supergravity-cli/blob/bd09824dd632ccc0db0a1fc4a0967b09d10cac3b/docs/workflow/reviews/0.8.7.md#verification-of-the-follow-up) passed. The Orchestrator listed its tools, then stopped at `step5-word-count` with `blocked_input` (exit 3). With PR #22 merged, the interactive delegation baseline and lifecycle checks are ready to run in a terminal.
- Receipts record the commit for provenance and a separate hash of verification inputs. Excluding `docs/workflow/` lets a receipt survive its own commit. An unchanged receipt stays historical.
- **Difficulties**
  - Vitest counts tests excluded by a name filter as skipped. The aggregate skip count cannot determine whether the selected PTY test ran.
  - The Windows shell splits multi-word test filters, report paths and prompts. The verifier runs the installed tools through Node with separate arguments.
  - Session and Orchestrator invariant checks return diagnostic strings. Counting throws misses those checks.
  - A push can move a branch back to an ancestor. Comparing the new tip with the merge base then hides every reverted change.
  - Matching a shell regex against `request.title` misclassified `write_file` on `.sh`/`.cmd` files as shell commands, and Windows maps traversal under a regular file (`regular.txt/sub`) to `ENOENT` under `lstatSync(..., { throwIfNoEntry: false })`; checking each intermediate component with `isDirectory()` catches it on all platforms.
  - Under parallel evaluation, a shared `permissionLock` could starve queued waiters on timeout or hold stale prompts after a turn ended; bounding lock acquisition and releasing on abort/completion prevents deadlocks.

### 0.8.8 Input ownership, pure transitions and stamped effects (internal milestone, 25 December 2026)

- Added `src/ui/app/interaction-state.ts` (822 lines) deriving the single exhaustive `InteractionOwner` (`"too-small" | "overlay" | "permission" | "ask-question" | "search" | "shell" | "prompt"`) and capability flags read by `AppView`, `OverlayHost`, `TranscriptSearchHost`, `MainPrompt`/`PromptInput`, `useCtrlCExit`, and `useKeyChord`. `setup` and `sessions` remain `"overlay"`. `tool_view` and transcript search yield on incoming approvals or questions while other overlays (such as `/context`) keep priority.
- Separated transitions from side effects: `transitionInteraction` returns `{ state, effects: readonly UiEffect[] }`, with every effect stamped with `{ epoch, sessionId, requestId, turnId }`. `interpretEffects` validates stamps against live `store.getActiveSession()` and executes handlers with the validated `stamp.sessionId` and `stamp.requestId`, dropping stale effects after unmount, replacement, session switch, or request/turn change.
- Enabled Biome `correctness/useExhaustiveDependencies: "error"` across 25 input hooks/components in `biome.json` `overrides` (zero inline suppressions). Added `src/ui/app/interaction-state.ts` to `LAYOUT_UI_FILES` in `scripts/lib/verify-routes.ts` so edits route to both `pilot-screens` and `pilot-screens-compact`.
- Added characterization tests across overlaps and global shortcuts, an independent data-driven `fast-check` priority/capability model covering reconciled and pre-reconcile interleavings, real-App pre-render race regressions, key/queue sleep conversions (`pressEsc`, `flushMicrotasks`, `vi.waitFor`, `waitForFrame`), and a persistent PTY pilot journey covering shrink/restore during approval, `/view` round trip, `Ctrl+X Ctrl+S` chord, and session switches with zero duplicate submits or cancellations.
- **Difficulties**
  - Node's `EventEmitter.emit` snapshots `useInput` listeners before dispatching, so a same-chunk key sequence that closed transcript search (`\x14\x1b[27u`) flipped `owner` back to `"prompt"`/`"shell"` and let `PromptInput` consume the same `Esc`; sharing `searchConsumedKeyRef` via `consumePriorKey` (cleared on `!active || !search`) prevents same-event fallthrough.
  - Unmounting `MainPrompt` when Agents opened left `interactionState.shellSessionId` set, disabling `Ctrl+X Ctrl+S` after returning to a normal prompt; parking non-empty shell drafts and dispatching `exit_shell` on `useShellMode` unmount (and restoring with `{ restore: true }` on mount) keeps ownership in sync.
  - Validating effect stamps against live `store` while executing handlers against render-stale refs or props let pre-render session switches and turn endings deadlock `capture_scroll`, fire stale `Ctrl+S` force-sends, or emit spurious `session/cancel` RPCs on `Esc`/`Ctrl+X`; passing validated `stamp.sessionId`/`stamp.requestId` through every handler, evaluating `isChordArmedForFacts` against live facts, and gating `Ctrl+X` cancellation on live `isSessionTurnRunning` closed those races.
  - Keeping `AppView`'s prompt bar hidden with `display={searching ? "none" : "flex"}` matched `useLayoutBudget({ searching })` when `tool_view` overlays active search, avoiding a 2+ row overflow.
  - The 0.8.8 push included both the `verify-routes.ts` change and the deletion of its scoped review. CI compares the endpoints of a push, so retire the review in a separate push after the guardrail check passes.

### 0.8.9 Streaming updates and controller split (internal milestone, 28 December 2026)

- [PR #25](https://github.com/JoaoPedroCS/Supergravity-cli/pull/25) split session, prompt and layout logic out of the app controller. Chat, search and the tool viewer subscribe to transcript changes where they display them. The footer reads usage and Planner status directly.
- In both 500-chunk benchmark runs, with Help open and closed, text updates caused zero renders of the app root, header, footer, dock and overlay. A usage update rendered the footer once. The compact terminal pilot now covers edits to `ChatTranscriptArea.tsx`.
- **Difficulties**
  - Stable selector results hid repeated scans of unchanged input. Reusing the history and tool arrays cut indexed history reads from 100,000 to zero for 100 text chunks in a 1,000-entry session.
  - Idle Builder countdowns and Planner cache expiry can change without a store event. Timers refresh the displayed values while repeated snapshot reads stay stable. The Planner dock also listens for metadata changes because a Builder effort change alone can leave badges and activity unchanged.
  - A different session can need approval while the total stays the same. The bell tracks each session's status independently of the footer counts.

### 0.9.0 Coverage floors, global hook/test static checks, and duplicate test retirement (30 December 2026)

- [PR #26](https://github.com/JoaoPedroCS/Supergravity-cli/pull/26) bumped `package.json` and `package-lock.json` to `0.9.0`, enabled Biome `correctness/useExhaustiveDependencies` globally as an error with zero inline suppressions (removing scoped overrides), and added AST-backed policy checks in `tests/acp/subprocess-policy.test.ts` rejecting Ink mocks, direct sleeps/timers outside named helpers, and unjustified Biome suppressions.
- Extracted pure algorithms from `chat-markdown.tsx`, `use-windowed-list.tsx`, and `prompt-window.tsx` into `chat-markdown-parse.ts`, `windowed-list.ts`, and `prompt-window-layout.ts`. Added in-process entrypoint coverage (`cli.ts`, `cli-args.ts`, `react-runtime.ts`) and enforced global plus 10 per-group branch coverage floors (>=85% per group) in `vitest.config.ts` with a below-floor fixture failure test.
- Retired 5 duplicate markup/prop-wiring tests (2 in `tests/ui/chat-stream.test.tsx`, 3 in `tests/ui/pickers-and-modals.test.tsx`) with zero covered line or branch loss on any affected TSX file, updated `docs/TEST_FEATURE_MAP.md`, and audited all 76 manual checks in `docs/MANUAL-TESTS.html` (all 76 retained).
- **Difficulties**
  - `DiffOverlay` batched `r` refresh keys and same-chunk `q`+`r` started redundant Git reads, and returning to an earlier folder (`A -> B -> A` with B pending) could match a stale status request; moving refresh state to a monotonic `load.generation` and guarding `useInput` with `closedRef` fixed both with no dependency suppressions.
  - `ResumePicker` kept its retry guard on a reused error object across a loading transition; clearing `retriedStateRef.current` whenever `listState.kind !== "error"` fixed retries.
  - `ModelPicker` used truthiness checks on `focusedModelId` and arrow-handler `modelId`, hiding effort levels when `modelId === ""` (valid per ACP config parsing); switching to `!== undefined` / `=== undefined` restored both display and arrow stepping.
  - Static AST checks for Ink mocks and direct sleeps required seven review rounds to close real bypasses and false positives: shared `createBindingOps` helpers, lexical predeclaration and lazy `const` alias resolution, immutable `const` string evaluation (including computed object keys and static template literals), live `ObjectCell` identity with monotonic `regionId` execution-region ownership (preventing sibling callbacks like `vi.hoisted` vs `afterEach`, sibling branches, skipped logical-assignment RHS, and skipped destructuring defaults from overwriting enclosing cells), `[arrayLengthMin, arrayLengthMax]` spread range tracking with feasible-endpoint preservation past the 64-offset cap, object/array rest destructuring, `SwitchStatement` discriminant evaluation before case prebinding, and exact positional forwarding-spy matching with a `SAFE_REST_ARRAY_METHODS` allowlist.
  - The 3 non-required live-`agy` `--all` routes (`headless-lifecycle`, `agy-probe`, `orchestrator-eval`) remain outside PR #26's diff-affected route set and pending an authenticated interactive `agy` run.

### 0.11.0 — Composer ergonomics, command palette and fast navigation ([PR #28](https://github.com/JoaoPedroCS/Supergravity-cli/pull/28), `60aa199`, 1 January 2027)

- **Composer depth and shared inputs:** added session-scoped `DraftSnapshot` ownership (`use-session-drafts.ts`) across chat, sessionless and Agents layouts (preserving cursor, images, folded pastes and `literalInput`), scoped failed-send restoration and deferred clipboard/editor results to the originating session, added a 50-entry coalesced undo/redo stack (`Ctrl+_`, `Alt+Z`, `Alt+Shift+Z`), upgraded the kill buffer to a 50-entry kill ring (`Alt+Y` yank-pop), upgraded draft stash to structured `DraftSnapshot` with `Alt+S` toggle/swap and `↑` recall, extracted grapheme-safe `useSingleLineInput` across all five single-line inputs, and upgraded `Ctrl+R` history search with suffix-first budgeting, fuzzy matching and `Ctrl+S` modulo wrap.
- **Command palette, completions, `$` skills and queue controls:** added declarative slash argument/subcommand completion (`/config`, `/quota`, `/focus`, `/color`, `/remote-control`, and bounded async `/add-dir` directory suggestions), basename and dirty-Git boosts plus visible-row match highlighting for `@` mentions, upgraded `HelpOverlay` into an executable Command Palette (`Ctrl+P`) with prefill and stash protection, added interactive `QueuedPrompts` focus (`Alt+Q` or multi-item `↑`) for edit/remove/reorder/pause/force-send/clear with live revalidation, and added a leading `$` skills picker for advertised ACP skills plus empty-prompt `@`/`$`/`/` hints.
- **Fast navigation, terminal status and diagnostics:** added single-digit `1`–`9` instant selection hotkeys to `PermissionModal`, `AskQuestionPicker` and `CopyPicker`, idle empty-prompt `Esc` banner dismissal, open-session MRU tracking with `Alt+1`–`Alt+9`, `Alt+0` and `Alt+A` jump-to-attention, `ToolCallViewer` copy (`c`) and opt-in folded quote (`a`, nonlocal calls only), OSC 0/2 tab titles and OSC 9;4 progress reporting with clean restore on exit/suspend/resume plus tmux OSC 9 notification passthrough (`src/util/terminal-caps.ts`), and policy-safe `sgy doctor` / `/doctor` self-diagnostics (non-TTY, zero Ink/React imports).
- **Decisions:** kept local `!` tool output copy-only in `/view` (quoting stays blocked under the local command isolation invariant); deferred `y`/`n` approval keys, long-turn completion alerts and `Ctrl+C`/`←` changes as open owner decisions in `PENDING.md`.
- **Difficulties:**
  - Modal and queue handlers needed explicit defenses against bracketed paste, split-chunk paste state, Kitty key release/repeat and Super/Hyper modifiers, repeated same-chunk `Enter`, compact-budget clipping (including wrapped permission labels at narrow heights), and same-chunk actions after a session switch.
  - Deferred clipboard, image-path, directory-lookup and `/doctor` results could cross session, shell or stash boundaries or resurrect cleared force-sends unless validated against live draft/session/flight identity; literal `$` pastes and history entries had to preserve `literalInput` across switch, stash, undo, queue recall and failed sends.
  - Cross-OS testing uncovered case-insensitive APFS ranking in `/add-dir` directory suggestions and POSIX-only PATH/editor assumptions on Windows.
  - Authenticated live verification passed 10 of 11 routes (including `headless-lifecycle` and `agy-probe`), leaving `orchestrator-eval` (`blocked_input` on `step5-todo-readme` and `step5-celsius-cli`) and terminal-specific manual checks in `docs/MANUAL-TESTS.html` tracked in `PENDING.md`.

### 0.12.0 — Daily CLI continuity, interactive `/diff`, `/export` and local `/restore`

- **Checkpoint A (PR #30):** CLI launch continuity (`-c`/`--continue`, `-r`/`--resume [query]`, `--model`, `--effort`, `--mode`, positional initial prompt), `ResumePicker` local `pinned`/`archived` metadata with `Alt+P`/`Alt+A`/`Tab`, `/export [md|json|html]` and estimated `/context` breakdown with `c`/`f`/`x` actions. Reserves exact resume IDs even when only local metadata identifies an archived or excluded session. A pending picker load locks the selection until Esc or completion. In Agents, choosing another session, starting a new session, closing the pending row or leaving the view cancels later settings writes and activation. Exports follow transcript block order and mark gaps in retained tool output and diffs. Context estimates reuse completed counts while a reply streams.
- **Checkpoint B (PR #31):** Pinned `/diff [ref]`, inline diff spans, split mode (`v` at >=140 columns), session-attributed filter (`f`), hunk quote-to-prompt (`a`), guarded `Space` stage/unstage and `Cancel`-focused `d` discard (amending the 0.4.0 read-only ruling; open and refresh stay read-only), `/review [base|staged|uncommitted]`, styled markdown table cells across grid/cards with shared search rows, stateful multiline syntax highlighter, and live elapsed seconds on active thoughts/tool rows without animation-rate preview rerenders.
- **Checkpoint C (PR #32):** Opt-in `fileCheckpoints: false` in `config.json`, private bare shadow-Git store under `<stateDir>/checkpoints/<workspace-hash>/`, directory-bound `/proc/self/fd` containment across capture/evidence/preview/apply (fails closed off-Linux), exact raw content digests and permission preservation, overlap markers persisted across eviction, checkout-local coordination across primary/additional directories and keepalives, and two-step `/restore` overlay (`RestoreOverlay.tsx`). Local files only; ACP conversation history untouched.
- **Difficulties:**
  - Two Astra 6.3 high review rounds caught subtle shadow-Git isolation, ancestor symlink swap, lossy CR-sanitized evidence hashing, stale `write.lock`/abandoned pin, umask `002`, exact `maxFiles` temp-file counting, overlap expiration, and in-place temp-file verification issues.
  - Cross-OS CI caught macOS `/var` -> `/private/var` symlink aliases and Windows short paths (`RUNNER~1`) affecting shadow-state checks, tool attribution, state exclusions, and Git config null-device paths (`/dev/null`).
  - Live `agy` verification routes were selected via dry-run only and remain unexecuted in CI.

## Next

Planned versions live in `docs/workflow/plans/`. When a version ships, add its entry above.
