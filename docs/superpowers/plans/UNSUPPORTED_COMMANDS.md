# Supergravity — Unsupported Commands & Policy-Excluded Features

Single source of truth for native `agy` / Claude Code commands and features that Supergravity intentionally does **not** implement due to ACP or product/privacy policy boundaries, along with what would unblock each one.

Current supported behavior lives in [PROJECT_SCOPE.md](./PROJECT_SCOPE.md); planned work lives in [ROADMAP.md](./ROADMAP.md).

---

## Commands

| Command | Reason unsupported | What would unblock it |
|---|---|---|
| `/memory` | Not advertised by `agy acp` in `available_commands_update`. `agy`'s internal memory/rules live under `~/.gemini/antigravity*`, which Supergravity's privacy guardrail forbids reading or mutating. | `agy acp` advertising `/memory` or exposing a documented ACP memory API. |
| `/rewind` | Not advertised by `agy acp` (verified on `agy 1.5.25`), so forwarding it violates the slash-command invariant. ACP `session/fork` copies the entire conversation and has no documented fork-point parameter (`forkAtStepIndex` is internal/undocumented). The unstable SDK 2.12.1 draft (`session/fork { cursorId }`) requires advertising `session.cursors`, which violates Supergravity's `clientCapabilities: {}` invariant. Note: a conversation rewind also never rewrites workspace files itself. | `agy acp` advertising `rewind` or documenting a fork-point parameter on `session/fork` without adding client capabilities. |
| `/permissions` (granular allow/deny rule editing) | ACP only exposes the 4 session permission modes (`default`, `accept-edits`, `auto`, `plan`) via `session/set_config_option`, not per-tool allow/deny rule files. Mode switching itself is supported via `/permissions` (aliasing `/mode` and `ModeBar`). | `agy acp` exposing a documented ACP permission-rules API. |
| `/login` | Intentionally CLI-only (`agy acp --login`); Supergravity has no in-TUI authentication flow by design (see [PROJECT_SCOPE.md](./PROJECT_SCOPE.md)). | Out of scope unless product policy changes. |

## Policy-excluded features & internal hooks

| Feature / hook | Reason excluded | What would unblock it |
|---|---|---|
| `#57` — Reading `~/.gemini/antigravity*`, OAuth tokens, OS keyring, or daemon state files | Permanently excluded by Supergravity's privacy & `agy` policy guardrail: never read `agy`'s private `conversations/`, credential, keyring, or daemon files for quota, usage, or history. | Permanently excluded. Use only documented ACP JSON-RPC and first-party `agy usage --json` / `agy remote-control`. |
| `_meta.antigravity.systemPrompt.append` | Violates Supergravity's zero-prompt-overhead invariant (injects extra tokens into every turn). | Permanently excluded. |
| `_meta.antigravity.autoReview` | Undocumented internal field; Supergravity builds only on documented ACP fields. | Documented ACP specification. |

---

## Policy reminder

- Text starting with `/` reaches `agy` **only** if `agy` advertised that command in `available_commands_update` (slash-command invariant).
- Anything neither handled locally nor advertised by `agy` displays `Unknown command: /x` and is never forwarded to the model.
- Re-check ACP-blocked entries on `agy` updates using the ACP probe (`initialize` → `session/new` → read `available_commands_update` and `sessionCapabilities`).
