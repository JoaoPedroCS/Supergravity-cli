# Batch 6 — Sessions, Account Info & Live Activity

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Batch 6 from `ROADMAP.md`:
- **§6.1 Session lifecycle & Agents view:** input-loss fix, color pills, dedicated `/resume` picker, grouped Agents view with quota, defaults and an inline prompt, `/reload`, `/fork`, `/add-dir`.
- **§6.2 Account & agy info:** tier, version, login method, `/logout`, `/remote-control`, context-window labels.
- **§6.3 Live activity from tool calls:** richer tool lines, the `update_steps` task checklist, the subagent strip, file icons and `/focus`.

**Architecture:** This plan targets the module layout **after Refactor R** (`REFACTOR_PLAN.md`):
- `App.tsx` holds one `Overlay` value (`src/ui/app/overlay.ts`), local commands live in `LOCAL_SLASH_HANDLERS` (`src/ui/app/slash-dispatch.ts`), session updates go through `SESSION_UPDATE_HANDLERS` (`src/store/session-updates.ts`), transcript entries render from `blocks` only, heights fit through `fitLayout`, and agy subcommands run through `runAgyCommand`.
- Three new shared pieces are built once and reused:
  1. `createSessionWithDefaults()`: the single path for every UI-created session.
  2. `parseToolCall()`: one typed tool-call model behind tool lines, the checklist, the subagent strip and file icons.
  3. `<ActivityDock />`: one pinned slot above the prompt for the checklist and the subagent strip.

**Tech Stack:** Node 24+, TypeScript 7 (ESM), React 19, Ink 8, Vitest + `ink-testing-library`, `@agentclientprotocol/sdk` 2.12.1.

**Spec:** `docs/superpowers/plans/ROADMAP.md` (Batch 6, §6.1–§6.3), `docs/superpowers/plans/PROJECT_SCOPE.md`, `AGENTS.md`.

**Prerequisite:** Batch 5B and **Refactor R (R1–R13)** are committed on `master`. If a name from Refactor R differs from what this plan uses, use the refactor's name and keep the behavior described here.

## Global Constraints

- **Policy & privacy (non-negotiable):**
  - Talk to unmodified `agy acp` over documented ACP JSON-RPC only (`clientCapabilities: {}`, zero prompt overhead).
  - Never read agy OAuth tokens, OS keyring entries, daemon state files or `~/.gemini/antigravity*`.
  - Never send `_meta.antigravity.systemPrompt` or any `systemPrompt` field, and never advertise `session.cursors`.
- **agy subcommands:**
  - Only `agy usage --json` (quota, unchanged) and `agy remote-control start|status|stop`.
  - Both go through `runAgyCommand` with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `BROWSER=false`, `timeoutMs: 30_000`, `output: { maxBytes: 64 KiB, onOverflow: "fail" }` (the quota keeps its 1 MiB cap) and one in-flight call per subcommand.
- **Quota:** the Agents view reads only the existing `QuotaManager` state and never starts an extra probe. Always display `% used`.
- **No prompt overhead:**
  - Prompts are sent unchanged with `client.sendPrompt`.
  - Defaults apply only via `session/set_model` / `session/set_config_option`.
  - `/fork`, `/add-dir`, `/reload`, `/logout` and `/remote-control` send no prompt text.
- **Slash commands:** a draft starting with `/` is never sent from the Agents view. Local commands register in `LOCAL_SLASH_HANDLERS`; nothing new is forwarded unless agy advertises it.
- **History:**
  - Never delete agy history.
  - `/reload` and `/fork` never close or delete the source session.
  - Crash recovery still reloads only non-closed sessions, and still suppresses replay for sessions it already holds.
- **Parallel sessions:** no global lock. Fork, reload, add-dir and session creation never wait on other sessions.
- **Display-only activity:** the checklist, subagent strip, tool lines and icons only read `session/update` payloads. Nothing is sent back. A malformed payload falls back to today's plain tool line and never throws.
- **Layout:**
  - Every new overlay, dock and list keeps its footer hints visible and never overflows on 12–24 row terminals.
  - Selected rows are always on screen: use `fitLayout` and `adjustScrollWindow`.
  - The Permission modal is never truncated (the dock gives up rows first).
- **Files:**
  - No file reaches 1000 lines.
  - Imports point `ui → store/acp → domain/util`.
  - New state files are `0o600` in the `0o700` state dir, written through `writeFileAtomic`.
- **Git & TDD:**
  - Work on `master` (never create branches or worktrees).
  - One commit per task, no `Co-Authored-By` or AI attribution.
  - Write failing tests first, then run `npm test` and `npx tsc --noEmit` before each commit.
  - In real-render tests, wait about 100 ms before asserting on stdout.
- **Live probes:** steps marked **Probe** run a real `agy acp` in a scratch workspace under `$CLAUDE_JOB_DIR/tmp` (or `/tmp/sgy-probe-*`), never in a user project. They record the payloads as a fixture under `tests/fixtures/acp/` with absolute paths replaced by `/ws`. If a probe contradicts this plan, stop and report before implementing.

## Review Focus

