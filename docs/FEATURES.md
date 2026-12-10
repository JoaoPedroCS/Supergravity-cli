# Supergravity — Implemented Features (Concise Reference)

Compact checklist of implemented features to preserve across changes. For full specs/rulings see `PROJECT_SCOPE.md`; for invariants see `AGENTS.md`.

## 1. Process, Startup, Recovery & Exit
- **Shared `agy acp` process** multiplexed by `sessionId` (`--isolated` / `--process-per-session` opts into per-session workers).
- **Startup:** `--help`/`--version` exit before Ink/agy. Checks `agy acp --help` (>=1.5.0, logged in, else exit 1). Parallel quota probe. Windows resolves `.exe`/`.com` > `.cmd`/`.bat` via `ComSpec` (`windowsHide: true`).
- **Crash recovery:** in-flight turns → `interrupted`, clear permissions, respawn + `initialize`, `session/load` open non-closed sessions (w/ `additionalDirectories`), restore model/effort/mode. Load failure marks only that session `error`.
- **Terminal & exit:** alt screen, cursor hidden, auto-wrap off, SGR mouse + drag `?1002h` (unless `--no-mouse`). Every exit path (normal, Ctrl+C, SIGINT/SIGTERM, uncaught/unhandled, `exit`) restores primary screen, cursor, wrap, and mouse (`?1002l`/`?1000l`/`?1006l`).
- **Shutdown:** `session/cancel` → SIGTERM → SIGKILL (~2s; `taskkill /T /F` on Windows). Exit codes: 2×Ctrl+C = `130`, SIGTERM = `143`.
- **Debug log:** `--debug` or `SUPERGRAVITY_DEBUG=1` (fallback `ANTI_FRICTION_DEBUG=1`); `O_EXCL` 0600 file in state dir; redacts base64 image data.

## 2. State Dir (`$XDG_STATE_HOME/supergravity` | `%LOCALAPPDATA%\supergravity`)
- Migrates legacy `anti-friction/` once; atomic `0600` writes (Windows `EPERM`/`EBUSY` retry).
- `config.json`: `quotaEnabled`, `notifications`, `defaultModel`, `defaultEffort`, `defaultMode` (`auto`), `stickyHeader`, `headerSize`, `autoCompactOverride`, `fileIcons`, `chatDetail`, `orchestrator`.
- `history.json`: per-workspace up to 500 prompts (consecutive dedup), powers `↑`/`↓` & `Ctrl+R`.
- `sessions.json`: read-merge-write; local renames, colors, extra dirs, `role`/`parentSessionId`, `modelId`/`thoughtLevel`/`modeId` (restored on `/resume`; replayed `session/load` settings never persisted; missing models skipped).
- `open-sessions.json`: up to 50 open sessions/workspace (read-merge-write); instant `Idle` rows on `←` without `session/list`/`load` until opened.
- `quota-cache.json`: cached quota for instant `/usage`.
- `stats.jsonl`: append-only per-turn records, lazy read, skips bad/truncated lines, one-time `stats.json` import.

## 3. Layout, Header, Transcript & Theme
- **Layout:** root = cols × rows; prompt + footer fixed (4 rows), only chat shrinks. Resize coalesced (~34ms) via DEC 2026 (`BSU`/`ESU`) stdout proxy. Incremental rendering + virtualized `<ChatStream />` w/ width-cached row heights.
- **Header:** `stickyHeader` (`pinned` | `scroll with chat` → effort moves to prompt border); `headerSize` (`full` 5–6 rows w/ `11×3` tile | `small` or <8 chat rows → 4 rows w/ `5×2` tile). Shows title, geometric status badge, model·effort, workspace basename + `+N dirs`.
- **Transcript:** `PgUp`/`PgDn` + wheel (3 lines), tail-follow while streaming. Mouse drag selection matches exact wrap/wide-char widths, clips above `↓ N more`, ignores Shift+wheel, excludes user-bubble left margin, auto-copies on release. Arrival order: thinking (braille spinner) → text → tool calls. Right-aligned user bubbles (<=80% width). `HH:MM` timestamps on live user & completed assistant turns.
- **Chat detail (`chatDetail`, `/focus`, `Ctrl+O` per-session expand):**
  - `minimal`: active tool only while running, collapsed summary on finish, hides completed thoughts.
  - `balanced`: groups consecutive thoughts/reads/commands, collapses >=4 middle groups, keeps edits (`+N −M`, 4-line diff), active calls, and failures.
  - `detailed` (default): all thoughts/tools, raw commands, 3 output lines, 8 diff lines.
