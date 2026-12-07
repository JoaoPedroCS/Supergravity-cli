# Supergravity — Unsupported Commands and Excluded Features

These are commands and features left out on purpose because of ACP limits or policy, and what would unblock each one. The routing rule for slash commands is in `AGENTS.md`.

## Commands
| Command | Why not | Unblocked by |
|---|---|---|
| `/memory` | agy doesn't advertise it. agy's memory and rules live under `~/.gemini/antigravity*`, which we never read. | agy advertising `/memory` or a documented ACP memory API |
| `/rewind` | agy 1.5.25 doesn't advertise it. `session/fork` has no documented fork point; `forkAtStepIndex` is internal. The SDK draft `session/fork { cursorId }` needs the `session.cursors` client capability. | agy advertising `rewind`, or a documented fork point that needs no client capability |
| `/permissions` rule editing | ACP exposes only the 4 permission modes, not per-tool allow and deny rules. Mode switching works through `/permissions`, `/mode` and the mode bar. | A documented ACP permission-rules API |
| `/login` | Login is CLI-only on purpose (`agy acp --login`). | A product decision |

## Excluded features
| Feature | Why not | Unblocked by |
|---|---|---|
| Reading `~/.gemini/antigravity*`, OAuth tokens, the keyring or daemon state (#57) | Privacy and agy policy | Never. Use ACP, `agy usage --json` and `agy remote-control`. |
| `_meta.antigravity.systemPrompt.append` | Adds tokens to every turn | Never |
| `_meta.antigravity.autoReview` | Undocumented internal field | A documented ACP field |

Re-check the ACP-blocked rows on each agy update (see the watch list in [ROADMAP.md](./ROADMAP.md)).
