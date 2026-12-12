# Supergravity — Fixed Bugs (history)

This file records one commit per fix. Open bugs are in [PDCA/1-Pre-Plan/PENDING.md](./PDCA/1-Pre-Plan/PENDING.md#1-bugs), and current behavior is in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md).

## Initial build (`c1e9535`..`68876f8`, review `4dcfaa6`)
This was the scaffold, the ACP client (parallel turns, crash recovery), the store, the mascot, the layout, the pickers, the permission modal, `ask_question`, the session switcher, and the App and CLI.

## Batch 1: review and manual testing (`0fbd1e4`..`f0f4ce6`)
| # | Fix | Commit |
|---|---|---|
| 1 | Thoughts were mixed into the answer. They are now a dim "Thinking…" block. | `0fbd1e4` |
| 2 | Enter on a slash suggestion sent the typed text. It now completes. | `0950f03` |
| 3 | Multi-line input added: `\`+Enter, Alt+Enter and bracketed paste. | `c3c720c` |
| 4 | The 1st Ctrl+X closed the session. It is now cancel, then close; recovery skips closed sessions. | `9dbd6ab` |
| 5 | The permission modal truncated commands and hid diffs. | `406a937` |
| 6 | There was no alternate screen, and the terminal wasn't restored on every exit. | `f7fdde2` |
| 7 | The layout wasn't sized to the terminal, and there was no clear on resize. | `46b4950` |
| 8 | The `<Static>` transcript couldn't scroll. It is now a viewport. | `9677830` |
| 9 | The debug log was chmod-ed after creation. It is now created 0600 with `O_EXCL` in the XDG state dir. | `656eb97` |
| 10 | Shutdown didn't cancel turns or escalate to SIGKILL, and Ctrl+C didn't exit with 130. | `cf1dfd6` |
| 11 | A failed model or config change errored the session and orphaned the pending permission. | `c3c8cfd` |
| 12 | Prompt-send and session-list errors were swallowed. | `2f916b4` |
| 13 | Tests hardcoded a home path, and `Mascot-look/` wasn't tracked. | `fc36170` |
| 14 | AGENTS.md was out of date. | `28d62f3` |
| 15–16 | The mascot was rebuilt at native size, with a welcome screen; it is hidden below 70 columns. | `9ca83ec`, `f0f4ce6` |

## Batch 2: follow-up fixes #17–#47 (`4068c9b`..`3703ec7`)
| # | Fix | Commit |
|---|---|---|
| 17 | `/clear`, `/usage` and a bare `/` reached the model. | `4068c9b` |
| 18–20 | `/clear`, `/new`, `/help` and `/usage` now run locally. | `b1cb664`, `2282f42`, `dd5345b` |
| 22 | Slash-menu Enter runs no-argument commands and inserts commands that take arguments. | `51673d3` |
| 23–26 | Slash-menu columns were misaligned and wrapped. | `bd8f472` |
| 27 | A wrong "Interrupted" status appeared after normal turns, and late updates arrived after a turn ended. | `bd3203e` |
| 29–30 | ← showed a cramped overlay. It is now a full-screen Home screen. | `340da52` |
| 31 | The header cropped the genie. It now uses the small 18×13 genie. | `65d784c` |
| 31c, 43 | The prompt box and status line got squeezed in long chats. | `55f3544`, `c59e03a` |
| 32 | New sessions showed raw UUIDs. | `531376e` |
| 33–35 | Added `/rename`, `/resume [text]`, and closed sessions showing in Resume right away. | `ce696fb`, `7ac824e`, `6c022b4` |
| 37–38 | Added `/context` and `/color`. | `018e2f5`, `ec5cc80` |
| 39–40 | Added Ctrl+V images and pasted image paths as `[Image #N]` chips. | `f8be20b`, `bb8d524` |
| 41 | A single Ctrl+C quit. It is now a double press, and the 1st press clears the input. | `6bd984b` |
| 42 | The header mascot was cut off in long chats. A compact header is used instead. | `9a0cb51` |
| 44 | The answer rendered above earlier tool calls. Turns are now timelines. | `4879ec3` |
| 45 | Added mouse-wheel scrolling and `--no-mouse`. | `87c7723` |
| 46 | Added OSC 8 links. | `21e0a7e` |
| 47 | Resize glitches: auto-wrap is off, and redraws are debounced 50 ms. | `f9368ce` |
| review | Image chips could be edited or faked. They are now atomic. Docs synced. | `710264c`, `3703ec7` |

#28 was only investigated: ACP IDs match `agy --conversation`, which is the basis for `/native`.

## Batch 3: rename, quota, mode bar (`b301660`..`b385ff8`)
| # | Change | Commit |
|---|---|---|
| T1 | State-dir migration from `anti-friction/` to `supergravity/`, and the `config.json` store. | `b301660` |
| T2 | Renamed to Supergravity (`sgy`), with `--help` and `--version`. | `f988daf` |
| T3 | Policy-safe `agy usage --json` prober (`% used`, single flight, caps, `too_old`). | `c4891a8`, `94a6af3` |
| T4 | Quota in `/quota`, `/usage` and the status line. | `87caeac`, `a4c4b66` |
| T5 | `<ModeBar />` with Shift+Tab. | `e4346a2`, `4d4a3e9` |
| T6 | README and docs sync. | `25e7239`, `fced3bb`, `b385ff8` |

## Batch 4: speed, status bar, open bugs (`f0ad599`..`0d7045d`)
| # | Fix | Commit |
|---|---|---|
| T1 | Faster startup: parallel checks, a quota cache, `ChatStream` memoization and no needless badge timers. | `f0ad599` |
| T2 | Status bar: no `Turn:` field, the quota ring, and context as % of the 400K window. | `13dae31` |
| images | Fixed a late clipboard read reviving a chip, an empty paste not counting as Ctrl+V, a stale image check before recovery, an extension-based MIME type, images dropped by slash parsing, no Ctrl+V feedback with no session, images lost on resume, and base64 in the debug log. | `a4653e5` |
| input | Forward Delete acted as Backspace. Ctrl+C behind an overlay cleared the draft. Links were lost on truecolor terminals without OSC 8. `sessions.json` lost updates. A failed close left Home stuck. | `e6b3db1` |
| review | Matching auto-compact lines, "No active session", fresh quota in `/usage`, and stricter cache validation. | `bcdab63`, `0d7045d` |

## Batch 5A: effort and model picker (`67bfa53`..`f740b92`)
| # | Change | Commit |
|---|---|---|
| T1 | `effort-catalog.ts`, `defaultEffort`, the `/effort` alias, and stale levels cleared on fixed-effort models. | `67bfa53` |
| T2 | `<EffortPicker />`, `<EffortBar />`, and `defaultEffort` applied at startup. | `cd41a06` |
| T3 | Windowed `<ModelPicker />` and `<ConfigPicker />`. Fixes the `ConfigPicker` overflow on short terminals. | `ca3e343`, `9d88553` |
| review | The effort picker fits 12 rows, double-counted rows were removed, and there are height guards. | `f740b92` |

## Batch 5B: context and settings (`b6c8027`..`278be15`)
| # | Change | Commit |
|---|---|---|
| T1 | `auto-compact.ts`, `stickyHeader`, `autoCompactOverride` and env forwarding. | `b6c8027` |
| T2 | Local stats and the measured effort multiplier. | `baf69f1` |
| T3 | The `/context` panel. | `e93da05` |
| T4 | The tabbed settings modal, plus heatmap wrapping and quota-toggle fixes. | `f26aa33`, `5581cbc` |
| T5 | `/compact` feedback line and hints. | `9de0b26` |
| T6 | Orchestrator sub-view in `/model`. | `278be15` |

## Refactor R: fixes found while restructuring
| # | Fix | Commit |
|---|---|---|
| R4 | The UI used the live auto-compact value while agy used the launch value. It is now parsed once at launch. | `1841624` |
| R5 | Concurrent `stats.json` rewrites lost turns. Stats are now append-only `stats.jsonl`. | `4f76e33` |
| R6 | An append after a truncated line glued the two lines together. | `a507276` |
| R7 | The legacy stats import ran on any read error. It now runs only on ENOENT. | `a507276` |

## Batch 6: sessions, account, activity (`b058490`..`d6a44e7`)
| # | Fix | Commit |
|---|---|---|
| T1 | A throw in `sendPrompt` lost the draft and its images. They are now restored. | `b058490` |
| T2, T4 | Agents-view selection was null until a keypress, and some tests were vacuous. | `21a3743`, `4783683` |
| T6 | SGR mouse reports leaked into the Agents-view draft. | `d449fa5` |
| T7 | `/reload` promised a cross-process sync that agy can't do. The wording is now truthful. | `b1587d1` |
| T8 | `/fork` reopened closed sources, and `/fork` and `/add-dir` could run mid-turn. | `940f7fb` |
| T12 | The checklist overflowed its row budget. | `fe80fc3` |
| T13 | The activity dock squished the permission modal. | `31f1f43` |
| final | The defaults warning was wiped, a failed `/reload` blanked the chat, and `additionalDirectories` was sent when not advertised. | `d6a44e7` |

Features: `ab8773f` (resume picker), `c591a25` (Agents view), `6e77158` (defaults), `21ec15e` (start from a prompt), `452b069` (`/reload`), `6751350` (`/fork`, `/add-dir`), `5d524b9` (tier, version, `/logout`), `d820cc4` (`/remote-control`), `ee30f87` (tool-call model), `347d295` (checklist), `31f1f43` (subagents), `c57ca0d` (icons, `/focus`).

## Batch 7: prompt and identity (`a6d6654`..`252baed`)
| # | Change | Commit |
|---|---|---|
| T1–T2 | Fuzzy `<PromptDropdown />`, the grouped slash menu, and `@` mentions. | `a6d6654`, `a59bfe3` |
| T3–T5 | `/permissions`, `/plan`, `/copy` and `/init`. | `79b0d12`, `2d472e0`, `a20e0dd` |
| T6–T9 | Model themes, the continuous effort slider, and highlighted user messages. | `d2222c0`, `eaa7fd1`, `3bd0d48`, `69cc5f3` |
| T10–T13 | Shared animation clock, effort shimmer, thinking indicator and genie animation. | `d4bf2a5`, `f5c69f5`, `3091f37`, `5ee3168` |
| T14 | Parked Batch 6 fixes: reload guard, failed-fork cleanup, `/logout` re-send and stale `⇄ remote`. | `85b6018` |
| T15 | Parked Batch 6 fixes: modal title rows, Agents-view selection, dock windowing, and the checklist collapse marker. | `252baed` |

## Test-suite rethink (`ba78cba`..`23b4f52`)
The suite went from 80 files and about 860 tests to 20 files and about 410 tests, built on the fake-agy JSON-RPC spine. Writing the spine found these bugs:

| # | Bug | Commit |
|---|---|---|
| S1 | `/quota off` then `on` didn't probe until the 1-min floor passed. | `ba78cba` |
| S2 | Version gates rejected `v`-prefixed versions. | `3f096ea` |
| S3 | A quoted `@"folder with spaces/` closed the dropdown. | `8039793` |
| S4 | OSC 8 URLs kept control characters, so terminal escapes could be injected. | `88bab47` |
| S5 | A symlinked cwd made `isUnderRoot` reject workspace files. | `62677e5` |
| S6 | `/copy` via `xclip` could hang or crash on EPIPE. | `d625c50` |
| S7 | `--process-per-session` did nothing, and the auth-error regex matched inside words. | `5d66317` |
| S8 | Dead exports removed. | `a5187f4`, `c263f05` |

## Batch 10: defaults, footer and color polish (`e19ba1a`..`f4636a8`)
| # | Fix | Commit |
|---|---|---|
| B1 | The effort comparison in the effort picker showed with no usable ratio. | `e19ba1a` |
| B2 | The Agents draft bar previewed the current session's model, not the new-session default. | `aaec09b` |
| B3 | Settings replayed during `session/load` were persisted as the session's own. | `fc1fd18` |
| B4 | The footer lost transient notices at narrow widths (about 30 columns). | `282d86f` |
| B5 | A NaN context percent was colored as a warning. | `dbf9fd3` |
| B6 | Ctrl+Shift+C cleared the prompt instead of copying the selection. | `c041a73` |
| B7 | Raw Esc matchers missed the kitty CSI-u form. | `7849ef4` |
| B8 | Effort showed twice while the header was fixed. | `8528c5a` |
| B9 | A saved default model that agy no longer offers was ignored without a warning at startup. | `89180d8` |
| B10 | A failed session load left the loading flag set. | `3b91e93` |
| B11 | The Agents preview theme used a different catalog than the draft bar. | `c8328db` |

## Live checks against agy 1.5.25 (2026-12-07)
| # | Bug or check | Commit |
|---|---|---|
| L1 | agy ran `/compact` from `[Image #1] /compact` and dropped the image. Such prompts are now refused. | `508b379` |
| L2 | A pty smoke test passed with real agy: startup, resize, `/help`, Esc, Ctrl+C×2 → 130, and terminal restore. | — |

## Bug audit

The initial audit fixes shipped in `1b6286e` (store), `1ca08b1` (input), `318178f` (chat selection and overlay Escape handling), and `df2200f` (CLI and subprocess hardening). The follow-up audit verified those changes and closed the remaining gaps.

| Audit item | Fix | Commit |
|---|---|---|
| 3.5 | Stats bounds its retry buffer after a failed append. Healthy bursts write every turn. | `beb49cc` |
| 4.1 | Clipboard fallback retains timeout and oversize errors when a later backend has no content. | `3b232e3` |
| AUDIT #1/#6 | Copies from unmounted chat rows preserve table rows, code indentation, and hyperlink labels. | `f8aa115` |
| 1.4 | Unknown CLI arguments report usage even when supplied alongside help or version flags. | `87ab0b6` |
| 4.5 | Agents and Resume surface all session-setting restore warnings. | `cab43da` |
| 1.4 | Quoted and escaped `/add-dir` paths preserve leading spaces in directory names. | `2764789` |
| 1.1, 2.3, 2.8 | The agy subprocess runner drains both pipes within the deadline, validates Windows batch paths, and waits for process-tree cleanup. | `53a5992` |
| 4.6 | Version detection ignores protocol and example versions in agy help text. | `fbb3d5d` |
| 3.1 | Debug log shutdown finishes partial writes in order and tolerates write failures. | `8b94c88` |
| 2.1, 2.4–2.8, 4.3–4.4, AUDIT #2/#4 | ACP serializes transport transitions and per-session replay, forwards the environment, cancels aborted permissions, assigns fork roles after load, and avoids mutating incoming notifications. Windows path containment is case-insensitive. | `106761e` |
| 1.2 | Failed Planner keepalive attempts are spaced and count toward the configured cap. | `8d64aed` |
| 1.3, 2.7 | Builder effort honors Hydrogen limits. Failed setups close the new session, and busy Builders are skipped for reuse. | `de2bc6d` |
| 2.9 | The MCP bridge bounds authenticated frames and drains replies and stdout when stdin closes. | `d8dce8d` |

### PR #1 review

| Review item | Fix | Commit |
|---|---|---|
| 1 | Subcommands finish when inherited pipes go idle after exit. Cancelling also releases the pipes after termination. | `d600e97` |
| 2 | Synchronous shutdown flushes queued debug frames in order and closes the log. | `5bbf012` |
| 3 | ACP startup restores the Orchestrator and reports recovery failures. Restarts reject during shutdown and apply overrides received after spawn. | `3063a2f` |
| 4 | Delegation validates effort against the effective builder model and preserves compatible effort on model changes. | `1f8d9b6` |
| 5 | The MCP bridge skips writes after the socket's writable side ends. | `4500476` |
| 6 | Failed or cancelled builder setup clears the local metadata it wrote. | `a4e814c` |
| 7 | The stdio shim returns a failure status on TCP errors after connection. | `8152271` |
| 8 | Windows environment overrides replace existing keys regardless of case. Synchronous teardown only invokes `taskkill` on Windows. | `d9c5ea5` |
| 9 | A completed session load clears only its own in-flight entry. | `534c274` |
| 10 | `/add-dir` decodes unquoted POSIX shell escapes. Copies from virtual transcript rows retain blank code lines. | `f573bea`, `9c06959` |

| PR #1 follow-up | Fix | Commit |
|---|---|---|
| 1 | A reused builder that rejects a requested setting reports an error and receives no follow-up prompt. | `5bab82a` |
| 2 | An unavailable configured or requested builder model stops setup before prompting, consistently for fresh and reused builders. | `df03cbd` |
| 3 | Narrow Markdown table record spacers occupy the same row in the rendered transcript and virtual copy representation. | `cb9f4cb` |

## TUI UX overhaul (`bb14336`..`78203c4`)
Fixes to the prompt, transcript, overlays, layout and terminal handling of the full-screen UI. New behaviour is in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md).

| # | Fix | Commit |
|---|---|---|
| 1 | Keys that arrived in one chunk (`↓` then Enter) acted on the old selection in the permission modal, pickers, `ask_question`, the Agents view and its draft bar. Selection is now updated synchronously. | `4ea27ab`, `82d0244`, `ff6e6e5`, `9ac7d21` |
| 2 | A bare `/` + Enter or a partial `/clear` ran a command. A partial destructive command now only completes. | `ee1efbf` |
| 3 | A typed line whose Enter arrived in the same chunk wasn't sent, and raw pastes lost their line breaks. `\`+Enter in one chunk is a line break. | `bc6b6ee`, `085ab5e` |
| 4 | Backspace, Delete, arrows, wrapping and mouse hits split emoji and combining marks. | `80a743d`, `2afa4eb` |
| 5 | A long paste grew the prompt without limit and pushed the layout off screen; the slash menu could outgrow its rows. | `fe502bc`, `852430d`, `63ecd9c` |
| 6 | Short terminals pushed the prompt and footer off screen. Keys could act on views hidden by the too-small screen. | `54a3f47`, `ae8b33d` |
| 7 | Tool calls kept spinning after a cancel, error, crash, limit or refusal, and after replaying history; late updates revived them. | `791d796`, `f0a0320`, `abd281b`, `5c4c930` |
| 8 | A command with a non-zero exit showed as completed. | `2f472f2` |
| 9 | The minimal summary counted unfinished calls and showed nothing when every call was interrupted; `Working…` showed while a call awaited approval. | `308b50f`, `a17d5c5`, `8a41014` |
| 10 | A thought cut off by an error or crash lost its duration. | `d07ba5b` |
| 11 | Submitting a prompt while scrolled up didn't show it. | `d6643da` |
| 12 | Tiny viewports showed slivers of bordered blocks and orphaned bubble borders. | `35efa82`, `691207e` |
| 13 | A scrolled-up view jumped on resize or detail changes. | `f0ab46c`, `a0fab26` |
| 14 | The transcript scrolled behind an open overlay. | `67266bc` |
| 15 | The footer attention badge and bell ignored the active session while an overlay covered it. | `0478cc3` |
| 16 | Enter typed ahead could approve a permission request the moment it appeared, the diff was below the raw input, and an answer could land on a request that wasn't on screen. Raw input is shown verbatim. | `ad6d59e`, `096fec8`, `87a27af` |
| 17 | Prompt history repeated session prompts after `/resume`, stored image chips, and grew without a cap. | `fe409b4`, `7143395`, `7a32eff`, `f74dc39`, `2b407f3` |
| 18 | `Ctrl+R` search stepped twice per key and bolded the wrong span when lower-casing changed the text's length; `Ctrl+B`/`Ctrl+F` kept a selection. | `0ad20a8`, `d8c41fa`, `bbd7b28` |
| 19 | Terminal control sequences in agy text (titles, commands, tool output, approvals, `/help`, `/resume`, link targets, the exit hint) reached the terminal. | `34d784d`, `af171bd`, `c8406d3`, `c44deed`, `cbc950c`, `5967bee`, `a7c419d`, `9906335` |
| 20 | Multi-line tool titles and commands broke the row layout; command labels could end in a lone surrogate. | `30b008a`, `77e2b40`, `36f85c0` |
| 21 | Markdown: `~~~` and longer fences, nested inline spans and escapes were misparsed; setext headings flickered while streaming; narrow tables split words. | `4adad09`, `17289ff`, `6494ced`, `c183e5b`, `fce4fa8`, `dae0e01` |
| 22 | Row estimates disagreed with rendered rows for empty headings, wrapped system lines and long permission titles. | `264fdf2`, `013041c`, `8595e58` |
| 23 | Drag-copy split soft-wrapped rows, lost real whitespace and copied masked rows. | `a2cf9ee`, `a2d95ad`, `b025d08`, `31f10f2` |
| 24 | `NO_COLOR` didn't stop literal colors in Settings and the Agents view. | `7c0b0d8` |
| 25 | Piped stdin or stdout started the UI and wrote escape sequences. It now exits 2. | `8b39d8c` |
| 26 | Ctrl+C or SIGTERM during the agy check left the Starting line on screen. | `507a71d` |
| 27 | Copying inside tmux didn't reach the system clipboard. | `67d9ff3`, `8603c78` |
| 28 | The header could get smaller when the terminal grew. | `c655c8a` |
| 29 | A late session load replaced the session the user had just picked. | `a18e44d` |
| 30 | Tab in Settings dropped the Config search and inline edit text. | `24ea064` |
| 31 | Ctrl+X on an idle Agents session said its turn was cancelled. | `a5fb71b`, `287c2b4` |
| 32 | Prompt history identity changed on every streamed update, re-rendering the prompt. | `c2dad39`, `880e2b0` |
| 33 | `ask_question`: Other kept editing after focus moved, and going back lost the earlier answer. | `c76ccba`, `d6ae2f1` |
| 34 | CR line breaks of a paste were lost in the Agents draft bar. | `3091cfa` |
| 35 | Animations didn't resume when reduced motion was turned off at runtime. | `f933a1d` |
| 36 | The prompt and its slash menu ignored the rows left by the header, banner and footer; without a session, typing `/` in a short terminal pushed the prompt off screen. | `9dd327f`, `5b5fd27` |
| 37 | A tall `ask_question` overflowed short terminals. The picker now fits its rows and cuts the question short so an option still shows. | `c7eae36`, `d3b6921` |
| 38 | In Settings › Config, Space after `↓` in the same chunk toggled the wrong row. | `3d25912`, `f277fb0` |
| 39 | The permission modal spent a row on an empty indicator and showed diff paths as absolute. | `f8b9ab9`, `5c5e29f` |
| 40 | Copy picker labels and previews kept terminal controls from agent text, and long labels were cut off. | `148d20d`, `7c64d85` |
| 41 | A copy that only went out by OSC 52 was reported as copied. It now says "Sent to terminal clipboard (OSC 52)". | `3878145` |
| 42 | A code fence's language took several rows when long. It is now a one-row `── lang ──` header. | `000d7ee`, `e27785a` |
| 43 | An unexpected agy exit was shown as a plain notice. It is now an error. | `11428ad` |
| 44 | Escape sequences in a permission request (title, diff lines and path, text blocks, raw input) reached the terminal. Control bytes, lone CR, bidi and zero-width marks are now shown visibly, tabs are expanded, and command arguments show their boundaries. | `18f9deb`, `7dea09b`, `c6b573c` |
| 45 | Agent text (messages, thoughts, plans, titles, diffs, mode and model names, errors) could carry escape sequences into the header and transcript. It is now cleaned as it enters the store, including sequences split across chunks. | `ed82eb6` |
| 46 | Stripping terminal controls took quadratic time on an unterminated OSC, and a stray `ESC]` dropped text up to the next BEL. | `e1af463` |
| 47 | The permission modal could be taller than a short terminal and hide its options. It now always shows every option, or the too-small screen says an approval is pending. | `4d90e25` |
| 48 | Holding Enter approved the next permission request once the guard ran out. Any early Enter now restarts the guard. | `9a1cf6e` |
| 49 | On the too-small screen, Ctrl+C cleared the hidden draft and Ctrl+O and scroll keys acted on the hidden chat. | `b3d5b0c` |
| 50 | A prompt starting with a path (`etc/hosts …`) was taken as an unknown command and not sent; unknown commands were lost from history. | `c8757cc` |
| 51 | Prompt history repeated prompts when sessions shared a workspace. | `c42ec28` |
| 52 | `Ctrl+R` search lost keys, Enter, pastes and xterm Ctrl+Enter that arrived in one chunk, or sent them to the hidden draft. | `2eba8be`, `c3d4204`, `8ea6d94`, `4691636` |
| 53 | Enter batched with text, as CRLF or with another Enter was lost. | `c3d4204` |
| 54 | Bracketed pastes kept escape and control characters. | `11ba127` |
| 55 | Tabs counted as zero cells, so row estimates and drag-copy rows disagreed with what Ink drew. | `4d7c759` |
| 56 | Narrowing the terminal after widening it jumped a scrolled-up view to the end. | `a8083bc` |
| 57 | A reply cut off by the token limit, the turn request limit or a refusal showed as done with no notice. | `ef7b7b0` |
| 58 | Tool rows resolved relative paths against the workspace and showed them wrong. | `4ef413f` |
| 59 | `NO_COLOR` hid the prompt caret. Bold, dim and inverse now stay on. | `15295f2` |
| 60 | A setup error was printed on the Starting line and left signal handlers behind. It now gets its own `sgy:` line and exit code 1. | `c69811a` |
| 61 | Settings showed "Reduced motion: off" while the environment forced it on. | `3870b56` |
| 62 | In a short terminal the permission modal could show its options without the command being approved. It now shows the start of the command or the too-small screen. | `e1926c7` |
| 63 | An unterminated `ESC ]` in agent text removed the rest of the reply, and a split escape was dropped when another update came between its halves. | `eaf0308`, `9475aad` |
| 64 | Text like `/compact.` was sent to agy as a prompt. Only a first word with a second `/` counts as a path. | `4a3950f` |
| 65 | Heavily coloured tool output was cut short of its 4096-character cap. | `ee6394f` |
| 66 | A setup failure after the client was created left the quota probes running. | `7e27b28` |
| 67 | A split escape was lost when its first half opened the assistant turn, and a held escape outlived `/clear` or a closed session. | `78203c4` |
| 68 | Tool output made almost entirely of escapes was stripped in full on every update. The work is now bounded. | `6836a91` |

### Safety & input defects
| Item | Fix | Commit |
|---|---|---|
| A1 | Session titles strip ANSI/OSC/DCS escape sequences and C0/C1 controls at store ingest and before OSC 9 terminal alerts. | `b90b8c7`, `1f2b4e1` |
| A2 | Overlapping permission requests for a session queue FIFO (`1 of N`) instead of cancelling earlier requests; turn/session cancellation cancels all queued requests. | `1f2b4e1` |
| A3 | `PermissionModal` guards `Enter` for 500 ms after opening or advancing to the next request and starts unselected when the prompt holds a draft; `Esc` remains instant. | `1f2b4e1` |
| A4 | Prompt history enforces the 500-entry cap per workspace (`cwd`) with a 5,000-entry global ceiling. | `b56c029` |
| A5 | Pastes of 10+ lines fold into `[Pasted N lines]` chips expanded verbatim on send/copy; the prompt box caps height with cursor-following scroll. | `12a8358` |
| A6 | A folded paste survives queue recall, history and a failed send when the prompt also holds an image; the `[Pasted N lines]` label no longer replaces the text. | `ec018b9` |
| A7 | A permission answer carries the `requestId` the modal showed and is dropped when that request is no longer the head of the queue. | `46d46fe` |
| A8 | Titles from `session/list` and from `sessions.json` are stripped of terminal controls before the Resume picker shows them. | `d8b4cc9` |

## Batch: found by the test rewrite (PR #4)
| # | Fix | Commit |
|---|---|---|
| T1 | Ctrl+O sent in the kitty keyboard protocol toggled details twice, so it did nothing. Ink already decodes it; the raw-byte match is gone. | `c859b9a` |
| T2 | h1/h2 markdown headings used the model accent. They are now the default foreground, as `PROJECT_SCOPE.md` says. | `1944886` |
| T3 | At 100×12 a long permission modal pushed the prompt and footer off screen. The modal now has a compact form that scrolls. | `0c4df85` |
| T4 | The Agents view could render one line more than the terminal (14 rows with a draft hint). Optional rows now give way first. | `c5e7faa` |
| T5 | `listWorkspaceEntries` returned its cached array on a cache miss, so a caller could change the cache. | `8a4683f` |
| T6 | `chalk` was imported by UI tests but not declared in `package.json`. | `d7b0081` |
| T7 | The compact permission modal still overflowed at 100×12 with three or four options, and the title row count missed the `◆` prefix and the queue label. | `e000d44` |
| T8 | Backspace, Delete and ←/→ split emoji into lone surrogates, which could be sent to agy. | `84de407` |
| T9 | Agents view optional rows appeared and vanished as the terminal grew, and the Ctrl+X confirmation line could be off screen. | `b6d2076`, `05c69d0` |
| T10 | The Agents view kept a blank row for a draft hint that typing had already hidden. | `62acf24` |

## Batch: merging the TUI UX overhaul (PR #5)
| # | Fix | Commit |
|---|---|---|
| M1 | With a tall draft, a permission request at 80×24 showed `Terminal too small` and the app locked up, because hiding the prompt made the modal fit again and the two kept swapping. The draft now gives up its rows to the modal. | `52b4fe5` |
| M2 | A failed write of `history.json`, `sessions.json` or `open-sessions.json` (full disk, read-only folder) crashed the app on Enter, and settings were saved before the session changed. Changes now stay in memory with a banner, and the next write retries them. | `19f9a78` |
| M3 | A prompt sent during `/reload` raced the `session/load` replay. It now waits for the replay to end. | `7e5260e` |
| M4 | agy's `CommandLine` was shown as raw JSON in the permission modal instead of as the command, and a second command key was dropped from the details. | `2bf8a70` |
| M5 | The welcome screen lost its `Supergravity` title at about half of the terminal heights. | `21b1907` |
| M6 | A background alert for a session whose local title held only control characters used a generic label instead of agy's title. | `c9fb0a8` |

The merge also settled two behaviors from the batches above: permission requests queue (A2, A7) instead of the newest one cancelling the others, and the Enter guard (A3) is 250 ms and starts again on every early Enter.

## 0.2.0 (PR #6, squashed as `a097357`)
| # | Fix | Commit |
|---|---|---|
| V1 | The shipped CLI ran React's development build. React and Ink now load the production build unless `NODE_ENV` is set, and agy and its children see the user's `NODE_ENV` unchanged. | `d9049d2` |
| V2 | The Planner could pick native `invoke_subagent` over `delegate_task`; the description now names it (routing guidance only). | `59c3584` |
| V3 | The job-level PTY guard used `runner.os`, which is unavailable there, so CI jobs could not start. | `af931e9` |
| V4 | With an inherited `GIT_DIR`/`GIT_WORK_TREE` pointing elsewhere, `@` listed another repository's files. | `e238421` |

## 0.2.1 (PR #7, merged as `183e6f5`)
| # | Fix | Commit |
|---|---|---|
| W1 | `--debug` wrote the orchestrator bridge token to the log; it is now scrubbed from every line, echoed errors, MCP replies and probe output. | `9f4ee70`, `968b86e`, `9a7853b`, `df171d4`, `2d6feec` |
| W2 | Picking Custom Orchestrator mid-session labeled the session Planner without giving agy `delegate_task`, so the footer showed `0/3` builders for a Planner that could not delegate. The pick now applies to new sessions, and the footer counts builders only once agy listed the tool. | `f67be98`, `8e6aa39`, `488f26e`, `0614163` |
| W3 | Failed loads and retries could mark a session `listed` from a stale shim connection. | `ca82984`, `488f26e` |
| W4 | Cancelled, escalated and failed Builder results were logged as `ok`. | `abc793b` |
| W5 | `sgy --version` and `--help` failed with `ENOENT` in a removed folder. | `3e519a8` |
| W6 | `@` mentions ignored a legitimate separate Git dir, and a bare `GIT_DIR` listed a foreign index. | `175c833`, `c47fd73`, `4c2a825` |
| W7 | The session name on a light pill rendered gray (bold palette black). | `71b73f0` |
| W8 | PTY e2e tests could type before raw mode was on. | `28f93b0` |

The orchestrator's "never delegates" report is not closed: the live diagnosis is in `docs/PDCA/1-Pre-Plan/MANUAL-TESTS.md` and the rest of the fix in `PENDING.md`.

## 0.3.0 (PR #8, squashed as `3533a2b`)
| # | Fix | Commit |
|---|---|---|
| X1 | Escape sequences in user-message text reached the terminal, live and on replay. | `66563a6` |
| X2 | An unhandled rejection ended every session; it now shows a banner. A structured rejection's stack no longer leaks into it. | `d8b83b4`, `0f80dbf` |
| X3 | Drafts sent from the Agents view were missing from prompt history. | `70073ef` |
| X4 | The diff hint promised content `Ctrl+O` could not show; long failing output hid its end. | `bb63e98`, `306b0f4`, `f484708`, `e6654bf` |
| X5 | `@` could not find files past the 10,000-entry index. Follow-ups: folder drill-down and exact spelling, exact-path validation against exclusions, stale probes, Esc cancelling a turn while indexing. | `bb5b1fb`, `b6904cb`, `8957f57`, `f535c2c` |
| X6 | A partial OSC payload in a long result's kept tail could show on screen; tool paths and viewer titles could carry escapes. | `c32fe5b`, `88f8452` |
| X7 | Pager anchoring through resize, batched keys and End; choosing the newest hidden command. | `028caf8`, `dc3d996` |
| X8 | Checkout badges: a folder reopened during a read stayed unknown; whitespace in checkout paths; branch width crowding out `⚠ shared`. | `2ac0759`, `d92a39b`, `bfee02d` |
| X9 | Tests failed under an inherited `NO_COLOR`, `FORCE_COLOR=0` or `TERM=dumb`. | `b9e5ba3` |
