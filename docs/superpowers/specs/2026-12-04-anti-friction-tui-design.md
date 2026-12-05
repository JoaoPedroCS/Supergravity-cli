# Anti-Friction TUI — Design Specification

**Date:** 2026-12-04  
**Project Name:** Anti-Friction  
**Status:** Approved  
**Source Scope:** [`Project_Scope_Custom_Antigravity_TUI.md`](../../../Project_Scope_Custom_Antigravity_TUI.md)

---

## 1. Intent & Why

Build **Anti-Friction**, a lightweight, Claude Code-inspired Terminal User Interface (TUI) that acts as an Agent Client Protocol (ACP) client for Google's unmodified `agy acp` server.

The goal is to upgrade the terminal experience with:
- Keyboard-first arrow-key navigation (tool approvals, `ask_question` pickers, model/mode/thinking-level pickers, and session switching).
- A custom reactive pixel-art genie mascot (`Mascot-look/base.png`) reflecting live ACP session state.
- True parallel multi-session background multitasking via a `←` session switcher.
- Live per-turn token usage and context window visibility.

All of this must happen **without** altering Antigravity's underlying agent loop, system prompts, authentication, or token usage.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Documented ACP Integration:** Communicate exclusively with unmodified `agy acp` over `stdin`/`stdout` JSON-RPC via `@agentclientprotocol/sdk` (`ClientSideConnection`).
- **Zero Token Overhead:** Forward user prompts and slash commands directly to `agy acp` without injecting system instructions or wrapper metadata.
- **Unchanged Agent Behavior:** Advertise **no** `fs` or `terminal` client capabilities during `initialize` so `agy` performs its own file operations and shell commands identically to its native CLI.
- **Native Quota & Auth:** Rely on existing `agy` authentication (`agy acp --login` or interactive `agy` sign-in) and subscription quota.
- **Minimum Version Gate:** Verify `agy acp --help` succeeds on startup (Antigravity CLI v1.5.0+); show a clear actionable error if unavailable.

### Non-Goals
- Rebuilding the agent loop, tool-calling engine, or context manager.
- Adding custom LLM-facing commands or modifying `agy`'s built-in slash commands.
- Providing file-system or terminal services to the agent.
- File-locking or conflict resolution between parallel sessions (the user is responsible for avoiding simultaneous edits to the same file).
- Deleting `agy`'s stored transcripts or logs on disk.

### Anti-Goals (Failure Conditions)
- **Never** inject hidden prompt wrappers or synthetic prefixes/suffixes (including when submitting `ask_question` answers or switching models/modes).
- **Never** advertise `fs` or `terminal` capabilities to `agy acp`.
- **Never** delete or mutate `agy`'s disk conversation history.
- **Never** serialize parallel sessions behind a global turn lock; concurrent `session/prompt` calls across sessions must stream in parallel.

---

## 3. Constraints & Verified ACP Baseline (`agy` v1.5.20)

### Environment & Stack
- **Runtime:** Node.js (`v24.22.3` verified), npm (`12.2.3` verified), TypeScript.
- **ACP SDK:** `@agentclientprotocol/sdk` (`ClientSideConnection`, typed requests/notifications, Zod-validated schemas).
- **TUI Framework:** React + Ink (`ink`, `react`, plus minimal Ink input/select helpers; layout primitives built in-house).
- **Mascot Base Art:** `Mascot-look/base.png` (replaces the `genie_8bit.svg` placeholder mentioned in the original scope).

### Verified `agy acp` Spike Findings (v1.5.20)
All protocol behaviors below were directly observed against `agy acp` v1.5.20:
- **Capabilities (`initialize`):**
  - `loadSession: true`, `sessionCapabilities: { resume, close, load, list, additionalDirectories }`.
  - `promptCapabilities: { image: true, audio: false, embeddedContext: true }`.
  - `authMethods`: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`.
- **Session Creation (`session/new`):**
  - Returns `sessionId`, `models` (`availableModels`, `currentModelId`), `modes` (`availableModes`: `default`, `accept-edits`, `auto`, `plan`; `currentModeId`), `configOptions` (`model`, `thought_level`, `mode`), and `_meta.antigravity.tier`.
  - Immediately emits `session/update` notifications for `available_commands_update` (slash commands and installed skills) and `usage_update` (`used`, `size`).
- **Parallel Streaming & Memory:**
  - Running two concurrent `session/prompt` calls in a single shared `agy acp` process streamed **in parallel** (19 interleave switches between sessions, peak RSS **274 MB**, ~16 MB above the ~258 MB idle baseline).
  - Opening a 1st session takes ~1.2s; opening a 2nd session in shared mode takes ~12ms.
  - Under `--process-per-session`, `agy acp` spawns a ~183 MB front process plus ~249 MB per worker (~1.3s per session).
- **Model, Mode & Thinking-Level Control:**
  - `session/set_model` succeeds cleanly (`result: {}`).
  - `configOptions` exposes `model`, `thought_level` (`low`, `medium`, `high`, `xhigh`), and `mode` (`default`, `accept-edits`, `auto`, `plan`).
  - Native TUI-only commands like `/model` and `/mode` are omitted from `available_commands_update` because ACP handles them via protocol methods.
- **Per-Turn Usage:**
  - `session/prompt` responses include `usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, `totalTokens`) alongside `stopReason`.
