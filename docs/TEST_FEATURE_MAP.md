# Test feature map

Every shipped feature once, by category, with the test(s) that cover it; the checklist of behavior to preserve. Scope and decisions: `PROJECT_SCOPE.md`. Hand checks: §19. Invariants: `AGENTS.md`.

**Format:** `- Feature → KEY "test"`. `"test"` is a substring of a `describe`/`it` title in that file. `manual` = only by hand (§19). `no test` = gap.
**Adding a feature:** put it under its category, extend that category's owner file (an `it.each` row where one fits), add its line here.

**Keys** (`tests/…`): P `acp/protocol` · Q `acp/quota` · SP `acp/subprocess-policy` · W `acp/wire-parsers` · C `e2e/cli-process` · A `e2e/tui-acp` · CB `input/clipboard-images` · WU `input/workspace-and-util` · FX `store/acp-fixtures` · LS `store/local-stats` · PS `store/persistence` · SS `store/session-store` · CS `ui/chat-stream` · CL `ui/chrome-and-layout` · PM `ui/pickers-and-modals` · PI `ui/prompt-input` · PQ `ui/prompt-queue` · SW `ui/session-switcher` · SR `ui/slash-routing` · TE `ui/terminal-and-exit` · FA `helpers/fake-agy.ts` (`invariantErrors`, asserted by every fake-agy test).

## 1. Startup and CLI (owner: C)
- Version alignment and basic terminal handoffs → C "aligns package manifests"; C "TERM=dumb skips alternate screen"
- Flags `--isolated`/`--process-per-session`, `--debug`, `--no-mouse`, `--cwd <dir>`, `-h`, `-v` → C "argument errors exit 2"; C "applies --process-per-session"
- `--help`/`--version` exit before Ink/agy; help lists resolved state dir and files → C "startup checks, help and colors"; C "prints the resolved state directory in --help"
- Unknown flag → `sgy: unknown option`, exit 2 → C "argument errors exit 2"
- Non-TTY stdin/stdout → exit 2, no escape codes → C "refuses to start without a TTY"
- `sgy doctor` non-TTY diagnostics (exit 0/1, zero Ink/React imports, bounded policy-safe checks without creating state) → C "runs sgy doctor in a non-TTY piped shell"; C "reports healthy, unknown-version, advisory-only, and required-failure diagnostics"; C "formats summaries and checks state dir edge cases"; C "finds executables with Windows PATH and PATHEXT rules"
- Dim `Starting agy acp…` erased before first frame; later setup error on its own `sgy:` line, exit 1 → C "erases the Starting line"; C "stops the client when setup fails"; TE "reports a setup error on its own line"
- agy gate `agy acp --help`: ≥1.5.0, logged in, `sgy:` errors (not found, not executable, too old, not logged in) → P "accepts agy >= 1.5.0"; P "checkAgyAvailability & startup error mapping"; SP "semver & checkAgyAvailability policy"
- Parallel startup: agy check, root resolution, lazy imports, quota probe before agy is ready → C "overlaps startup checks"; C "loads the ACP SDK dynamically in parallel with preflight rather than before it"
- Shared non-UI engine lifecycle (`bootstrapEngine`): launch-folder fallback, idempotent async/sync teardown, isolated cleanup failures, terminal abort across callbacks/awaits, and preflight sibling cancellation → C "bootstrapEngine lifecycle"
- Partial startup disposal and preflight/quota signal termination (including stubborn children ignoring SIGTERM and double SIGINT) → C "disposes partial initialization"; C "during startup ($stage)"; C "stops a stubborn $probe probe on SIGINT"; SP "aborts a held git lookup"
- Engine modules load without React, Ink or UI (with positive UI control) → C "Node import probe for"
- OSC 11 startup probe drains buffered chunks, preserves early keystrokes and releases stdin if the agy check fails → C "wires TTY alternate-screen"; C "releases startup stdin when the agy check rejects during OSC 11"
- Saved default model/effort at startup; refused ones joined into a `Warning:` banner → C "overlaps startup checks"; A "a default model agy no longer offers warns once"
- Launch folder vs project root; `--cwd`; deleted current folder → exit 1 → C "gives the App the project root and the launch folder separately"; C "a current folder that no longer exists"; SP "resolveLaunchFolders"; A "launch folder vs project root"; `--cwd` on a denied Windows ACL: manual
- React production build unless `NODE_ENV` set; failed load rolls back → C "a load failure rolls back"; Windows children: manual
- Workspace root: `.git` dir short-circuit, bounded git fallback, `.sgy/worktrees/` reads own metadata → WU "resolveWorkspaceRoot"; WU "reads a worktree under .sgy/worktrees"
- Debug log: `--debug`/`SUPERGRAVITY_DEBUG=1`/`ANTI_FRICTION_DEBUG=1`; XDG dir 0700, file 0600 `O_EXCL`; two 10 MiB parts, oversize notices, five runs plus recent and live exceptions, paths on exit except SIGHUP → SP "debug-log"; SP "refuses to reuse an existing path"; P "debug log on %s never reuses"
- Rotation, file ownership, pruning and exit paths → SP "bounded parts", "prunes old debug runs" and C "POSIX PTY terminal contract"
- Debug log redacts base64 images and the orchestrator bridge token → SP "elides base64 image data"; SP "never writes the orchestrator bridge token"; SP "scrubs a registered secret"; P "debug log scrubs both closed Planners' tokens"; P "with debug off an echoed token cannot reach the transcript"
- Windows spawn: only drive-absolute or UNC `PATH` folders (relative, empty, `C:rel` and rooted `\x` entries skipped), `.exe`/`.com` > `.cmd`/`.bat` via `ComSpec`, `windowsHide`; a miss is `ENOENT` with a PATH diagnostic before any spawn, in `runAgyCommand` and transport startup → SP "resolveAgySpawn (Windows absolute PATH lookup)"; real Windows: manual

### Internal headless runner (owners P, C)

- Source-only command, TTY-only installed binaries, settings RPCs and Planner attachment → C "keeps headless runner out of the npm package", C "with --cwd, --model, --effort, --mode and --orchestrator"
- Private state, disposable workspace, explicit folder, bounded startup and shutdown, restart and resume → P "subscribes before send", P "fails cleanly and tears down", P "handles mid-turn cancellation", C "starts in an isolated temp state home", C "accepts explicit --cwd"
- Verbatim prompts, advertised commands, path exception, local commands and rejected overrides → P "protocol invariant", P "with exit 2 and no prompt sent"
- Ordered v1 events, bridge and child activity, split credentials, UTF-8 output and bounded diagnostics → P "emits ordered v1 NDJSON", P "redacts secrets, images", P "preserves event ordering and clean NDJSON"
- Mode verification on reused Builders, one-time approvals, stale FIFO replies and blocked input outside the focused session → P "separates agent mode", P "permission policy", P "drops a stale permission reply", P "observes a blocked Builder"
- Independent sessions, crash recovery, parent release and follow-up while child work continues → P "exercises two independent sessions", P "tracks parent turn release"
- Explicit question answers, unsuccessful stops, outstanding work, exit codes 0–3 and process parity → P "handles waiting_input explicitly", C "exit criteria at command boundary", C "captures the same clean-turn scenario result"

### Internal agy probes and delegation evaluation

- Recorded ACP payloads, fake replies by child and request ID, and malformed messages → W "recorded agy contract", P "fake agy outgoing contract"
- Prompt-free capability, model, settings and command comparisons, quota opt-out and remote status → P "prompt-free agy probe", Q "agy probe quota summary", SP "agy probe remote summary"
- Supervised one-time consent, path checks and write placement across Git folders → P "live session supervision and file-write probe", WU "probe workspace and permission target checks"
- MCP discovery by connection, effective models, background tasks, blocked input, keepalive and Builder write attribution → P "orchestrator evaluation runner and bridge diagnostics"
- Six-prompt denominator, explicit delegation, token totals and readiness threshold → P "delegation scoring and readiness"

### Internal persistent PTY pilot and screen checks (owner C)