- **Markdown/Code:** zero-dep syntax highlighting (JS/TS, Py, Sh, JSON, Go/Rust/C/C++/Java, YAML/TOML/SQL/CSS/HTML, diffs), GFM tables (stacked cards on narrow), OSC 8 links (ctrl chars stripped, relative `file://`).
- **Alerts & clipboard:** footer attention badge (`◆ N needs approval` / `◈ N need input`) + throttled bell + OSC 9 (`notifications`). Clipboard falls back to OSC 52 (tmux DCS, 100KB cap).
- **Theme:** per-model accent (`theme.ts`), semantic palette (`semantic-colors.ts`), 12 `/color` accents + legacy aliases, truecolor (`COLORTERM`, `WT_SESSION`, `iTerm.app`) / ANSI16 / `NO_COLOR` / `TERM=dumb` fallbacks. Single `AnimationClock` (static under `NO_COLOR`/non-TTY).

## 4. Footer & Quota
- **Context `Ctx:`:** `min(model window, autoCompactOverride || 400K)` (`AGY_CLI_AUTO_COMPACT_OVERRIDE` parsed at launch, refreshed on `/restart`). Colors: <=25% plain, <=50% yellow, <90% orange, >=90% red.
- **Footer (always 1 row):** left = mode (`▸ default` / `▸▸ accept-edits` / `▸▸ auto` / `▸▸ plan`; `Shift+Tab` cycles via `session/set_config_option`), hint/notice/`Esc to interrupt`; right = `Orch:`, `⇄ remote`, active-pool quota, `Ctx:`. Drop order: cycle hint → remote → usage → default hint; transient notice never dropped.
- **Quota:** `agy usage --json` (1.5.22+, 30s timeout, 1MiB cap, 1 in flight, 5m poll + 1m post-turn floor). `% used` (`100 - remaining`), Gemini + Claude pools, blue→green→yellow→red gradient (dim >10m), `0% used (not started)` for unused, `too_old` stops polling.

