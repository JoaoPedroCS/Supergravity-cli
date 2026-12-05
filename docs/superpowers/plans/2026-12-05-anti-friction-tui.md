# Anti-Friction TUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Anti-Friction, a lightweight Claude Code-style React/Ink TUI wrapping unmodified `agy acp` over stdio with arrow-key navigation, dynamic tool approvals, `ask_question` pickers, reactive genie mascot, and parallel multi-session background multitasking.

**Architecture:** A single `@agentclientprotocol/sdk` `ClientSideConnection` communicates over stdio with one shared `agy acp` process (or `agy acp --process-per-session` under `--isolated`), multiplexing concurrent sessions by `sessionId`. An external `SessionStore` holds `Map<SessionId, SessionState>` outside React so background sessions emit throttled badge updates without re-rendering the active `<Static>` chat stream, while shared-process crashes trigger auto-restart and `session/load` recovery.

**Tech Stack:** Node.js v24+, TypeScript 7 (`esm`), React 19.3+, Ink 8.0+, `@agentclientprotocol/sdk` 2.12+, `pngjs` 7.0+ (build-time mascot sprite generator), `vitest` + `ink-testing-library`.

**Spec:** [`docs/superpowers/specs/2026-12-04-anti-friction-tui-design.md`](../specs/2026-12-04-anti-friction-tui-design.md)

## Global Constraints

- **Minimum CLI Version:** Require `agy acp` v1.5.0+ (verified on v1.5.20); check `agy acp --help` on startup and exit with code `1` if missing or unsupported.
- **Unauthenticated Startup:** Rely on existing `agy` authentication (`agy acp --login` or `agy`); fail fast with instructions to run `agy acp --login` rather than implementing an in-TUI login screen.
- **Zero Client Capabilities:** Advertise `clientCapabilities: {}` (no `fs`, no `terminal`) during `initialize`.
- **Zero Prompt Overhead:** Forward user prompts, slash commands, and `ask_question` answers verbatim with no wrapper text; model, mode, and thought-level pickers strictly use `session/set_model` and `session/set_config_option`.
- **Debug Log Privacy:** JSON-RPC traffic log is **off by default**; enabled only via `--debug` or `ANTI_FRICTION_DEBUG=1`, and created with `0o600` (`0600`) file permissions.
- **v1 Input & Workspace Scope:** Text + `/` slash commands only in v1 (`@` mentions and image attachments deferred); New Session and `session/list` Resume scoped to `git rev-parse --show-toplevel` (or `process.cwd()` outside a git repo).
- **Mascot Base Art:** Generate truecolor + 256-color half-block (`▀`, `▄`, `█`) sprite frames from `Mascot-look/base.png`.
- **Git Rules:** Never create branches or worktrees; never add `Co-Authored-By:` or AI attribution trailers to commits.

## Review Focus

