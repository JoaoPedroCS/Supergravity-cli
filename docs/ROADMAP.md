# Supergravity — Roadmap

**Status:** Batches 1–21, the UI performance/code-size review and the TUI UX overhaul are shipped. Pick work from **Open Bugs** or **Future Ideas** below. When you pick up an idea, move it into a batch here. Every item must keep the invariants in `AGENTS.md`.

## Open Bugs
When you fix one, move it to [BUGS_FIXED.md](./BUGS_FIXED.md) with its commit.

- **Orchestrator model spawning native `invoke_subagent` alongside `delegate_task`:** When running in Custom Orchestrator mode (`Orchestrator · Planner → Builder`), the Planner can still invoke native `invoke_subagent` calls (shown as `◇ ... · working` alongside `● Builder ...` in `<SubagentStrip />`) instead of sticking strictly to the `delegate_task` orchestrator workflow and configured builder model/effort. Ensure the orchestrator instructions/routing keep the Planner on the orchestrator `delegate_task` workflow only (without spawning extra native subagents unless explicitly requested).

### Open decisions from the TUI UX overhaul
These were left out of the overhaul on purpose. Each needs an owner decision before anyone builds it.
- **Key remaps:** move force-send off `Ctrl+G`, make `Ctrl+C` interrupt a running turn, add `Ctrl+X Ctrl+E`/`Ctrl+X Ctrl+S` fallbacks. `Ctrl+G` and `Ctrl+C` keep their current meaning.
- **External editor:** open the draft in `$EDITOR`/`$VISUAL` (would need `Ctrl+G` freed).
- **Esc Esc on the prompt:** clear the draft or offer a rewind-style menu.
- **`Ctrl+D` on an empty prompt exits, `Ctrl+Z` suspends:** today `Ctrl+D` only deletes forward and does nothing on an empty prompt; `Ctrl+Z` needs a SIGTSTP/SIGCONT handler that keeps the restore invariant.
- **`←` on an empty prompt opens the Agents view,** and `←` means different things across overlays: keep, or move behind another key.
- **`Ctrl+W`** deletes a word like `Alt+Backspace` instead of readline's whitespace rubout.
- **`Ctrl+C` inside an overlay** arms exit instead of closing the overlay.
- **Number keys in the permission modal** to pick an option directly.
- **Agents draft bar parity** with the main prompt editor (history, readline keys, selection).
- **Asynchronous history writes:** `history.json` is still rewritten synchronously on submit (now capped).
- **Booting phase:** a startup screen beyond the `Starting agy acp…` line.
- **Light, daltonized and background-aware palettes.**
- **ASCII / no-Unicode fallback** independent of `NO_COLOR`.
- **Width caps** for chrome and prose on very wide terminals.
- **File icons default** (`unicode` today; icons can read as cryptic at narrow widths).
- **Timestamp format** (`HH:MM`, one row per assistant turn).
- **A persistent mouse config key** (only `--no-mouse` today).
- **Focus-aware bell and OSC 2 title:** alert only when the terminal is unfocused, and set the window title.
- **`!` shell mode** run locally and never sent to agy. (Injecting shell output into the context and a rewind command are rejected: prompt overhead and no ACP RPC.)
- **Exit code 1 always shows as failed:** any non-zero exit marks the call failed, so `grep` with no match reads as a failure. Kept on purpose; a per-command exception is open.
- **Collapsing runs of spaces in prose** so wrapped rows start flush: kept, but it also collapses spaces someone wrote on purpose outside code.
- **Later ideas:** screen-reader/linear mode, mouse polish, a native-scrollback escape hatch, rebindable keys, prompt undo, `Ctrl+S` draft stash, vim mode, a configurable status line, a command palette, `@path#L20-45` line ranges, inline dimmed queued prompts.