- Shared Python 3 PTY relay, `@xterm/headless` NodeNext adapter, plain-Node ESM load, split UTF-8, DEC 2026 frames, cell regions and named timing helpers → C "xterm-terminal loads under plain Node ESM"; C "PtySession waitForText rejects a stale pre-key frame"; C "PtySession waitForIdle handles DEC 2026 animations"
- Persistent PTY pilot driver, MCP stdio isolation, owner-only 0700/0600 Unix-socket daemon, per-PTY serialization, cross-session concurrency, allowlisted signals, bounded redacted debug logs, idle expiry, forced teardown and compiled `smoke:pilot` → C "Pilot MCP stdio reuses one persistent PTY"; C "Pilot Unix-socket daemon shares one persistent PTY"; C "sgy-pilot mcp exits cleanly on SIGTERM"; C "PilotDriver supports direct one-shot usage"; C "PilotDriver enforces idle expiry"; C "Pilot harness rejects non-project targets"
- Rendered cell-region layout across `80×24`/`54×14`/`40×12` shrink/grow, `Ctrl+X Ctrl+S` chord, setup/overlays, `/find`, disposable `/diff`, non-truncated permission approvals, traced `Ctrl+G` editor return, full mode/attribute restoration (including broken-restore failure) and matched engine/PTY replay → C "checks semantic xterm cell regions across 80x24, 54x14, 40x12"; C "renders disposable /diff overlay and non-truncated PermissionModal"; C "Ctrl+G hands a cooked terminal"; C "PtySession synchronizes resize across PTY and xterm and fails assertCleanExit"; C "replays a matched fake agy scenario through headless engine"

## 2. agy process and ACP (owners: P, SP, W)
- One shared `agy acp` multiplexed by `sessionId`; parallel turns, no global lock → P "multiplexes concurrent sendPrompt turns"
- `--isolated` per-session workers → C "applies --process-per-session"
- `clientCapabilities: {}`, no prompt overhead → FA (every fake-agy test)
- Tolerant `session/update` decoding → P "decodes tolerant session/update variants"
- `initialize` parsing, plan tier → W "parseInitializeResponse"; W "parseAccountTier"; P "parses accountTier with per-model thought levels"
- Config, mode and model parsing → W "parseSessionConfig"; W "extractSessionMetadata"; W "parseConfigUpdate and parseModeUpdate"; P "clears stale thoughtLevel when session/load omits thought_level"; P "skips applySessionUpdate when setModel or setConfigOption returns no configOptions"
- Model and effort catalog → W "domain/models"; W "effort-catalog"; W "recognizes the supported spelling"; W "uses the fallback spec and no catalog default"
- Gemini Helium (`gemini-helium`) has four advertised effort levels, no default label, a teal He tile and Gemini quota → W "recognizes the supported spelling"; PM "Helium offers all four levels"; CL "model art"; CL "Helium uses Gemini"
- Model catalog drift (`compareCatalog`, Status tab notice, verified-version labels in preset view and effort picker) → W "compares advertised base IDs in %s"; W "keeps fork and live model lists session-local while logging drift once per connection"; PM "labels catalog facts by verified agy version in EffortPicker, OrchestratorPresetView, and StatusTab"
- `runAgyCommand`: policy env, timeout, output cap, UTF-8 chunks → SP "runAgyCommand"
- Crash recovery: turns → interrupted, respawn, reload open non-closed sessions (with extra dirs), restore settings → P "recovers from single and chained crashes"; P "Review Focus #1"; P "session lifecycle: permission, cancel, crash"
- Crash-loop cap: >3 crashes in one recovery episode (a recovery running, or settled <60 s ago) errors every session and names `/restart`, however long each replay takes; `/restart` recovers → P "stops respawning after the fourth crash of one recovery episode"; P "a crash $gapMs ms after a recovery settled starts a new episode"
- Shutdown: cancel → SIGTERM → SIGKILL; Windows `taskkill /T /F` → P "escalates stop() SIGKILL"; C "supports --no-mouse and escalates SIGTERM"; SP "Windows termination"
- Overlapping permission requests answered in order → P "answers overlapping session/request_permission calls"
- `/remote-control start|status|stop` (30 s, 64 KiB, one in flight) → SP "createRemoteControl"; SP "parseRemoteControlStatus"
- Real agy contract (help text, ACP, usage JSON) → manual

## 3. Sessions (owners: P, A)
- Newest-first resume, retry and grapheme-safe IDs → A "orders the full scoped /resume"; A "distinguishes loading, later-page failure"; PM "computes distinguishing IDs"
- Shared checkout warning in Agents view only (active peers, configurable toggle, no in-chat banner) → A "shared-checkout warning in Agents view only"
- New-session defaults `defaultModel`/`defaultEffort`/`defaultMode` (`auto`) via `session/set_model` + `session/set_config_option` → PM "new-session settings"; A "/new applies the saved default model"; A "an unadvertised default mode sends nothing"; P "default mode for new sessions"
- `/resume`: `session/list` filtered by project root, builders excluded → SP "session filtering by root"; WU "filterSessionsByRoot"; A "filters /resume to the current workspace"; P "paginates session/list"; P "rejects session/load for a missing session"
- Exact resume IDs take precedence over prefixes, including excluded IDs found only in local metadata → C "using scoped listed recency"
- Pending resume freezes the filter and tab, Esc cancels startup intent and later settings writes → A "drops a cancelled resume intent", A "resume restores saved model"
- Ordered transcript exports and context estimates preserve large diffs and truncated output → SS "exports retained tool blocks", SS "exports only visible text"
- Resume restores saved model/effort/mode, skips missing models, one warning banner → A "resume restores saved model", P "restores saved model, effort, and mode even when"
- Settings survive restart, crash, `/reload`, `/fork` → P "restores model, effort, and mode across restart()"
- `/fork`, `/add-dir` (persisted), `/logout` → P "handles /fork, /add-dir"; P "a fresh agy process loads a session with the folders"
- `/reload` with rollback and turn guard → P "reloads from real fixture with rollback"
- `/clear` resets in place, keeps title/color/disk history → SR "/clear session lifecycle"; A "resets the current session in place on /clear"
- Session title: local override > agent title > first prompt → SS "session display title"; SS "stores and persists local session title overrides"