1. **Send fails after the input cleared:** a `sendPrompt` rejection (capability check, dead connection, recovery error) must put the text **and** its image chips back into the prompt. It must not duplicate them when the user already typed something new: then it prepends nothing and shows the banner only. (Pinned in Task 1.)
2. **Selection follows the session, not the index:** a background session moving between Agents groups, or the last open session closing, keeps the cursor on the same `sessionId`, or clamps to `+ New Session`. (Pinned in Task 4.)
3. **`/reload` while a turn is running, or on a crashed client:** `/reload` during an in-flight turn is refused with `Wait for the turn to finish before /reload`. During crash recovery it waits for recovery, then reloads once, with no duplicate entries. (Pinned in Task 7.)
4. **`update_steps` edge cases:** an empty `steps` array hides the dock. Unknown statuses render as pending. A second turn starts a fresh checklist, and the frozen checklist of the previous turn stays in its transcript entry. Resumed history shows each turn's last checklist once. (Pinned in Task 12.)
5. **Short terminal with everything visible:** 12 rows with a checklist of 8 steps, two running subagents and a pending permission request → the permission modal is complete, the dock collapses to one summary line (`3/8 steps · 2 subagents`), and the prompt stays visible. (Pinned in Task 13.)

---

## §6.1 Session lifecycle & Agents view

### Task 1: Keep the draft when sending fails *(BUGS_OPEN.md #1)* — ✅ done `b058490`