1. **Missing `agy acp` or unauthenticated startup:** Launch fails fast (exit code `1`) with actionable `agy` v1.5.0+ or `agy acp --login` instructions — pinned in **Task 4** and **Task 10**.
2. **Shared-process crash during active turn + pending permission:** Clears pending permission modals, marks in-flight turns `interrupted`, respawns `agy acp`, re-`session/load`s every open session, and marks any individual `session/load` failure as `error` — pinned in **Task 4**.
3. **`Esc` cancellation in both modals:** `Esc` during `session/request_permission` responds `{ outcome: { outcome: "cancelled" } }` and calls `session/cancel`; `Esc` during `ask_question` picker dismisses the picker, re-shows hidden plain-text numbered choices, and returns to `idle` — pinned in **Task 8**.
4. **Path prefix collision in `session/list` filtering:** Sibling paths sharing a string prefix (e.g., `/proj/Anti-friction-other` vs `/proj/Anti-friction`) are excluded via `path.relative` segment-boundary checks — pinned in **Task 2**.
5. **Debug log off by default and `0o600` when enabled:** No log file is created unless `--debug` or `ANTI_FRICTION_DEBUG=1` is set, and created log files have mode `0o600` — pinned in **Task 1**.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `package.json`, `tsconfig.json`, `vitest.config.ts` | ESM TypeScript package config, scripts (`build`, `test`, `generate:mascot`, `start`), Ink/ACP/React dependencies |
| `src/types/acp.ts` | Shared domain types (`SessionState`, `SessionStatus`, `MascotState`, `AskQuestionItem`, `TurnUsage`, `PendingPermission`, `BadgeSummary`) |
| `src/acp/debug-log.ts` | Opt-in (`--debug` / `ANTI_FRICTION_DEBUG=1`) JSON-RPC logger writing `0o600` files |
| `src/acp/workspace.ts` | `resolveWorkspaceRoot()` (`git rev-parse --show-toplevel` fallback `process.cwd()`) and `isUnderRoot()` |
| `src/store/session-store.ts` | External `Map<SessionId, SessionState>` store, active-session subscriptions, and throttled badge notifications |
| `src/acp/client.ts` | `AcpClient` wrapping `agy acp` (`--isolated` support), `ClientSideConnection`, parallel turns, pickers, `Ctrl+X`, and crash recovery |
| `scripts/generate-mascot.ts` | Converts `Mascot-look/base.png` to 24-bit truecolor + 256-color half-block (`▀`, `▄`, `█`) sprite frames |
| `src/mascot/sprites.generated.ts` | Generated sprite frame constants for all `MascotState` variants |
| `src/mascot/Mascot.tsx` | `<Mascot state={...} />` component selecting truecolor vs 256-color via `COLORTERM` |
| `src/ui/Header.tsx` | Compact top header with `<Mascot />`, model, mode, thinking level, `cwd`, and status |
| `src/ui/ChatStream.tsx` | `<Static>` finished turns + active streaming turn; suppresses/restores `ask_question` numbered choices |
| `src/ui/StatusLine.tsx` | Compact per-turn usage (`Turn: ...`) and context window (`Ctx: ...`) footer |
| `src/ui/PromptInput.tsx` | Text input + `/` slash-command autocomplete (`available_commands_update`), `Esc` cancel, `←` empty trigger |
| `src/ui/ConfigPicker.tsx` | Keyboard picker for `/model`, `/mode`, `/thought` via ACP RPC |
| `src/ui/PermissionModal.tsx` | Dynamic arrow-key modal for `session/request_permission` options + `cancelled` on `Esc` |
| `src/ui/AskQuestionPicker.tsx` | Single/multi-select + free-text picker for `ask_question`, plain-text submission, `Esc` restore |
| `src/ui/SessionSwitcher.tsx` | `←` overlay with throttled badges (*Working*, *Needs Approval*, *Needs Input*, *Idle*, *Interrupted*, *Error*), New/Resume, `Ctrl+X` 2s confirm |
| `src/ui/App.tsx` | Root Ink component wiring `SessionStore` + `AcpClient` + overlays |
| `src/cli.ts` | CLI flags (`--isolated`, `--debug`), `agy acp --help` gate, signal handlers (`SIGINT`/`SIGTERM`/`exit`), Ink render |

---

### Task 1: Project Scaffold, Core Types & `0600` Debug Logger

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`
- Create: `src/types/acp.ts`
- Create: `src/acp/debug-log.ts`
- Test: `tests/acp/debug-log.test.ts`

**Interfaces:**
- Produces (`src/types/acp.ts`): `SessionStatus`, `MascotState`, `TurnUsage`, `ContextUsage`, `AskQuestionItem`, `ToolCallRecord`, `PendingPermission`, `TranscriptEntry`, `SessionState`, `BadgeSummary`
- Produces (`src/acp/debug-log.ts`): `isDebugEnabled(argv: string[], env: NodeJS.ProcessEnv): boolean`, `createDebugLogger(options: { enabled: boolean; filePath?: string }): DebugLogger` (`log(direction: "in" | "out", payload: unknown): void`, `close(): void`, `filePath: string | null`)

- [x] **Step 1: Initialize `package.json`, `tsconfig.json`, `vitest.config.ts`, and install dependencies**
  - Create `package.json` (`"type": "module"`, `"bin": { "anti-friction": "dist/cli.js" }`, scripts `build`, `test`, `generate:mascot`, `start`).
  - Install runtime deps: `npm install @agentclientprotocol/sdk@^2.12.1 ink@^8.0.0 react@^19.3.1`
  - Install dev deps: `npm install -D typescript@^7.0.2 tsx@^4.23.15 vitest@^5.1.2 ink-testing-library@^4.0.0 @types/react@^19.3.0 @types/node pngjs@^7.0.0 @types/pngjs`
  - Configure `tsconfig.json` (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"jsx": "react-jsx"`, `"strict": true`, `"outDir": "dist"`).

