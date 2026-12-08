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
- **Fixed colors for `/usage` screen:**
  - Use fixed, semantic colors on the `/usage` (and quota) screen instead of deriving colors from the active model's theme, since red-themed models (e.g. Neon) make normal usage bars/headers look like warnings or errors.
- **Custom live subagent runner + plugin (Claude Code-style bottom dock):**
  - Since `agy acp` marks `invoke_subagent` as `completed` immediately on background launch and does not stream live child progress/tokens over ACP, build our own subagent tool/runner (e.g. MCP tool + model-facing skill/plugin) that executes subagents and streams live status, elapsed time, and token counts to Supergravity's bottom `SubagentStrip`.
- **Chat tool-call & checklist color hierarchy + active spinner:**
  - Refine colors across `ChatStream.tsx` and `TaskChecklist.tsx` so completed file edits, shell commands, reads/searches, subagent calls, and completed checklist items don't all share the same bright green clutter.
  - Ensure the active `in_progress` checklist step shows a clear spinning/loading indicator.
- **Declutter Agents View status & `(active)` labels:**
  - In `SessionSwitcher.tsx`, remove redundant `[Working]` and `[Idle]` badges on rows already grouped under `Working` / `Idle` headers (keeping useful info like `3/7`, approval prompts, or errors), and replace the confusing `(active)` tag with a clearer, minimal indicator.