### Follow-ups left from the TUI UX overhaul
- Prompt undo (`Ctrl+_`) was not started.
- Prose rows can still start with one space when a word exactly fills the width; a full fix needs pre-wrapped lines in the renderer.
- Rows copied from virtualized (unmounted) entries copy one row per line, without soft-wrap joining.
- Shared `KeyHints` component and sentence-case overlay titles (`Select Model`, `Resume Past Session`, …).
- Resume picker: an error state with `r` to retry when `session/list` fails.
- The footer doesn't name the compaction threshold yet; the header title can still jump when the model tile appears or hides; session titles are cut at a fixed character count instead of the render width.
- Agents view: a group heading can disagree with an `[Interrupted]` tag, and blank rows can sit above `+ New session`.
- One mode vocabulary (`auto` vs `default`) across Settings and the footer.
- `borderSubtle` contrast of at least 3:1 and an `ansi256` color tier.
- After the terminal shrinks below the too-small line and grows back, the permission modal's selection returns to its starting point: Allow, or nothing when the prompt holds a draft (the Enter guard still blocks an immediate approval).
- `ask_question` has no guard against an Enter typed ahead before the picker appeared.
- The `Ctrl+C` stash is lost after visiting the Agents view, because the prompt unmounts there.
- Nerd Font and other private-use glyphs are removed from typed text, because image and paste chips use that range.
- On `Ctrl+O` or a resize, the view keeps the entry and row offset but not the exact line inside a long entry.
- A Markdown table with only a header row shows nothing at narrow widths.
- The shipped CLI runs React's development build. `NODE_ENV` can't simply be set in the CLI, because `agy` and the commands it runs inherit it; it needs to be set only around the React and Ink imports, or removed from the environment passed to `agy`.
- Drag-copy gives tabs back as spaces at the tab stops, not as tab characters.
- Copied code keeps the gutter indent.
- Key hints are capitalised differently from one overlay to the next.
- Layout thresholds disagree at a few heights: at 2 chat rows the compact header is chosen but the transcript is hidden, and the queued-prompts line disappears at some heights while it shows at smaller ones.
- `formatChecklistSummary`, `summarizeToolActivity` and `systemGutter` still live in component files that `chat-virtual.ts` imports.

### Needs a person at a real terminal
These can't be checked in a pty:
- Ctrl+V image paste on X11 (verified on Wayland).
- `Ctrl+S` in history search with terminal flow control, and `Alt+←`/`Alt+→` across terminals.
- Copy inside tmux (`load-buffer`, with `set-clipboard` and `allow-passthrough` on and off) and OSC 52 over SSH.
- The `Terminal too small` screen and header modes while resizing, and reduced motion in a live session.