- **Elicitation (`ask_question`):**
  - Even when advertising `clientCapabilities: { elicitation: {} }`, `agy acp` does **not** send an ACP `elicitation/create` server request.
  - Instead, `agy acp` emits `tool_call` (`name: "ask_question"`, `args.questions`: `[{ question, options, is_multi_select }]`), followed by `tool_call_update` (`status: "pending"`), streams the numbered choices as plain `agent_message_chunk` text, and ends the turn (`stopReason: "end_turn"`).

---

## 4. Approaches Considered & Decision

| Approach | How It Works | Memory / Latency (2 Sessions) | Trade-offs |
| :--- | :--- | :--- | :--- |
| **A. Single `ClientSideConnection` to shared `agy acp` (Selected)** | One `agy acp` process serves all sessions multiplexed by `sessionId`. Opt-in `--isolated` CLI flag passes `--process-per-session`. | ~274 MB total peak RSS; ~12ms for 2nd session | Fast, low memory, single connection for `session/list`/`load`/`close`. Shared process crash affects all open sessions—mitigated by auto-restart + `session/load` recovery. |
| **B. Single `ClientSideConnection` to `agy acp --process-per-session`** | Same client as A, but `agy` spawns an isolated `--worker` per session by default. | ~183 MB front + ~249 MB/worker (~681 MB); ~1.3s/session | Per-session crash isolation by default, at ~2.5x RAM and ~100x session creation latency. |
| **C. Client-managed N `agy acp` processes** | TUI spawns N `agy acp` child processes and N `ClientSideConnection` instances. | ~250 MB/process (~500+ MB); ~1.3s/session | Hard OS-level per-session `SIGTERM`, but duplicates connection management and complicates `session/list`. |

**Decision:** **Approach A** is locked in, with the following user-mandated conditions:
1. Default to shared `agy acp`; support `--isolated` CLI flag to pass `--process-per-session`.
2. On shared-process crash: auto-restart `agy acp`, re-`session/load` every open session, and mark any in-flight turns as `interrupted`.
3. `Ctrl+X` sends `session/cancel` then `session/close` (2nd press within 2s removes from menu; `Esc` cancels confirmation).
4. Model, mode, and thinking-level pickers strictly use `session/set_model` and ACP config options (`session/set_config_option`), never prompt text.

---

## 5. Detailed Design

*(Items marked **[User Decision]** are fixed requirements; items marked **[Call]** are architecture/UX calls made for this spec and open to adjustment.)*

### 5.1 ACP Transport, Startup & Crash Recovery
- **Startup Check:** Run `agy acp --help` on launch. If `agy` is missing or `acp` is unsupported (< v1.5.0), exit with a clear error message. If `agy` is unauthenticated, fail fast with clear instructions to run `agy acp --login` (or sign in via `agy`) rather than implementing an in-TUI login/API-key screen. **[User Decision]**
- **Spawn:** Spawn `agy acp` (or `agy acp --process-per-session` when `--isolated` is passed) over `stdio`. Connect via `@agentclientprotocol/sdk` `ClientSideConnection`. **[User Decision]**
- **Client Capabilities:** Advertise `{}` (no `fs`, no `terminal`). **[User Decision]**
- **Debug Traffic Log:** Off by default. Enable only with `--debug` CLI flag or `ANTI_FRICTION_DEBUG=1` environment variable. When enabled, log raw JSON-RPC messages (direction, timestamp, payload) to a debug log file created with `0600` (`0o600`) permissions, since it contains prompts and code. **[User Decision]**
- **Shutdown:** Trap `SIGINT`, `SIGTERM`, and `exit` to cancel/close cleanly and terminate the `agy acp` child process (no orphaned processes). **[User Decision]**
- **Shared-Process Crash Recovery:** **[User Decision]**
  1. If the `agy acp` child process exits unexpectedly while the TUI is running:
     - Mark every session that currently had an in-flight turn (`thinking`, `working`, `waiting_approval`) as `interrupted` (append a system notice in its transcript).
     - Clear any pending permission modals for those sessions.
     - Automatically respawn `agy acp` and run `initialize`.
     - For every open session in the session store, call `session/load` with its `sessionId` and `cwd` to rehydrate server-side state.
     - If `session/load` fails for a specific session, mark only that session as `error` with the failure reason; otherwise restore `idle` (or keep `interrupted` badge until the user submits a new prompt or dismisses it).

