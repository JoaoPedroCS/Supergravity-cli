# Changelog

## 0.8.0 — unpublished

- Preview the theme, layout, colorblind palette, motion and shortcut hints on first launch. Reopen setup from `/config`. Hiding routine hints keeps approvals, warnings and required choices visible.
- Retry a failed `/resume` listing in place. Recent sessions appear first, with relative times and IDs to distinguish similar entries. Chat warns when another open team shares the checkout.
- See the model and latest activity in wide Agents rows. Small panes keep both quota percentages visible and give focused `/diff` patches more room. Inline edits show paths, change counts, old and new line numbers and gaps.
- The full header shows the agy version when space permits. Status shows the tier when supplied. Account identity remains unavailable.
- Concurrent launches merge updates to prompt history, session metadata and open sessions. Question pickers ignore accidental Enter presses during the first 250 ms.
- With `TERM=dumb`, Supergravity skips the alternate screen and mouse reporting, including after returning from an editor or the shell.
- **Experimental Custom Orchestrator** keeps live Planner connections across toggles and adds background Builder tasks with status and cancellation. Routing is unchanged. Reliable delegation and steering native subagents during a turn remain unverified.
- Late native subagent updates stay with their original turn. Follow-ups wait for a busy parent to finish.
- The npm package keeps compiled JavaScript and omits TypeScript declarations and source maps.

## 0.7.0 — merged, never published separately

[PR #12](https://github.com/JoaoPedroCS/Supergravity-cli/pull/12) merged on 13 December 2026. The package and CLI still reported 0.6.0 after the merge. The following changes carry forward into 0.8.0.

- Added automatic terminal background detection, light and dark themes, and colorblind palettes.
- Added line ranges to file mentions, such as `@src/cli.ts#L10-20`, with warnings for out-of-range lines.
- Made overlay shortcuts fit narrow terminals and sanitized incoming command and tool details.
- Added Status notices for unfamiliar models and adjusted effort defaults and presets by agy version.
- Isolated experimental MCP bridge access by session and redacted bridge credentials from logs.