## 5. Input, Prompt Queue & `@` Mentions
- **Editing:** `?` on empty opens `/help`. `Shift+Enter`/`Alt+Enter`/`\`+Enter = newline. Bracketed paste (normalized newlines; empty paste checks clipboard image). Visual-line `↑`/`↓` (w/ `[Image #N]` widths, sticky col, `0`/`length` at boundaries), `↑`/`↓` history + `Ctrl+R` reverse search.
- **Readline/Selection:** `Ctrl+A/E/U/K/W`, `Alt/Ctrl+Backspace`, `Ctrl+Left/Right`, `Alt+B/F`, `Shift+Arrow` / `Ctrl+Shift+Arrow` selection, `Ctrl+Shift+C` (kitty `99;6u`) copy, `Ctrl+C` (copy selection → else clear draft/images → else 2× within 2s exits 130; never clears draft w/ overlay open), `←` on empty opens Agents view, mouse click/drag in prompt.
- **`@` mentions:** fuzzy dropdown over workspace files/dirs (`.gitignore` respected, skips `.git/` & `node_modules/`); `Tab`/`Enter` inserts `@rel/path ` (quotes spaces, trailing `/` on dirs).
- **Running turns & Queue:** `Esc` (after dropdown) / `Ctrl+X` cancels (`session/cancel`, keeps draft); `Ctrl+G`/`Ctrl+Enter` cancels & force-sends draft (or queue head); `Enter` queues in-memory (pinned `⏳ N queued`, max 3 shown, per-session drain on `done`/`idle`, pauses on interrupt/error/fail, `Enter` on empty resumes, `↑` pops newest). Failed send restores draft+images to empty input.

## 6. Slash Commands
- **Routing:** `/` reaches agy ONLY if advertised; local runs locally; else `Unknown command`. Sessionless commands: `/usage`, `/quota`, `/config`, `/help`, `/commands`, `/resume`, `/restart`, `/logout`, `/remote-control`, `/new`, `/clear`.
- **Menu:** grouped **Supergravity** / **agy** / **Skills**, max 8 rows; `Enter` runs/opens picker/inserts `/cmd `, `Tab` completes.
- **Local:** `/clear`, `/new`, `/model`, `/effort` (`/thought`), `/permissions-mode` (`/permissions`, `/mode`), `/color [name]`, `/plan [task]` (no args → `plan` mode; args → forwards), `/usage`, `/quota [refresh|on|off]`, `/config [get|set <k> [v]]`, `/context`, `/help`, `/commands`, `/focus`, `/rename <name>`, `/resume [text]`, `/copy` (256-char preview, full copy), `/init` (`y/N` if `AGENTS.md` exists), `/fork` (needs `fork`, blocked mid-turn), `/add-dir <path>` (`session/resume`, persisted, blocked mid-turn), `/reload` (`session/load` + restore, blocked mid-turn), `/restart` (respawns `agy acp`, reloads open non-closed sessions + restores, `y/N` if any turn running), `/logout` (`auth.logout`, `y/N`, marks sessions `error`), `/remote-control [start|status|stop]` (30s/64KiB).
- **`/compact`:** forwarded to agy; appends `[system]` context delta or "updates on next turn".

## 7. Pickers & Modals
- All height-aware/windowed; failed model/config shows banner without erroring session or cancelling permission. Modals never write `[system]` lines.
- `<ModelPicker />`: use-cases, inline `←`/`→` effort slider, mid-session cache-invalidation confirm, grouped Orchestrator row + `<CustomOrchestratorView />`.
- `<EffortPicker />`: supported levels only, `<EffortBar />` (`high`/`xhigh` shimmer), `s` saves default, `≈N× vs <default>` (>=5 turns on both levels).
- `PermissionModal`: outside `OverlayHost`, full unwrapped/scrollable command/input/diff (never truncated), `Esc`/close → `cancelled`.
- `ask_question` picker: hides agy numbered text, single/multi/"Other" (ignores SGR mouse/ctrl), submits chosen lines only, `Esc` restores text + `idle`.
- `<ContextPanel />`: occupancy grid (`█`/`┆`/`░`), real ACP token breakdowns.
- **Settings modal (`/config`, `/usage`, `/quota`):** 4 tabs (Status, Config, Usage, Stats w/ heatmap, streaks, `t` All/7d/30d).

## 8. Sessions & Agents View (`←`)
- 5-row header previewing hovered session without mutating `activeSessionId`.
- Groups: Needs input, Working, Idle (omits redundant badges; shows `· current`, step progress `done/total`, nested child builders w/ TTL); `+ New session` row opens `<ModelPicker />`; Gemini quota strip + model-themed draft box + default mode/effort strip.
- Never calls `session/list` on launch; restores `open-sessions.json` as `Idle` and lazy-loads on open.
- **Closing:** 2×`Ctrl+X` within 2s → `session/close` + remove from Agents & `open-sessions.json` (never deletes disk history).
- **`/resume`:** `session/list` filtered to workspace (`git rev-parse --show-toplevel` or cwd), excludes `role === "builder"`.
- **New-session defaults:** `defaultModel`, `defaultEffort`, `defaultMode` (`auto`) applied via `session/set_model` + `session/set_config_option` across startup, `/new`, Agents draft, `+ New session`.

## 9. Activity Dock & Tool Calls
- Typed tool-call parser (malformed → plain line, never throws), workspace-relative paths, `exit N`, category-muted completed pills. `fileIcons`: `unicode` | `nerd` | `off`.
- **Dock:** live `update_steps` checklist (frozen to transcript on turn end; `update_steps` pill hidden when parsed) + `<SubagentStrip />` (non-swarm `◇ <role> · working`, orchestrated builders w/ TTL, `/swarm` checklist `swarm done/total`).
- **Overlay budget:** Permission modal → <=2 summary rows if leftover; other overlays → 0 rows.

## 10. Hybrid Orchestrator & Sub-Agent Runner
- Opt-in `orchestrator.enabled` (`false` default). Local MCP bridge + stdio shim (`mcp-server.ts`, `mcp-shim.ts`) on top-level sessions (`new`/`load`/`fork`), exposes `delegate_task` (`task`, `session_id`, `model`, `effort` capped `low|medium|high`), emits `tools/list_changed`, Depth Cap=1 (`mcpServers: []` on child).
- **Runtime (`orchestrator.ts`):** warm builder reuse, auto-recycle on cold/over-turn (`maxBuilderTurnsBeforeRecycle`: 12), FIFO `maxParallel` (3), parent permission ceiling, auto-escalation after `maxConsecutiveBuilderFailures` (2), parent cancel/close cascade.
- **Reaper & Keepalive (`orchestrator-reaper.ts`):** soft cold cutoff (`TTL - 30s`), hard close (`builderIdleTtlSeconds`: 300s, exempts active/approval/focused), opt-in `plannerCacheKeepalive`.

## 11. Images & Model Art
- **Images:** `Ctrl+V` / empty bracketed paste reads clipboard PNG → UTF-8 fallback (Linux `wl-paste`/`xclip`, macOS `pngpaste`/`osascript`, Windows `powershell`/`pwsh`); single path paste (`.png`/`.jpg`/`.jpeg`/`.webp`, `~/`, `./`, `../`, `file://`, abs/UNC, quoted/escaped) attaches; magic-byte MIME; gated on `promptCapabilities.image`. Atomic `[Image #N]` private-use chips (kept on resume & transcript); sent as ACP `image` blocks after text (or before text if prompt starts w/ chip); refused on slash commands (allowed for `/etc/hosts`).
- **Model art (`<ModelArt />`):** `small` (`5×2`), `normal` (`11×3`), `big` (`64×9` RLE sprite from `model-art.generated.ts`, falls back on narrow terminals); calibrated per-model truecolor/`ansi256`/`NO_COLOR`; pulses while working & flickers on click via `AnimationClock`.