### 5.2 External Session Store
- **Location:** Lives outside React (a lightweight event-emitter or Zustand store) holding `Map<SessionId, SessionState>`. **[User Decision]**
- **Isolation of Re-renders:** React components subscribe to the active session's slice; background session updates only mutate store state and emit throttled badge updates for the `←` switcher, preventing re-renders of the active chat stream. **[Call]**
- **Session States:**
  - `idle`: Ready for user input.
  - `thinking`: Turn in progress, receiving thought/message chunks.
  - `working`: Tool call(s) actively running.
  - `waiting_approval`: Blocked on a server `session/request_permission` request.
  - `waiting_input`: Turn ended with a pending `ask_question` tool call awaiting user selection. **[User Decision]**
  - `done`: Turn completed normally (`end_turn`), transient state before returning to `idle` (or shown on mascot).
  - `interrupted`: In-flight turn was interrupted by a shared-process crash/restart or `Esc` cancellation. **[User Decision]**
  - `error`: Session or its load/turn failed unrecoverably.

### 5.3 Layout, Streaming & Status Line
- **Header:** Compact Claude Code-style header displaying `<Mascot />` alongside active session metadata: model name, mode, thinking level, `cwd`, and session status.
- **Chat Stream:**
  - Finished turns/messages render inside Ink `<Static>` to eliminate flicker and keep terminal scrollback clean.
  - The active streaming turn renders below `<Static>` with Markdown/code formatting and tool-call status indicators.
  - **Hiding Duplicate `ask_question` Text:** While an `ask_question` picker is active for a turn, hide `agy`'s plain-text numbered choices from the rendered message stream so the user sees the clean interactive picker instead of duplicate text. **[User Decision]**
- **Prompt Input Bar:**
  - v1 sends **text + `/` slash commands only**; `@` file-mention autocomplete (`embeddedContext`) and image attachments are deferred to a later milestone. **[User Decision]**
  - Bottom input bar supporting multiline/single-line editing, `Esc` during a running turn to send `session/cancel`, and `/` slash-command autocomplete populated from `available_commands_update`.
  - Forward agent slash commands (`/goal`, `/compact`, `/plan`, `/swarm`, etc.) verbatim as prompt text without modification.
  - Intercept local TUI-only picker commands (`/model`, `/mode`, `/thought` or keybindings) locally—never send them as prompt text. **[User Decision]**
- **Status Line:** **[User Decision]**
  - Persistent bottom status line below/beside the prompt bar showing:
    - **Per-turn usage:** from the most recent `session/prompt` response `usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`, `totalTokens` — formatted compactly, e.g., `Turn: 1.2k in / 340 out`).
    - **Context window:** from the latest `usage_update` notification (`used / size`, e.g., `Ctx: 14.2k / 1048k (1%)`).

### 5.4 Model, Mode & Thinking-Level Pickers
- Keyboard-driven (`↑` / `↓`, `Enter`, `Esc`) overlay pickers populated from `session/new` (and `session/load`) `models` and `configOptions` (`model`, `thought_level`, `mode`). **[User Decision]**
- Selecting a model calls `session/set_model` (and/or `session/set_config_option` for `model` + `thought_level` as exposed by `configOptions`). Selecting a mode or thinking level calls `session/set_config_option`. Never sends prompt text. **[User Decision]**

### 5.5 Tool Approvals (`session/request_permission`)
- When `agy acp` sends `session/request_permission`, transition the session to `waiting_approval` and display an interactive modal controlled via `↑` / `↓` and `Enter`. **[User Decision]**
- Render **whatever options `agy` provides** in the request payload (e.g., allow once, allow always, reject once, reject always) rather than hardcoding Allow/Deny. **[User Decision]**
- If the user cancels the turn (`Esc`) or closes the session (`Ctrl+X`) while a permission request is pending, immediately respond to the RPC request with `{ outcome: { outcome: "cancelled" } }`. **[User Decision]**

### 5.6 Interactive `ask_question` Picker
- **Detection:** When a turn finishes (`end_turn`) and the last `ask_question` tool call in that turn has `status: "pending"` and valid `args.questions`, transition the session to `waiting_input` and show the interactive picker. **[User Decision]**
- **UI Behavior:**
  - Display each question from `args.questions` (`question`, `options`, `is_multi_select`), navigable via `↑` / `↓` (and `Space` to toggle in multi-select, `Enter` to confirm), plus an "Other / Free text" fallback option.
  - While the picker is shown, suppress `agy`'s plain-text numbered choices in the message view. **[User Decision]**
