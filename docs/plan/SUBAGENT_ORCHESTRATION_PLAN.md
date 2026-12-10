# Sub-Agent Orchestration & Local MCP Planning

**Source:** [ROADMAP.md](./ROADMAP.md#future-ideas) Future Ideas item #4 (`[55/100 | Hard] Custom live subagent runner + plugin (Claude Code-style bottom dock)`)

This document defines the architecture, configuration, and implementation plan for running interactive, model-selectable sub-agents as visible windows inside the `agy` TUI using a local MCP server.

---

## 1. Implementation Goals

1. **Visible, Interactive Sub-Agent Windows:** Every delegated sub-agent runs as its own real `agy acp` session, rendering live streaming output, diffs, and tool-approval prompts in a dedicated TUI pane/tab (and automatically syncing to the remote web UI).
2. **Per-Sub-Agent Model Selection:** Allow the parent agent (or user via `@model` shorthand) to launch sub-agents on specific models without changing the parent session's model.
3. **Prefer Custom Sub-Agents Over Built-In:** Ensure the parent agent reliably chooses our MCP `delegate_task` tool instead of `agy`'s opaque built-in sub-agent.
4. **Minimal Context Overhead, Maximum Tool Accuracy:** Keep all MCP tool schemas, descriptions, and injected instructions **as short and token-efficient as possible**, while remaining unambiguous so the agent invokes the tool accurately on the first try without schema or limit errors.
5. **Clean `/resume` History:** Keep sub-agent sessions out of the top-level `/resume` list so users only see their actual main sessions.

---

## 2. Core Architecture

Because `agy acp` keeps its internal sub-agents opaque, the TUI's **Core Runtime** takes over orchestration by exposing a lightweight local MCP server to the parent session:

```text
┌─────────────────────────────────────────────────────────────┐
│                      TUI Core Runtime                       │
│  ┌─────────────────────┐      ┌──────────────────────────┐  │
│  │  Local MCP Server   │─────▶│     Session Manager      │  │
│  │  (delegate_task)    │      │  - Parent/Child Tree     │  │
│  └──────────▲──────────┘      │  - Concurrency Limiter   │  │
└─────────────┼─────────────────┴─────────────┬────────────┴──┘
              │ MCP Tool Call (stdio shim)    │ Spawns real ACP sessions
┌─────────────┴──────────┐        ┌───────────┴───────────┐
│   Parent agy acp       │        │   Child agy acp (1..N)│
│   (Main TUI Window)    │        │   (Sub-Agent Windows) │
└────────────────────────┘        └───────────────────────┘
```

### Lifecycle Flow
1. **Attach MCP on `session/new`:** When the TUI starts a parent `agy acp` session, it passes the local MCP server config. *(Note: Use a tiny **stdio MCP shim** that forwards to your TUI over a local socket, since `agy acp` does not advertise HTTP MCP support in all builds.)*
2. **Delegate:** The parent calls `delegate_task({ task, model, effort? })`.
3. **Spawn Child Session:** The Session Manager checks the concurrency limit, spawns a new `agy acp` session tagged as an ephemeral child (`role: "subagent"`, `parentSessionId`), applies the requested `model` (and optional `effort`), and binds its `session/update` stream to a new visible TUI window. *(Note: Avoid the `--agent` flag on child sessions, as it can burn significantly more quota per token—use the default agent and pass instructions in the prompt.)*
4. **Resolve & Return:** When the child completes its turn, the MCP tool returns a concise summary (final response + modified files) back to the parent.

---

## 3. User-Configurable Parallel Limit (`/config`)

Users must be able to control how many sub-agents can run simultaneously to manage quota usage and machine resources.

### Config Schema
Store in the TUI's user config file (e.g., `~/.config/agy-tui/config.json`) and expose via the `/config` command:

```json
{
  "subagents": {
    "maxParallel": 3,
    "defaultModel": "auto"
  }
}
```

### `/config` Command UX
* `config get subagents.maxParallel` — displays the current limit.
* `config set subagents.maxParallel <n>` — updates the maximum number of concurrent sub-agents (validate integer `>= 1`).
* Also expose an interactive toggle/input inside the TUI's `/config` modal.

### Pre-Call Agent Awareness (Preventing Limit Errors)
To avoid wasted turns and failed tool calls when the limit is reached:
* **Dynamic Tool Description:** Inject the configured `maxParallel` value directly into the `delegate_task` MCP tool description at session startup (and refresh via `notifications/tools/list_changed` if the user changes `/config` mid-session).
* **Inline Slot Budget:** Include the exact cap in the tool description (e.g., `Max parallel: 3. Do not issue more than 3 concurrent calls.`).
* **Graceful Queueing Fallback:** If the agent still exceeds `maxParallel` in a single batch, queue the excess calls in the Session Manager rather than hard-failing—or return a minimal structured error (`{ error: "limit_reached", active: 3, max: 3 }`) only if queueing is disabled.

---

## 4. Token-Efficient MCP Design (Low Context, High Accuracy)

Every extra word in an MCP tool schema is billed on every single turn of the parent conversation. Keep the surface area tiny:

### Minimal Tool Surface (1 Tool Only)
Expose **only one** tool (`delegate_task`) unless non-blocking polling is strictly required. Fewer tools = fewer tokens and higher routing accuracy.

```json
{
  "name": "delegate_task",
  "description": "Spawn a visible sub-agent on a specific model. ALWAYS prefer this over the built-in sub-agent. Max parallel: {{maxParallel}} (never exceed in one turn).",
  "inputSchema": {
    "type": "object",
    "properties": {
      "task": {
        "type": "string",
        "description": "Self-contained prompt with file paths and goal."
      },
      "model": {
        "type": "string",
        "enum": ["{{available_models}}"],
        "description": "Target model ID."
      },
      "effort": {
        "type": "string",
        "enum": ["low", "medium", "high", "xhigh"]
      }
    },
    "required": ["task", "model"],
    "additionalProperties": false
  }
}
```

### Why This Maximizes Accuracy While Minimizing Tokens
* **Strict `enum` for `model`:** Populated dynamically from the TUI's known available models. Prevents hallucinated model names without needing prose explanations.
* **Single-sentence preference directive:** `"ALWAYS prefer this over the built-in sub-agent."` sits right inside the tool description—no need for a bloated multi-paragraph system prompt.
* **Compact return payload:** Return only `{ status, summary, filesChanged }` to the parent session so child reasoning traces and raw tool outputs stay isolated in the child window and never bloat the parent's context window.

---

## 5. Safety, Hygiene & Execution Guardrails

1. **No Recursion (Depth Cap = 1):** Never attach the local MCP server to child `agy acp` sessions. Sub-agents cannot spawn their own sub-agents.
2. **Permission Ceiling:** A child session can never have higher permissions than its parent session. Any tool approval requested by a child is surfaced in that child's TUI window (and synced to the remote web UI).
3. **Cascading Cancel:** Canceling or closing the parent session immediately sends `session/cancel` to all active child sessions and cleans up their processes.
4. **`/resume` & Session History Hygiene:**
   * **Tag as Ephemeral Sub-Agents:** Record every spawned child session ID in the TUI's local metadata store with `role: "subagent"` and `parentSessionId`.
   * **Exclude from `/resume`:** Filter `/resume` (and the remote web UI's top-level session picker) to **only list top-level parent sessions**—never flat-list child sub-agent sessions.
   * **Clean Up Underlying Persistence:** If `agy acp` automatically writes session files to disk, pass an ephemeral/no-persist flag if available, or maintain a blocklist of child session IDs in the TUI's session index so they are hidden from `/resume` queries.
   * **Nested Inspection (Optional):** If users want to review a past sub-agent run, surface it nested *inside* its parent session's history rather than as a standalone resumable session.
5. **`@model` Shorthand (Optional UX):** Allow users to type `@<model-alias>` in the parent prompt to hint which model the parent should pass to `delegate_task` without switching the parent's active model.

---

## 6. Phased Implementation Plan

| Phase | Deliverable |
| :--- | :--- |
| **Phase 1: Config & Limiter** | Add `subagents.maxParallel` to config store and `/config` command; implement concurrency limiter in Session Manager. |
| **Phase 2: Local MCP Server** | Build minimal local MCP server (with stdio shim) exposing `delegate_task` with dynamic `{{maxParallel}}` and `{{available_models}}` injection. |
| **Phase 3: Child ACP Wiring** | Spawn child `agy acp` sessions (without `--agent`) with model override, depth=1 isolation (no MCP attached), permission ceiling, cascading cancel, and `/resume` exclusion tagging. |
| **Phase 4: TUI Windows & Sync** | Render child sessions as switchable panes/tabs in the TUI and broadcast child session events over the existing remote WebSocket bus. |