## 4. Turns, tool calls and store (owners: SS, FX)
- Late native calls stay on the original turn and activity timers stop on disposal → SS "late subagent tool_call_update"; SS "dispose cancels pending subscribeActivity"
- Prompt sent byte for byte, shown stripped; one turn per session → P "sends a prompt with terminal escapes"; P "sendPrompt rejects overlapping re-entrant turns"
- Images as ACP `image` blocks after text (before if prompt starts with a chip), gated on `promptCapabilities.image` → P "sends image blocks with zero overhead"
- Interrupted turns: unfinished calls `⊘ interrupted`, `Interrupted`/`Turn failed[: msg]` line; crash notice is an error → SS "turn end state"; SS "turn end state edge cases"; A "settles a cancelled turn's running tool call"
- Stop reasons `max_tokens`/`max_turn_requests`/`refusal` settle calls with a notice → SS "turn end state"
- Replayed unfinished calls marked interrupted → SS "finishLoad settles calls"
- Background updates isolated, badges throttled, bursts coalesced → SS "isolates background chunk updates"; SS "Review Focus #2"
- Status transitions, commands, usage, mode, config updates → SS "applies commands, usage, mode, config options"; SS "a thought chunk during an approval"
- Usage summed; invalid `usage_update` rejected → SS "sums token usage"; SS "rejects invalid usage_update"
- agy text stripped of terminal controls once at store entry, split 7-bit and 8-bit escapes joined (the held tail lives on its session, so stores with equal ids never share one; a failed reload drops the replay's tail), incomplete CSI dropped at turn end → SS "agent text reaching the store is free of terminal escapes"; SS "sanitizes finalized display fields"; SS "matches whole and split chunk delivery"; WU "stripTerminalControls"
- Tool-call parser (malformed → plain line) → FX "parseToolCall"
- Tool output kept as first and last 2,048 chars with a marker → SS "tool result text"; CS "marks the dropped middle"
- Bounded diffs, >64 KB precomputed → SS "captures bounded tool call diffs"
- `update_steps` checklists parsed, frozen at turn end → FX "task steps parsing"; FX "task steps in the store"; FX "replays task-steps-live.json live"
- Subagents extracted → FX "extractSubagent"
- Live turns stamped with time and thought duration, replay not → SS "stamps live turns with timestamps"
- Post-transition store invariants (`SessionStore.assertInvariants`, Vitest soft assertions, headless `invariant_violation` exit 1, interactive debug channel) and 50-run seeded session/turn/recovery command model → SS "checks the active ID after removal"; SS "reports an invalid snapshot once"; SS "checks a completed batch once"; SS "attributes a violation in a completed async callback"; SS "matches an independent model of open sessions and turns through crash recovery"; P "stops a held prompt on an asynchronous store violation"

## 5. Approvals and questions (owner: PM)
- Question guard and batched edits, toggles, navigation and Back → A "guards early Enter"; PM "AskQuestionPicker"
- Permission modal: command and diff first, then verbatim raw input, scrollable, never truncated → PM "shows the diff before the raw input"; PM "renders prepared or built details"; A "never shows an approvable command without its text"
- Enter ignored 250 ms after each request, restarted by early Enter → PM "guards Enter after opening"; PM "ignores Enter held across"
- Focus on first one-time allow → PM "focuses the one-time allow"
- Control bytes (C0, DEL, C1), lone CR, bidi/zero-width shown; tabs expanded; argv boundaries → PM "spells out escape sequences"; PM "expands tabs in diff lines"; PM "shows a lone carriage return"; PM "strips terminal controls from agy's labels"
- Short terminals: every option shown, details ≥3 rows with `▼ N more lines`, else too-small screen → PM "permission modal in short terminals"; A "shows every permission option in a short terminal"; CL "the permission modal in the app"
- `Esc` → cancelled; overlapping requests queue in order and preserve the draft → A "cancels the pending permission along with the turn on Esc"; A "queues overlapping permissions unselected over a draft"; PM "treats Enter as a no-op without options"; P "handles permissions, cancelTurn"
- Permission mode, `Shift+Tab` cycles via `session/set_config_option` → A "coalesces duplicate Shift+Tab mode changes"; A "applies every picker through the App"; PM "ConfigPicker"; PM "list pickers select"
- `ask_question` picker: hides agy numbered text, wraps or cuts question, single/multi/Other, layered `Esc` → PM "AskQuestionPicker"; PM "ask_question layout and layered Esc"; PM "AskQuestionPicker in a few rows"; SS "handles ask_question lifecycle"; CS "hides trailing numbered choices"; CS "keeps choices hidden and renders the answered pill after ask_question submission"; CL "the ask_question picker in the app"
- Approvals and questions end to end → A "scrolls a long approval command"; A "submits comma-joined options"; A "clears ask_question Other input"; A "dismisses ask_question on Esc"
- Modal `1`–`9` instant selection hotkeys (250 ms Enter guard, armed/budget checks, Kitty release/repeat/Super/Hyper and paste rejection, multi-select toggle, window offset, single-shot `CopyPicker`) → PM "supports 1-9 instant selection hotkeys"; PM "supports 1-9 hotkeys respecting guard"; PM "supports 1-9 instant selection by window offset"; PM "consumes only the first selection or cancel per instance"; A "blocks digit and Enter approval when wrapped permission options do not fit"; A "exercises modal 1-9 hotkeys, Alt+1..9/0 session switching, and /view quote end-to-end"

## 6. Prompt editing and history (owner: PI)
- `Shift+Enter`/`Alt+Enter`/`\`+Enter newline; Enter on whitespace clears → PI "PromptInput editing keys"; PI "turns a backslash and Enter"; PI "clears a whitespace-only draft"; PI "Ctrl+Enter and Shift+Enter sequence classifiers"; legacy terminals: manual
- One chunk `text\r` submits; newline then text is a paste → PI "submits text and a trailing Enter"; PI "keeps line breaks and tabs of an unbracketed paste"; PI "Enter batched with other input"
- Bracketed paste normalized and sanitized; long paste folded → PI "strips escape and control characters from a bracketed paste"; PI "PromptInput paste sources"; PI "PromptInput long pastes and height cap"
- Height capped at 40% of rows (2–10), scrolls with caret → PI "caps the height of a long typed prompt"
- Grapheme-aware editing, cell widths, char-wrapped rows → PI "edits and moves over whole grapheme clusters"; PI "never splits a grapheme cluster"; PI "moves between visual rows by cell width"; PI "prompt-wrap geometry"
- Readline keys (`Ctrl+A/E/U/K/W/B/F/D/Y`, `Alt+D/B/F`, `Alt/Ctrl+Backspace` word delete, word moves) → PI "supports readline motions"; PI "Ctrl+B and Ctrl+F collapse"; PI "Home/End move within the visual row"; terminal Ctrl+Backspace bytes: manual
- Selection and copy (`Shift`+arrows, `Ctrl+Shift+C`, mouse click/drag) → PI "PromptInput copy selection"; PI "PromptInput mouse selection"
- Visual-line `↑`/`↓` with sticky column → PI "PromptInput vertical navigation"
- History `↑`/`↓` and `Ctrl+R` search (both ways, one-chunk keys, paste into query, suffix-first budgeting, fuzzy match, `Ctrl+S` wrap) → PI "PromptInput history"; PI "PromptInput Ctrl+R reverse search"; PI "Ctrl+R search with keys batched"; PI "Ctrl+R steps back to newer matches"; PI "budgets suffix first in formatHistorySearchLine"; A "recalls the previous prompt with ↑"; A "finds a previous prompt via Ctrl+R"
- Session-scoped `DraftSnapshot` & stash ownership across layouts, failed-send scoping, undo/redo (`Ctrl+_`, `Alt+Z`, `Alt+Shift+Z`), kill ring (`Alt+Y`), structured `Alt+S` stash/pop/swap, and shared grapheme-safe `useSingleLineInput` → PI "saves and restores full DraftSnapshot"; PI "PromptInput undo and redo"; PI "PromptInput kill ring and Alt+Y yank-pop"; PI "PromptInput structured stash and Alt+S"; A "keeps per-session, sessionless, and Agents drafts and stashes isolated"; A "scopes failed-send restoration and clipboard reads to the originating session"; A "checks the live draft slot before a clipboard result commits"; A "preserves literal paste, folded pastes, and cursor position when an Agents submission fails"; PM "handles ZWJ emoji and combining marks"; PM "deletes ZWJ emoji and combining marks"; PM "supports grapheme-safe editing with emoji, ZWJ"; PM "supports grapheme-safe editing and cursor motion in Config search"
- Idle empty-prompt `Esc` clears lingering banners → CL "dismisses a lingering banner on Esc only when the prompt is idle and empty"
- Direct session switching (`Alt+1`–`Alt+9`, `Alt+0` MRU, `Alt+A` jump-to-attention) preserving per-session drafts → SS "tracks open-session MRU"; CL "direct session switching and jump-to-attention"; A "exercises modal 1-9 hotkeys, Alt+1..9/0 session switching, and /view quote end-to-end"
- `?` on empty opens help → A "opens the help overlay without a session"
- Caret visible under `NO_COLOR` → PI "still draws the caret in inverse video"
- Restored drafts (failed send, `pendingDraft`) → PI "PromptInput restore() and pendingDraft"

## 7. Clipboard, images and @ mentions (owners: CB, WU)
- Clipboard read/write backends per OS (wl-paste/xclip, pbpaste/pngpaste/osascript, PowerShell) → CB "per-platform clipboard matrix"; CB "real runners with fake clipboard binaries"; real clipboard: manual
- Write fallback: native → `tmux load-buffer` → OSC 52 (raw + tmux-wrapped); OSC-52-only copy named → CB "falls back to OSC 52"; CB "writeClipboardText under tmux"; CL "the copy notice in the app"; real terminal: manual
- Image paste (`Ctrl+V`, empty bracketed paste) → `[Image #N]` chips → PI "PromptInput image chips"; PI "PromptInput late clipboard results"; X11 Ctrl+V: manual
- Pasted image path (`~/`, `./`, `file://`, UNC, quoted) attaches; magic-byte MIME; 20 MB cap → CB "parsePastedPath"; CB "pasted image files"; CB "detectImageMimeType"
- Chips dropped from history, kept on resume → A "recalls an image prompt with ↑"; PS "drops image chips from session prompts"
- `@` mentions: fuzzy files/dirs, basename bonus, dirty-Git boost, visible match highlights, `Tab`/`Enter` inserts `@rel/path ` → PI "PromptInput @ mentions"; PI "PromptInput @ mention ranking, dirty boost, and match highlighting"; WU "findActiveMention"; WU "formatMentionInsertion"; PI "preserves following prose when completing %s mid-line"; WU "filterWorkspaceEntries"; WU "ranks basename matches ahead of shallow path-only matches"; WU "exposes matching character indices in fuzzyMatch"
- `@path#Lx-y` line ranges: parsing, exact literal `#L` filename precedence, lazy bounded line count, overflow warning, verbatim send → WU "parseMentionRange"; WU "lets an exact literal filename containing #L win over range parsing"; PI "supports @path#Lx-y line ranges"; PI "ignores stale async line-count results"; PI "prefers literal #L filenames when the partial index contains only %s"; A "sends @path#Lx-y line ranges verbatim"
- Listing honors `.gitignore`, skips `.git/`, `node_modules/`, `.sgy/worktrees/` → WU "listWorkspaceEntries"; WU "rejects aliases into %s"
- 10,000-entry cap, partial-index matching, exact-path probe → WU "matching a partial listing"; WU "probeWorkspacePath"; PI "PromptInput @ mentions over a partial index"
- Mentions follow the active session's folder → A "@ suggestions follow the active session's folder"; PI "PromptInput @ mentions across a root change"
- `/copy` targets: response and code blocks, 256-char preview → CB "extractCopyTargets"; PM "CopyPicker labels"; PM "bounds copy previews to 256 characters"

## 8. Running turn and queue (owner: PQ)
- `Esc`/`Ctrl+X` cancel, `Enter` queues, `↑` pops newest, per-session drain, pause/resume, `Ctrl+X Ctrl+S`/`Ctrl+Enter` force-send, failed send restores draft → PQ "running turn: queue, ↑ recall"; PQ "a running queue is not paused"; PI "PromptInput turn and submit keys"
- `Ctrl+X` chord: one chunk or two, expires after 1.5 s, on a new turn, focus or session change; never inside `Ctrl+R` search or shell mode; live-fact disarming → PI "PromptInput turn and submit keys"; PI "PromptInput Ctrl+X chord expiry"; PI "PromptInput Ctrl+R reverse search"; CL "evaluates isChordArmedForFacts against live session, turn, and owner before reconcile"; A "disarms Ctrl+X chord synchronously across same-chunk search and shell transitions"
- Input ownership state machine, pure stamped effects, overlap priority, pre-render identity validation, same-chunk search `Esc` isolation, and Agents shell unmount sync → CL "interaction state machine and ownership"; CL "satisfies an independent priority table and declarative invariants across reconciled and pre-reconcile interleavings"; A "preserves or yields %s when %s arrives"; A "prevents same-chunk search Esc fallthrough"; A "clears shell ownership when Agents unmounts MainPrompt"; A "handles pre-render session switch for Ctrl+T search, Ctrl+X Ctrl+S chord, and Ctrl+X cancel"; A "validates live store session, turn, permission, and ask_question identity before React re-renders"; C "exercises persistent PTY pilot through shrink/restore during approval"
- `Ctrl+G` external editor: expanded pastes, image labels kept or refused, stale draft wins, never sends; session prompt and Agents draft bar; `$VISUAL`/`$EDITOR`/`vi`, private file removed; cooked terminal with signal keys off, editor gets every key, agy survives a typed Ctrl+C → PI "PromptInput Ctrl+G external editor"; A "Ctrl+G edits the draft"; WU "external editor (Ctrl+G)"; C "Ctrl+G hands a cooked terminal"
- Windows Ctrl+G preserves the draft and shows the platform limitation → A "Ctrl+G on Windows keeps the draft"
- Standalone `!`, separate command recall, paste handling and explicit Enter → PI "PromptInput ! command mode"
- Local execution, output limits, cancellation, per-session isolation and transcript replacement → SP "local ! commands (local-shell)", A "local commands stay in their session", A "close during local command setup"
- Local output in every detail mode → CS "local command preview, copy, search and pager"
- Background queues drain independently → PQ "drains a background session's queue"
- Queue rows (≤3 + overflow), narrow title → PQ "queuedPromptRows counts"; PQ "shortens the queue title"
- Interactive queue focus (`Alt+Q` / multi-item `↑`), CRUD/reorder/pause/force-send/clear, live revalidation, paste rejection, budget release and session-close pruning → PQ "preserves single-item ↑ direct recall while Alt+Q and multi-item ↑ focus QueuedPrompts"; PQ "keeps a pause requested while a force-send waits for cancellation"; PQ "revalidates selected item across background drain"; PQ "revalidates queued and forced skills against live advertised commands"; PQ "prunes paused queues, pending force-sends, and in-flight generations"; PQ "ignores bracketed paste while queue is focused"; PQ "preserves pasted literal $ text across queue recall"; PQ "releases queue focus when terminal shrinks"

## 9. Slash commands (owner: SR)
- `/` reaches agy only if advertised; else local or `Unknown command` (kept in history); `/a/b` path is a prompt; `/compact.` unknown → SR "dispatchSlash"; A "sends a prompt that starts with a path"; A "never sends a command word with a trailing dot"; A "slash command matrix"
- Sessionless commands (`/usage`, `/quota`, `/config`, `/help`, `/commands`, `/resume`, `/restart`, `/logout`, `/remote-control`, `/new`, `/clear`) → SR "has a handler per local command"; SW "routes sessionless slash commands"
- Reject advertised command names altered by sanitization and clean descriptions and hints → SS "rejects altered command identifiers and cleans descriptions and hints"
- Menu: grouped Supergravity/agy/Skills, ranked, one row per command with aliases → SR "classifyAgentCommand and buildSlashSuggestions"; SR "slash menu ranking and aliases"; PI "PromptInput slash menu"; PI "PromptDropdown"
- Bare `/` does nothing; destructive commands need the full name → PI "never runs a slash command on a bare"; SR "never puts a destructive command in the first row"
- Local commands (`/model`, `/effort`, `/permissions-mode`, `/color`, `/plan`, `/rename`, `/focus`, `/init`, `/fork`, `/add-dir`, `/reload`, `/logout`, `/remote-control`, `/quota`) → SR "dispatchSlash"; A "applies every picker through the App"
- `/config get|set` (`theme`, `colorblind`, `sharedCheckoutWarning`, `orchestrator.*`, `subagents.maxParallel`) → SR "/config get|set"
- `/compact` forwarded with a context-delta line → SR "formatCompactFeedback"; A "shows next-turn context update on /compact"
- `/restart` (confirm if a turn runs) → A "/restart respawns agy acp"
- `/add-dir` with escaped shell characters → A "adds a folder dropped with escaped shell characters"
- `/init` confirms if `AGENTS.md` exists → SR "dispatchSlash"; what agy writes: manual
- `/find [text]` opens local transcript search → A "searches old failures"
- `/help`, `/commands`, and `Ctrl+P` Command Palette (filter by key/action/command, selectable rows, Enter executes or prefills with stash protection, destructive guard, compact budget guard, `q` types, Esc clears then closes, `?` closes empty filter) → SR "filters help"; PM "keeps a long query on the reserved row"; PM "selects rows with arrows and runs slash commands on Enter"; PM "keeps a visible result row in compact 4-row budgets"; PI "opens Command Palette on Ctrl+P"; A "Command Palette (Ctrl+P)"
- Slash argument and subcommand completion (`/config`, `/quota`, `/focus`, `/color`, `/remote-control`, bounded async `/add-dir` directory suggestions) → SR "slash argument and subcommand completion"; PI "PromptInput slash argument completion"; WU "suggestWorkspaceDirectories"; WU "handles explicit quotes, quote flipping, trailing slashes, and Windows path rules"
- Leading `$` skills picker (fuzzy advertised skills, Tab/Enter prefill or exact `/<name>` wire submit, empty-prompt `@`/`$`/`/` hints, `literalInput` preservation) → SR "filters advertised skills for leading $ queries"; PI "PromptInput $ skills picker and placeholder hints"; A "submits exact advertised /<name> wire text from $ skills picker"
- `/doctor` sessionless local command (coalesced probes, stale-result drop, Agents delivery) → A "runs /doctor in sessions and sessionless view"
- Help catalog → SR "formatHelpText"; PM "help overlay"; PM "HelpOverlay height"
- `/diff` runs locally even when agy advertises `diff`, sends nothing; one ref pins a comparison until refresh, extra arguments show usage → SR "dispatchSlash"; A "/diff lists a modified file"
- Guarded writes, staged content, literal paths and stale confirmations → WU "rejects index path collisions", WU "refuses to restore", WU "rejects an intervening index write", WU "stages and unstages on an unborn branch", WU "stages literal paths", WU "refuses binary", A "/diff defaults to Cancel"
- Editable review scopes, local errors and fork ownership → A "/review", WU "reviews staged changes", SR "dispatchSlash"
- Pinned refs, hunk selection across the 140-column split threshold, session path filter and draft quotes → WU "pins moving refs", PM "switches split", A "focuses a replacement at 54x14"

## 10. Pickers and settings (owner: PM)
- First-launch preview, Config reopening and optional hints → A "first launch"; A "reopens setup from Config"; A "toggles routine hints live"
- Focused replacements and narrow Git error hints → A "focuses a replacement at 54x14"; PM "/diff overlay"
- `/diff` overlay: Staged/Unstaged/Untracked groups, one file's staged and unstaged diffs open separately, `n`/`p` hunks, "not attributed" line on its own row (kept under a long root at 80 columns), controls and bidi characters in the root, branch, names and lines spelled out, Git errors stripped, failed line counts said, non-Git/error/clean/capped states, stacked under 100 columns, `Esc` closes → PM "/diff overlay"
- Windowed lists: `Home`/`End`, `PgUp`/`PgDn`, `Ctrl+N/P`, chunk-safe → PM "list navigation keys"; PM "keys coalesced into one stdin chunk"; PM "shared picker primitives"
- Confirm row: `Cancel` focused on destructive, `y`/`n` → PM "ConfirmPrompt"; PM "confirm button row"
- Failed `/model` switch shows an error and keeps the pending approval active → A "keeps a pending permission answerable after a failed /model switch"
- ModelPicker: inline effort (including empty `modelId: ""`), mid-session confirm, Orchestrator presets → PM "ModelPicker"; PM "Orchestrator presets"; PM "applies the effort step to the model moved to"; PM "empty modelId renders effort levels and selects updated effort"
- Custom Orchestrator view (`s`/`d` save default) → PM "Enter applies without saving as default"; PM "s saves the edited setup as default"; A "applies every picker through the App"
- EffortPicker: supported levels, `s` saves default, `≈N×` vs default → PM "EffortPicker"; PM "save-default and effort keys"; LS "computeEffortMultiplier"
- ResumePicker filter → PM "resume picker filter"
- Lazy overlays → PM "lazy overlay loading"
- ContextPanel occupancy grid and token breakdown → CL "<ContextPanel />"; CL "buildOccupancyGrid"
- Settings modal: Status/Config/Usage/Stats tabs, `←`/`→`/`Tab`, aligned values, one hint line → PM "<SettingsModal />"; PM "SettingsModal tabs, colors and motion"; PM "aligns config values"; PM "drops whole auto-compact hints as the edited value takes up more cells"; PM "SettingsModal Config tab keys in one chunk"; PM "ConfigTabView keeps hook order"
- Usage tab budgets all groups on a single narrow line, Stats tab (heatmap, streaks, `t` All/7d/30d) → PM "Usage tab shows quota buckets"; PM "Stats tab: heatmap"
- Config → Chrome switches between standard and compact → PM "SettingsModal Config tab keys in one chunk"
- Reduced motion row (`on (<cause>)`) → PM "toggles reduced motion"; PM "reduced motion row"
- Status tab Orchestrator row live → A "updates the Status tab's Orchestrator row"

## 11. Transcript (owner: CS)
- Inline edit paths, counts, line numbers and hidden context → CS "keeps the filename and counts"; CS "aligns both sides across hidden context"
- Arrival order thought → text → tools; braille spinner; `Thought for Ns` → CS "transcript scenario over the real App"; CS "thinking labels"; CS "thinking and checklist animation"
- Hidden direction and zero-width marks in prose, titles, tool rows, output, diffs and `/view`. Recall and answers keep original values → SS "spells out hidden format characters", CS "tool call viewer", A "edits multi-line prompts with Alt+Enter"; A "reveals bidi controls in ask_question options"
- `Ctrl+T` and `/find` search text, failures and edits. Tab changes scope, arrows and Enter navigate, → opens the call at a wrapped offset → CS "transcript search", "opens a search hit" and A "searches old failures"
- Search keeps a draft and a stable hit as output arrives. Esc restores an entry anchor or tail. `Ctrl+O` toggles just that entry during search → CS "restores a pinned entry", "starts at the latest hit" and A "searches old failures"
- Detail levels `minimal`/`balanced`/`detailed`, `/focus`, `Ctrl+O` per session → CS "streams thought, text, reads"; CS "minimal (focused) and detailed tool activity"; CS "balanced view grouping"; CS "minimal tool summary"
- Tool rows: one-row header, non-zero exit failed, ≤3 result lines, `Ctrl+O` up to 200 lines → CS "tool row header"; CS "tool call pills"; CS "failure reasons under tool rows"; CS "collapsed command labels"
- `fileIcons` `unicode`|`nerd`|`off` → PS "local-config"; CS "tool call pills"
- Inline diffs → CS "inline diffs"; PM "diffLines computes minimal diffs"
- Large diffs: past Myers' 2,000-edit cap a patience pass anchors lines unique on both sides and diffs the gaps, all under one work budget; past the budget, gaps show as replaced but anchors stay unchanged; both sides always rebuild from the ops, removals before additions → PM "diffLines reconstructs both sides"; timing in `npm run bench` (`scatteredDiffMs`)
- Finished checklist folded to one line → CS "finished checklists"; CS "hides update_steps pills"
- `/view` tool call viewer (`[`/`]`, `c` copy full unwrapped output with loss markers, `a` opt-in folded quote for nonlocal calls only, paste/release/repeat/modifier guards, closes on permission/question/switch) → CS "tool call viewer (/view)"; CS "Ctrl+O shows 200 lines and offers /view"; CS "copies full unwrapped output with loss markers on c"; PM "ignores bracketed paste, repeat, release, and modified hotkeys in ToolCallViewer"; A "exercises modal 1-9 hotkeys, Alt+1..9/0 session switching, and /view quote end-to-end"
- Scrolling: `PgUp`/`PgDn` (viewport − 2), wheel 3 lines, `Ctrl+Home`/`Ctrl+End`, tail follow, submit unpins → CS "pages by the viewport height minus two"; CS "jumps to the top with Ctrl+Home"; CS "scrolls 3 lines per SGR mouse wheel"; CS "follows the tail again"
- Scroll anchored across resize and detail changes → CS "stays scrolled up when the terminal is widened"; CS "resizing width or toggling chatDetail"
- Scroll ignored under overlays → CL "transcript scrolling under an overlay"
- Virtualized rows, cached height estimates → CS "virtual rows and height estimates"; CS "does not re-render unchanged historical entries"
- Mouse drag selection: exact widths, clipping, bubble margin, soft-wrap join, auto-copy → CS "mouse drag selection"; CS "joins soft-wrapped rows"; real terminals: manual
- Chat under 3 rows blank → CS "renders nothing in a chat viewport under three rows"
- Right-aligned user bubbles; `HH:MM` timestamps → CS "user message bubble"; CS "message HH:MM timestamps"
- System lines and notices → CS "system lines"
- Styled table grid and card wrapping, links, copy and virtual rows at resize → CS "searches visible table cards", CS "keeps rendered, selected and virtual table rows", CS "keeps styled segments"
- Multiline string state, block comments and language aliases → CS "tokenizes", CS "keeps multiline syntax state"
- Live thought and tool timers, whole-second tool updates, reduced motion, completion and replay → CS "shows elapsed time on live tools", SS "timestamps live tool starts once", SS "late subagent tool_call_update"
- Markdown: fences, inline spans, setext, rules, task lists, quote rail, GFM tables/cards, width/no-throw property → CS "parses CommonMark fences"; CS "parses nested inline spans"; CS "turns only a finished underline"; CS "renders rules, task lists"; CS "draws block quotes"; CS "lays out GFM tables"; CS "stacks a table as cards"; CS "renders generated Markdown without throwing"
- OSC 8 links with mismatched hosts revealed, bare URLs, decoded relative `file://` paths → CS "renders markdown links as OSC 8"; CS "links bare URLs"
- Syntax highlighting; `── lang ──` header → CS "syntax highlighting, inline markdown"; CS "code block language header"
- One blank row between blocks; tabs at 8-col stops; linear-time parsing → CS "keeps one blank row between paragraphs"; CS "tab-indented text layout"; CS "in linear time"

## 12. Layout, header, footer and dock (owner: CL)
- Full header version and narrow quota windows → CL "full with agy"; CL "keeps both quota windows at 54x14"
- Row budget: prompt + footer never shrink, measured prompt height → CL "useLayoutBudget"; CL "the layout budget follows the measured prompt height"; CL "layout matrix"
- Under 5 rows in standard chrome or 4 in compact chrome: `Terminal too small` + footer, keys ignored, approval note → CL "shows a too-small notice"; A "ignores keys for a hidden permission"; A "ignores Ctrl+C and Ctrl+O while the terminal is too small"
- Compact chrome leaves 20 resting chat rows at 80×24 with a pinned header. Standard leaves 15 without a mascot. Compact selection and approvals → CL "useLayoutBudget", PI "PromptInput mouse selection" and A "shows a permission request over a tall draft"
- Header modes full → compact → line → hidden, `headerSize: small`, monotonic, slash menu never shrinks it → CL "header modes keep the prompt and footer on screen"; CL "a taller terminal never gets a smaller header"; CL "never change the header"; CL "the slash menu stays inside short terminals"
- `stickyHeader` scroll-with-chat moves effort to the prompt border → A "shows effort once while the header is still fixed"
- Header content: title, status glyph (`■` interrupted), model·effort, folder, branch or detached HEAD, `+N dirs` → CL "only labels the active checkout", CL "<Header />"; CL "header status glyphs"; CL "layout matrix"
- Banner 2 + ≤3 lines, `Warning:` → CL "banner height"; CL "keeps a one-line banner"
- Welcome and model art (`small`/`normal`/`big`, wordmark under `NO_COLOR` or <70 cols) → CL "<Welcome />"; CL "model art"; CL "ModelArt width fallbacks"; CL "mascot under NO_COLOR"; A "renders Big model art"
- Art pulses while working, flickers on click → CL "subscribes to the clock while working"
- Footer: one row, mode, hints, `Orch:`, `⇄ remote`, quota, `Ctx:`; drop order, notice never dropped → CL "Footer"; CL "planFooter never drops a notice"
- `Ctx:` tokens vs `min(window, autoCompactOverride || 400K)`, color steps → CL "shows Ctx in tokens"; CL "usage colors"; CL "token counts"
- Activity dock: `update_steps` checklist, subagent strip, swarm → CL "ActivityDock"; CL "TaskChecklist"; FX "replays tool-calls-1.5.25.json live"
- Overlay budget (permission ≤2 summary rows) → CL "never overcommits rows"
- Streaming isolation & cached store snapshot selectors (`useActiveSessionChrome`, `useActiveSessionActivity`, `useActiveSessionTurnStatus`, `useActiveSessionTranscript`, single `refreshCheckout` ownership, zero duplicate subscriptions after remount) → CL "cached store snapshot selectors"; A "streams text, checklist, native tool, permission, usage, viewer, search, and session switch updates cleanly over fake agy"; render-count benchmark in `npm run bench` (`streamingRenderCounts`)
- Planner-only subscriptions, idle Builder countdowns, Planner cache expiry, effort-only updates and reuse of prompt and dock inputs → CL "cached store snapshot selectors". Bell transitions with unchanged attention totals → CL "background attention bell".
- Transcript layout changes select both standard and compact terminal pilots → SP "routes mixed UI/store changes".

## 13. Agents view (owner: SW)
- Wide model and activity columns across resize → SW "updates nested activity in place"
- `←` opens, `→` re-enters → A "opens Agents view with Left Arrow"; A "opens the Agents view on ← without calling session/list"
- Compact Agents header and draft give more rows to sessions → SW "fits more sessions"
- Header previews hovered session without switching → SW "the header follows the highlighted row"; A "updates Agents View header to hovered session"
- Groups Needs input/Working/Idle, no redundant badges, `· current` → SW "groups badges as needsInput"; SW "labels rows without redundant"
- Nested builders → SW "nests child Builder sessions"
- `+ New session` row → SW "pins one + New session row"; A "inline effort selection from + New session"; A "creates session directly from + New session"; A "restores focus to + New session"; A "keeps a failed model-selection warning visible"
- Draft editing, arrows only on empty input, launch-folder history, mentions, attachments, retries and main stash → SW "draft bar" and A "keeps the main stash"; A "shows a hint when submitting a slash command"; A "creates a new session before sending a prompt"
- Draft bar: default preview, `Esc` twice clears, pasted newlines, chunk-safe, hint shortens → SW "draft bar"; SW "Esc twice clears the draft first"; A "the Agents draft previews and creates the saved default"
- Gemini quota strip → SW "compact Gemini quota indicator"
- `open-sessions.json` rows restored as Idle, lazy load, `Loading "<title>"…` → SW "lists unloaded persisted sessions under Idle"; SW "with a Loading"; A "persists non-closed Agents sessions across restart"
- Close with 2×`Ctrl+X` in 2 s (never deletes history) → SW "Ctrl+X cancels first"; SW "asks to close an idle session"; A "retries closing a session with double Ctrl+X"
- `↑ N more · ↓ M more` → SW "shows how many sessions are above and below"
- Shared checkouts: branch, active-only `⚠ shared`, header warning, `sharedCheckoutWarning` toggle, bounded git lookups → SW "Agents rows that share a checkout"; WU "readCheckout"; SS "checkout lookups"
- New session and closing a pending row cancel saved settings and activation during load or model selection → SW "cancels saved restore"
- Full scenario → SW "Agents view scenario"

## 14. Orchestrator (owner: P)
- Slot grants, fairness, cancellation and restart → P "deterministic narrow-race schedules"
- Bridge calls correlated with tasks and child sessions without debug logging → P "exercises background start, parent follow-up, status, cancel, and shutdown"
- Planner attachment replacement, reset, close and cancellation during slot grants → P "attachment facts through the client"
- Background task status, cancellation, notices and parent follow-ups → A "shows queued and running background Builders"; A "clears background work"; P "background work is cancellable"
- Opt-in `orchestrator.enabled`; MCP bridge + stdio shim with `delegate_task`, `tools/list_changed`, per-session HMAC token auth, concurrent delegation to distinct parents, revocation & socket invalidation → P "per-session MCP auth"; P "round-trips initialize, ping, tools/list, and tools/call over the real stdio shim"; P "pushes notifications/tools/list_changed"; P "invalidates connected shims on unbindSession and clearSessionBindings"; P "OrchestratorMcpServer & stdio MCP shim"; SP "mcp probe"
- `delegate_task` effort `low|medium|high|xhigh` → P "attaches MCP only to parent sessions"
- Depth cap 1 (`mcpServers: []` on builders) → P "attaches MCP only to parent sessions"
- Warm reuse, recycle after 12 turns → P "reuses warm builders"
- `maxParallel` FIFO → P "enforces maxParallel concurrency limit"
- Permission ceiling, cleanup, unbind → P "enforces permission ceiling"
- Escalation after failures → P "escalates after maxConsecutiveBuilderFailures"
- Parent cancel cascades → P "cascades parent cancellation"
- Reaper (soft TTL − 30 s, hard 300 s, exemptions) → P "reaper timeline"
- Planner cache keepalive (opt-in) → P "keeps planner cache keepalive off by default"; P "backs off failed planner keepalives"
- A keepalive ping is cancelled once and never cancels Builders; a cancelled, failed or rejected ping ends quietly in `done`; a real prompt pre-empts it (one cancel, then one send; the pre-empted ping is not counted as activity), a ping waiting behind a load yields to a waiting prompt; a visible Planner cancel still stops Builders; the footer says "Refreshing the Planner cache…" → P "a hidden Planner ping that", "a real prompt pre-empts a held Planner ping", "a visible Planner cancellation", "a ping that reaches sendPrompt while a real prompt waits"; PQ "a prompt typed during a hidden Planner ping goes first"
- Footer `Orch:`, live builder strip → CL "Orchestrator footer status and live builders"; A "displays Orch: status in Footer"
- Config patches → PS "merges partial orchestrator patches"
- Bridge attach state across resume/restart; native `invoke_subagent` shown with its normal permission flow → P "a successful resume attaches a previously unconnected Planner"; P "restart revokes the connected shim and reattaches the same Planner on a fresh slot"; P "native invoke_subagent updates next to a delegate_task call"
- Planner choosing `delegate_task` over native subagents → manual

## 15. Quota, stats and context (owners: Q, LS)
- `agy usage --json`: policy env, 30 s, 1 MiB, one in flight → Q "spawns agy usage --json with the policy env"; Q "deduplicates concurrent refreshes"
- Poll 5 min, 1 min floor after a turn, `too_old` stops → Q "start() polls every 5 minutes"; Q "tick respects the 1-minute floor"; Q "too_old is sticky"
- `/quota off` stops polling and retains cancelled probes until bounded termination → Q "setEnabled(false) persists"; Q "retains a disabled probe until termination"
- Parsing → Q "parseAgyUsageOutput"
- `quota-cache.json` instant hydrate, dim after 10 min → Q "quota cache"; Q "hydrates synchronously from cache"; Q "older than 10 minutes dimmed"
- Display `% used`, gradient, `not started` → CL "quota-format"; CL "usage colors"; PM "Usage tab shows quota buckets"
- `stats.jsonl`: append-only, lazy read, bad lines skipped, `stats.json` import → LS "local-stats"; LS "Review Focus #5"; C "stats.jsonl durability"
- Stats analytics (ranges, heatmap, streaks) → LS "summarizeStats"; LS "buildHeatmapGrid"
- Turn facts → SS "emits raw turn facts"
- Auto-compact window (`AGY_CLI_AUTO_COMPACT_OVERRIDE`, refreshed on restart) → PS "auto-compact"; P "applies a changed restart override"; PM "notes that a changed auto-compact threshold"

## 16. State dir and persistence (owner: PS)
- Concurrent operation replay, private parse errors, dangling links, Windows release retries and 50-run seeded state-lock ownership/reclaim command model → PS "concurrent state-file transactions"; PS "per-file state lock"; PS "matches an independent model of file lock ownership, reclaim and cleanup"
- State dir `$XDG_STATE_HOME/supergravity` / `%LOCALAPPDATA%\supergravity`, one-time `anti-friction/` migration → PS "state-dir"; PS "migrates the legacy dir"
- Atomic 0600 writes, Windows `EPERM`/`EBUSY` retry → PS "writeFileAtomic"; PS "every state file is 0600"; real Windows locks: manual
- Write failure keeps memory, shows a banner → PS "state files that cannot be written"; A "still sends a prompt when the state dir cannot be written"
- `config.json` keys including `chrome` (unknown values fall back to `standard`), `theme` (`auto`|`dark`|`light`), and `colorblind`, read-merge-write → PS "local-config"; PS "store persists across reloads"
- `sessions.json` (title, color, dirs, role, settings; replayed load never persisted) → PS "local-session-meta"; SS "persists settings on applyConfig"
- `open-sessions.json` (50 per workspace) → PS "local-open-sessions"; PS "caps each workspace at 50"
- `history.json`: 500/workspace, 5000 total, 2 MB, >16 KiB skipped, dedup, no chips → PS "local-history (history.json)"; PS "caps the total bytes"; PS "skips oversized session prompts"
- History from Agents drafts and subfolders → A "records an Agents draft in history"; A "records a prompt typed in a subfolder"

## 17. Terminal, Ctrl+C, alerts and exit (owners: TE, C)
- Alt screen, hidden cursor, auto-wrap off, SGR mouse (unless `--no-mouse`); restored on every exit path → C "wires TTY alternate-screen"; C "CLI signals and crash teardown"
- Exit codes: 2×Ctrl+C 130, SIGTERM 143, SIGHUP (terminal closed) 129 with no resume hint even when Ink exits before the teardown ends, uncaught exception 1 → C "SIGINT restores the terminal"; C "SIGTERM with a hung client.stop exits 143"; C "SIGHUP tears down like SIGTERM"; C "SIGHUP (terminal closed) exits 129"; C "an uncaught exception restores the terminal"
- A signal during startup (before Ink mounts): Starting line erased, one teardown, no startup error, Ink never mounts → C "while session/new is held"
- `Session "<title>" saved · resume with…` line after exit → no test
- Unhandled rejection: banner, sessions keep running, ≤5 queued, repeats dropped 5 s → C "an unhandled rejection is reported to the UI"; C "internal error channel"; C "logs each rejection with debug on"
- `Ctrl+C`: copy selection → clear draft → 2× exits; notice counts queued prompts → TE "Ctrl+C: copy, clear, then double press to exit"; CL "warns that queued prompts will be lost"
- Resize coalesced (~34 ms) in DEC 2026 sync → TE "createSmoothResizeStdout"; visible effect: manual
- SGR mouse decoding → TE "SGR mouse decoding"
- Kitty keyboard negotiation → TE "kitty keyboard negotiation"; per-terminal support: manual
- Color modes: truecolor detection, ANSI16, `NO_COLOR` (keeps bold/inverse), `FORCE_COLOR` → TE "terminal capabilities"; CL "supportsTruecolor"; TE "color mode from FORCE_COLOR"; TE "keeps chalk's level under NO_COLOR"; CL "NO_COLOR removes every color escape"; appearance: manual
- Light and colorblind palettes, WCAG/Machado contrast and live settings → TE "palette contrast and colorblind distinguishability"; TE "every catalog model accent meets 4.5:1 on light backgrounds"; PM "persists theme and colorblind changes from Settings and /config"
- OSC 11 / `COLORFGBG` background detection, bounded reply handling and stdin restoration → TE "terminal background detection (OSC 11 and COLORFGBG)"; TE "restores raw mode, falls back to COLORFGBG and returns keys on timeout"; TE "bounds reply detection without losing input"; TE "reads a pre-paused raw stream and restores its state and listeners"; real terminals & tmux: manual
- `KeyHints` drops whole hints at narrow widths, with a static check for overlay hints → CL "KeyHints"; SP "keeps overlay key hints in KeyHints.tsx and shortcuts.ts"
- Per-model accent, 12 `/color` accents → A "applies every picker through the App"; TE "light session accents stay legible without changing pill fills or losing pill contrast"; TE "effort previews respect a live no-color theme"
- One `AnimationClock`; reduced motion (`reducedMotion`, `SUPERGRAVITY_REDUCED_MOTION`) → TE "AnimationClock"; TE "useAnimationTick"; TE "reduced motion"
- `Ctrl+L` clear and repaint → CL "Ctrl+L redraw"
- `Ctrl+Z` suspend: whole job stopped (agy too) with the terminal restored; `bg` switches no terminal mode on (the job stops again on SIGTTOU); `fg` brings back screen and draft at the size set while stopped, with no job-control notice; no job control → notice, app comes back; Windows → notice, nothing stopped → C "Ctrl+Z under job control"; C "Ctrl+Z without job control"; TE "on Windows shows a notice"
- Attention badge, throttled bell, OSC 9 (`notifications`) and tmux passthrough (doubled ESC) → CL "background attention (real <App />)"; CL "background attention bell"; CL "wraps OSC 9 notifications once in tmux passthrough"; A "flags the active session's approval"; A "background OSC 9 alert"; TE "shares Level 0 terminal capability helpers"; shown by OS: manual
- Terminal status reporting (OSC 0/2 tab titles and OSC 9;4 progress states, deduplicated, suppressed while suspended/released, restored on exit/suspend/resume) → TE "terminal status reporting (OSC 0 title & OSC 9;4 progress)"; real terminals: manual

## 18. Policies and helpers (owners: SP, WU)
- Files <1000 lines, 5-level AST layering (all JS/TS extensions, implicit JSX runtime, fail-closed dynamic imports), opaque ID/path boundaries and no unchecked brand casts outside `src/domain/ids.ts`, never names `~/.gemini` or a keyring → SP "keeps every src file under 1000 lines"; SP "layer checker:"; SP "selects all JS/TS source extensions"; SP "rejects unchecked brand casts outside src/domain/ids.ts"; W "domain/ids opaque types and constructors"; W "enforces opaque brand separation at compile time"; runtime never reads them: manual
- Guardrail checks for PR merge bases, push endpoints, CI job matrices, verification scripts, invariant diagnostics and hooks, scoped overrides and checker edits → SP "guardrails diff, receipts, and verify:live (0.8.7)"
- Canonical working tree hash, historical and fresh receipts, selected Vitest results, Windows arguments, interrupted probes and required scenario evidence → SP "guardrails diff, receipts, and verify:live (0.8.7)"
- Deterministic LPT test sharding, `verify:live` async DAG with single Vitest JSON report reuse, bounded pool and serialized interactive permission lock → SP "partitions test files deterministically with LPT weighted sharding"; SP "runs async DAG, bounded LPT pool, async lock, eval --concurrency validation, and reuses single Vitest JSON report in verify:live"
- Standalone MCP input hashes, source and built probe separation, malformed tool data and missing Git context → SP "mcp probe"
- Global `useExhaustiveDependencies` (zero inline suppressions), AST Ink-mock and direct-sleep policy checks (shared `createBindingOps`, lexical predeclaration, `const` strings, `ObjectCell` + `regionId` ownership, array length ranges, rest destructuring, forwarding-spy `SAFE_REST_ARRAY_METHODS` allowlist), and per-group branch coverage floors (`vitest.config.ts`) → SP "rejects Ink mocks across tests/"; SP "rejects direct sleeps and timers outside named helpers across tests/"; SP "matches every coverage group glob in vitest.config.ts to real src files and fails a below-floor group despite green global coverage"
- Wire invariants (no capabilities, no prompt wrapper) → FA
- Semver, fuzzy match, workspace-relative paths → WU "semver"; WU "fuzzyScore"; WU "fuzzyFilter"; WU "workspaceRelativePath"
- `/diff` reader: staged and unstaged sides, renames, deletions, type changes (two patches, each numbered), empty files added or deleted, a change undone after listing, untracked text/binary/over 1 MiB, spaces, newlines and wildcard names (literal pathspecs), names that aren't UTF-8 kept apart and not shown, unborn branch, conflicts as a summary, inherited relative `GIT_DIR`, links never followed (last component or a folder on the way), no clean filter run (a failed filter query stops the read), one time limit per read, failed line counts reported, no index write or lock left, non-Git folder, no git → WU "/diff working-tree reader"

## 19. Tests can't cover these: check by hand when you touch them
Format: what → why untestable → how to check. Also do the per-release list in `MANUAL-TESTS.html`.
- Real agy contract (`agy acp --help` text, ACP messages, `agy usage --json` shape, `remote-control`, local-command collisions) → no agy or sign-in in CI; suite uses `tests/fixtures/` and the fake agy → after each agy release run `npm run probe` and re-record fixtures when needed.
- Windows processes (`.cmd`/`.bat` via `ComSpec`, `taskkill /T /F` tree kill, `.exe` first) → needs real Windows trees; branches run with injected platform → start `sgy` with a `.cmd` agy shim, Ctrl+C twice, no `agy`/`node` left.
- Windows rename retry vs real AV/indexer locks → can't force a lock → if users report `EBUSY` on save, add a backoff.
- Windows file modes → Node maps 0600 to read-only only → nothing to check.
- OS clipboard really receiving/serving text and images → no display or clipboard tools in CI (fake binaries prove argv/stdin) → `/copy` and image `Ctrl+V` on Wayland, X11, macOS, Windows.
- OSC 52 reaching the system clipboard → terminal and tmux settings (tmux 3.3+ drops the wrapped form) → copy over SSH and inside default tmux.
- Bell / OSC 9 actually shown → terminal and OS decide → background permission in iTerm2, kitty, WezTerm, Windows Terminal.
- How colors look (truecolor/256/16; pill labels black or white on their color, not gray) → appearance and ANSI not tested by policy → light and dark themes; pills `peach`/`sand`/`lime`/`rose` in Header, Agents, `/resume` on GNOME Console and Konsole, truecolor and `COLORTERM= TERM=xterm`.
- OSC 11 background detection per terminal and under tmux → terminal and multiplexer replies vary (tmux answers with its own default background; some consoles never answer) → start `sgy` with `theme: auto` on dark and light terminals (GNOME Console light, Konsole Breeze light, macOS Terminal "Basic"), directly and inside tmux.
- Light-theme legibility per terminal → real terminal backgrounds and ANSI16 schemes differ from reference `#FFFFFF` → inspect approval box, diffs, usage bar, and session pills on light terminals.
- Colorblind palettes on real screens → Machado 2009 simulation is an approximation → enable `colorblind` on dark and light terminals and inspect diffs, status icons, and warnings through a color-vision simulator on a screenshot.
- Emoji/CJK/ZWJ widths outside tmux → terminals disagree → `漢字 👨‍👩‍👧 🇧🇷 é` in macOS Terminal and Windows conhost.
- DEC 2026 sync preventing tearing → visible effect not capturable (wrapping is asserted) → resize fast in a 2026-capable terminal.
- Real SGR mouse events; Shift+drag native selection → terminal-side → wheel, click, drag, Shift+drag per terminal.
- Shift+Enter / Ctrl+Enter in legacy terminals → same bytes as Enter; terminal limit → none (fallbacks `\`+Enter, Alt+Enter, Ctrl+X Ctrl+S).
- Bytes sent for Ctrl+Backspace, Ctrl+Shift+C, Ctrl+V → terminal and config dependent (VTE sends `^H`: one char deleted) → try them per terminal after key-handling changes.
- Kitty keyboard support per terminal → terminal-side (negotiation is tested) → Ctrl+Shift+C in kitty, WezTerm, foot, Ghostty.
- Never reading `~/.gemini`, agy tokens or the keyring at runtime → a test proves only paths it runs (static check exists) → review any new `$HOME` access.
- `NODE_ENV` unset in children on Windows with the React preload → Windows CI can't start the full app → on Windows run `sgy` with `NODE_ENV` unset; a tool agy runs must not see it.
- Planner choosing `delegate_task` over `invoke_subagent`; delegation count → a model's choice → with real agy, Custom Orchestrator and `--debug`, count calls over 10 delegation-heavy prompts ([the delegation checks](MANUAL-TESTS.html#orchestrator)); `npm run probe:mcp` checks the shim.
- `--cwd` on a Windows folder whose ACL denies listing → real ACL/user differs from CI admin → deny listing, `sgy --cwd <folder>` exits 2 with `can't open folder`.
- Which `AGENTS.md` real agy writes on `/init` (session folder vs git root) → needs real agy → in a subfolder with `AGENTS.md` only at the root, run `/init`, see which file is written.
- agy file tools resolving relative paths from the session folder (`sgy --cwd Y` run from X) → agy keeps the shell's folder → `npm run probe -- --check-files` verifies writes across root/subfolder/worktree; check read/list with different `probe.txt` in X and Y.
- Path keys on case-insensitive volumes (macOS case, drive-letter case, UNC, junctions, `subst`) → no macOS/Windows machine → `~/Code/Repo` vs `~/code/repo`, `C:` vs `c:`: history and open sessions not split.
- Bidi rendering and OSC 8 destinations in Konsole and GNOME Console → manual ([MANUAL-TESTS.html](MANUAL-TESTS.html#chat))
- Compact prompt mouse coordinates inside tmux → manual ([MANUAL-TESTS.html](MANUAL-TESTS.html#tmux))
- Last line of a long failing run in chat → real output shapes come from agy → a 300-line command exiting 1: row ends with the real last line; `/view` shows head, marker, tail.
- `@` past 10,000 files and typing speed → needs a big repo and a person → type `@` + the exact name of a file sorting last: offered first; exact deep path in a big non-git folder appears after `Indexing files…`.
- Shared checkouts on real Windows paths → real drive-letter case (`C:` vs `c:`) differs from POSIX tests → open two sessions in one checkout using `C:` vs `c:` and one in a linked worktree: active peers show `⚠ shared` in Agents view, worktree not.
- Platform-gated tests skip elsewhere (`runIf`/`skipIf`): PTY (`python3`, POSIX), file modes (POSIX), fake clipboard binaries (POSIX), git tests (`git`) → a green Windows run doesn't prove these → run the suite on Linux too.