- **Submission:**
  - Send **just the chosen option text** (one line per question if multiple; comma-separated or exact chosen labels if multi-select, with **no wrapper text**) as the next `session/prompt`. **[User Decision]**
  - Mark the pending `ask_question` tool call `"answered"` in the session's tool-call state and transition out of `waiting_input`. **[User Decision]**
  - If the user dismisses the picker (`Esc`) to type a manual reply instead, dismiss the picker, re-show `agy`'s hidden plain-text numbered choices in the transcript, and return the session to `idle`. **[User Decision]**

### 5.7 Multi-Session Switcher (`←` Menu)
- **Trigger:** Pressing `←` when the prompt input is empty opens the session switcher overlay. **[User Decision]**
- **Workspace (`cwd`) Scoping:** **[User Decision]**
  - Resolve the workspace root on startup using `git rev-parse --show-toplevel` if launched inside a git repository, otherwise `process.cwd()`.
  - Scope **New Session** (`session/new`) to that root, and filter **Resume (`session/list`)** client-side to sessions whose `cwd` is under that root.
  - "Show all projects" and a custom-directory picker are deferred to a later milestone.
- **Session List & Badges:**
  - Shows all open sessions in `Map<SessionId, SessionState>` with throttled live status badges:
    - *Working* (`thinking` / `working`)
    - *Needs Approval* (`waiting_approval`)
    - *Needs Input* (`waiting_input`) **[User Decision]**
    - *Idle* (`idle` / `done`)
    - *Interrupted* (`interrupted`)
    - *Error* (`error`)
  - Actions in menu: switch to session (`Enter`), **New Session** (`session/new`), **Resume Past Session** (`session/list` → pick → `session/load`).
- **Closing/Removing a Session (`Ctrl+X`):** **[User Decision]**
  - First `Ctrl+X` on a highlighted session: sends `session/cancel` (if a turn is active) followed by `session/close`, and marks it stopped/closing with a 2-second confirmation prompt.
  - Second `Ctrl+X` within 2 seconds: removes the session from the `sessions` map/menu (leaving `agy`'s disk history untouched).
  - `Esc` cancels the pending removal confirmation.

### 5.8 Reactive Mascot (`<Mascot />`)
- **Asset Pipeline:**
  - Source art: `Mascot-look/base.png`. **[User Decision]**
  - Build-time helper script converts source frames into pre-rendered Unicode half-block (`▀`, `▄`, `█`) ANSI sprite modules in two variants: **24-bit truecolor** and **256-color fallback**.
  - Runtime selects variant via `COLORTERM` (`truecolor` / `24bit`) / terminal detection.
- **States:** `idle`, `thinking`, `working`, `waiting_approval`, `waiting_input`, `done`, `error` (mapped from active session state, with `interrupted` rendering `error` or `idle` indicator). **[User Decision]**

---

## 6. Phased Implementation Roadmap

1. **Phase 1 — ACP Bridge, Store & Crash Recovery:** TypeScript + Ink scaffold, `agy acp --help` check, `ClientSideConnection` wrapper (`--isolated` support), external session store, `session/new` + `session/prompt` streaming, debug JSON-RPC logger, and shared-process crash recovery (`session/load`).
2. **Phase 2 — Claude Code Layout, Pickers & Approvals:** `<Static>` message history + streaming view, bottom prompt input with slash-command autocomplete, `Esc` → `session/cancel`, status line (per-turn usage + context window), model/mode/thought-level pickers, `session/request_permission` modal, and `ask_question` interactive picker.
3. **Phase 3 — Reactive Mascot:** PNG-to-half-block conversion script targeting `Mascot-look/base.png` (truecolor + 256-color), `<Mascot state={...} />` component covering all states including `waiting_input`.
4. **Phase 4 — Multi-Session Manager (`←` Switcher):** `←` overlay with throttled live badges (*Working*, *Needs Approval*, *Needs Input*, *Idle*, *Interrupted*, *Error*), new session + `session/list`/`session/load` resume, `Ctrl+X` (`session/cancel` + `session/close` + 2s confirm remove), and signal cleanup verification.

---

## 7. Left to the Builder

The following implementation details are intentionally left to the planning/implementation phase:
- Exact `src/` directory layout, `tsconfig.json` compiler options, and npm package scripts.
- Choice of Markdown/syntax-highlighting library for terminal rendering in Ink.
- Exact throttling interval (e.g., 100–250ms) for background session badge updates.
- Image processing library (e.g., `sharp` or `pngjs`) and exact sprite dimensions for the `Mascot-look/base.png` → half-block converter script, plus any subtle frame variations/tints generated for mascot states.
- Debug JSON-RPC log file path and rotation policy.
- Test framework choice (e.g., `vitest` or `node:test`) and mock ACP transport for unit/integration tests.