Verified on a real terminal (Konsole and Zed on Arch/Wayland):
- `Ctrl+V` image paste on Wayland, dragging image files into the prompt (`[Image #N]` chip), usage gradient in truecolor and 16-color (`COLORTERM= TERM=xterm sgy`), mouse wheel scrolling, clicking model art tiles, footer at narrow/wide widths, `/resume` preserving model/effort/mode, `/config` default model + `/new`, Agents view draft bar, Konsole Kitty keyboard protocol (`Shift+Tab`, `Ctrl+Enter`, `Esc`, double `Ctrl+C`), and Konsole `Shift+Arrow` + `Ctrl+Shift+C` (in Zed, `Ctrl+Shift+C` is intercepted by Zed's `terminal::Copy`; `Ctrl+C` with a prompt selection copies without clearing the prompt).

Startup, resize, Esc, Ctrl+C exit and terminal restore passed a pty smoke test against agy 1.5.25 (L2 in [BUGS_FIXED.md](./BUGS_FIXED.md)).

## Future Ideas
These ideas are not scheduled. All entries are classified by importance from `0` to `100` (higher = more important) and difficulty (`Easy`, `Medium`, `Hard`, `Very Hard`), ordered from highest importance to lowest.

1. **[85/100 | Medium] Talk to parent models while subagents/orchestrator builders are running:**
  - Allow chatting with a parent/orchestrator model while it is waiting on delegated subagent or builder tasks instead of queuing user messages until the outer turn finishes, so the model can respond mid-delegation while waiting.
2. **[70/100 | Easy] Real-terminal manual verification on macOS and Windows:**
  - Run manual smoke checks on **macOS Terminal.app**, **macOS iTerm2**, and **Windows Terminal (PowerShell)**: `agy.cmd`/`agy.exe` launch, `%LOCALAPPDATA%\supergravity` state files, `WT_SESSION`/`iTerm.app` truecolor & `Terminal.app` fallback, `Ctrl+V` text & image paste (`pbpaste`/`pngpaste`/`osascript`, PowerShell), `/copy` & drag-selection, drag-drop paths, OSC 8 `file://` links, and `Ctrl+C` ×2 clean exit/restore without orphaned `agy` processes.
3. **[60/100 | Medium] Clearer inline diffs in the unfocused transcript:**
  - Give edit summaries a consistent file path and change counts, then show diff previews with aligned line numbers, explicit `+` and `−` markers, and distinct row backgrounds for additions and deletions. Keep wrapped lines aligned with the code column and make omitted lines and the expansion affordance easy to spot.
4. **[45/100 | Medium] `/handoff` command:**
  - Add a `/handoff [focus]` slash command that distills the current session's relevant context (goal, key decisions, touched files, and next steps, optionally steered by `[focus]`) and starts a fresh session (`session/new`) pre-filled or seeded with the handoff summary, keeping the `AGENTS.md` invariants (no hidden prompt overhead; local-only slash handling unless `agy acp` advertises it).
5. **[40/100 | Easy] Setting to hide hints:**
  - A `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).
6. **[30/100 | Hard] Voice input (speech-to-text):**
  - Explore adding voice input / transcription directly in the TUI, evaluating feasibility, runtime/startup weight, and local vs. external dependencies.
7. **[30/100 | Very Hard] Custom secure web remote-control UI:**
  - Explore building our own web interface for remote control (replacing/supplementing `agy`'s current remote control UI) hosted from the user's PC and accessible from mobile devices, with a strong focus on authentication, transport security, and safe command exposure.

## Shipped
Per-fix commits are in [BUGS_FIXED.md](./BUGS_FIXED.md). Behavior is in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md).

| Batch | Commits | Contents |
|---|---|---|
| Initial build, Batches 1–2 | `c1e9535`..`3703ec7` | Core TUI and ACP client, slash gating, images, scrolling, Home screen and mascot |
| 3: Rename, quota, mode bar | `b301660`..`b385ff8` | Supergravity rename and state-dir migration, `agy usage --json` quota, `<ModeBar />` |
| 4: Speed and status bar | `f0ad599`..`0d7045d` | Parallel startup, quota cache, quota ring, context % of the auto-compact window, image and input fixes |
| 5A: Effort and model picker | `67bfa53`..`f740b92` | `/effort` picker, windowed `/model` with inline effort and mid-session confirmation |
| 5B: Context and settings | `b6c8027`..`278be15` | `/context` panel, tabbed settings modal, `stats.jsonl`, `/compact` feedback, Orchestrator sub-view |
| Refactor R | `555bd73`..`44cea35` | Shared helpers, single parsers, `App.tsx` and `client.ts` splits, every file under 1000 lines |
| 6: Sessions and activity | `b058490`..`d6a44e7` | Agents view, `/resume`, `/reload`, `/fork`, `/add-dir`, `/logout`, `/remote-control`, plan tier, activity dock, file icons, `/focus` |
| 7: Prompt and identity | `a6d6654`..`252baed` | Fuzzy dropdown, grouped slash menu, `@` mentions, `/plan`, `/copy`, `/init`, model themes, animations |
| After Batch 7 | `4f13b08`..`508b379` | Usage bars, prompt queue, test-suite rethink, live agy 1.5.25 checks |
| 8A: Session-less account commands | `be567bf`..`96d9817` | `/usage`, `/quota`, `/config`, `/help`, `/resume`, `/logout`, `/remote-control`, `/new`, `/clear` without an active session; nullable `session` in `SettingsModal`, `StatusTab`, empty screen, and Agents view |
| 8B: 3-size model art & headerSize | `58edc49`..`07b984e` | 3-size `<ModelArt />` (`small` 4×2, `normal` 8×3, `big` 64×9) replacing the genie in `<Header />` and `<Welcome />`, plus `headerSize: "full" \| "small"` in `config.json`, Config tab, and layout budget |
| 8C: Agents view header bar | `0eb89ae` | 5-row header bar in `SessionSwitcher` with `normal` model tile, workspace, agy version and tier, session counts, and quota summary |
| 8D: Checklists & swarm strip | `34af83f`..`c860a7f` | Live `agy acp` 1.5.25 `update_steps` and `/swarm` fixtures; `failed`/`skipped`/`cancelled` step statuses, optional `id`/`description`, narrow-terminal truncation, and `swarm <done>/<total> done` checklist section |
| 9: Slash autocomplete, writing bar, chat polish & Agents view | `4693d5c`..`86cec4d` | Dropdown-first `Enter`/`Tab` and `/permissions-mode`, agy-aligned `<ModeBar />`, `Esc`/`Ctrl+X` interrupt and `Ctrl+Enter` force-send, token `Ctx:`, `?` shortcuts and `/commands`, soft-wrap cursor navigation, braille `<ThinkingIndicator />`, right-aligned user bubbles, styled `<TaskChecklist />` spinner, mouse drag auto-copy (`?1002h`), unified `Ctrl+V` paste, decluttered `<Header />`, `"Current chat"` default title, Agents view `→` / hover preview / pinned `+ New session` picker / Gemini quota strip / decluttered row badges (`· current`), `/clear` in-place reset vs `/new`, prompt readline + `Shift+Arrow` shortcuts, and tool-call/checklist color hierarchy |
| 10: Defaults, footer and color polish | `e19ba1a`..`f4636a8` | Quota ring glyphs removed, fixed blue→red usage gradient (`usage-color.ts`) and neutral `/usage` headers, saved default model and mode (`auto`) for every new session, Agents draft preview of the saved defaults, `/resume` restores the session's own model, effort and mode, effort in the header (or on the prompt border when the header scrolls), one-line `<Footer />` replacing `<ModeBar />` and `<StatusLine />`, context color steps toward auto-compact, `Ctrl+Shift+C` copies the prompt selection (kitty keyboard protocol, CSI-u Esc) |
| 15: UI performance & code-size review | `9a03e64..HEAD` | Final benchmark: `--version` 262.51→32.44 ms (8.1×), `dist/cli.js` import 236.99→12.89 ms (18.4×), streaming 801.69→24.51 ms (32.7×; stdout 55,630→5,909 B, −89.4%), long-chat scroll/drag 279.04→24.18 ms (11.5×), model-art import 8.82→3.23 ms (2.7×), 10k `@` mentions 8.46→3.05 ms (2.8×), permission diff 22.45→0.92 ms (24.4×), 10k stats 10.94→8.14 ms (1.3×, JSONL I/O-bound). `dist` 2,645,792→1,844,848 B (−801 KB). Every source file remains well under the 1000-line cap. |
| 16: Future Ideas ≥ 60/100 | `846fe7d..67447ef` | Truthful `/compact` feedback on `agy 1.5.25` summarization usage, content-anchored chat mouse selection across scrolling, `Shift+Enter` newline in `PromptInput`, Claude Code-style compact `/focus` mode, left-margin exclusion on right-aligned user bubbles, mouse click/drag selection + auto-copy in `PromptInput`, `HH:MM` message timestamps, and consistent header brand color with model-themed `Model` and `Effort` values |
| 17: Selection, semantic colors, `/color` palette & Agents persistence | `79b1664..fe7c746` | `PromptInput` `ArrowUp`/`ArrowDown` boundary jump to start/end, 12 curated truecolor `/color` accents with ANSI16 fallbacks and legacy aliases, semantic color palette (`semantic-colors.ts`) scoping model accent to identity/chrome, Ink-aligned chat selection overlay + scroll-bar clipping + synchronous drag-scroll anchoring, and per-workspace `open-sessions.json` lazy restoration in the Agents view |
| 18: macOS & Windows support | `63826fb..72ae0df` | macOS (`pbpaste`/`pbcopy`, `pngpaste` + `osascript`) and Windows (`powershell.exe`/`pwsh`) clipboard backends, Windows `agy` `PATH`/`PATHEXT` spawn resolution (`ComSpec` for `.cmd`/`.bat`, `taskkill /T /F`), `%LOCALAPPDATA%\supergravity` state dir and `EPERM`/`EBUSY` atomic rename retries, Windows drive/UNC image paths and `~\` expansion, `WT_SESSION`/`iTerm.app` truecolor detection, and 3-OS GitHub Actions CI matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) |
| 19: Enterprise CLI UI polish & periodic tiles | `feb0f01` | Modern `11×3` / `5×2` `<ModelArt />` periodic tiles with left-rail `▎`, rounded atomic mass, calibrated element palettes (`symbolHex`, `tileAtomicMass`), Hydrogen low-effort hue preservation, dedicated `argon` big sprite, structural semantic tokens (`borderSubtle`, `borderStrong`, `textMuted`, `textFaint`, `surfaceCode`), geometric header status icons and clean metadata, `<Welcome />` launchpad with shortcut grid, colored element badges in `<ModelListView />`, left-rail `<TaskChecklist />` with micro progress bar, left-rail code blocks, `dimAccent` user bubbles and active prompt border, segmented `<SettingsModal />` tabs, and left-rail `<PermissionModal />` with keycap hints |
| 20: Everyday UX & transcript upgrade | `3930470` | Persistent workspace prompt history (`history.json`, `↑`/`↓` at visual boundaries with draft/image preservation, inline `Ctrl+R` reverse search), zero-dep syntax highlighting (`syntax-highlight.ts`), full inline markdown (`#`–`######`, italic, strikethrough, blockquotes, lists) and responsive GFM tables (`markdown-table.ts` with narrow stacked cards), inline edit diffs in transcript (`+N −M`, syntax-colored context, intra-line emphasis, 64 KB memory guardrail), 3-level `/focus` (`minimal` / `balanced` / `detailed` with deterministic action grouping, thought duration tracking, and per-session in-place `Ctrl+O` expand/collapse with scroll anchoring), background session attention badges & throttled bell/OSC 9 alerts, and OSC 52 clipboard fallback (with tmux passthrough) |
| 21: Cache-aware Hybrid Orchestrator & Sub-Agent Runner | `12dfa08..HEAD` | Opt-in `orchestrator` config (`config.json`, `/config` tab + `/config get\|set` with `subagents.maxParallel` alias and builder `xhigh` warning), localhost MCP bridge (`mcp-server.ts`) + zero-dep stdio shim (`mcp-shim.ts`) exposing `delegate_task` with `notifications/tools/list_changed` and Depth Cap = 1 (`mcpServers: []`), `OrchestratorManager` runtime (warm builder reuse, transparent recycling, `maxParallel` FIFO queueing, permission ceiling, 2-failure automatic escalation, cascading cancel/close, compact return payload), 5-minute idle builder reaper (`orchestrator-reaper.ts`: 270 s soft / 300 s hard with busy/approval/focused exemptions) & opt-in Planner cache keepalive, `role`/`parentSessionId` tagging in `sessions.json`, `/resume` builder exclusion, Footer `Orch:` status with cache warmth, live builders with TTL in `SubagentStrip`, and nested builders in the Agents view |
| Bug audit follow-up | `beb49cc..d8dce8d` | ACP recovery and shutdown, subprocess handling, state persistence, chat selection, CLI arguments, and Orchestrator MCP lifecycle |
| TUI UX overhaul | `bb14336`..`78203c4` | Prompt: one-chunk Enter vs paste rule, grapheme editing, cell widths, height cap with scrolling, visual-row Home/End, readline additions (`Ctrl+B/F/D`, `Alt+D`, `Ctrl+Y`, `Alt+←/→`), `Ctrl+R` both ways, per-workspace history caps, safe slash Enter, one row per command with aliases. Transcript: `Ctrl+Home`/`Ctrl+End`, page overlap, anchored scroll, new-output hint, interrupted and failed turns, one-row tool headers, collapsed checklists, CommonMark fences and inline parsing, spacing rules. Overlays: help overlay, permission modal order/Enter guard/per-request answers, confirm button rows, list keys, layered `ask_question` Esc, resume filter. Chrome: header modes, `Terminal too small`, measured prompt budget, `Ctrl+L`, quota and token labels. Terminal: non-TTY and unknown-flag exit 2, `--help` sections, `sgy:` startup errors, `NO_COLOR`/`FORCE_COLOR`, reduced motion, tmux clipboard order, `/resume` exit hint, control-sequence stripping. Hardening: agent text cleaned as it enters the store, linear control stripping, permission requests shown with control bytes, tabs and argv boundaries visible, permission modal always shows every option or the too-small screen, held-Enter guard, path-led prompts sent as prompts, chunk-safe `Ctrl+R`, history dedupe across sessions, tab-aware row estimates and drag-copy, cut-off reply notices, `NO_COLOR` keeps the caret, setup errors on their own line, OSC 52 copy notice, one-row code language header, crash notice as an error |

## Watch list (blocked on agy)
Re-check on every agy update with an ACP probe:
1. Run `initialize`, `session/new` and a short multi-step prompt.
2. Read `available_commands_update`, `sessionCapabilities` and every `session/update`.

- **External-turn sync:** pick up turns made in another agy window without a restart.
  - A running `agy acp` caches conversations, so load and resume don't see turns made by other processes.
  - A possible path is restarting one session's process in `--isolated` mode. Restarting the shared process would disturb every session.
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **`/compact` post-compaction `usage_update`:** `agy 1.5.25` emits `usage_update` for the summarization call during `/compact` and only emits the reduced post-compaction count on the next turn. Re-check on future `agy` releases.
- **ACP `plan` update:** agy sends `update_steps` instead. The checklist already accepts both.
- **Excluded commands:** re-check the ACP-blocked entries in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md#unsupported-commands-and-excluded-features).
