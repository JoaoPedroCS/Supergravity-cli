# Cache-Aware Hybrid Orchestrator Plan

**Source:** [ROADMAP.md](./ROADMAP.md#future-ideas) Future Ideas item #3 (`[60/100 | Very Hard] Supergravity orchestrator & model/effort balancer`)

This document specifies how to build a custom **Planner + Builder Orchestrator** inside the `agy` TUI. It lets users pick their own models and reasoning efforts for planning vs. building while preserving `agy` prompt-cache efficiency and quota.

---

## 1. Competitive Landscape & Benchmark Insights

Understanding how leading agent harnesses—and real 2025–2026 cost benchmarks—perform clarifies why a **delegated child-session architecture** is the industry standard:

| Harness / Pattern | Architecture | Cache Behavior | Key Lesson for Our TUI |
| :--- | :--- | :--- | :--- |
| **Google Antigravity Orchestrator** | Planner (Carbon/Neon) + Executor (Hydrogen) with automatic escalation after 2 failed checks. | Managed internally; saves ~24% quota and ~19% time on multi-step tasks. | Adopt the **2-failure escalation rule** and keep a wide Planner-to-Builder tier spread. |
| **Claude Code `opusplan`** | Single-session mode toggle (Opus Plan → Sonnet Execute). | **Breaks 100% of prompt cache** on every model switch (~10x uncached input spike). | **Never swap models or effort mid-thread.** Always isolate Builders in child sessions. |
| **T3 Code & Kilo Code v7** | Local MCP (`delegate_task`) spawning real child threads; Kilo v7 deprecated its dedicated Orchestrator mode in favor of on-demand sub-agents. | Parent keeps cache intact; children get clean, isolated contexts. | Use on-demand `delegate_task` sub-agents rather than rigid multi-agent pipelines. |
| **Benchmark Reality (AkitaOnRails & Artificial Analysis)** | Solo frontier model vs. Orchestrator; effort-vs-model cost curves. | Solo frontier wins on small/coupled tasks (up to 3x cheaper); `xhigh` on a cheaper model often costs *more* than `high`/`medium` on a smarter model. | **Skip orchestration** on small single-file tasks, and **cap Builder effort** at `medium`/`high`. |

---

## 2. Core Architecture: Cache-Aware Hybrid Orchestrator

The TUI uses a **Persistent Planner + Ephemeral Builders with Warm Reuse**:

```text
┌────────────────────────────────────────────────────────────────┐
│                  Persistent Planner Session                    │
│  Model & Effort: LOCKED (e.g., Gemini 4 Neon / High)           │
│  Cache Hit Rate: 90%+ | Context: High-level plan + summaries   │
│  Keepalive: Optional warm-ping while long Builders are active  │
└───────────────────────────────┬────────────────────────────────┘
                                │ delegate_task({ task, session_id? })
                                ▼
┌────────────────────────────────────────────────────────────────┐
│               TUI Session Manager & Cache Reaper               │
│  - Enforces maxParallel & permission ceiling                   │
│  - Strips MCPs from child Builders (minimizes turn-1 overhead) │
│  - Auto-reaps idle Builders after 4.5–5 min (cache TTL cliff)  │
└───────────────┬────────────────────────────────┬───────────────┘
                ▼                                ▼
   ┌─────────────────────────┐      ┌─────────────────────────┐
   │  Builder A (Warm Reuse) │      │  Builder B (Fresh Task) │
   │  e.g., Hydrogen / Med   │      │  e.g., Hydrogen / Med   │
   │  Active < 5 min ago     │      │  Isolated context       │
   └─────────────────────────┘      └─────────────────────────┘
```

### Cost-Effectiveness Rules Built Into the Runtime
1. **Locked Planner Prefix:** The Planner never switches models, effort levels, or tool schemas mid-session—keeping its implicit prompt cache warm (~90%+ reuse).
2. **Skip-Orchestration Heuristic:** Instruct the Planner to **handle single-file fixes and quick 1–2 turn edits directly** instead of delegating. Only invoke `delegate_task` for multi-file features, noisy test/build loops, or parallelizable modules.
3. **Builder Effort Ceiling:** Default Builders to `medium` (or `high`) effort and warn in `/config` if a user sets a Builder to `xhigh`—verbose reasoning tokens on a cheaper model frequently erase the tier-spread savings.
4. **2-Failure Automatic Escalation:** Instruct Builders (and track in the Session Manager) that if a build/test check fails **twice** on the same issue, the Builder must stop and return `{ status: "escalated", error_summary }` to the Planner rather than burning quota in a retry loop.
5. **Lean Builder Cold Starts:** Spawn child Builder sessions **without** our local MCP server and **without** the `--agent` flag, cutting the ~13.8K–16.8K token base overhead on turn 1.

---

## 3. Cache Keepalive & The 5-Minute Idle Reaper

Antigravity's implicit prompt cache expires after roughly **5 minutes of inactivity**. The TUI should handle **Planners** and **Builders** oppositely at this 5-minute boundary:

### A. Keeping the Planner Cache Warm (Active-Builder Keepalive)
**The Problem:** If a Builder takes 6 minutes to implement and test a feature, the Planner sits idle for 6 minutes. Its prompt cache expires *right before* the Builder finishes, forcing a full uncached re-bill of the Planner's entire context when the result comes back.

**The Math:** With up to a 95% cached-input discount, a single keepalive ping on a 100K-token Planner costs ~5K equivalent tokens—saving ~95K tokens if the cache would otherwise expire.

**Recommended TUI Feature (`cacheKeepalive`):**
* **Trigger Condition:** Only arm the keepalive timer when **all** of these are true:
  1. The session is a **Planner** (or a user-pinned main session) with context `>= 20,000` tokens.
  2. Either a **child Builder is actively running**, OR the user has opted into idle keepalive (strictly capped at **max 2 pings / 10 minutes** so an unattended laptop never burns quota).
  3. `lastActivityAt` reaches **4 minutes (`240s`)**.
* **ACP Implementation Caveat:** Standard `agy acp` does not expose a silent `cache/ping` RPC. Sending a tiny prompt (e.g., `"."` expecting `"ok"`) will refresh the cache, **but** it appends a turn to the conversation transcript.
  * *Best practice:* Make keepalive **opt-in** (`false` by default) until `agy acp` exposes a native keepalive/no-op RPC, or hide keepalive turns in the TUI renderer and limit them strictly to when a child Builder is actively running (so the Planner stays warm for the handoff).
* **Never keep idle Builders warm:** Builders are disposable—let them expire and reap them instead.

### B. The 5-Minute Idle Builder Reaper
* **Soft Cutoff (`270s` / 4.5 min):** Mark an idle Builder as `cold` and remove its `session_id` from the Planner's reusable pool so the Planner won't accidentally hit an expired cache.
* **Hard Reap (`300s` / 5 min):** Terminate the idle `agy acp` child process and archive its compact summary under the parent session.
* **Safety Exceptions:** Never reap a Builder that is currently streaming a turn, waiting on a **pending tool-approval prompt**, or actively focused by the user.

---

## 4. User Configuration (`/config`)

Users configure their Orchestrator presets once via `/config` (saved in `~/.config/agy-tui/config.json`):

```json
{
  "orchestrator": {
    "enabled": true,
    "planner": {
      "model": "gemini-4-neon",
      "effort": "high"
    },
    "builder": {
      "model": "gemini-4-hydrogen",
      "effort": "medium"
    },
    "maxParallel": 3,
    "maxConsecutiveBuilderFailures": 2,
    "builderIdleTtlSeconds": 300,
    "maxBuilderTurnsBeforeRecycle": 12,
    "plannerCacheKeepalive": {
      "enabled": false,
      "onlyWhileBuildersActive": true,
      "intervalSeconds": 240,
      "maxPings": 2,
      "minContextTokens": 20000
    }
  }
}
```

* **Runtime Visibility:** Display the active preset and cache state in the TUI status bar (e.g., `Orch: Neon(high) -> Hydrogen(med) · 1/3 builders · Planner cache: warm`).

---

## 5. Token-Efficient MCP Contract

Extend the single-tool `delegate_task` MCP schema from [SUBAGENT_ORCHESTRATION_PLAN.md](./SUBAGENT_ORCHESTRATION_PLAN.md) with an optional `session_id` parameter and the skip-orchestration / escalation rules baked directly into the short description:

```json
{
  "name": "delegate_task",
  "description": "Delegate multi-file coding or test loops to a Builder (default: {{builderModel}}/{{builderEffort}}). ALWAYS prefer this over the built-in sub-agent. Handle tiny 1-file edits yourself. Max parallel: {{maxParallel}}. Pass session_id only for immediate follow-ups on the same files; omit for new tasks.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "task": {
        "type": "string",
        "description": "Self-contained goal, target file paths, and verification command."
      },
      "session_id": {
        "type": "string",
        "description": "Optional warm Builder ID from a recent result for quick follow-up fixes."
      },
      "model": {
        "type": "string",
        "enum": ["{{available_models}}"],
        "description": "Optional override; defaults to configured Builder model."
      },
      "effort": {
        "type": "string",
        "enum": ["low", "medium", "high"]
      }
    },
    "required": ["task"],
    "additionalProperties": false
  }
}
```

*(Note: `xhigh` is intentionally omitted from the Builder `effort` enum by default to prevent reasoning-token blowups on cheaper models.)*

### Compact Return Payload
Return only what the Planner needs—keep raw diffs and tool logs inside the Builder's TUI pane:
```json
{
  "status": "completed",
  "session_id": "bld_8f2a",
  "reusable_for_seconds": 270,
  "summary": "Implemented JWT middleware and added 4 unit tests (all passing).",
  "files_changed": ["src/auth/jwt.ts", "tests/auth.test.ts"]
}
```
* **Transparent Recycle:** If the Planner passes an expired/reaped `session_id`, do **not** error out—transparently spawn a fresh Builder with the same task and note `recycled: true` in the response.
* **Escalation Payload:** If the Builder hits `maxConsecutiveBuilderFailures` (2), return `{ "status": "escalated", "summary": "...", "last_error": "..." }` so the Planner can revise the plan.

---

## 6. Hygiene, Safety & Phased Implementation

### Guardrails
* **Depth Cap = 1:** Never attach the local MCP server to Builder sessions.
* **Permission Ceiling & Cascading Stop:** Builders inherit a permission ceiling from the Planner and are immediately canceled (`session/cancel`) if the Planner is stopped or `/clear`ed.
* **`/resume` Hygiene:** Tag all Builders as `role: "builder"` with `parentSessionId` and exclude them from `/resume` and the remote web UI's top-level session list.

### Implementation Phases
| Phase | Deliverable |
| :--- | :--- |
| **Phase 1: Presets & Config** | Add `orchestrator.planner`, `orchestrator.builder`, `maxConsecutiveBuilderFailures`, `builderIdleTtlSeconds`, and `plannerCacheKeepalive` to `/config`. |
| **Phase 2: Warm-Reuse MCP** | Add optional `session_id`, skip-orchestration directive, Builder effort cap, 2-failure escalation, and transparent fallback to a fresh Builder if the ID was reaped. |
| **Phase 3: Reaper & Keepalive** | Implement `lastActivityAt` tracking, busy/approval guards, 4.5-min soft cutoff / 5-min hard teardown for Builders, and opt-in 4-min Planner keepalive while Builders are active. |
| **Phase 4: TUI & Remote UI** | Render Planner as the primary pane with cache-status indicator and active Builders as labeled child tabs (`Builder · Hydrogen (med) · 3m left`) synced over the remote WebSocket bus. |