**Files:**
- Modify: `src/ui/PromptInput.tsx`, `src/ui/App.tsx` (send path: `sendPrompt` is called in `App.tsx`; `ask_question` answers go through `src/ui/app/use-session-actions.ts`)
- Test: `tests/ui/prompt-images.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `PromptInputHandle` gains `restore(draft: { text: string; images?: PromptImage[] }): boolean`. It restores the text and image chips and returns `true` only when the input is empty (it never merges into a new draft).
- The send path keeps `{ text, attachments }` until `sendPrompt` settles. On rejection it calls `promptInputRef.current?.restore(...)` and `setBannerError("Failed to send prompt: <errorMessage>")`.

- [x] **Step 1: Write failing tests**
  - `client.sendPrompt` rejects with `Images are not supported` → the prompt frame shows the original text and `[Image #1]`, and the banner shows the error.
  - The user types `new text` before the rejection lands → the prompt shows `new text` only, and the banner shows the error (Review Focus 1).
  - A successful send leaves the prompt empty.
- [x] **Step 2: Run** `npx vitest run tests/ui/prompt-images.test.tsx tests/ui/app-integration.test.tsx`. Expected: new tests FAIL.
- [x] **Step 3: Implement** `restore` and the rejection path.
- [x] **Step 4: Run** `npm test && npx tsc --noEmit`. Expected: all pass. Move `BUGS_OPEN.md` #1 to `BUGS_FIXED.md` in this commit.
- [x] **Step 5: Commit** `fix(prompt): restore the draft and images when sendPrompt fails`

---

### Task 2: Session color pills (`/color`) via shared `<SessionLabel />` — ✅ done `af12482`, `21a3743`

**Files:**
- Modify: `src/ui/session-colors.ts`, `src/ui/Header.tsx` (`HeaderTitleRow` from R12), `src/ui/SessionSwitcher.tsx`
- Create: `src/ui/SessionLabel.tsx`
- Test: `tests/ui/session-colors.test.ts`, `tests/ui/session-label.test.tsx` (create), `tests/ui/color-ansi.test.tsx`, `tests/ui/header-layout.test.tsx`, `tests/ui/session-switcher.test.tsx`

**Interfaces:**
- `export function getSessionPillForeground(color: SessionAccentColor): "black" | "white"` returns `black` for `cyan`, `green`, `yellow` and `white`, and `white` for `magenta`, `blue` and `red`.
- `export interface SessionLabelProps { text: string; color?: string; isPlaceholder?: boolean; selected?: boolean; }`
- `export function SessionLabel(props: SessionLabelProps): React.JSX.Element` returns a single `<Text>` that nests inside `<Text wrap="truncate">`:
  - **Valid color:** `<Text backgroundColor={color} color={getSessionPillForeground(color)} bold>{` ${text} `}</Text>`.
  - **Otherwise:** `<Text bold={selected} color={selected ? "cyan" : undefined} dimColor={isPlaceholder}>{text}</Text>`.

- [x] **Step 1: Write failing tests**
  - `getSessionPillForeground` covers all 7 colors.
  - `<SessionLabel text="Fix auth" color="blue" />` contains `" Fix auth "`. With an invalid color or no color it renders exactly `"Fix auth"`.
  - Forced-color ANSI:
    - a cyan pill emits `\u001b[46m` and `\u001b[30m`;
    - a blue pill emits `\u001b[44m` and `\u001b[37m`.
  - `HeaderTitleRow` with `accentColor="magenta"` renders a magenta pill (`\u001b[45m`) with no `●`. The compact header at 40 columns stays on one line.
  - Agents rows render pills, and the `[Working]` badge keeps its state color.
- [x] **Step 2: Run** the listed tests. Expected: FAIL.
- [x] **Step 3: Implement.** Drop the trailing `●` and the `accentColor ??` override on badge colors.
- [x] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [x] **Step 5: Commit** `feat(color): render session colors as background pills in header and Agents view`

---

### Task 3: Dedicated `/resume` picker; past sessions leave the `←` view — ✅ done `ab8773f`

**Files:**
- Create: `src/ui/ResumePicker.tsx`
- Modify: `src/ui/SessionSwitcher.tsx`, `src/ui/app/SessionsOverlay.tsx`, `src/ui/app/overlay.ts`, `src/ui/app/slash-dispatch.ts`
- Test: `tests/ui/resume-picker.test.tsx` (create), `tests/ui/session-switcher.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Consumes: `SessionLabel` (Task 2), `adjustScrollWindow`, and `Overlay` `{ kind: "sessions"; focus: "open" | "resume"; resumeFilter?: string }` (R9).
- Produces in `ResumePicker.tsx`:
  - `export interface PastSessionSummary`, moved verbatim from `SessionSwitcher.tsx`.
  - `export interface ResumePickerProps { pastSessions: PastSessionSummary[]; localMeta?: SessionLocalMetaMap; filter?: string; loading: boolean; rows?: number; columns?: number; onResume(sessionId: string, cwd: string): void; onClose(): void; }`
  - `export function ResumePicker(props: ResumePickerProps): React.JSX.Element`:
    - title `Resume Past Session`, or `Resume Past Session (filter: "<f>")`;
    - a windowed list of `title · cwd`;
    - states `Loading past sessions…`, `No past sessions` and `No past sessions matching "<f>"`;
    - footer `↑/↓ navigate · Enter resume · Esc back`.
- `SessionSwitcher` loses `pastSessions`, `initialFocus`, `resumeFilter`, `loadingPast` and `onResumeSession`. `SessionsOverlay` renders `ResumePicker` for `focus: "resume"` (it owns `listSessions`, filtering and loading) and the Agents view for `focus: "open"`.

- [x] **Step 1: Write failing tests**
  - Move the `#35`, `#32` and `#33` past-session tests to `resume-picker.test.tsx`.
  - Enter calls `onResume(id, cwd)`, and Esc calls `onClose`.
  - 30 sessions at `rows={12}`: pressing `↓` ×29 shows the 30th title and the footer.
  - `←` does not call `client.listSessions`. `/resume` opens the picker and calls `listSessions` once. A resumed session becomes active and is listed in the Agents view.
- [x] **Step 2: Run** the listed tests. Expected: FAIL.
- [x] **Step 3: Implement.** Delete `buildOptimisticPastSession` if nothing else uses it.
- [x] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [x] **Step 5: Commit** `feat(sessions): move past sessions to a dedicated /resume picker`

---

### Task 4: Agents view grouping, quota line, windowing & mascot rule

> **Carry-over from Task 3 review (minor):** cap `ResumePicker` row width (title + cwd can wrap and break the one-line-per-row window math; its `columns` prop is unused), and fix the mangled `SessionSwitcher` doc comment ("New Session action,  * pinned key hints footer…").

**Files:**
- Modify: `src/ui/SessionSwitcher.tsx`, `src/ui/quota-format.ts`, `src/ui/app/SessionsOverlay.tsx`
- Test: `tests/ui/session-switcher.test.tsx`, `tests/ui/quota-ui.test.tsx`, `tests/ui/mascot-layout.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `export type AgentGroupKey = "needsInput" | "working" | "idle";`
- `export const AGENT_GROUP_LABELS: Record<AgentGroupKey, string> = { needsInput: "Needs input", working: "Working", idle: "Idle" };`
- `export function groupAgentBadges(badges: readonly BadgeSummary[]): Array<{ key: AgentGroupKey; badges: BadgeSummary[] }>`:
  - `Needs Input`, `Needs Approval` and `Error` → `needsInput`;
  - `Working` → `working`;
  - `Idle` and `Interrupted` → `idle`.

  Groups come in that order, empty groups are omitted, and store order is kept within a group.
- `export function selectAgentsMascotVariant({ columns, rows, openCount, listRows }): HomeMascotVariant`:
  - `openCount === 0`: today's `full` / `small` / `none` rule.
  - `openCount > 0`: never `full`. `small` only if `columns >= MASCOT_MIN_COLUMNS` and `rows >= MASCOT_SMALL_ROWS + chrome + MIN_HOME_LIST_ROWS`; otherwise `none`.
- `SessionSwitcherProps` gains `quotaState?: QuotaViewState | null` and `stepProgress?: Record<string, { done: number; total: number }>` (filled by Task 12; render `n/m` after the badge when present).
- Selection is keyed by item (`sessionId` / `"new"`). When the selected item disappears, select the item now at its old index, clamped.
- `export function formatQuotaSummaryLine(state, now?): { text: string; color?: "yellow" | "red"; dim: boolean } | null`:
  - `null` with no state or `too_old`;
  - `"Quota off · /quota on"` (dim) when disabled;
  - otherwise `<ring> <group> <pct>% used` (+ ` (wk)`) joined by ` · `, colored with `severityColor` (R3), and dim when stale.

- [ ] **Step 1: Write failing tests**
  - `groupAgentBadges` order and membership.
  - Headings render, and empty groups are hidden.
  - **Review Focus 2:**
    - the cursor on `s-working` stays on it after it becomes `Needs Input`;
    - closing the only session (`Ctrl+X` ×2) → `+ New Session` selected.
  - 10 sessions at `rows={12}`: `↓` ×9 shows the 10th title, the footer, and ≤ 12 lines.
  - Mascot cases:
    - `(120, 60, 2, 6)` → `small`;
    - `openCount: 0` → `full`;
    - `rows: 20` → `none`;
    - `columns: 60` → `none`.
  - `formatQuotaSummaryLine`: Gemini 42% / Claude 85% → yellow; disabled → `Quota off · /quota on`; `null` → `null`.
  - `←` shows the quota line without calling `client.createSession`.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(agents): group open sessions by state with quota line and small-genie top bar`

---

### Task 5: New-session model & effort defaults from the Agents view

**Files:**
- Create: `src/ui/new-session.ts`, `src/ui/app/use-new-session-defaults.ts`
- Modify: `src/ui/SessionSwitcher.tsx`, `src/ui/app/SessionsOverlay.tsx`, `src/ui/app/slash-dispatch.ts` (`new`, `clear`)
- Test: `tests/ui/new-session.test.ts` (create), `tests/ui/session-switcher.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Consumes: `<ModelPicker session hasHistory maxHeightRows onSelect(modelId, effort?) onClose />`, and `isOrchestratorModel` / `baseModelId` from `src/domain/models.ts`.
- Produces in `new-session.ts` (`import type` only for `AcpClientLike` / `SessionStore`):
  - `export interface NewSessionDefaults { modelId?: string; effort?: string; }`
  - `export interface CreatedSession { sessionId: string; warnings: string[]; }`
  - `export async function createSessionWithDefaults(client: Pick<AcpClientLike, "createSession" | "setModel" | "setConfigOption">, store: Pick<SessionStore, "getSession">, cwd: string, defaults: NewSessionDefaults | null): Promise<CreatedSession>`:
    - `createSession(cwd)`; a rejection propagates.
    - **Model:** if `defaults.modelId` differs from the new session's model:
      - when it's not in `availableModels`: warning `Default model <id> isn't available in this session`;
      - otherwise `setModel`. A rejection gives the warning `Failed to apply default model: <msg>` and skips the effort.
    - **Effort:** if `defaults.effort` is set, the model is not Orchestrator, the level is listed for the model, and it differs from the current one → `setConfigOption(id, "thought_level", effort)`. A rejection gives a warning.
  - `export function buildDefaultsTemplateSession(source: SessionState, defaults: NewSessionDefaults | null): SessionState`
  - `export function formatDefaultsLabel(template: SessionState | null, defaults: NewSessionDefaults | null): string`: `"agy default"`, or `<model name> · <effort>` (`· preset` for Orchestrator).
- Produces in `use-new-session-defaults.ts`: `useNewSessionDefaults(): { defaults: NewSessionDefaults | null; setDefaults(d: NewSessionDefaults | null): void }`. It lives in memory only and is never written to `config.json`.
- The Agents view gains a row after `+ New Session`: `New sessions use: <label>`. It is disabled (dim, `Open a session to choose defaults`) when there is no template.
- `+ New Session`, `/new` and `/clear` all call `createSessionWithDefaults`. The first warning goes to the banner, and the session is still selected.

- [ ] **Step 1: Write failing tests**
  - `null` defaults → only `createSession` is called.
  - `claude-sonnet` + `high` → `setModel`, then `setConfigOption`.
  - A missing model → a warning naming it, no `setModel`, and the id is still returned.
  - An Orchestrator default → `setModel`, never `setConfigOption`.
  - `setModel` rejects → a warning and no effort.
  - `createSession` rejects → the call rejects.
  - Labels: `"agy default"`, and `"Claude Sonnet 5.5 · high"`.
  - Integration:
    - pick defaults in `←`, then `+ New Session` and `/new` both apply them;
    - a fresh `<App />` shows `agy default`.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(agents): choose in-memory model and effort defaults for new sessions`

---

### Task 6: Start a session by typing a prompt in the Agents view

**Files:**
- Modify: `src/ui/SessionSwitcher.tsx`, `src/ui/app/SessionsOverlay.tsx`
- Create: `src/ui/app/use-agents-draft.ts`
- Test: `tests/ui/session-switcher.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Consumes: `createSessionWithDefaults` (Task 5), `PromptInputHandle.restore` (Task 1).
- `SessionSwitcher` props gain `draft: string`, `onDraftChange(draft: string): void`, `onSubmitPrompt(text: string): void` and `draftHint?: string | null`.
- The prompt row is pinned above the footer: `› <draft>`.
  - **Placeholder:** `Type a prompt and press Enter to start a new session` (dim).
  - **Hint:** shown in yellow below the row.
  - **Input precedence:**
    - printable keys append;
    - Backspace and Delete trim;
    - Enter with a non-blank draft submits;
    - Enter with a blank draft acts on the selected row;
    - Esc clears the draft first, then closes;
    - `↑`, `↓` and `Ctrl+X` keep their meaning.
- `use-agents-draft.ts`: `useAgentsDraft(deps): { draft; hint; setDraft; submit(text: string): Promise<void> }`.
  - A draft starting with `/` → hint `Slash commands run inside a session`, and nothing is sent.
  - Otherwise: create the session with defaults, activate it, close the overlay, clear the draft, then `client.sendPrompt(id, text)` with the text unchanged.
  - A `sendPrompt` rejection → banner, and the text goes back into the main prompt via `restore`.
  - A `createSession` rejection → the overlay stays open, the draft is kept, and the banner shows `Failed to create session: …`.

- [ ] **Step 1: Write failing tests**
  - Typing, Backspace, the Enter precedence and Esc ×2.
  - Enter → `createSession` → `setModel` → `setConfigOption` → `sendPrompt(newId, "explain the repo")`, in that order.
  - `/model` typed in the Agents view → the hint, and no session is created.
  - `createSession` rejects → the draft is still visible.
  - `sendPrompt` rejects → the main prompt contains the text.
  - 12 rows with 6 sessions → the prompt row and footer are visible.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.** Count the prompt row and the hint line in the Task 4 window budget.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(agents): start a new session by typing a prompt in the Agents view`

---

### Task 7: `/reload` and external-turn sync *(ROADMAP §6.1, was 8.6)*

**Files:**
- Modify: `src/acp/client.ts`, `src/store/session-store.ts`, `src/ui/app/slash-dispatch.ts`, `src/ui/slash-commands.ts` (help text), `src/ui/ResumePicker.tsx`
- Create: `tests/fixtures/acp/load-after-external-turn.json`
- Test: `tests/acp/client.test.ts`, `tests/store/session-store.test.ts`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `SessionStore.resetTranscript(sessionId: string): void` clears `entries`, `activeTurn` and the checklist (Task 12). It keeps the metadata, local title, color and usage totals.
- `AcpClient.reloadSession(sessionId: string): Promise<void>`:
  - waits for recovery;
  - rejects with `Wait for the turn to finish before /reload` while a turn is in flight;
  - otherwise calls `store.resetTranscript(id)` and then the explicit-load path with `{ replay: "apply" }`.
- `loadSessionInternal(sessionId, cwd, options: { replay: "apply" | "suppress" })`. Crash recovery passes `"suppress"` (today's `rehydratingSessions` behavior). An explicit `/resume` of an already-open session and `/reload` pass `"apply"` after resetting.
- `/reload` is a local command: `Reload this session's history from agy (picks up turns made in another agy window)`.
- `ResumePicker` and `/help` gain the one-line note: `Turns made in a separate agy window appear after /reload.`

- [ ] **Step 0: Probe**
  1. Start a session in `agy acp` process A and send one short prompt.
  2. In a separate native `agy` process B, continue the same conversation with one prompt.
  3. In A, call `session/load` for that `sessionId` and check that the replay includes B's turn.
  4. If it doesn't, repeat with `session/close` → `session/load`, and use that order in `reloadSession`.
  5. Record which order worked in the fixture header.
- [ ] **Step 1: Write failing tests**
  - `reloadSession` on an open session replays the fixture's updates into a cleared transcript with no duplicates.
  - **Review Focus 3:**
    - during a turn → rejects with the message, and the transcript is unchanged;
    - during recovery → one reload after recovery.
  - Crash recovery still suppresses replay for held sessions (the existing test stays green).
  - `/reload` with no active session → `No active session`.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(sessions): /reload replays the latest agy history for an open session`

---

### Task 8: `/fork` and `/add-dir` *(ROADMAP §6.1, was 8.9)*

**Files:**
- Modify: `src/acp/client.ts`, `src/store/local-session-meta.ts`, `src/types/acp.ts`, `src/ui/app/slash-dispatch.ts`, `src/ui/slash-commands.ts`, `src/ui/Header.tsx`, `src/ui/settings/StatusTab.tsx`
- Create: `tests/fixtures/acp/fork-and-resume.json`
- Test: `tests/acp/client.test.ts`, `tests/store/local-session-meta.test.ts`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `AcpClient.forkSession(sessionId: string): Promise<string>`:
  - only when `initialize` advertised `sessionCapabilities.fork`; otherwise it rejects with `This agy version can't fork sessions`;
  - requests `session/fork` with `{ sessionId, cwd, mcpServers: [], additionalDirectories }` (unstable ACP; no `cursorId`, no `configOptions`);
  - builds the new session with `createSessionState(newId, cwd, extractSessionMetadata(response))`, then fills its transcript with `session/load` (`replay: "apply"`);
  - returns `newId`.
- Local title: `<source title> (fork)` via `setSessionLocalTitle`. The source session is untouched.
- `SessionState.additionalDirectories: string[]` (default `[]`) is persisted per session in `sessions.json` as `additionalDirectories?: string[]`. `session/load`, `session/resume`, crash recovery and fork all pass it.
- `AcpClient.addDirectory(sessionId: string, absPath: string): Promise<void>`:
  - only when `sessionCapabilities.additionalDirectories` and `.resume` are both advertised;
  - re-attaches the same session with `session/resume { sessionId, cwd, mcpServers: [], additionalDirectories: [...current, absPath] }`, which replays no history;
  - updates the state and `sessions.json` only after success.
- Slash commands:
  - `/fork` → `Copy this conversation into a new session`.
  - `/add-dir <path>` → `Let this session work in another folder`.
    - The path resolves against the workspace; `~` expands.
    - It must be an existing directory, otherwise: `Not a directory: <path>`.
    - Duplicates are ignored with the notice `Already added`.
- Header (full layout) and Status tab: `+N dirs` / the list of extra folders.

- [ ] **Step 0: Probe**
  - Record the `session/fork` response and the post-fork `session/load` replay.
  - Record a `session/resume` with `additionalDirectories` on an open session: does it succeed mid-session, and does the next turn see the folder? Ask agy to `ls` the added dir.
  - If resume is rejected mid-session, switch `addDirectory` to `session/close` → `session/load` with the directories and `replay: "suppress"`, and note it in the fixture.
- [ ] **Step 1: Write failing tests**
  - Fork:
    - creates a new session titled `X (fork)`, activates it, and leaves the source session's entries identical;
    - is refused when the capability is missing.
  - `addDirectory`:
    - sends the full list;
    - persists to `sessions.json` with mode `0o600`;
    - a rejection leaves the state unchanged and shows the banner.
  - Recovery reload passes the stored directories.
  - `/add-dir` with no args → usage text; a missing path → `Not a directory`.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(sessions): add /fork and /add-dir over documented ACP session methods`

---

## §6.2 Account, agy & remote-control info

### Task 9: Account tier, agy version, login method, `/logout` & context labels *(was 8.10, 8.12)*

**Files:**
- Create: `src/acp/agent-info.ts`
- Modify: `src/acp/client.ts`, `src/ui/settings/StatusTab.tsx`, `src/ui/settings/UsageTab.tsx`, `src/ui/ContextPanel.tsx`, `src/ui/app/slash-dispatch.ts`, `src/ui/slash-commands.ts`
- Test: `tests/acp/agent-info.test.ts` (create), `tests/acp/client.test.ts`, `tests/ui/settings-modal.test.tsx`, `tests/ui/context-panel.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `agent-info.ts`:
  - `export interface AgentInfo { version?: string; authMethods: Array<{ id: string; name: string }>; canLogout: boolean; sessionCapabilities: { fork: boolean; resume: boolean; additionalDirectories: boolean } }`
  - `export function parseInitializeResponse(raw: unknown): AgentInfo` reads `agentInfo.version`, `authMethods`, `agentCapabilities.auth.logout` and `agentCapabilities.sessionCapabilities.*`.
  - `export interface AccountTier { name: string; id?: string }`
  - `export function parseAccountTier(meta: unknown): AccountTier | null` reads `_meta.antigravity.tier` only when it is an object with a string `name`. The `upgradeUri` is ignored and never opened.
- `AcpClient.getAgentInfo(): AgentInfo` and `AcpClient.getAccountTier(): AccountTier | null`, updated from every `session/new`, `session/load` and `session/fork` response. Changes are announced through the existing store notify path.
- Status tab:
  - `agy` line → `agy <agentInfo.version ?? availability.version>`.
  - New `Plan` line → the tier name.
  - New `Login` line → `available methods: <names>`. agy does not say which method is active, so it doesn't guess.
- Usage tab: the header shows `Plan: Google AI Pro` when known.
- Context labels: `ContextPanel` and the Usage tab show `<pct>% of auto-compact (<window>) · model window <size>` from `usage_update.size`. The StatusLine stays `Ctx: N%`.
- `/logout`:
  - only when `canLogout`;
  - opens an inline confirm (`Log out of agy? y/N`); `y` sends the stable ACP `logout` request with `{}`;
  - on success: the banner shows `Logged out of agy. Run agy to log in again, then restart sgy.`, every session is marked `error`, and further prompts are blocked with the same message;
  - on failure: the error banner.

- [ ] **Step 1: Write failing tests**
  - `parseInitializeResponse` on the probe's `initialize` result: version `1.5.25`, 4 auth methods, `canLogout`, and fork/resume/additionalDirectories all `true`.
  - `parseAccountTier`:
    - `{ antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://…" } } }` → `{ name, id }`;
    - `{ antigravity: { tier: true } }` (the `initialize` shape) → `null`.
  - The Status tab shows `Plan  Google AI Pro`.
  - `ContextPanel` with `used 300K`, `size 1_048_576` and the default window shows `of auto-compact (400K) · model window 1M`.
  - `/logout`: `n` → no request; `y` → one `logout` request and the banner; when `canLogout` is false → `This agy version doesn't support logout over ACP`.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(status): show plan tier, agy version, login methods and add /logout`

---

### Task 10: `/remote-control` *(was 8.5)*

**Files:**
- Create: `src/acp/remote-control.ts`
- Modify: `src/ui/app/slash-dispatch.ts`, `src/ui/slash-commands.ts`, `src/ui/settings/StatusTab.tsx`, `src/ui/StatusLine.tsx`
- Test: `tests/acp/remote-control.test.ts` (create), `tests/ui/settings-modal.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Verified on agy 1.5.25: `agy remote-control status` prints plain text, not JSON:
  ```
  Daemon status: inactive
  Check logs with: journalctl --user -u antigravity-cli-daemon.service -n 50
  Instance name: not assigned yet; the daemon generates one on its first start.
  ```
- `export interface RemoteControlStatus { state: "active" | "inactive" | "unknown"; instanceName?: string; checkedAt: number }`
- `export function parseRemoteControlStatus(stdout: string, now: number): RemoteControlStatus`:
  - `Daemon status: <word>` → `active` when the word is `active` or `running`, `inactive` when it is `inactive` or `stopped`, else `unknown`;
  - `Instance name: <x>` → `instanceName`, unless the value starts with `not assigned`.
- `export function createRemoteControl(deps: { run: typeof runAgyCommand }): { status(): Promise<RemoteControlStatus>; start(opts: { name?: string; session?: boolean }): Promise<RemoteControlStatus>; stop(): Promise<RemoteControlStatus>; getLast(): RemoteControlStatus | null; subscribe(fn: () => void): () => void }`:
  - each call runs `agy remote-control <sub>` (start adds `--name <n>` / `--session` only when given) through `runAgyCommand` with the global env and limits;
  - `start` and `stop` run `status` afterwards and return it;
  - there is one in-flight call, and a second call while busy rejects with `Remote control is busy`.
- `/remote-control [start|status|stop] [--name <name>] [--session]`, defaulting to `status`. The result goes to a system line `Remote control: active (instance <name>)`, and errors go to the banner (`timeout` → `agy remote-control timed out`).
- The Status tab gets a `Remote` row (last known state + `checkedAt`) and refreshes `status` when the tab opens, at most once per 30 s. The StatusLine shows `⇄ remote` only while the last state is `active`.

- [ ] **Step 1: Run** `agy remote-control start --help` and copy the exact flag names into the test fixture. If `--name` / `--session` differ from the roadmap, use agy's names.
- [ ] **Step 2: Write failing tests**
  - The parser on the inactive sample, on an `active` sample with an instance name, and on garbage (→ `unknown`).
  - A fake `run`: `start({ name: "laptop" })` → args `["remote-control","start","--name","laptop"]`, then `["remote-control","status"]`.
  - `timeout` → rejects with the message.
  - A concurrent call → `Remote control is busy`.
  - Env check: `AGY_CLI_DISABLE_AUTO_UPDATE === "true"`.
  - The StatusLine shows `⇄ remote` for active and nothing for inactive.
- [ ] **Step 3: Run** the listed tests. Expected: FAIL.
- [ ] **Step 4: Implement**, then run `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(remote): /remote-control start|status|stop via the first-party agy subcommand`

---

## §6.3 Live activity from tool calls

### Task 11: One tool-call model & richer tool lines *(was 8.8)*

**Files:**
- Create: `src/store/tool-call-model.ts`, `tests/fixtures/acp/tool-calls-1.5.25.json` (from the 2026-12-06 probe: `update_steps`, `run_command` ok and failing, `write_file` with a diff)
- Modify: `src/types/acp.ts`, `src/store/session-updates.ts` (`tool_call`, `tool_call_update` handlers), `src/ui/ChatStream.tsx` (`ToolCallPill`)
- Test: `tests/store/tool-call-model.test.ts` (create), `tests/store/session-updates.test.ts`, `tests/ui/chat-stream.test.tsx`

**Interfaces:**
- `ToolCallRecord` gains these fields, all optional except `locations`:
  - `kind?: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other"`
  - `summary?: string`
  - `locations: string[]`
  - `exitCode?: number`
  - `diffPaths?: string[]`
  - `steps?: TaskStep[]`
  - `subagent?: { role: string }`
- `export interface TaskStep { title: string; status: "pending" | "in_progress" | "done" }`
- `export function parseToolCall(update: Record<string, unknown>, existing?: ToolCallRecord): ToolCallRecord` is pure, and merges like `mergeToolCallRecord` does. It reads:
  - `args.toolSummary`, falling back to `rawInput.toolSummary`;
  - `locations[].path`;
  - `rawOutput.exit_code` (finite integers only);
  - `content[]` entries with `type: "diff"` → `diffPaths`.

  `steps` and `subagent` are left `undefined` here and filled by Tasks 12–13.
- `ToolCallPill`:
  - **Label:** `summary ?? title ?? name`. With a summary, the raw title follows in dim text (truncated to one line).
  - **Kind glyph:** `$` execute, `✎` edit, `⌕` search/read, `·` other.
  - **Failure:** a non-zero `exitCode` renders `✗ exit <n>` in red.
  - **Paths:** shown relative to `workspaceRoot`.

- [ ] **Step 1: Write failing tests**
  - Every fixture update parses to the expected record (summary `List files in workspace`, kind `execute`, `exitCode: 0`, `diffPaths: ["/ws/summary.txt"]`).
  - A malformed `locations: "x"` → `[]`, with no throw.
  - A pill with a summary shows `$ List files in workspace` and the dim `ls -la`.
  - `exitCode: 2` shows the red `✗ exit 2`.
  - A pill without a summary renders exactly as today (existing snapshots unchanged).
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.** Route both tool handlers through `parseToolCall`.
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(transcript): typed tool-call model with summaries, exit codes and paths`

---

### Task 12: Activity dock & live task checklist *(was 8.7)*

**Files:**
- Create: `src/store/task-steps.ts`, `src/ui/ActivityDock.tsx`, `src/ui/TaskChecklist.tsx`
- Modify: `src/store/tool-call-model.ts`, `src/store/session-updates.ts` (add a `plan` handler), `src/types/acp.ts`, `src/ui/ChatStream.tsx`, `src/ui/App.tsx` (or the layout hook from R9), `src/ui/app/SessionsOverlay.tsx` (`stepProgress`)
- Test: `tests/store/task-steps.test.ts` (create), `tests/ui/task-checklist.test.tsx` (create), `tests/store/session-updates.test.ts`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `task-steps.ts`:
  - `export function extractSteps(toolCall: ToolCallRecord, raw: Record<string, unknown>): TaskStep[] | null` reads `args.steps`, falling back to `rawInput.steps`, only when `name === "update_steps"`. An unknown status → `pending`.
  - `export function stepsFromPlanEntries(entries: unknown): TaskStep[] | null` handles the standard ACP `plan` update: `completed` → `done`; `content` → `title`.
  - `export function stepProgress(steps: TaskStep[]): { done: number; total: number }`
- `SessionState.taskSteps: TaskStep[] | null` is replaced on every `update_steps` / `plan` update (never appended). When the turn ends, the handler appends a `{ type: "steps"; steps }` block to the turn's entry and sets `taskSteps` to `null`.
- `update_steps` tool calls are hidden from the transcript (not rendered as pills) once parsed.
- `<TaskChecklist steps maxRows title? />`:
  - **Header:** `n/m steps · Working...` while the turn runs, `n/m steps` when frozen.
  - **Rows:** `✓` done (green), `●` in progress (bold, accent), `○` pending (dim).
  - **Overflow:** older done steps collapse into `⋮ k earlier` when the rows don't fit (via `fitLayout`).
- `<ActivityDock session maxRows />` renders above the prompt while a turn runs and holds `TaskChecklist` (and the subagent strip from Task 13). It renders nothing when both are empty, and gives up rows before the permission modal does.
- The Agents view passes `stepProgress` for sessions with `taskSteps`.

- [ ] **Step 1: Write failing tests**
  - The fixture's 4 `update_steps` calls → `taskSteps` after each matches the statuses. The transcript has no `Run update_steps` pill.
  - Turn end → one frozen `steps` block with 3/3 done.
  - **Review Focus 4:**
    - empty `steps` → dock hidden;
    - `status: "blocked"` → pending;
    - turn 2 starts fresh and turn 1's frozen block is unchanged;
    - resumed history (replayed updates) shows each turn's last checklist once.
  - A `plan` update with `completed` entries renders as done.
  - 8 steps at `maxRows: 4` → header, `⋮ 5 earlier`, and the last 2 rows (exact text).
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(activity): live task checklist from agy update_steps in a pinned activity dock`

---

### Task 13: Live subagent strip *(was 8.4)*

**Files:**
- Create: `tests/fixtures/acp/subagent-tool-calls.json`, `src/ui/SubagentStrip.tsx`
- Modify: `src/store/tool-call-model.ts`, `src/ui/ActivityDock.tsx`, `src/ui/ChatStream.tsx`
- Test: `tests/store/tool-call-model.test.ts`, `tests/ui/activity-dock.test.tsx` (create), `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `export function extractSubagent(toolCall: ToolCallRecord, raw: Record<string, unknown>): { role: string } | null`:
  - matches tool names from the probe (expected `invoke_subagent`, `run_workflow`, `swarm`);
  - `role` comes from the first of `args.Role`, `args.TypeName`, `args.toolSummary` and `title` that is a non-empty string.
- `<SubagentStrip toolCalls maxRows />` shows one line per subagent call that is `pending` or `in_progress`: `◇ <role> · working`. It hides when there are none.
- `ActivityDock` layout:
  - the checklist first, then the strip;
  - when rows are short, both collapse into one summary line `3/8 steps · 2 subagents`;
  - with 0 rows available, the dock hides.
- In the transcript, subagent pills use the role as the label.

- [ ] **Step 0: Probe.** Ask agy for a task that invokes a subagent, e.g. "use a subagent to list the files here". Record the `tool_call` / `tool_call_update` payloads (`name`, `title`, `status`, `rawInput` keys, `_meta`) into the fixture. If no subagent tool appears, record that, implement only the name list from the fixture, and leave the strip behind the same detector (it stays hidden).
- [ ] **Step 1: Write failing tests**
  - `extractSubagent` on the fixture → the expected role. A non-subagent tool → `null`.
  - The strip shows 2 lines for 2 running subagents and hides after both complete.
  - **Review Focus 5:** at 12 rows with 8 steps, 2 subagents and a permission request → the full permission text, the dock as exactly one line `3/8 steps · 2 subagents`, and the prompt visible.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(activity): live subagent strip in the activity dock`

---

### Task 14: File-type icons & `/focus` *(was 8.3)*

**Files:**
- Create: `src/ui/file-icons.ts`
- Modify: `src/store/local-config.ts` (the `FIELDS` table from R4: add one entry with its default and parser, plus a `setX` method that calls `update`), `src/ui/settings/ConfigTab.tsx`, `src/ui/ChatStream.tsx`, `src/ui/app/slash-dispatch.ts`, `src/ui/slash-commands.ts`
- Test: `tests/ui/file-icons.test.ts` (create), `tests/store/local-config.test.ts`, `tests/ui/chat-stream.test.tsx`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- `local-config` fields:
  - `fileIcons: "nerd" | "unicode" | "off"`, default `"unicode"` (**Decision B6-D1, decided 2026-12-06:** Unicode by default, so terminals without a Nerd Font never show empty boxes; Nerd Font icons are opt-in from `/config`.)
  - `chatDetail: "focused" | "detailed"`, default `"detailed"`, which keeps today's transcript.
- `export function iconForPath(path: string, mode: "nerd" | "unicode" | "off", isDir?: boolean): string`:
  - covers `.py .md .ts .tsx .js .jsx .json .sh .rs .go .css .html .yml .yaml`, plus a generic file and a folder;
  - `off` → `""`;
  - the Nerd glyphs and Unicode fallbacks sit in one table, and each Unicode fallback is a single-width BMP character.
- Tool pills prefix each path from `locations` / `diffPaths` with `iconForPath`.
- `/focus` toggles `chatDetail`, persists it, and prints a system line `Chat view: focused` or `Chat view: detailed`.
  - **Focused:**
    - the `ThoughtBlock` collapses to one dim line `✻ Thinking…` while the turn runs and hides after it ends;
    - tool calls render as one-line pills (icon + summary + status);
    - user prompts and final answers are unchanged.
  - **Detailed:** today's view, plus:
    - the raw command under the summary;
    - the first 3 lines of `rawOutput.output`, dim;
    - the subagent role.

- [ ] **Step 1: Write failing tests**
  - `iconForPath("a.ts","unicode")` is non-empty and 1 column wide (`string-width`). `"off"` → `""`.
  - Config: an invalid `fileIcons` in JSON loads as `"unicode"`, and the file is `0o600`.
  - Focused mode: a finished turn with thoughts renders no thought text. Detailed renders it.
  - `/focus` twice returns to `detailed` and persists each time.
- [ ] **Step 2: Run** the listed tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(transcript): file-type icons and /focus chat detail toggle`

---

### Task 15: Sync project docs for Batch 6 completion

**Files:**
- Modify: `AGENTS.md`, `docs/superpowers/plans/PROJECT_SCOPE.md`, `docs/superpowers/plans/ROADMAP.md`, `docs/superpowers/plans/BUGS_FIXED.md`, `docs/superpowers/plans/BUGS_OPEN.md`, `docs/superpowers/plans/UNSUPPORTED_COMMANDS.md` (if `/logout` or `/add-dir` turned out unsupported)

- [ ] **Step 1: Update docs**
  - **`AGENTS.md` Map:** add `ResumePicker.tsx`, `SessionLabel.tsx`, `new-session.ts`, `ActivityDock.tsx`, `TaskChecklist.tsx`, `SubagentStrip.tsx`, `file-icons.ts`, `acp/agent-info.ts`, `acp/remote-control.ts`, `store/tool-call-model.ts` and `store/task-steps.ts`. Add `agy remote-control` to the quota-policy invariant's list of allowed subcommands.
  - **`PROJECT_SCOPE.md`:** document the Agents view, `/resume`, pills, `/reload`, `/fork`, `/add-dir`, the tier/version/login display, `/logout`, `/remote-control`, the context labels, the checklist, the subagent strip, file icons, `/focus` and decision B6-D1, plus the probe results from Tasks 7, 8 and 13.
  - **`ROADMAP.md`:** move Batch 6 into "Already Done".
  - **`BUGS_FIXED.md`:** append the Batch 6 commit range.
- [ ] **Step 2: Run** `npm test && npx tsc --noEmit`. Expected: all pass.
- [ ] **Step 3: Commit** `docs: record Batch 6 completion`
