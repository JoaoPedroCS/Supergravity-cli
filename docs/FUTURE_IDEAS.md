# Supergravity — Future Ideas

These ideas are not scheduled. When you pick one up, move it into [ROADMAP.md](./ROADMAP.md) and delete it here. Every idea must keep the invariants in `AGENTS.md`.

All entries must be classified by importance from `0` to `100` (higher = more important) and difficulty (`Easy`, `Medium`, `Hard`, `Very Hard`), ordered from highest importance to lowest.

- **[65/100 | Medium] Three-level Focus view setting in `/config`:**
  - Replace the binary focus toggle with a 3-level focus setting persisted in `config.json` (and configurable via `/config`):
    1. **Minimal (current focus mode):** Only final answers and progress checklists (`update_steps`), hiding line-by-line tool calls and file lists.
    2. **Balanced (middle level):** Shows concise, eye-friendly details for edited files and other important actions (needs careful UX/layout design so it stays clean and scannable without raw per-call noise).
    3. **Detailed (full view):** Shows every thinking step, tool call, and file edit (current verbose/unfocused stream behavior).
- **[60/100 | Very Hard] Supergravity orchestrator & model/effort balancer:**
  - Build Supergravity's own orchestration layer and load/task balancer so Supergravity handles multi-step/multi-agent orchestration directly, allowing per-task or per-role effort selection and matching/routing different models to different subtasks (via `session/set_model` and `session/set_config_option`).
- **[55/100 | Hard] Custom live subagent runner + plugin (Claude Code-style bottom dock):**
  - Since `agy acp` marks `invoke_subagent` as `completed` immediately on background launch and does not stream live child progress/tokens over ACP, build our own subagent tool/runner (e.g. MCP tool + model-facing skill/plugin) that executes subagents and streams live status, elapsed time, and token counts to Supergravity's bottom `SubagentStrip`.
- **[50/100 | Medium] Prompt history cycling (`ArrowUp`/`ArrowDown`):**
  - Explore cycling through previously sent prompts with `ArrowUp`/`ArrowDown` when on the top/bottom boundary (or empty prompt) inside a session, evaluating feasibility and UX without complicating multiline/soft-wrap cursor navigation or adding unnecessary weight.
- **[40/100 | Easy] Polished periodic-table model mascots & colors:**
  - Upgrade the periodic-table model tiles/mascots (`<ModelArt />` / `src/ui/theme.ts`) so they look nicer visually instead of the plain current box.
  - Display rounded atomic mass in addition to the atomic number on each element tile.
  - Tune element/model colors so each element looks distinct and fitting (e.g. Hydrogen currently looks too gray/carbon-like instead of a clearer white/hydrogen tone).
- **[40/100 | Easy] Richer `/color` palette:**
  - Replace the 7 ANSI accents in `src/ui/session-colors.ts` with about 12 curated truecolor accents (coral, peach, amber, lime, mint, teal, sky, indigo, lavender, pink, rose, sand) with ANSI16 fallbacks, keeping old saved values valid.
- **[40/100 | Easy] Setting to hide hints:**
  - A `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).
- **[40/100 | Medium] Restore the last Agents view sessions on `←`:**
  - Remember, per workspace root, the sessions open in the Agents view (not closed with Ctrl+X), in a 0600 atomic file. On a fresh launch, `←` brings them back as rows at once, and each one is loaded with `session/load` only when it is opened, with its original model, effort and mode. Like Claude Code. Never reload a closed session, and never delete agy history.
- **[30/100 | Hard] Voice input (speech-to-text):**
  - Explore adding voice input / transcription directly in the TUI, evaluating feasibility, runtime/startup weight, and local vs. external dependencies.
- **[30/100 | Very Hard] Custom secure web remote-control UI:**
  - Explore building our own web interface for remote control (replacing/supplementing `agy`'s current remote control UI) hosted from the user's PC and accessible from mobile devices, with a strong focus on authentication, transport security, and safe command exposure.
