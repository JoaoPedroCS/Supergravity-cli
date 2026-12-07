# Supergravity — Roadmap

**Status:** no batch is scheduled. Pick new work from [BUGS_OPEN.md](./BUGS_OPEN.md) or [FUTURE_IDEAS.md](./FUTURE_IDEAS.md). When you pick up an idea, add it here as a batch.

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

## Watch list (blocked on agy)
Re-check on every agy update with an ACP probe:
1. Run `initialize`, `session/new` and a short multi-step prompt.
2. Read `available_commands_update`, `sessionCapabilities` and every `session/update`.

- **External-turn sync:** pick up turns made in another agy window without a restart.
  - A running `agy acp` caches conversations, so load and resume don't see turns made by other processes.
  - A possible path is restarting one session's process in `--isolated` mode. Restarting the shared process would disturb every session.
- **Auto-compact notice:** agy sends no ACP signal when it auto-compacts. If one appears, reuse the `/compact` feedback line.
- **ACP `plan` update:** agy sends `update_steps` instead. The checklist already accepts both.
- **Excluded commands:** re-check the ACP-blocked entries in [UNSUPPORTED_COMMANDS.md](./UNSUPPORTED_COMMANDS.md).
