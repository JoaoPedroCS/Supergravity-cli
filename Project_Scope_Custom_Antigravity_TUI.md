# Project Scope: Custom Antigravity TUI Wrapper

## 1. Project Overview
Build a lightweight, Claude Code-inspired Terminal User Interface (TUI) that acts as an ACP client for Google's unmodified `agy acp` (Agent Client Protocol) server. The goal is to upgrade the terminal UX with arrow-key navigation, a custom reactive mascot, and true multi-session background multitasking—without altering Antigravity's underlying agent loop, system prompts, or token usage.

---

## 2. Core Objectives & Guardrails
* **Documented Integration Path:** Spawn and communicate exclusively with the unmodified `agy acp` binary over `stdin`/`stdout` (JSON-RPC), the same way Google documents for Zed, JetBrains, Xcode and other ACP clients. No OAuth token extraction, binary patching, or raw inference proxying. (This is the strongest ToS position available, not a legal guarantee.)
* **Zero Token Overhead:** Forward user prompts and slash commands directly to `agy acp` without injecting extra system instructions or wrapper metadata. File contents are only attached to a prompt when the user explicitly references them.
* **Unchanged Agent Behavior:** The client advertises **no** `fs` or `terminal` capabilities during `initialize`, so `agy` performs its own file reads/writes and shell commands exactly as it does in its native CLI.
* **Native Quota & Auth:** Rely entirely on existing `agy` authentication (`agy acp --login` or an interactive `agy` sign-in) and subscription quota. Note: parallel sessions consume quota in parallel.
* **Minimum Version:** Antigravity CLI **v1.5.0+** (first release with `agy acp`). Check on startup with `agy acp --help` and show a clear error if unavailable.

---

