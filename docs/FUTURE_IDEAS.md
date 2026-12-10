# Supergravity — Future Ideas

These ideas are not scheduled. When you pick one up, move it into [ROADMAP.md](./ROADMAP.md) and delete it here. Every idea must keep the invariants in `AGENTS.md`.

All entries must be classified by importance from `0` to `100` (higher = more important) and difficulty (`Easy`, `Medium`, `Hard`, `Very Hard`), ordered from highest importance to lowest.

1. **[70/100 | Medium] macOS and Windows support:**
  - Add macOS clipboard backends (`pbcopy`/`pbpaste` for text and `pngpaste` / `osascript` for PNG image paste) in `src/input/clipboard.ts`.
  - Add Windows support: PowerShell clipboard (`Get-Clipboard`/`Set-Clipboard`), `.cmd`/`.bat` spawn resolution when launching `agy`, state directory handling, and real-terminal verification on macOS Terminal/iTerm2 and Windows Terminal.
2. **[65/100 | Medium] Three-level Focus view setting in `/config`:**
  - Replace the binary focus toggle with a 3-level focus setting persisted in `config.json` (and configurable via `/config`):
    1. **Minimal (current focus mode):** Only final answers and progress checklists (`update_steps`), hiding line-by-line tool calls and file lists.
    2. **Balanced (middle level):** Groups consecutive actions into clean, scannable one-line summaries (e.g. `◦ Thought for 4m 24s (...)`, `• Explored 3 files (file1, file2, file3)`, `• Explored 4 files, 1 search (...)`, `• Ran 3 commands (+2 · latest cmd)`, collapsing long middle runs into `… N more actions (X reads, Y searches, Z commands) …`) plus concise details for edited files; include a toggle/shortcut (e.g. `ctrl+o` to expand/collapse) to inspect the full list of explored files, searches, and commands in-place without switching to Detailed.
    3. **Detailed (full view):** Shows every thinking step, tool call, and file edit (current verbose/unfocused stream behavior).
3. **[60/100 | Very Hard] Supergravity orchestrator & model/effort balancer:**
  - Build Supergravity's own orchestration layer and load/task balancer so Supergravity handles multi-step/multi-agent orchestration directly, allowing per-task or per-role effort selection and matching/routing different models to different subtasks (via `session/set_model` and `session/set_config_option`).
4. **[55/100 | Hard] Custom live subagent runner + plugin (Claude Code-style bottom dock):**
  - Since `agy acp` marks `invoke_subagent` as `completed` immediately on background launch and does not stream live child progress/tokens over ACP, build our own subagent tool/runner (e.g. MCP tool + model-facing skill/plugin) that executes subagents and streams live status, elapsed time, and token counts to Supergravity's bottom `SubagentStrip`.
5. **[50/100 | Medium] Prompt history cycling (`ArrowUp`/`ArrowDown`):**
  - Explore cycling through previously sent prompts with `ArrowUp`/`ArrowDown` when on the top/bottom boundary (or empty prompt) inside a session, evaluating feasibility and UX without complicating multiline/soft-wrap cursor navigation or adding unnecessary weight.
6. **[40/100 | Easy] Polished periodic-table model mascots & colors:**
  - Upgrade the periodic-table model tiles/mascots (`<ModelArt />` / `src/ui/theme.ts`) so they look nicer visually instead of the plain current box.
  - Display rounded atomic mass in addition to the atomic number on each element tile.
  - Tune element/model colors so each element looks distinct and fitting (e.g. Hydrogen currently looks too gray/carbon-like instead of a clearer white/hydrogen tone).
7. **[40/100 | Easy] Setting to hide hints:**
  - A `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).
8. **[30/100 | Hard] Voice input (speech-to-text):**
  - Explore adding voice input / transcription directly in the TUI, evaluating feasibility, runtime/startup weight, and local vs. external dependencies.
9. **[30/100 | Very Hard] Custom secure web remote-control UI:**
  - Explore building our own web interface for remote control (replacing/supplementing `agy`'s current remote control UI) hosted from the user's PC and accessible from mobile devices, with a strong focus on authentication, transport security, and safe command exposure.
