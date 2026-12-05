# AGENTS.md — Anti-Friction

## Project Overview
**Anti-Friction** is a lightweight, Claude Code-style React 19 / Ink 8 / TypeScript 7 (ESM) Terminal User Interface (TUI) that acts as an Agent Client Protocol (ACP) client for Google's unmodified `agy acp` server over `stdin`/`stdout` JSON-RPC.

## Key Files & Commands
- **Approved Design Spec:** `docs/superpowers/specs/2026-12-04-anti-friction-tui-design.md`
- **Implementation Plan:** `docs/superpowers/plans/2026-12-05-anti-friction-tui.md`
- **SDD Progress Ledger:** `.superpowers/sdd/2026-12-05-anti-friction-tui/progress.md`
  - When resuming after `/clear`, read `/home/joao/.gemini/config/plugins/superpowers/skills/subagent-driven-development/references/resuming.md` and `.superpowers/sdd/2026-12-05-anti-friction-tui/progress.md` first.
- **Commands:**
  - `npm test` (`npx vitest run`) — run full test suite
  - `npx tsc --noEmit` — typecheck
  - `npm run build` — compile `src/` to `dist/`
  - `npm run generate:mascot` — regenerate `src/mascot/sprites.generated.ts` from `Mascot-look/base.png`

## Current Progress & Resume Rules
- **Completed (Tasks 1–9):**
  - Task 1 (`c1e9535`): Project scaffold (`package.json`, `tsconfig.json`, `vitest.config.ts`), `src/types/acp.ts`, `src/acp/debug-log.ts`
  - Task 2 (`1390f14`): `src/acp/workspace.ts` (`resolveWorkspaceRoot`, `isUnderRoot`, `filterSessionsByRoot`)
  - Task 3 (`5305719`): `src/store/session-store.ts` (`SessionStore`, throttled badges, `useSyncExternalStore`-safe)
  - Task 4 (`d1ff59c`, `a570270`): `src/acp/client.ts` (`AcpClient`, `checkAgyAvailability`, parallel multiplexing, crash recovery)
  - Task 5 (`c9a9b2d`): `scripts/generate-mascot.ts`, `src/mascot/sprites.generated.ts`, `src/mascot/Mascot.tsx`
  - Task 6 (`08b5ed1`): `src/ui/Header.tsx`, `src/ui/ChatStream.tsx`, `src/ui/StatusLine.tsx`
  - Task 7 (`5932fcf`): `src/ui/PromptInput.tsx`, `src/ui/ConfigPicker.tsx`
  - Task 8 (`e73f05d`): `src/ui/PermissionModal.tsx`, `src/ui/AskQuestionPicker.tsx`
  - Task 9 (`9f34160`): `src/ui/SessionSwitcher.tsx`
- **Next Task:** **Task 10** (`App.tsx`, `cli.ts`, `app-integration.test.tsx`), followed by the **Final Whole-Branch Review** (`4b847a9..HEAD`, including deferred minors in `progress.md`).
- **Approval Gate:** Wait for explicit user approval before starting Task 10.
- **Subagent Model Rule:** Always pass `Model: "inherit"` on every `invoke_subagent` dispatch (implementers, task reviewers, and final whole-branch reviewer).

## Non-Negotiable Spec Invariants
- **Startup & Auth:** Check `agy acp --help` on startup (v1.5.0+ required); fail fast with exit code `1` if missing/unsupported or unauthenticated (instruct user to run `agy acp --login`).
- **Process Mode:** Single shared `agy acp` process by default; `--isolated` passes `--process-per-session`.
- **Zero Client Capabilities:** Advertise `clientCapabilities: {}` (no `fs`, no `terminal`).
- **Zero Prompt Overhead:** Never inject wrapper text into prompts; model, mode, and thought-level pickers strictly use `session/set_model` and `session/set_config_option`.
- **Debug Log Privacy:** Off by default; enabled only via `--debug` or `ANTI_FRICTION_DEBUG=1`; created with `0o600` permissions.
- **`ask_question` Flow:** Hide `agy`'s plain-text numbered choices while the picker is shown; submit plain chosen option text (one line per question, no wrapper); mark tool call `"answered"`; pressing `Esc` dismisses the picker, re-shows the hidden choices, and returns to `idle`; badge `"Needs Input"`, mascot `"waiting_input"`.
- **`Ctrl+X` & Lifecycle:** `Ctrl+X` runs `session/cancel` then `session/close` (2nd press within 2s removes from menu; `Esc` cancels confirmation). Never delete `agy`'s disk history. Trap `SIGINT`/`SIGTERM`/`exit` to stop `agy acp`.
- **Workspace Scoping:** New Session and `session/list` Resume are scoped to `git rev-parse --show-toplevel` (fallback `process.cwd()`), filtered client-side via `filterSessionsByRoot`.
- **v1 Input Scope:** Text + `/` slash commands only (`@` mentions and image attachments deferred).

## Implementation Notes
- `@agentclientprotocol/sdk` v2.12.1 removed `ClientSideConnection`; `AcpClient` uses `@agentclientprotocol/sdk/unstable` `client()` (`ClientConnection`) + `ndJsonStream` and rewrites incoming `session/update` notifications to an internal method after `DebugLogger` capture so `ClientApp`'s strict `SessionUpdateRouter` Zod parser does not drop valid `agy` payloads or print to stderr.
- `ChatStream` holds a pending `ask_question` entry in the live region while `hideTrailingChoices` is `true` so Ink `<Static>` does not freeze hidden choices before `Esc` can restore them.
- SDD `review-package` expects short commit SHAs (e.g., `4b847a9`, `9f34160`).

## Git Rules
- Never create git branches or git worktrees; work directly on `master`.
- Never add `Co-Authored-By:` or any AI attribution trailers to commits.
