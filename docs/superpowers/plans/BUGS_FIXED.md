# Supergravity — Bugs We Fixed (history)

Each item has its commit, with one commit per fix. Open bugs are in `BUGS_OPEN.md`.

## Initial build (Tasks 1–10, `c1e9535`..`68876f8`, review fixes `4dcfaa6`)
- Scaffold, debug log, workspace scoping, session store, ACP client with parallel turns and crash recovery, mascot, layout, pickers, permission modal, `ask_question`, session switcher, App/CLI.

## Batch 1 — review findings + manual testing (`0fbd1e4`..`f0f4ce6`)
| # | Bug / change | Commit |
|---|---|---|
| 1 | Agent thoughts were mixed into the answer; now a separate dimmed "Thinking…" block | `0fbd1e4` |
| 2 | Enter on a highlighted slash suggestion sent the typed text; now it completes (Tab too) | `0950f03` |
| 3 | No multi-line input; added `\`+Enter, Alt+Enter, and bracketed paste with normalized newlines | `c3c720c` |
| 4 | 1st Ctrl+X closed the session; now 1st = cancel, 2nd within 2 s = close + remove; recovery skips closed sessions | `9dbd6ab` |
| 5 | Permission modal truncated the command and hid diffs; now shows everything, wrapped and scrollable | `406a937` |
| 6 | No alternate screen; terminal not restored on every exit path | `f7fdde2` |
| 7 | Layout not sized to the terminal; no clear on resize | `46b4950` |
| 8 | `<Static>` transcript couldn't scroll; replaced with a viewport (PgUp/PgDn, follows the tail) | `9677830` |
| 9 | Debug log in an unsafe place (chmod after create); moved to the XDG state dir, created 0600 with `O_EXCL` | `656eb97` |
| 10 | Shutdown didn't cancel turns or escalate to SIGKILL; Ctrl+C didn't exit with 130 | `cf1dfd6` |
| 11 | A failed model/config change errored the whole session and orphaned the pending permission | `c3c8cfd` |
| 12 | Prompt-send and session-list errors were swallowed | `2f916b4` |
| 13 | Tests hardcoded `/home/joao`; `Mascot-look/` was not tracked in git | `fc36170` |
| 14 | AGENTS.md was out of date | `28d62f3` |
| 15–16 | Mascot rebuilt from `genie_34x48.png` at native size; welcome screen; hidden below 70 columns | `9ca83ec`, `f0f4ce6` |

## Batch 2 — `Followup_Fixes.md` (#17–#47, `4068c9b`..`3703ec7`)
| # | Bug / change | Commit |
|---|---|---|
| 17 | `/clear`, `/usage` and bare `/` were sent to the model (each cost a turn); now gated | `4068c9b` |
| 18 | `/clear` and `/new` run locally via `session/new` | `b1cb664` |
| 19 | `/help` rendered locally | `2282f42` |
| 20 | `/usage` rendered locally (session totals + context) | `dd5345b` |
| 22 | Enter in the slash menu: no-arg commands run, arg commands insert `/cmd ` | `51673d3` |
| 23–26 | Slash menu columns misaligned, names broke mid-word, descriptions wrapped 3–5 lines | `bd8f472` |
| 27 | Wrong "Interrupted" status after normal turns (`stopReason` mapping); late updates after a turn ended | `bd3203e` |
| 29–30 | ← showed a cramped overlay; now a full-screen Home screen with an adaptive mascot | `340da52` |
| 31 | Header cropped the genie's head; replaced with the small 18×13 genie | `65d784c` |
| 31c / 43 | Prompt box and status line got squeezed in long chats; fixed heights now | `55f3544`, `c59e03a` |
| 32 | New sessions showed raw UUIDs | `531376e` |
| 33 | `/rename` (local `sessions.json`) | `ce696fb` |
| 34 | Closed sessions didn't appear in Resume until a later refresh | `6c022b4` |
| 35 | `/resume [text]` | `7ac824e` |
| 37 | `/context` | `018e2f5` |
| 38 | `/color [name]` | `ec5cc80` |
| 39 | Ctrl+V clipboard images as `[Image #N]` chips | `f8be20b` |
| 40 | Pasted or dragged image paths attached as images | `bb8d524` |
| 41 | Single Ctrl+C quit at once; now double press, and the 1st press clears the input | `6bd984b` |
| 42 | Header mascot cut in half and the Model line lost in long chats; compact header instead | `9a0cb51` |
| 44 | Final answer rendered above the tool calls that ran first; turns are now timelines | `4879ec3` |
| 45 | No mouse-wheel scrolling; SGR wheel added, plus `--no-mouse` | `87c7723` |
| 46 | Markdown links showed raw; now OSC 8 with a fallback | `21e0a7e` |
| 47 | Resize glitches (wrapped borders and mascot); auto-wrap off + 50 ms debounced redraw | `f9368ce` |
| review | `[Image #N]` chips could be edited or faked, silently dropping images; chips are now atomic | `710264c` |
| review | AGENTS.md was out of date with batch 2 | `3703ec7` |

Investigated only: **#28.** ACP session IDs match `agy --conversation <id>`, so `/native` is planned for v1.1.

Reported only: **#21**, the command inventory. The table is not in the repo (see `PROJECT_SCOPE.md` → Deferred).

## Batch 3 — Rename, Quota Used %, Mode Bar (`b301660`..`b385ff8`)
| # | Task / fix | Commit |
|---|---|---|
| T1 | State directory migration (`anti-friction/` → `supergravity/`, non-destructive on conflict) and `config.json` store (`quotaEnabled`) | `b301660` |
| T2 | Renamed project to Supergravity (`supergravity-cli` / `sgy`), ACP client identity, UI titles, and added `--help` / `--version` flags | `f988daf` |
| T3 | Policy-safe `agy usage --json` quota prober with `% used` inversion, single-flight throttling, timeout/size caps, and `too_old`/`auth` handling | `c4891a8`, `94a6af3` |
| T4 | Quota UI in `/quota [refresh\|on\|off]`, `/usage`, and `StatusLine` (`Gem N% · Claude N%`), plus probe disposal before `client.stop()` | `87caeac`, `a4c4b66` |
| T5 | Permissions `<ModeBar />` below prompt input with `Shift+Tab` cycling via `session/set_config_option`; hidden while overlays are open | `e4346a2`, `4d4a3e9` |
| T6 | Added `README.md`, synced `AGENTS.md` and `PROJECT_SCOPE.md`, and logged `ConfigPicker` short-terminal overflow in `BUGS_OPEN.md` (then #15, now #2) | `25e7239`, `fced3bb`, `b385ff8` |

Deferred from Batch 3: **#57** (scanning agy's local `conversations/` files; see `PROJECT_SCOPE.md` → Deferred).

## Batch 4 — Speed, Clean Status Bar & Open Bugs (`f0ad599`..`0d7045d`)
| # | Task / fix | Commit |
|---|---|---|
| T1 | Faster startup and rendering: parallel startup checks, `QuotaManager` started alongside `client.start()` and hydrated from `quota-cache.json`, `ChatStream` link options memoized so streaming no longer re-renders the whole transcript, and no badge timers when badges did not change | `f0ad599` |
| T2 | Cleaner status bar: no `Turn:` field, circular quota ring (`○ ◔ ◑ ◕ ●`) with `% used` for the active model's pool only, and context shown as `%` of the 400K auto-compact window | `13dae31` |
| old #1 | A late clipboard read revived a chip after Enter or Ctrl+C; stale results are now dropped (generation counter) | `a4653e5` |
| old #2 | An empty bracketed paste (terminal-mapped Ctrl+V) is treated as a Ctrl+V image attempt | `a4653e5` |
| old #3 (half) | The `sendPrompt` image check ran before `waitForRecovery()` and could be stale; it now runs after recovery. The other half (input already cleared when it throws) is still open, see `BUGS_OPEN.md` #1 | `a4653e5` |
| old #4 | Pasted image files were read even when images are unsupported, and the MIME type came from the extension; now fail-fast on `imagesSupported` and detected from magic bytes | `a4653e5` |
| old #5 | Images were dropped when the text looked like a command; slash parsing now uses the display text (with chips), so `[Image #1] /etc/hosts` is a normal prompt, and a real slash command with an image shows "Images can't be attached to slash commands." | `a4653e5` |
| old #6 | Ctrl+V on the no-session screen gave no feedback; it now gets the image props | `a4653e5` |
| old #7 | Images vanished when a session was resumed; resumed user image chunks are kept | `a4653e5` |
| old #8 | `--debug` log held full base64 image payloads; the `data` field is now redacted | `a4653e5` |
| old #14 | Duplicate images-unsupported message and misplaced `PromptImage` doc comment | `a4653e5` |
| old #9 | Forward Delete acted like Backspace; it now deletes at the cursor | `e6b3db1` |
| old #10 | Ctrl+C with an overlay open cleared the hidden draft; it now leaves the draft alone (AskQuestion "Other" is cleared first if non-empty) | `e6b3db1` |
| old #11 | Links lost their URL on truecolor terminals without OSC 8; `supportsHyperlinks()` no longer uses `COLORTERM` | `e6b3db1` |
| old #12 | Two instances overwrote each other's `sessions.json`; it is now read-merge-write | `e6b3db1` |
| old #13 | A failed close could leave Home stuck on `loadingPast`; it is now reset and past sessions refreshed | `e6b3db1` |
| review | Final-review follow-ups: `/context` and `/usage` show an `Auto-compact (<window>K): N%` line matching the status bar; a late clipboard read after Ctrl+C on an empty input is dropped; a failed close refreshes past sessions; submitting with no session shows "No active session"; Forward Delete in the AskQuestion "Other" field is a no-op | `bcdab63` |
| review | Post-push review fixes: `/usage` now reads fresh quota state after parallel startup probe; tighter `quota-cache.json` validation (`buckets.length > 0` and `[0, 1]` fractions); omit `Auto-compact (0K)` in `/usage` when `size <= 0`; dead fallback removed in `PromptInput`; no trailing space on empty text chunk after image; `redactDebugPayload(undefined)` safe | `0d7045d` |

"old #N" is the number in the former `BUGS_OPEN.md` list. Roadmap items 4.1–4.3 are covered by the rows above.

## Batch 5A — /effort, Model Picker & Overflow Fix (`67bfa53`..`f740b92`)
| # | Task / fix | Commit |
|---|---|---|
| T1 | Added `src/ui/effort-catalog.ts` (sourced effort descriptions, defaults, palettes, official model use-cases, and `extractModelThoughtLevels`), `defaultEffort` in `config.json`, `/effort` alias for `/thought`, `modelThoughtLevels` extraction in `AcpClient`, and clearing stale `thoughtLevel` / `availableThoughtLevels` when switching to fixed-effort models like Orchestrator | `67bfa53` |
| T2 | Added horizontal `<EffortPicker />` and shared `<EffortBar />` (`←`/`→`, `Enter` session-only apply, `s` apply + explicit `defaultEffort` save, fixed-effort Orchestrator state) and startup application of saved `defaultEffort` when supported by the initial session's model | `cd41a06` |
| T3 / old #2 | Added windowed `<ModelPicker />` with inline `<EffortBar />`, official use-cases, and mid-session cache-invalidation confirmation; added height-aware windowing/scrolling in `<ConfigPicker />` and condensed short-terminal (12–16 row) picker chrome plus collapsed single-line descriptions (fixes `BUGS_OPEN.md` #2) | `ca3e343`, `9d88553` |
| review | Final-review fixes: condensed `<EffortPicker />` down to 12-row terminals with `overflow="hidden"` and truncation; read effort levels via `getEffortLevelsForModel`; removed double-counted `exitNoticeRows` on active session screen; `Number.isFinite` guards on picker heights; differentiated unmapped non-Orchestrator effort label; committed `UNSUPPORTED_COMMANDS.md` | `f740b92` |

## Batch 5B — /context Pop-up, Tabbed /config Window, /compact Feedback & Orchestrator Presets (`b6c8027`..`278be15`)
| # | Task / fix | Commit |
|---|---|---|
| T1 | Added `src/store/auto-compact.ts` (parsing/resolution for tokens, `K`/`M`, and `%`), `stickyHeader` and `autoCompactOverride` in `config.json`, `AGY_CLI_AUTO_COMPACT_OVERRIDE` env forwarding to `agy acp`, and shared auto-compact window resolution in `StatusLine` and `/context`/`/usage` helpers | `b6c8027` |
| T2 | Added policy-safe `src/store/local-stats.ts` (`$XDG_STATE_HOME/supergravity/stats.json`, `0o600` atomic writes from ACP turn responses) and measured effort token-spend multiplier (`≈N× vs <default> · your last K turns`, shown once both levels have `>= 5` turns on the same base model) in `<EffortPicker />` | `baf69f1` |
| T3 | Added Esc-closable, height-aware `<ContextPanel />` pop-up for `/context` with occupancy grid (`█`/`┆`/`░`), model name, used/size %, free space, configured auto-compact window %, and real ACP last-turn/session token breakdowns (no `[system]` transcript spam) | `e93da05` |
| T4 | Added 4-tab Esc-closable `<SettingsModal />` (`Status`, searchable `Config`, `Usage` with `r` refresh, `Stats` with `t` range cycling) for `/config`, `/usage`, and `/quota`, plus `stickyHeader` (`pinned` vs `scroll with chat`) layout in `App.tsx`/`ChatStream.tsx`; follow-up fix prevented narrow heatmap wrapping, synced decoupled quota toggle, and deduplicated Config layout | `f26aa33`, `5581cbc` |
| T5 | Added local `[system]` completion notice (`Conversation compacted · context X% → Y%`) after forwarded `/compact` turns end with `end_turn`, and added `/compact` to `Welcome.tsx` and `StatusLine.tsx` hints | `9de0b26` |
| T6 | Grouped Orchestrator presets (`Neon`, `Carbon`, `Argon`) under a single `Orchestrator` entry in `<ModelPicker />` opening a preset sub-view with verified read-only Planner/Executor breakdown (`Carbon`: `Gemini 4 Carbon (High)` + `Gemini 4 Hydrogen (High)`; `Neon`/`Argon`: `preset` effort) and mid-session confirmation | `278be15` |

## Refactor R — behavior fixes found while restructuring (`1841624`, `4f76e33`)
| # | Bug / change | Commit |
|---|---|---|
| R4 | Auto-compact display mismatch: the UI used the live `config.json` value while agy used the value from launch, so Ctx %, `/context` and `/usage` could disagree with agy. The override is now parsed once at launch and every percentage uses the launch-time window; the Settings Config row shows `Applies on next launch` when the saved value differs | `1841624` |
| R5 | Stats lost-update race: two processes rewriting `stats.json` at once lost turns. Stats are now append-only `stats.jsonl` (`0o600` file, `0o700` dir, one JSON record per line, malformed/truncated lines skipped); the legacy `stats.json` is imported once on first load and left untouched | `4f76e33` |
| R6 | Stats append after a crash-truncated last line glued the new record onto it, so the new turn was lost on load. Append now starts on a fresh line when the file does not end in a newline | `a507276` |
| R7 | Legacy `stats.json` import ran on any `stats.jsonl` read error. It now runs only on ENOENT; other errors return `[]` without writing | `a507276` |

## Batch 6 — Sessions, Account Info & Live Activity (`b058490`..`d6a44e7`)
| # | Bug / change | Commit |
|---|---|---|
| T1 / old #1 | Throwing in `sendPrompt` lost the prompt draft and its images. `PromptInputHandle.restore()` now puts the text and `[Image #N]` chips back when the send rejects (only if the input is still empty, never merging into a new draft) and the banner shows `Failed to send prompt: ...` | `b058490` |
| T2 review | Colored session pills: added the missing 40-column compact header test and tightened SessionLabel assertions | `21a3743` |
| T4 review | Agents view initial selection was null until the first keypress and two tests were vacuous; selection is now pinned by item key, with keyed and clamped selection tests | `4783683` |
| T6 review | SGR mouse reports (wheel/click escape sequences) leaked into the Agents-view draft as text; they are now ignored in the prompt row | `d449fa5` |
| T7 | `/reload` promised to sync turns from another agy window, which agy 1.5.25 cannot do over a running process; wording now says it rebuilds the transcript from agy's history and that external turns appear after restarting Supergravity; failed reload hints to retry | `b1587d1` |
| T8 review | `/fork` re-opened a closed source session (breaking "never reload closed sessions") and `/fork` / `/add-dir` could run mid-turn; closed sources stay closed, both commands are guarded during a turn, and `/add-dir` rejection has a banner test | `940f7fb` |
| T12 review | Task checklist exceeded its row budget when the in-progress step was early in a long list; trailing steps collapse into a marker, and the `update_steps` pill is hidden only when its steps parsed | `fe80fc3` |
| T13 review | Permission modal was squished at 12 rows by the activity dock; the modal root no longer shrinks and the dock gets only leftover rows (summary line at most 2 rows) | `31f1f43` |
| Final review | Agents-view prompt path wiped the defaults warning banner; `/reload` kept no snapshot (a failed reload blanked the chat) and concurrent reloads duplicated entries; `permissionModalRows` assumed an unwrapped title row; `session/load` and crash recovery sent `additionalDirectories` even when agy did not advertise it | `d6a44e7` |
| T2-T14 features | Features of the batch: `/resume` picker `ab8773f`, Agents view `c591a25`, new-session defaults `6e77158`, start from prompt `21ec15e`, `/reload` `452b069`, `/fork` + `/add-dir` `6751350`, tier/version/login + `/logout` `5d524b9`, `/remote-control` `d820cc4`, tool-call model `ee30f87`, task checklist dock `347d295`, subagent strip `31f1f43`, file icons + `/focus` `c57ca0d` | `ab8773f`..`c57ca0d` |

## Batch 7 — Prompt, Commands & Visual Identity (`a6d6654`..`252baed`)
| # | Task / fix | Commit |
|---|---|---|
| T1 | Added `src/util/fuzzy.ts` and shared height-aware windowed `<PromptDropdown />` (`src/ui/PromptDropdown.tsx`), plus grouped slash menu (**Supergravity** / **agy** / **Skills** per Decision B7-D2) | `a6d6654` |
| T2 | Added `.gitignore`-aware `src/input/workspace-files.ts` and inline `@` file/folder mentions via `<PromptDropdown />` (plain `@path` text per Decision B7-D1) | `a59bfe3` |
| T3 | Added `/permissions` (alias for `/mode`) and hybrid `/plan` (no args: switches to ACP `plan` mode; with args: forwards `/plan <task>` to `agy`) | `79b0d12` |
| T4 | Added `/copy` command with `wl-copy`/`xclip` clipboard writer (`src/input/clipboard.ts`), `src/ui/copy-targets.ts`, and `<CopyPicker />` | `2d472e0` |
| T5 | Added `/init` command with `<InitConfirm />` `y/N` overwrite confirmation when `AGENTS.md` already exists | `a20e0dd` |
| T6 | Added per-model theme engine (`src/ui/theme.ts`) with effort-intensity scaling and `NO_COLOR` / `TERM=dumb` / non-truecolor fallback | `d2222c0` |
| T7 | Applied dynamic model theme (`<ThemeProvider />` / `useTheme()`) across all UI views | `eaa7fd1` |
| T8 | Replaced segmented effort track with continuous `<EffortBar />` slider and lowercase `xhigh` labels across `/effort`, `/model`, Orchestrator sub-view, and `effort-catalog.ts` | `3bd0d48` |
| T9 | Highlighted user messages in `<ChatStream />` with a themed `▌` left accent bar and readable background tint (omitted under `NO_COLOR` / unsupported color) | `69cc5f3` |
| T10 | Added single shared auto-stopping `AnimationClock` and `useAnimationTick()` (`src/ui/animation-clock.ts`) | `d4bf2a5` |
| T11 | Added `<EffortShimmer />` animating `high` and `xhigh` effort across `<EffortBar />` and `<ModeBar />` | `f5c69f5` |
| T12 | Added themed `<ThinkingIndicator />` in `<ChatStream />` | `3091f37` |
| T13 | Animated flowing genie gas in `<Mascot />` while working and on SGR mouse click | `5ee3168` |
| T14 | Resolved parked Batch 6 ACP/lifecycle fixes: `reloadingSessions` `try/finally` guard, `additionalDirectories` capability-absent test, failed `/fork` copy cleanup, `/logout` re-send guard, and stale `⇄ remote` status refresh | `85b6018` |
| T15 | Resolved parked Batch 6 UI/layout fixes: wrapped title rows in `permissionModalRows`, `warning` closure narrowing in `use-agents-draft.ts`, Agents view `selectedKey` pinning when sessions arrive and after defaults picker closes, windowed `ActivityDock` with subagents, and `TaskChecklist` `maxRows` 2–3 collapse marker | `252baed` |

## Test-suite rethink (`ba78cba`..`23b4f52`)
The suite went from 80 files / ~27.8k lines / ~860 tests to 20 files / ~13.0k lines / ~410 tests, built around a fake `agy acp` that runs the real `AcpClient` over JSON-RPC. Writing the new spine found these bugs:
| # | Bug | Commit |
|---|---|---|
| S1 | `/quota off` then `/quota on` did not probe again until the 1-minute floor passed | `ba78cba` |
| S2 | Version gates rejected `v1.5.22`-style versions (no leading `v` accepted) | `3f096ea` |
| S3 | A quoted `@"folder with spaces/` mention closed the dropdown | `8039793` |
| S4 | OSC 8 link URLs kept control characters, so a crafted link could inject terminal escapes | `88bab47` |
| S5 | `isUnderRoot` compared a symlinked cwd against its resolved path and rejected files inside the workspace | `62677e5` |
| S6 | `/copy` via `xclip` could hang on inherited stdio and crash on EPIPE | `d625c50` |
| S7 | `--process-per-session` was documented as an alias of `--isolated` but did nothing; the auth-error regex matched inside words (`designing` hit `sign in`), turning unrelated startup errors into a login hint | `5d66317` |
| S8 | Dead exports removed: `readJsonFile`, `resolveLegacyStatsPath`, `redactDebugPayload` | `a5187f4`, `c263f05` |

## Live checks against agy 1.5.25 (2026-12-07)
| # | Bug / check | Commit |
|---|---|---|
| L1 | `[Image #1] /compact` was sent as `[image, "/compact"]`, assuming agy only parses a command from the first block. A live probe showed agy ran `/compact` anyway (silent turn, no reply text), dropping the image. An image-first prompt whose text starts with an advertised command is now refused with "Images can't be attached to slash commands." | `508b379` |
| L2 | Real-terminal smoke test (pty, 120×40 → 90×30, real `agy acp`): startup gates, header mascot, resize, `/help`, Esc, Ctrl+C×2 → exit 130, and terminal restore (primary screen, cursor, auto-wrap, mouse off) all pass. No code change. | — |