- [x] **Step 2: Write `src/types/acp.ts` with all shared protocol and store types**
  - `SessionStatus`: `"idle" | "thinking" | "working" | "waiting_approval" | "waiting_input" | "done" | "interrupted" | "error"`
  - `MascotState`: `"idle" | "thinking" | "working" | "waiting_approval" | "waiting_input" | "done" | "error"`
  - `ToolCallRecord`: includes `toolCallId`, `name`, `title`, `status: "in_progress" | "pending" | "completed" | "failed" | "answered"`, `rawInput?`, `rawOutput?`, `questions?: AskQuestionItem[]`
  - `TranscriptEntry`: `{ id: string; role: "user" | "assistant" | "system"; text: string; toolCalls: ToolCallRecord[]; hideNumberedChoices?: boolean }`
  - `SessionState`: `sessionId`, `cwd`, `title?`, `status: SessionStatus`, `modelId`, `availableModels`, `modeId`, `availableModes`, `thoughtLevel`, `availableThoughtLevels`, `availableCommands`, `entries: TranscriptEntry[]`, `activeTurn: TranscriptEntry | null`, `pendingPermission: PendingPermission | null`, `turnUsage: TurnUsage | null`, `contextUsage: ContextUsage | null`, `errorMessage?: string`

- [x] **Step 3: Write the failing test in `tests/acp/debug-log.test.ts`**

```ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDebugLogger, isDebugEnabled } from "../../src/acp/debug-log.js";

describe("debug-log", () => {
  it("is disabled by default and writes nothing", () => {
    expect(isDebugEnabled([], {})).toBe(false);
    const target = path.join(os.tmpdir(), `af-noop-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: false, filePath: target });
    logger.log("out", { method: "initialize" });
    logger.close();
    expect(fs.existsSync(target)).toBe(false);
    expect(logger.filePath).toBeNull();
  });

  it("enables via --debug or ANTI_FRICTION_DEBUG=1 and creates file with 0600 permissions", () => {
    expect(isDebugEnabled(["--debug"], {})).toBe(true);
    expect(isDebugEnabled([], { ANTI_FRICTION_DEBUG: "1" })).toBe(true);
    const target = path.join(os.tmpdir(), `af-debug-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    logger.log("in", { jsonrpc: "2.0", id: 1 });
    logger.close();
    const stat = fs.statSync(target);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(target, "utf8")).toContain('"direction":"in"');
    fs.unlinkSync(target);
  });
});
```

- [x] **Step 4: Run test to verify it fails**
  - Run: `npx vitest run tests/acp/debug-log.test.ts`
  - Expected: FAIL with module not found (`../../src/acp/debug-log.js`).

- [x] **Step 5: Implement `src/acp/debug-log.ts`**
  - Open file descriptor lazily or on creation with `fs.openSync(filePath, "a", 0o600)` and `fs.chmodSync(filePath, 0o600)` so permissions are strictly `0600` regardless of `umask`.
  - Write newline-delimited JSON `{ ts, direction, payload }`.

- [x] **Step 6: Run test to verify it passes**
  - Run: `npx vitest run tests/acp/debug-log.test.ts`
  - Expected: PASS (2 tests).

- [x] **Step 7: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts src/types/acp.ts src/acp/debug-log.ts tests/acp/debug-log.test.ts
git commit -m "chore: scaffold project, core ACP types, and 0600 debug logger"
```

---

### Task 2: Workspace Root Resolution & Session Filtering

**Files:**
- Create: `src/acp/workspace.ts`
- Test: `tests/acp/workspace.test.ts`

**Interfaces:**
- Produces (`src/acp/workspace.ts`):
  - `resolveWorkspaceRoot(cwd?: string): Promise<string>`
  - `isUnderRoot(candidateCwd: string, root: string): boolean`
  - `filterSessionsByRoot<T extends { cwd: string }>(sessions: T[], root: string): T[]`

- [x] **Step 1: Write the failing test in `tests/acp/workspace.test.ts`**

```ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { filterSessionsByRoot, isUnderRoot, resolveWorkspaceRoot } from "../../src/acp/workspace.js";

describe("workspace root & filtering", () => {
  it("resolves git toplevel inside repo and falls back to cwd outside git", async () => {
    const repoRoot = await resolveWorkspaceRoot("/home/joao/Projects/Anti-friction/docs");
    expect(repoRoot).toBe("/home/joao/Projects/Anti-friction");
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "af-nongit-"));
    expect(await resolveWorkspaceRoot(nonGit)).toBe(fs.realpathSync(nonGit));
    fs.rmSync(nonGit, { recursive: true, force: true });
  });

  it("matches exact root and nested paths while rejecting prefix collisions", () => {
    const root = "/proj/Anti-friction";
    expect(isUnderRoot("/proj/Anti-friction", root)).toBe(true);
    expect(isUnderRoot("/proj/Anti-friction/src", root)).toBe(true);
    expect(isUnderRoot("/proj/Anti-friction-other", root)).toBe(false);
    expect(isUnderRoot("/proj", root)).toBe(false);
    const filtered = filterSessionsByRoot(
      [{ cwd: "/proj/Anti-friction" }, { cwd: "/proj/Anti-friction-other" }, { cwd: "/proj/Anti-friction/sub" }],
      root
    );
    expect(filtered).toHaveLength(2);
  });
});
```

- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/acp/workspace.test.ts`
  - Expected: FAIL with module not found.

- [x] **Step 3: Implement `src/acp/workspace.ts`**
  - Run `git rev-parse --show-toplevel` with `execFile` in `cwd`; on non-zero exit fall back to `fs.realpathSync(cwd)`.
  - Implement `isUnderRoot` using `path.relative(path.resolve(root), path.resolve(candidateCwd))` — return `rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))`.

- [x] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/acp/workspace.test.ts`
  - Expected: PASS (2 tests).

- [x] **Step 5: Commit**

```bash
git add src/acp/workspace.ts tests/acp/workspace.test.ts
git commit -m "feat: add workspace root resolution and session cwd filtering"
```

---

### Task 3: External Session Store & Throttled Background Badges

**Files:**
- Create: `src/store/session-store.ts`
- Test: `tests/store/session-store.test.ts`

**Interfaces:**
- Consumes: `src/types/acp.ts`
- Produces (`src/store/session-store.ts`):
  - `class SessionStore`
  - `getActiveSession(): SessionState | null`, `getSession(id: string): SessionState | undefined`, `listSessions(): SessionState[]`, `getBadgeSummaries(): BadgeSummary[]`
  - `upsertSession(session: SessionState): void`, `setActiveSession(id: string): void`, `removeSession(id: string): void`
  - `beginTurn(sessionId: string, userText: string): void`, `applySessionUpdate(sessionId: string, update: unknown): void`, `completeTurn(sessionId: string, stopReason: string, usage?: TurnUsage | null): void`
  - `setPendingPermission(sessionId: string, req: PendingPermission | null): void`, `markAskQuestionAnswered(sessionId: string): void`, `restoreAskQuestionChoices(sessionId: string): void`
  - `markAllInFlightInterrupted(reason: string): string[]`, `setSessionError(sessionId: string, message: string): void`
  - `subscribeActive(listener: () => void): () => void`, `subscribeBadges(listener: () => void): () => void`
  - `mapStatusToBadge(status: SessionStatus): BadgeSummary["badge"]`, `mapStatusToMascot(status: SessionStatus): MascotState`

- [x] **Step 1: Write the failing test in `tests/store/session-store.test.ts`**
  - Test that background session chunk updates do **not** fire `subscribeActive` listeners, and badge updates are throttled (e.g., 150ms) on `subscribeBadges`.
  - Test `ask_question` lifecycle: `tool_call` (`ask_question`, `args.questions`) + `tool_call_update` (`status: "pending"`) + `completeTurn("end_turn")` sets status `"waiting_input"` and sets `hideNumberedChoices = true` on the entry; `restoreAskQuestionChoices()` sets `hideNumberedChoices = false` and status `"idle"`; `markAskQuestionAnswered()` marks the tool call `"answered"` and clears `waiting_input`.
  - Test `markAllInFlightInterrupted()` transitions `"thinking"`, `"working"`, and `"waiting_approval"` sessions to `"interrupted"`, clears `pendingPermission`, and leaves `"idle"` sessions untouched.
  - Test `mapStatusToBadge("waiting_input")` returns `"Needs Input"` and `mapStatusToMascot("waiting_input")` returns `"waiting_input"`.

- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/store/session-store.test.ts`
  - Expected: FAIL with module not found.

- [x] **Step 3: Implement `src/store/session-store.ts`**
  - Store `Map<string, SessionState>` outside React.
  - Emit active listeners synchronously on active session changes; coalesce badge listener notifications with a 150ms trailing timer.

- [x] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/store/session-store.test.ts`
  - Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/store/session-store.ts tests/store/session-store.test.ts
git commit -m "feat: add external SessionStore with throttled background badges"
```

---

### Task 4: ACP Client Wrapper, Parallel Multiplexing & Crash Recovery

**Files:**
- Create: `src/acp/client.ts`
- Test: `tests/acp/client.test.ts`

**Interfaces:**
- Consumes: `src/store/session-store.ts`, `src/acp/debug-log.ts`, `src/types/acp.ts`
- Produces (`src/acp/client.ts`):
  - `checkAgyAvailability(spawnFn?): Promise<{ ok: true; version?: string } | { ok: false; error: string }>`
  - `class AcpClient` (`constructor(options: { store: SessionStore; debugLogger: DebugLogger; isolated?: boolean; spawnFn?: typeof spawn })`)
  - `start(): Promise<void>`, `stop(): Promise<void>`
  - `createSession(cwd: string): Promise<string>`, `listSessions(): Promise<Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>>`, `loadSession(sessionId: string, cwd: string): Promise<void>`
  - `sendPrompt(sessionId: string, text: string): Promise<void>`, `cancelTurn(sessionId: string): Promise<void>`, `closeSession(sessionId: string): Promise<void>`
  - `setModel(sessionId: string, modelId: string): Promise<void>`, `setConfigOption(sessionId: string, configId: string, value: string): Promise<void>`
  - `resolvePermission(sessionId: string, outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" }): void`

- [x] **Step 1: Write the failing test in `tests/acp/client.test.ts`**
  - Use a fake in-memory stdio `PassThrough` transport simulating `agy acp` JSON-RPC:
    - Assert `initialize` sends `clientCapabilities: {}` (no `fs`, no `terminal`).
    - Assert `--isolated` passes `["acp", "--process-per-session"]`, while default passes `["acp"]`.
    - Assert two concurrent `sendPrompt(s1, ...)` and `sendPrompt(s2, ...)` calls run in parallel without blocking each other.
    - Assert `closeSession(id)` sends `session/cancel` (if active) then `session/close`.
    - Assert `checkAgyAvailability()` returns `{ ok: false, error: ... }` with v1.5.0+ guidance when `agy acp --help` fails, and `start()` maps unauthenticated `initialize`/auth errors to an actionable `agy acp --login` message.
    - Assert **crash recovery**: when the child emits `exit` unexpectedly while `s1` is `"thinking"` with a pending permission and `s2` is `"idle"`, `AcpClient` marks `s1` as `"interrupted"`, clears its pending permission, respawns `agy acp`, runs `initialize`, calls `session/load` for both `s1` and `s2`, and if `session/load` fails for `s2`, marks only `s2` as `"error"`.

- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/acp/client.test.ts`
  - Expected: FAIL with module not found.

- [x] **Step 3: Implement `src/acp/client.ts`**
  - Wire `@agentclientprotocol/sdk` (`@agentclientprotocol/sdk/unstable` `client()` `ClientConnection` in v2.12.1) over `ndJsonStream` wrapping child `stdin`/`stdout`, piping raw frames through `DebugLogger` and rewriting incoming `session/update` notifications to an internal method to bypass strict SDK `SessionUpdateRouter` Zod drops.
  - Implement `requestPermission` handler on the client side to store a deferred resolver in `SessionStore` via `setPendingPermission`, resolving `{ outcome: { outcome: "cancelled" } }` automatically on `cancelTurn`, `closeSession`, or crash.

- [x] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/acp/client.test.ts`
  - Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/acp/client.ts tests/acp/client.test.ts
git commit -m "feat: add AcpClient with parallel multiplexing and crash recovery"
```

---

### Task 5: Mascot Asset Converter & `<Mascot />` Component

**Files:**
- Create: `scripts/generate-mascot.ts`
- Create: `src/mascot/sprites.generated.ts` (generated by script)
- Create: `src/mascot/Mascot.tsx`
- Test: `tests/mascot/mascot.test.ts`

**Interfaces:**
- Consumes: `Mascot-look/base.png`, `src/types/acp.ts` (`MascotState`)
- Produces (`src/mascot/sprites.generated.ts`): `MASCOT_FRAMES: Record<MascotState, { truecolor: string[]; ansi256: string[] }>`
- Produces (`src/mascot/Mascot.tsx`): `supportsTruecolor(env?: NodeJS.ProcessEnv): boolean`, `Mascot({ state }: { state: MascotState })`

- [x] **Step 1: Write the failing test in `tests/mascot/mascot.test.ts`**
  - Test `supportsTruecolor({ COLORTERM: "truecolor" }) === true`, `supportsTruecolor({ COLORTERM: "24bit" }) === true`, `supportsTruecolor({}) === false`.
  - Test `MASCOT_FRAMES` contains all 7 `MascotState` keys (`idle`, `thinking`, `working`, `waiting_approval`, `waiting_input`, `done`, `error`), each with non-empty `truecolor` (`\x1b[38;2;` / `\x1b[48;2;`) and `ansi256` (`\x1b[38;5;` / `\x1b[48;5;`) half-block (`▀`, `▄`, `█`) strings.
  - Render `<Mascot state="waiting_input" />` with `ink-testing-library` and assert non-empty frame output.

- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/mascot/mascot.test.ts`
  - Expected: FAIL with module not found.

- [x] **Step 3: Implement `scripts/generate-mascot.ts`, run it to generate `src/mascot/sprites.generated.ts`, and implement `src/mascot/Mascot.tsx`**
  - Downsample `Mascot-look/base.png` using `pngjs` (nearest-neighbor pixel grid, e.g., 16x16 → 8 terminal rows via upper/lower half-block pairs), generate subtle state-specific color/badge accents for all 7 `MascotState`s, and emit both 24-bit truecolor and 256-color ANSI variants.
  - Run: `npm run generate:mascot`

- [x] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/mascot/mascot.test.ts`
  - Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add scripts/generate-mascot.ts src/mascot/sprites.generated.ts src/mascot/Mascot.tsx tests/mascot/mascot.test.ts
git commit -m "feat: add genie mascot sprite generator and Mascot component"
```

---

### Task 6: Header, `<Static>` Chat Stream & Usage Status Line

**Files:**
- Create: `src/ui/Header.tsx`
- Create: `src/ui/ChatStream.tsx`
- Create: `src/ui/StatusLine.tsx`
- Test: `tests/ui/chat-stream.test.tsx`

**Interfaces:**
- Consumes: `src/types/acp.ts`, `src/mascot/Mascot.tsx`
- Produces:
  - `Header({ session }: { session: SessionState })`
  - `ChatStream({ entries, activeTurn, hideTrailingChoices }: { entries: TranscriptEntry[]; activeTurn: TranscriptEntry | null; hideTrailingChoices: boolean })`
  - `stripTrailingNumberedChoices(text: string): string`
  - `StatusLine({ turnUsage, contextUsage }: { turnUsage: TurnUsage | null; contextUsage: ContextUsage | null })`

- [x] **Step 1: Write the failing test in `tests/ui/chat-stream.test.tsx`**
  - Test `<Header />` displays model name, mode, thinking level, `cwd`, and mascot.
  - Test `<ChatStream />` renders finished `entries` in `<Static>` and active `activeTurn` below it.
  - Test `stripTrailingNumberedChoices` / `<ChatStream hideTrailingChoices={true} />` hides `agy`'s plain-text numbered choices (`- [1] Red\n- [2] Blue`) while keeping the question/preamble, and `hideTrailingChoices={false}` renders them again.
  - Test `<StatusLine />` formats per-turn usage (`Turn: 1.2k in / 340 out`) and context window (`Ctx: 14.2k / 1048k (1%)`).

- [x] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ui/chat-stream.test.tsx`
  - Expected: FAIL with module not found.

- [x] **Step 3: Implement `src/ui/Header.tsx`, `src/ui/ChatStream.tsx`, and `src/ui/StatusLine.tsx`**
  - Use Ink `<Static items={entries}>` for completed turns and a live `<Box>` for `activeTurn` + tool-call status pills (`in_progress`, `completed`, `answered`).

- [x] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/ui/chat-stream.test.tsx`
  - Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/ui/Header.tsx src/ui/ChatStream.tsx src/ui/StatusLine.tsx tests/ui/chat-stream.test.tsx
git commit -m "feat: add Header, Static ChatStream, and usage StatusLine"
```

---

### Task 7: Prompt Input Bar & Model/Mode/Thinking Pickers

**Files:**
- Create: `src/ui/PromptInput.tsx`
- Create: `src/ui/ConfigPicker.tsx`
- Test: `tests/ui/config-picker.test.tsx`

**Interfaces:**
- Consumes: `src/types/acp.ts`
- Produces:
  - `PromptInput({ disabled, isTurnRunning, availableCommands, onSubmit, onCancel, onOpenSwitcher, onOpenPicker }: ...)`
  - `ConfigPicker({ kind, session, onSelectModel, onSelectConfig, onClose }: { kind: "model" | "mode" | "thought_level"; session: SessionState; onSelectModel: (modelId: string) => void; onSelectConfig: (configId: string, value: string) => void; onClose: () => void })`

- [ ] **Step 1: Write the failing test in `tests/ui/config-picker.test.tsx`**
  - Test typing `/model`, `/mode`, or `/thought` in `PromptInput` invokes `onOpenPicker(...)` locally and **never** calls `onSubmit`.
  - Test typing `/goal fix bug` invokes `onSubmit("/goal fix bug")` verbatim.
  - Test pressing `←` when input is empty invokes `onOpenSwitcher()`, while pressing `←` when input has text moves the cursor without opening the switcher.
  - Test pressing `Esc` when `isTurnRunning` is true invokes `onCancel()`.
  - Test `<ConfigPicker />` navigates with `↓` + `Enter` and calls `onSelectModel` (for `"model"`) or `onSelectConfig` (for `"mode"` / `"thought_level"`).

- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ui/config-picker.test.tsx`
  - Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/ui/PromptInput.tsx` and `src/ui/ConfigPicker.tsx`**
  - Render `/` autocomplete suggestions from `availableCommands` plus local `/model`, `/mode`, `/thought` entries.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/ui/config-picker.test.tsx`
  - Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/PromptInput.tsx src/ui/ConfigPicker.tsx tests/ui/config-picker.test.tsx
git commit -m "feat: add PromptInput with slash commands and ACP ConfigPicker"
```

---

### Task 8: Dynamic Permission Modal & `ask_question` Interactive Picker

**Files:**
- Create: `src/ui/PermissionModal.tsx`
- Create: `src/ui/AskQuestionPicker.tsx`
- Test: `tests/ui/permission-modal.test.tsx`
- Test: `tests/ui/ask-question-picker.test.tsx`

**Interfaces:**
- Consumes: `src/types/acp.ts`
- Produces:
  - `PermissionModal({ permission, onSelect, onCancel }: { permission: PendingPermission; onSelect: (optionId: string) => void; onCancel: () => void })`
  - `AskQuestionPicker({ questions, onSubmit, onDismiss }: { questions: AskQuestionItem[]; onSubmit: (answerText: string) => void; onDismiss: () => void })`

- [ ] **Step 1: Write the failing tests in `tests/ui/permission-modal.test.tsx` and `tests/ui/ask-question-picker.test.tsx`**
  - In `permission-modal.test.tsx`:
    - Render dynamic options from `permission.options` (e.g., 4 options: Allow once, Allow always, Reject once, Reject always).
    - Arrow down + `Enter` calls `onSelect(options[1].optionId)`.
    - Pressing `Esc` calls `onCancel()`.
  - In `ask-question-picker.test.tsx`:
    - Single-select: `↓` + `Enter` calls `onSubmit("Blue")` with **no wrapper text**.
    - Multi-select + multi-question: `Space` toggles options, `Enter` advances, final submit joins one line per question (`"Red, Green\nFast"`), no wrapper text.
    - Free-text fallback ("Other") accepts typed input and submits verbatim.
    - Pressing `Esc` calls `onDismiss()`.

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/ui/permission-modal.test.tsx tests/ui/ask-question-picker.test.tsx`
  - Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/ui/PermissionModal.tsx` and `src/ui/AskQuestionPicker.tsx`**

- [ ] **Step 4: Run tests to verify they pass**
  - Run: `npx vitest run tests/ui/permission-modal.test.tsx tests/ui/ask-question-picker.test.tsx`
  - Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/PermissionModal.tsx src/ui/AskQuestionPicker.tsx tests/ui/permission-modal.test.tsx tests/ui/ask-question-picker.test.tsx
git commit -m "feat: add dynamic PermissionModal and AskQuestionPicker"
```

---

### Task 9: Multi-Session Switcher (`←` Menu & `Ctrl+X` Teardown)

**Files:**
- Create: `src/ui/SessionSwitcher.tsx`
- Test: `tests/ui/session-switcher.test.tsx`

**Interfaces:**
- Consumes: `src/types/acp.ts`
- Produces:
  - `SessionSwitcher({ badges, activeSessionId, pastSessions, onSelectSession, onNewSession, onResumeSession, onStopSession, onRemoveSession, onClose }: ...)`

- [ ] **Step 1: Write the failing test in `tests/ui/session-switcher.test.tsx`**
  - Render badges including *Working*, *Needs Approval*, *Needs Input*, *Idle*, *Interrupted*, *Error*.
  - Test `Ctrl+X` first press calls `onStopSession(id)` and shows 2s removal confirmation; second `Ctrl+X` within 2s calls `onRemoveSession(id)`.
  - Test `Esc` during pending `Ctrl+X` confirmation cancels the confirmation without closing the switcher; `Esc` normally calls `onClose()`.
  - Test selecting **New Session** calls `onNewSession()`, and selecting a past session from `pastSessions` calls `onResumeSession(sessionId, cwd)`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ui/session-switcher.test.tsx`
  - Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/ui/SessionSwitcher.tsx`**

- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/ui/session-switcher.test.tsx`
  - Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/SessionSwitcher.tsx tests/ui/session-switcher.test.tsx
git commit -m "feat: add SessionSwitcher with live badges and Ctrl+X teardown"
```

---

### Task 10: Root `<App />`, CLI Entrypoint & Integration Smoke Test

**Files:**
- Create: `src/ui/App.tsx`
- Create: `src/cli.ts`
- Test: `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Consumes: all `src/acp/*`, `src/store/session-store.ts`, `src/ui/*`
- Produces: `App({ store, client, workspaceRoot }: ...)` in `src/ui/App.tsx`, `parseCliFlags(argv: string[])` and `main()` in `src/cli.ts`

- [ ] **Step 1: Write the failing test in `tests/ui/app-integration.test.tsx`**
  - Test `parseCliFlags(["--isolated", "--debug"])` returns `{ isolated: true, debug: true }`.
  - Mount `<App />` with a `SessionStore` and mocked `AcpClient`:
    - Verify `ask_question` picker hides numbered choices, submits plain text + calls `markAskQuestionAnswered()`, and `Esc` calls `restoreAskQuestionChoices()` so choices reappear.
    - Verify `Esc` during `waiting_approval` calls `client.resolvePermission(sid, { outcome: { outcome: "cancelled" } })` and `client.cancelTurn(sid)`.
    - Verify `←` opens `<SessionSwitcher />` and loads `listSessions()` filtered by `workspaceRoot`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ui/app-integration.test.tsx`
  - Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/ui/App.tsx` and `src/cli.ts`**
  - `src/cli.ts`: check `checkAgyAvailability()` (exit `1` with error on failure), resolve `workspaceRoot`, initialize `DebugLogger` (off unless `--debug` or `ANTI_FRICTION_DEBUG=1`), start `AcpClient`, create initial session, register `SIGINT`/`SIGTERM`/`exit` cleanup calling `client.stop()`, and render `<App />`.

- [ ] **Step 4: Run full test suite & TypeScript build**
  - Run: `npx vitest run && npm run build`
  - Expected: All test suites PASS and `tsc` compiles cleanly with 0 errors.

- [ ] **Step 5: Commit**

```bash
git add src/ui/App.tsx src/cli.ts tests/ui/app-integration.test.tsx
git commit -m "feat: wire root App, CLI entrypoint, and integration tests"
```
