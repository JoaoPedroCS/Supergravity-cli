# Supergravity — Future Ideas

These ideas are not scheduled. When you pick one up, move it into [ROADMAP.md](./ROADMAP.md) and delete it here. Every idea must keep the invariants in `AGENTS.md`.

- **Polished periodic-table model mascots & colors:**
  - Upgrade the periodic-table model tiles/mascots (`<ModelArt />` / `src/ui/theme.ts`) so they look nicer visually instead of the plain current box.
  - Display rounded atomic mass in addition to the atomic number on each element tile.
  - Tune element/model colors so each element looks distinct and fitting (e.g. Hydrogen currently looks too gray/carbon-like instead of a clearer white/hydrogen tone).
- **Voice input (speech-to-text):**
  - Explore adding voice input / transcription directly in the TUI, evaluating feasibility, runtime/startup weight, and local vs. external dependencies.
- **UI performance & code-size review (post-upcoming batches):**
  - Run a dedicated performance and simplification pass on our TUI/UI layer to minimize startup time, maximize rendering/runtime speed, and cut unnecessary line count while improving overall code quality.
- **Custom secure web remote-control UI:**
  - Explore building our own web interface for remote control (replacing/supplementing `agy`'s current remote control UI) hosted from the user's PC and accessible from mobile devices, with a strong focus on authentication, transport security, and safe command exposure.
- **Prompt history cycling (`ArrowUp`/`ArrowDown`):**
  - Explore cycling through previously sent prompts with `ArrowUp`/`ArrowDown` when on the top/bottom boundary (or empty prompt) inside a session, evaluating feasibility and UX without complicating multiline/soft-wrap cursor navigation or adding unnecessary weight.
- **Custom live subagent runner + plugin (Claude Code-style bottom dock):**
  - Since `agy acp` marks `invoke_subagent` as `completed` immediately on background launch and does not stream live child progress/tokens over ACP, build our own subagent tool/runner (e.g. MCP tool + model-facing skill/plugin) that executes subagents and streams live status, elapsed time, and token counts to Supergravity's bottom `SubagentStrip`.
- **Richer `/color` palette:**
  - Replace the 7 ANSI accents in `src/ui/session-colors.ts` with about 12 curated truecolor accents (coral, peach, amber, lime, mint, teal, sky, indigo, lavender, pink, rose, sand) with ANSI16 fallbacks, keeping old saved values valid.
- **Setting to hide hints:**
  - A `showHints` option in `/config` that hides `(shift+tab to cycle)` and `? for shortcuts` (`Esc to interrupt` and notices stay).
- **Restore the last Agents view sessions on `←`:**
  - Remember, per workspace root, the sessions open in the Agents view (not closed with Ctrl+X), in a 0600 atomic file. On a fresh launch, `←` brings them back as rows at once, and each one is loaded with `session/load` only when it is opened, with its original model, effort and mode. Like Claude Code. Never reload a closed session, and never delete agy history.
