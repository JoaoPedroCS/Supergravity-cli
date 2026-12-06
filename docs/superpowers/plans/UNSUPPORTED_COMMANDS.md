# Supergravity — Unsupported Commands

Native `agy` or Claude Code slash commands that Supergravity intentionally does **not** implement today, along with the reason and what would unblock each one.

Current supported commands live in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); planned commands live in [ROADMAP.md](./ROADMAP.md).

---

| Command | Reason unsupported | What would unblock it |
|---|---|---|
| `/memory` | Not advertised by `agy acp` in `available_commands_update`. `agy`'s internal memory/rules live under `~/.gemini/antigravity*`, which Supergravity's privacy guardrail forbids reading or mutating. | `agy acp` advertising `/memory` or exposing a documented ACP memory API. |
| `/rewind` | Not advertised by `agy acp` (verified on `agy 1.5.25`). ACP `session/fork` copies the entire conversation and has no documented fork-point parameter (`forkAtStepIndex` is internal/undocumented). Also see [ROADMAP.md §5.5](./ROADMAP.md#55-compact-feedback--rewind-user-request-2026-12-06). | `agy acp` advertising `rewind` or documenting a fork-point parameter on `session/fork`. |
| `/permissions` (granular allow/deny rule editing) | ACP only exposes the 4 session permission modes (`default`, `accept-edits`, `auto`, `plan`) via `session/set_config_option`, not per-tool allow/deny rule files. Mode switching itself is supported via `/permissions` (aliasing `/mode` and `ModeBar`). | `agy acp` exposing a documented ACP permission-rules API. |
| `/login` | Intentionally CLI-only (`agy acp --login`); Supergravity has no in-TUI authentication flow by design (see [PROJECT_SCOPE.md](./PROJECT_SCOPE.md)). | Out of scope unless product policy changes. |

---

## Policy reminder

- Text starting with `/` reaches `agy` **only** if `agy` advertised that command in `available_commands_update` (slash-command invariant).
- Anything neither handled locally nor advertised by `agy` displays `Unknown command: /x` and is never forwarded to the model.
- Re-check blocked commands on `agy` updates using the ACP probe (`initialize` → `session/new` → read `available_commands_update` and `sessionCapabilities`).
