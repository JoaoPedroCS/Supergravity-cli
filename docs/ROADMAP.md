# Supergravity — Roadmap

**Status:** Batches 1–10 and the UI performance/code-size review are shipped. Pick work from [BUGS_OPEN.md](./BUGS_OPEN.md) or [FUTURE_IDEAS.md](./FUTURE_IDEAS.md). When you pick up an idea, add it here as a batch.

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
| 15: UI performance & code-size review | `9a03e64..HEAD` | Final benchmark: `--version` 262.51→32.44 ms (8.1×), `dist/cli.js` import 236.99→12.89 ms (18.4×), streaming 801.69→24.51 ms (32.7×; stdout 55,630→5,909 B, −89.4%), long-chat scroll/drag 279.04→24.18 ms (11.5×), model-art import 8.82→3.23 ms (2.7×), 10k `@` mentions 8.46→3.05 ms (2.8×), permission diff 22.45→0.92 ms (24.4×), 10k stats 10.94→8.14 ms (1.3×, JSONL I/O-bound). `dist` 2,645,792→1,844,848 B (−801 KB). Every source file is ≤705 lines. |
| 16: Future Ideas ≥ 60/100 | `846fe7d..67447ef` | Truthful `/compact` feedback on `agy 1.5.25` summarization usage, content-anchored chat mouse selection across scrolling, `Shift+Enter` newline in `PromptInput`, Claude Code-style compact `/focus` mode, left-margin exclusion on right-aligned user bubbles, mouse click/drag selection + auto-copy in `PromptInput`, `HH:MM` message timestamps, and consistent header brand color with model-themed `Model` and `Effort` values |
| 17: Selection, semantic colors, `/color` palette & Agents persistence | `79b1664..fe7c746` | `PromptInput` `ArrowUp`/`ArrowDown` boundary jump to start/end, 12 curated truecolor `/color` accents with ANSI16 fallbacks and legacy aliases, semantic color palette (`semantic-colors.ts`) scoping model accent to identity/chrome, Ink-aligned chat selection overlay + scroll-bar clipping + synchronous drag-scroll anchoring, and per-workspace `open-sessions.json` lazy restoration in the Agents view |
| 18: macOS & Windows support | `63826fb..72ae0df` | macOS (`pbpaste`/`pbcopy`, `pngpaste` + `osascript`) and Windows (`powershell.exe`/`pwsh`) clipboard backends, Windows `agy` `PATH`/`PATHEXT` spawn resolution (`ComSpec` for `.cmd`/`.bat`, `taskkill /T /F`), `%LOCALAPPDATA%\supergravity` state dir and `EPERM`/`EBUSY` atomic rename retries, Windows drive/UNC image paths and `~\` expansion, `WT_SESSION`/`iTerm.app` truecolor detection, and 3-OS GitHub Actions CI matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) |
| 19: Enterprise CLI UI polish & periodic tiles | `HEAD` | Modern `11×3` / `5×2` `<ModelArt />` periodic tiles with left-rail `▎`, rounded atomic mass, calibrated element palettes (`symbolHex`, `tileAtomicMass`), Hydrogen low-effort hue preservation, dedicated `argon` big sprite, structural semantic tokens (`borderSubtle`, `borderStrong`, `textMuted`, `textFaint`, `surfaceCode`), geometric header status icons and clean metadata, `<Welcome />` launchpad with shortcut grid, colored element badges in `<ModelListView />`, left-rail `<TaskChecklist />` with micro progress bar, left-rail code blocks, `dimAccent` user bubbles and active prompt border, segmented `<SettingsModal />` tabs, and left-rail `<PermissionModal />` with keycap hints |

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
- **Excluded commands:** re-check the ACP-blocked entries in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).