## 3. Tech Stack
* **Runtime & Language:** Node.js + TypeScript
* **ACP Client:** `@agentclientprotocol/sdk` (official TypeScript SDK) using `ClientSideConnection` for typed requests, notifications and Zod-validated schemas.
* **TUI Framework:** React + **Ink** (`ink`, `react`), plus small Ink helpers as needed (e.g. text input, select lists). Claude Code-style layout primitives are built in-house; no unverified third-party "Claude Code kit" packages.
* **State:** A session store that lives outside React (e.g. a small event-emitter or Zustand store) so background sessions can update without re-rendering the whole UI.
* **Backend Engine:** Unmodified `agy acp` subprocesses.
* **Mascot Asset Pipeline:** Source art (starting with the project's `genie_8bit.svg`) → PNG frames → pre-converted Unicode half-block (`▀`, `▄`, `█`) sprite frames via a small helper script. Each frame is generated in two variants: 24-bit truecolor and 256-color fallback, selected at runtime from `COLORTERM` / terminal detection.

---

## 4. Feature Scope

### In Scope (MVP & v1)
1. **Claude Code-Style Layout**
   * Startup header displaying the custom mascot alongside session info (active model, working directory, session status).
   * Clean streaming chat view with Markdown and code block formatting. Finished messages render via Ink `<Static>` to avoid re-render flicker while streaming.
   * Bottom prompt input bar with slash-command passthrough to `agy` (populated from the agent's advertised command list where available).
   * `Esc` during a running turn sends `session/cancel`.
2. **Arrow-Key Navigation & Tool Approvals**
   * Interactive permission modal controlled via `↑` / `↓` and `Enter` whenever `agy acp` sends `session/request_permission`.
   * The modal renders **whatever options the agent provides** (e.g. allow once, allow always, reject once, reject always) rather than a hard-coded Allow / Deny pair.
   * If the turn is cancelled while a permission request is pending, the client responds with the `cancelled` outcome as the protocol requires.
   * Keyboard-first navigation throughout menus and prompts.
3. **Reactive Custom Mascot**
   * Dedicated `<Mascot />` component that swaps sprite frames based on the active session's live ACP state:
     * `idle` (waiting for user input)
     * `thinking` (model reasoning / streaming message or thought chunks)
     * `working` (tool calls in progress)
     * `waiting_approval` (pending permission request)
     * `done` / `error`
4. **Parallel Multi-Session Switcher (`←` Menu)**
   * An in-memory `sessions` registry (`Map<SessionId, SessionState>`), present from Phase 1, where each session owns its ACP connection, message history, status and model configuration.
   * Pressing `←` (when the input box is empty) opens the session-switcher menu.
   * Switching to or creating a new session swaps the active UI view while all other sessions keep running in the background.
   * Live status badges/spinners in the menu showing each background session's state (e.g., *Working*, *Needs Approval*, *Idle*). Background updates only touch the badge and are throttled; only the active session renders its full chat stream.
   * **`Ctrl+X` on a session:** first press stops it (cancel turn, terminate its `agy acp` process); a second press within two seconds removes it from the menu. `Esc` cancels the confirmation. `agy`'s own conversation history on disk is left untouched.
5. **Lifecycle & Resilience**
   * All child processes are terminated on exit, `Ctrl+C`, and crash (`SIGINT`/`SIGTERM`/`exit` handlers).
   * A crashed `agy acp` process marks only its own session as `error`; other sessions continue.
   * Resume past conversations via `session/load` **if** `agy acp` advertises the `loadSession` capability (otherwise deferred).

### Out of Scope (Non-Goals)
* Rebuilding the agent loop, tool-calling engine, or context manager.
* Adding custom LLM-facing commands or modifying `agy`'s built-in slash commands.
* Providing file-system or terminal services to the agent (the client advertises neither capability).
* File-locking/conflict resolution between two parallel sessions (user is responsible for not having two sessions edit the exact same file simultaneously).
* Deleting `agy`'s stored transcripts or logs.

---

## 5. Architecture Summary

```text
+-------------------------------------------------------+
|              Custom React / Ink TUI                   |
|  +-----------------+   +---------------------------+  |
|  | <Mascot />      |   | <SessionSwitcher /> (<-)  |  |
|  +-----------------+   +---------------------------+  |
|  | <ChatStream />  |   | <PermissionModal />       |  |
|  +-----------------+   +---------------------------+  |
|  | <PromptInput />                                 |  |
|  +-------------------------------------------------+  |
|  | Session Store (outside React)                   |  |
|  |   Map<SessionId, SessionState>                  |  |
+---------------------------+---------------------------+
                            | @agentclientprotocol/sdk
                            | JSON-RPC (stdin/stdout)
         +------------------+------------------+
         v                                     v
+-------------------+                 +-------------------+
| agy acp (Proc 1)  |                 | agy acp (Proc 2)  |
| Session A         |                 | Session B         |
+-------------------+                 +-------------------+
```

**Process model (decide in Phase 1):** ACP is session-scoped—every call carries a `sessionId`—so one `agy acp` process could host several sessions. The default is **one process per session** for crash isolation and simple `Ctrl+X` teardown; switch to a shared process only if per-process memory or startup cost proves too high.

---

## 6. Phased Implementation Plan

### Phase 1: ACP Bridge, Spike & Session Store
* Scaffold the TypeScript + Ink app with `@agentclientprotocol/sdk`.
* Build the session store (`Map<SessionId, SessionState>`) from day one, even with a single session.
* Spawn one `agy acp` process, run `initialize` (no `fs`/`terminal` capabilities) and `session/new`, send a prompt, and render streamed `session/update` notifications.
* Log raw JSON-RPC traffic to a debug file to catch `agy`-specific behavior the spec doesn't cover.
* **Spike — answer these before Phase 2:**
  * Which `agy` slash commands work over ACP (e.g. model switching, login, `/projects`) and which exist only in `agy`'s own TUI?
  * How does `agy` expose model selection (`session/set_model`, session modes, or config options)?
  * Does `agy acp` advertise `loadSession`?
  * Memory/startup cost of one process per session.

### Phase 2: Claude Code Layout & Tool Approvals
* Implement the header, scrollable message stream (`<Static>` for finished messages), and bottom input bar.
* Wire `session/request_permission` to the arrow-key options modal, including the cancelled outcome.
* Add `Esc` → `session/cancel`.

### Phase 3: Reactive Mascot
* Build the conversion script and generate truecolor + 256-color frames from `genie_8bit.svg`.
* Build the `<Mascot state={...} />` component and hook it into ACP lifecycle events.

### Phase 4: Multi-Session Manager (`←` Switcher)
* Build the `←` session menu to create, switch, and monitor background sessions with throttled live status badges.
* Add `Ctrl+X` stop / confirm-delete.
* Add process cleanup on exit and per-session crash handling.
* Add resume via `session/load` if the Phase 1 spike confirmed support.

---

## 7. Known Risks
* **Slash-command parity:** Some `agy` commands may live only in its native TUI and be unavailable over ACP. This directly affects the "same `agy` behavior" goal; the Phase 1 spike decides how to handle gaps (hide, or document as unsupported).
* **ACP maturity in `agy`:** ACP support is new (v1.5.0, Nov 2026); expect protocol quirks and breaking changes across `agy` updates. Pin and test against specific versions.
* **Quota:** Parallel sessions draw on the same subscription quota simultaneously.
* **Terminal support:** Truecolor isn't universal; the 256-color fallback covers the rest.
