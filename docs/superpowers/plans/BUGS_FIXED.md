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
| T6 | Added `README.md`, synced `AGENTS.md` and `PROJECT_SCOPE.md`, and logged `ConfigPicker` short-terminal overflow in `BUGS_OPEN.md` (#15) | `25e7239`, `fced3bb`, `b385ff8` |

Deferred from Batch 3: **#57** (scanning agy's local `conversations/` files; see `PROJECT_SCOPE.md` → Deferred).
Pending outside git: rename the GitHub repo `JoaoPedroCS/Anti-friction` → `Supergravity-cli` and update `git remote set-url origin`.
