# Supergravity Batch 4 (Speed, Clean Status Bar & Open Bugs) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Supergravity noticeably faster at startup, streaming, and first `/usage`, declutter `StatusLine` with an active-pool `% used` quota ring and 400K auto-compact context percentage, and resolve open bugs #1–#14 from `BUGS_OPEN.md`.

**Architecture:** Five self-contained tasks built on the existing React 19 / Ink 8 / `SessionStore` / `AcpClient` / `QuotaManager` architecture. Startup parallelizes `agy` verification, workspace detection, and background quota probing backed by a `0o600` local quota snapshot cache; `ChatStream` memoization and conditional badge emission remove per-chunk render overhead. `StatusLine` drops `Turn:` and switches to a 5-step circular quota ring for the active model's pool plus auto-compact `%`. Image, input, modal Ctrl+C, hyperlink, and `sessions.json` concurrency bugs are fixed with targeted unit and render tests.

**Tech Stack:** Node 24+, TypeScript 7 (ESM), React 19, Ink 8, `@agentclientprotocol/sdk` 2.12+, Vitest + `ink-testing-library`.

**Spec:** [ROADMAP.md](./ROADMAP.md) (Batch 4: 4.1–4.3) and [BUGS_OPEN.md](./BUGS_OPEN.md) (#1–#14). Baseline verified live on `agy v1.5.25` (`usage_update` emits full model size e.g. `1048576`).

---

## Global Constraints

- **Google `agy` policy & privacy:**
  - Quota probing uses **only** first-party `agy usage --json` (`AGY_CLI_DISABLE_AUTO_UPDATE=true`, `BROWSER=false`, 30 s timeout, 1 MiB cap, single in-flight probe, 5-min / 1-min cadence, `/quota off` opt-out).
  - Never read agy OAuth tokens, OS keyring, or `~/.gemini/antigravity*`.
  - Quota cache lives exclusively inside Supergravity's own XDG state dir (`$XDG_STATE_HOME/supergravity/quota-cache.json`, `0o700` dir, `0o600` atomic temp-file + rename).
- **Quota direction:** Always show **% used** (`100 - remaining%`), yellow at `>= 80%`, red at `>= 95%`, dim when older than 10 min.
- **Responsiveness safety:** Never drop messages, sessions, or in-flight turns while optimizing startup or rendering.
- **App invariants (from `AGENTS.md`):**
  - `clientCapabilities: {}`; zero prompt overhead; unknown `/commands` never reach agy.
  - Never delete agy's disk history; crash recovery never reloads closed sessions.
  - Work directly on `master`; never create branches or worktrees; one commit per task; never add `Co-Authored-By` or AI attribution.
  - Run `npm test && npx tsc --noEmit` before every commit. In real-render Ink tests (`inkRender` + `PassThrough`), wait ~100 ms before asserting stdout.

## Review Focus

1. **Corrupt/stale `quota-cache.json` or `/quota off` on startup:** malformed or truncated cache JSON must be ignored without crashing startup; cached snapshots older than 10 min must render dimmed until refreshed; `/quota off` must neither hydrate stale quota nor spawn a probe — pinned in Task 1.
2. **Models with context windows `< 400K` or unknown `modelId` in `StatusLine`:** `computeAutoCompactPercent` must use `Math.min(size, 400_000)` and return `0` when `size <= 0`; `formatStatusLineQuota` must fall back to the highest-used pool when `modelId` is empty or does not match Gemini/Claude — pinned in Task 2.
3. **Misnamed image files & large files when images are unsupported:** when `imagesSupported === false`, pasting a `.png` path must fail fast without reading the file; magic bytes (not file extension) must determine `mimeType`, rejecting non-image bytes masquerading as `.png` — pinned in Task 3.
4. **Late clipboard reads & slash-looking prompts with images:** a Ctrl+V read finishing after Enter, Ctrl+C clear, or unmount must be dropped via generation + mounted guards; `[Image #1] /etc/hosts` must submit as a prompt with its image, while `/usage [Image #1]` must warn instead of silently dropping the image — pinned in Task 3.
5. **Forward Delete (`\x1b[3~`) on chips, Ctrl+C with modals/AskQuestion, and concurrent `sessions.json` writes:** Forward Delete must delete at `cursor` (removing a chip + image only when cursor sits on it); Ctrl+C with an overlay open must preserve the greyed-out prompt draft and clear AskQuestion's "Other" input when non-empty; two `LocalSessionMetaStore` instances updating different sessions must preserve both on disk — pinned in Task 4.

---

## File Structure

**Modified files:**
- `src/store/state-dir.ts` — Export `resolveQuotaCachePath(env?, homeDir?)`.
- `src/acp/quota.ts` — Add `loadCachedQuotaSnapshot`, `saveCachedQuotaSnapshot`, and `cacheFilePath` hydration/persistence in `QuotaManager`.
- `src/cli.ts` — Parallelize `checkAvailability` + `resolveRoot`; start `quotaManager` with `cacheFilePath` in parallel with `client.start()` + `createSession()`.
- `src/store/session-store.ts` — Only schedule badge emit when `badgeChanged` is true; preserve `image` chunks in `user_message_chunk` during session resume.
- `src/ui/ChatStream.tsx` — Memoize `linkOptions` with `useMemo` and wrap `ChatStream` in `memo` so `TranscriptEntryView` stops re-rendering every entry per chunk.
- `src/ui/quota-format.ts` — Add `formatQuotaRing(usedPercent)` and active-model pool selection in `formatStatusLineQuota`.
- `src/ui/StatusLine.tsx` — Drop `Turn: …`, add `AUTO_COMPACT_WINDOW_TOKENS = 400_000`, `computeAutoCompactPercent`, active-pool ring, and concise left hints.
- `src/input/clipboard.ts` — Export canonical `IMAGES_UNSUPPORTED_MESSAGE`.
- `src/input/image-path.ts` — Export `detectImageMimeType`, accept `{ imagesSupported }` before file reads, and verify magic bytes.
- `src/acp/client.ts` — Re-export shared `IMAGES_UNSUPPORTED_MESSAGE`; check `imagePromptsSupported` after `waitForRecovery()` in `sendPrompt`.
- `src/acp/debug-log.ts` — Elide image base64 `data` strings in JSONL debug output.
- `src/types/acp.ts` — Fix misplaced JSDoc comment above `PromptImage` → `PermissionContent`.
- `src/ui/PromptInput.tsx` — Generation/mounted guard on Ctrl+V; treat empty bracketed paste as Ctrl+V attempt; pass `imagesSupported` to `imageFromPastedText`; separate `key.backspace` from Forward Delete (`key.delete`); import shared `IMAGES_UNSUPPORTED_MESSAGE`.
- `src/ui/AskQuestionPicker.tsx` — Expose `AskQuestionPickerHandle` (`clearOther(): boolean`) via `ref`.
- `src/ui/App.tsx` — Pass `modelId` to `StatusLine`; parse slash commands against `displayText` / warn on slash+image; pass image props to no-session `PromptInput`; gate Ctrl+C behind overlays & clear AskQuestion "Other"; reset `loadingPast` on failed `closeSession`.
- `src/ui/terminal.ts` — Remove `COLORTERM` heuristic from `supportsHyperlinks()`.
- `src/store/local-session-meta.ts` — Read-merge-write `sessions.json` on mutations for multi-instance safety.
- `docs/superpowers/plans/BUGS_OPEN.md`, `BUGS_FIXED.md`, `PROJECT_SCOPE.md`, `ROADMAP.md`.

**Test files updated:**
- `tests/acp/quota.test.ts`, `tests/cli-flags.test.ts`, `tests/store/session-store.test.ts`, `tests/ui/chat-stream.test.tsx`, `tests/ui/quota-ui.test.tsx`, `tests/ui/layout.test.tsx`, `tests/input/image-path.test.ts`, `tests/ui/prompt-images.test.tsx`, `tests/acp/client.test.ts`, `tests/acp/debug-log.test.ts`, `tests/ui/ask-question-picker.test.tsx`, `tests/ui/app-integration.test.tsx`, `tests/ui/terminal.test.ts`, `tests/store/local-session-meta.test.ts`, `tests/ui/session-switcher.test.tsx`.

---

### Task 1: Startup Parallelization, Persistent Quota Cache & Render Hot-Path Fixes

**Files:**
- Modify: `src/store/state-dir.ts`
- Modify: `src/acp/quota.ts:51-60,239-325`
- Modify: `src/cli.ts:178-325`
- Modify: `src/store/session-store.ts:1075-1093`
- Modify: `src/ui/ChatStream.tsx:505-520,630-634`
- Test: `tests/acp/quota.test.ts`, `tests/cli-flags.test.ts`, `tests/store/session-store.test.ts`, `tests/ui/chat-stream.test.tsx`

**Interfaces:**
- Produces (`src/store/state-dir.ts`):
  - `resolveQuotaCachePath(env?: NodeJS.ProcessEnv, homeDir?: string): string` → `<stateDir>/quota-cache.json`
- Produces (`src/acp/quota.ts`):
  - `loadCachedQuotaSnapshot(filePath: string): QuotaSnapshot | null`
  - `saveCachedQuotaSnapshot(snapshot: QuotaSnapshot, filePath: string): void`
  - `QuotaManagerOptions.cacheFilePath?: string`

- [ ] **Step 1: Write failing tests for quota cache, parallel startup, and badge-emit throttling**

1. In `tests/acp/quota.test.ts`:
   - `saveCachedQuotaSnapshot` writes `0o600` file inside `0o700` dir with no `.tmp` leftovers; `loadCachedQuotaSnapshot` round-trips valid `QuotaSnapshot`.
   - `loadCachedQuotaSnapshot` returns `null` for missing file, invalid JSON, missing `fetchedAt`, empty `groups`, or non-finite `usedPercent` (Review Focus #1).
   - `QuotaManager` with `cacheFilePath`:
     - Hydrates cached snapshot synchronously on construction when `quotaEnabled: true` so `getState().snapshot` is non-null before `start()` finishes.
     - Persists new snapshot to `cacheFilePath` after a successful probe.
     - Does NOT hydrate cached snapshot when `quotaEnabled: false` (Review Focus #1).
     - Survives corrupt cache file without throwing.
2. In `tests/cli-flags.test.ts`:
   - Verify `main()` starts `quotaManager.start()` **before** `client.start()` resolves (assert order: `quota.start` called while `client.start` promise is still pending) and runs `checkAgyAvailability` + `resolveWorkspaceRoot` in parallel.
3. In `tests/store/session-store.test.ts`:
   - Verify rapid `agent_message_chunk` updates on an already-`working` session do NOT fire `subscribeBadges` listeners (badge did not change), while status/title changes still fire `subscribeBadges`.
4. In `tests/ui/chat-stream.test.tsx`:
   - Verify `ChatStream` is memoized and updates cleanly when `activeTurn` streams while historical `entries` stay unchanged.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run tests/acp/quota.test.ts tests/cli-flags.test.ts tests/store/session-store.test.ts tests/ui/chat-stream.test.tsx`
Expected: FAIL on missing exports / ordering assertions / unexpected badge emissions.

- [ ] **Step 3: Implement quota cache, parallel startup, and render hot-path fixes**

- `src/store/state-dir.ts`: export `resolveQuotaCachePath(env = process.env, homeDir?: string): string` returning `path.join(resolveStateDir(env, homeDir), "quota-cache.json")`.
- `src/acp/quota.ts`:
  - Implement `loadCachedQuotaSnapshot(filePath: string): QuotaSnapshot | null` validating `fetchedAt` (finite positive number), non-empty `groups[]`, and valid finite `remainingFraction`/`usedFraction`/`usedPercent` (`0..100`) and `resetTime` (`string | null`) on every bucket.
  - Implement `saveCachedQuotaSnapshot(snapshot: QuotaSnapshot, filePath: string): void` with `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })` + `O_EXCL` `0o600` temp file + `fs.renameSync` (matching `saveLocalConfig`).
  - In `QuotaManager`: accept `cacheFilePath?: string`; in constructor, if `enabled && cacheFilePath`, hydrate `state.snapshot = loadCachedQuotaSnapshot(cacheFilePath)`; in `refresh()`, after `result.ok`, call `saveCachedQuotaSnapshot(result.snapshot, this.cacheFilePath)` inside `try { ... } catch {}` so disk failures never break quota state.
- `src/cli.ts`:
  - Run `const [availability, workspaceRoot] = await Promise.all([checkAvailability(), resolveRoot(process.cwd())]);` before early-returning on `!availability.ok`.
  - Pass `cacheFilePath: resolveQuotaCachePath(env)` to `new QuotaManager(...)`.
  - Call `quotaManager.start()` immediately after constructing `quotaManager` and `client` (before `await client.start()`), so `agy usage --json` runs in parallel with `agy acp` boot and `createSession()`. (Remove the late `quotaManager.start()` after `renderApp()`.)
- `src/store/session-store.ts`:
  - In `commitSession`, move `this.scheduleBadgeEmit()` inside `if (badgeChanged) { this.invalidateBadges(); this.scheduleBadgeEmit(); }`.
- `src/ui/ChatStream.tsx`:
  - Wrap `linkOptions` in `useMemo(() => ({ workspaceRoot, hyperlinksEnabled: hyperlinksEnabled ?? supportsHyperlinks() }), [workspaceRoot, hyperlinksEnabled])` so `memo(TranscriptEntryView)` actually skips re-rendering historical entries during streaming.
  - Export `ChatStream = memo(function ChatStream(...) { ... })`.

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/store/state-dir.ts src/acp/quota.ts src/cli.ts src/store/session-store.ts src/ui/ChatStream.tsx tests/acp/quota.test.ts tests/cli-flags.test.ts tests/store/session-store.test.ts tests/ui/chat-stream.test.tsx
git commit -m "perf: parallelize startup, cache quota snapshot, and fix ChatStream memoization"
```

---

### Task 2: Cleaner Status Bar with Active-Pool Quota Ring & Auto-Compact Context %

**Files:**
- Modify: `src/ui/quota-format.ts:77-120`
- Modify: `src/ui/StatusLine.tsx:1-151`
- Modify: `src/ui/App.tsx:1004-1010`
- Test: `tests/ui/quota-ui.test.tsx`, `tests/ui/layout.test.tsx`

**Interfaces:**
- Produces (`src/ui/quota-format.ts`):
  - `formatQuotaRing(usedPercent: number): "○" | "◔" | "◑" | "◕" | "●"`
  - `formatStatusLineQuota(state: QuotaViewState | null | undefined, options?: { modelId?: string; now?: number }): { text: string; color?: "yellow" | "red"; dim: boolean } | null`
- Produces (`src/ui/StatusLine.tsx`):
  - `export const AUTO_COMPACT_WINDOW_TOKENS = 400_000;`
  - `computeAutoCompactPercent(contextUsage: ContextUsage): number`
  - `StatusLineProps`: `{ contextUsage: ContextUsage | null; modelId?: string; notice?: string | null; quotaState?: QuotaViewState | null; turnUsage?: TurnUsage | null }` (keep `turnUsage?` optional for non-breaking callers if needed, but do not render it)

- [ ] **Step 1: Write failing tests for quota ring, active-pool filtering, and auto-compact StatusLine**

1. In `tests/ui/quota-ui.test.tsx`:
   - `formatQuotaRing`: `0 → "○"`, `1 → "◔"`, `37 → "◔"`, `38 → "◑"`, `62 → "◑"`, `63 → "◕"`, `94 → "◕"`, `95 → "●"`, `100 → "●"`.
   - `formatStatusLineQuota`:
     - With `modelId: "gemini-4-neon-high"` → renders only Gemini pool with ring: `{ text: "◔ Gem 2%", dim: false }` (never includes Claude).
     - With `modelId: "gemini-pro-orchestrator-neon"` → selects Gemini pool.
     - With `modelId: "claude-opus-5-5-medium"` → renders only Claude pool: `{ text: "○ Claude 0%", dim: false }` (never includes Gem).
     - With unknown/missing `modelId` (Review Focus #2) → falls back to the single group with highest `usedPercent` (never shows both pools at once).
     - Weekly bucket higher than 5h → appends `(wk)` and uses weekly `%` for ring & color (`yellow` at 80–94%, `red` at `>= 95%`, `dim: true` when `> QUOTA_STALE_MS`).
     - Returns `null` when disabled, `too_old`, or no snapshot.
2. In `tests/ui/layout.test.tsx`:
   - `computeAutoCompactPercent`:
     - `{ used: 40_000, size: 1_048_576 }` → `10` (40k / 400k, NOT 40k / 1M).
     - `{ used: 50_000, size: 200_000 }` → `25` (respects smaller model window `< 400K`, Review Focus #2).
     - `{ used: 100, size: 0 }` → `0` (safe zero guard, Review Focus #2).
   - `StatusLine` render assertions:
     - Does **not** render `"Turn:"`.
     - Renders left rotating concise hint (or transient `notice`), and right `Ctx: 10%` (or `Ctx: —` when `contextUsage === null`) plus active-pool quota ring when `quotaState` is present.
     - Update the existing layout assertions in `tests/ui/layout.test.tsx` (`expect(statusLine).not.toContain("Turn:")`, `expect(statusLine).toContain("Ctx:")`, `expect(statusLine).toContain("← sessions")`).

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run tests/ui/quota-ui.test.tsx tests/ui/layout.test.tsx`
Expected: FAIL on missing `formatQuotaRing`, `computeAutoCompactPercent`, and `"Turn:"` still appearing.

- [ ] **Step 3: Implement active-pool ring and clean `StatusLine`**

- `src/ui/quota-format.ts`:
  - Export `formatQuotaRing(usedPercent: number)`: clamp `0..100`; `0 → "○"`, `<= 37 → "◔"`, `<= 62 → "◑"`, `<= 94 → "◕"`, else `"●"`.
  - Update `formatStatusLineQuota(state, options = {})`:
    - Determine target group from `options.modelId`:
      - `/claude|opus|sonnet|haiku|fable|gpt/i.test(modelId)` → find group matching `/claude|gpt|3p/i`.
      - `/gemini|orchestrator/i.test(modelId)` → find group matching `/gemini/i`.
      - Fallback (or if target group absent): pick the group whose `pickBucket(group)` has the highest `usedPercent`.
    - Format `${formatQuotaRing(picked.bucket.usedPercent)} ${shortGroupName(group.name)} ${picked.bucket.usedPercent}%${picked.weekly ? " (wk)" : ""}` with `yellow` (`>= 80`), `red` (`>= 95`), `dim` (`now - fetchedAt > QUOTA_STALE_MS`).
- `src/ui/StatusLine.tsx`:
  - Export `AUTO_COMPACT_WINDOW_TOKENS = 400_000` and `computeAutoCompactPercent(contextUsage)`.
  - Trim `STATUS_HINTS` to concise shortcuts (`"← sessions · /help · Ctrl+C×2 exit"`, `"/model · /mode · /thought · Esc cancel"`, `"/usage · /quota · /context · /clear"`).
  - Render 2-column row (`justifyContent="space-between"`):
    - Left (`flexShrink={1} overflow="hidden"`): `notice ?? STATUS_HINTS[hintIndex]`.
    - Right (`flexShrink={0}`): optional quota ring segment (dropped only if narrow terminal can't fit `Ctx:` + quota) + `Ctx: ${pct}%` (or `Ctx: —`, yellow `>= 80%`, red `>= 95%`).
  - Remove `formatTurnUsage` and `"Turn: …"`.
- `src/ui/App.tsx`:
  - Pass `modelId={activeSession.modelId}` to `<StatusLine />`.

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/ui/quota-format.ts src/ui/StatusLine.tsx src/ui/App.tsx tests/ui/quota-ui.test.tsx tests/ui/layout.test.tsx
git commit -m "feat(ui): declutter status bar with active-pool quota ring and 400k context %"
```

---

### Task 3: Fix Image Attachment Bugs & Debug Log Base64 Elision (`BUGS_OPEN` #1–#8, #14)

**Files:**
- Modify: `src/types/acp.ts:73-91`
- Modify: `src/input/clipboard.ts:1-20`
- Modify: `src/input/image-path.ts:1-90`
- Modify: `src/acp/client.ts:1-40,768-785`
- Modify: `src/acp/debug-log.ts:60-76`
- Modify: `src/store/session-store.ts:658-677`
- Modify: `src/ui/PromptInput.tsx:55-65,280-330,410-425,505-560`
- Modify: `src/ui/App.tsx:496-516,635-655,868-878`
- Test: `tests/input/image-path.test.ts`, `tests/ui/prompt-images.test.tsx`, `tests/acp/client.test.ts`, `tests/store/session-store.test.ts`, `tests/acp/debug-log.test.ts`, `tests/ui/app-integration.test.tsx`

**Interfaces:**
- Produces (`src/input/clipboard.ts`, re-exported from `src/acp/client.ts` & `src/ui/PromptInput.tsx`):
  - `export const IMAGES_UNSUPPORTED_MESSAGE = "Images aren't supported by this agy version";`
- Produces (`src/input/image-path.ts`):
  - `export function detectImageMimeType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null`
  - `imageFromPastedText(text: string, options?: { cwd?: string; home?: string; imagesSupported?: boolean }): PromptImage | null`
- Produces (`src/acp/debug-log.ts`):
  - `export function redactDebugPayload(payload: unknown): unknown`

- [ ] **Step 1: Write failing tests covering `BUGS_OPEN` #1–#8 and #14**

1. `tests/input/image-path.test.ts` (#4, Review Focus #3):
   - `detectImageMimeType` identifies PNG (`89 50 4E 47 0D 0A 1A 0A`), JPEG (`FF D8 FF`), WebP (`RIFF....WEBP`), and returns `null` for plain text / truncated headers.
   - `imageFromPastedText` with `{ imagesSupported: false }` on an existing `.png` throws `ClipboardImageError(IMAGES_UNSUPPORTED_MESSAGE)` **without** calling `fs.readFileSync` (spy on `fs.readFileSync` to assert 0 calls).
   - A `.png` file containing JPEG magic bytes attaches with `mimeType: "image/jpeg"`; a `.png` file containing plain text throws `ClipboardImageError` mentioning invalid image.
2. `tests/ui/prompt-images.test.tsx` (#1, #2, #4, Review Focus #4):
   - **Late clipboard read (#1):** start a deferred `readClipboardImage()` on Ctrl+V; clear the input (or submit, or unmount) before resolving; resolve the deferred promise → assert no `[Image #1]` chip is revived in the box.
   - **Empty bracketed paste (#2):** deliver an empty bracketed paste (`\x1b[200~\x1b[201~`) → triggers `readClipboardImage` and attaches `[Image #1]` (or reports `IMAGES_UNSUPPORTED_MESSAGE` when unsupported).
   - **Unsupported pasted path (#4):** pasting an image path when `imagesSupported: false` emits `IMAGES_UNSUPPORTED_MESSAGE` and inserts the path as plain text without reading the file.
3. `tests/acp/client.test.ts` (#3):
   - `sendPrompt` with an image during crash recovery waits for `waitForRecovery()` **before** checking `imagePromptsSupported`, so if the respawned agy advertises `image: true` (or `image: false`) the post-recovery capability is used.
4. `tests/ui/app-integration.test.tsx` (#5, #6, Review Focus #4):
   - Submitting `[Image #1] /etc/hosts explain` calls `client.sendPrompt` with the image instead of showing `"Unknown command"` (#5).
   - Submitting `/usage [Image #1]` sets a warning banner `"Images can't be attached to slash commands."` instead of silently dropping the image (#5).
   - On the no-session screen (`activeSession === null`), pressing Ctrl+V with `imagesSupported: false` surfaces `IMAGES_UNSUPPORTED_MESSAGE` via the error banner (#6).
5. `tests/store/session-store.test.ts` (#7):
   - Replaying `user_message_chunk` with `{ type: "image", data: "...", mimeType: "image/png" }` (alone or alongside text chunks) appends `[Image #1]` (and `[Image #2]` for a second image in the same user turn) so resumed image-only prompts remain visible in the transcript.
6. `tests/acp/debug-log.test.ts` (#8):
   - `createDebugLogger({ enabled: true }).log("out", { prompt: [{ type: "image", mimeType: "image/png", data: "AAAA".repeat(1000) }] })` writes `"[4000 chars base64 omitted]"` instead of the raw base64 string, without mutating the caller's object.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run tests/input/image-path.test.ts tests/ui/prompt-images.test.tsx tests/acp/client.test.ts tests/store/session-store.test.ts tests/acp/debug-log.test.ts tests/ui/app-integration.test.tsx`
Expected: FAIL on all newly added assertions.

- [ ] **Step 3: Implement fixes for `BUGS_OPEN` #1–#8 and #14**

- `src/types/acp.ts`: move `/** Tool-call content shown in the permission modal (ACP toolCall.content). */` from above `PromptImage` to above `PermissionContent`.
- `src/input/clipboard.ts`: export `IMAGES_UNSUPPORTED_MESSAGE = "Images aren't supported by this agy version"`; re-export it from `src/acp/client.ts` and alias `IMAGES_UNSUPPORTED_NOTICE = IMAGES_UNSUPPORTED_MESSAGE` in `src/ui/PromptInput.tsx` (#14).
- `src/input/image-path.ts`:
  - Export `detectImageMimeType(bytes: Uint8Array)`.
  - In `imageFromPastedText(text, options)`: after `stat.isFile()`, if `options.imagesSupported === false`, throw `new ClipboardImageError(IMAGES_UNSUPPORTED_MESSAGE)` before reading any bytes; otherwise check size cap, read buffer, verify `const detected = detectImageMimeType(buf)`, throw `ClipboardImageError` if `null`, and return `{ data: buf.toString("base64"), mimeType: detected }` (#4).
- `src/ui/PromptInput.tsx`:
  - Add `clipboardGenRef = useRef(0)` and `mountedRef = useRef(true)` (set `false` on unmount via `useEffect`). Bump `clipboardGenRef.current += 1` inside `clear()` and on prompt submit/picker open.
  - Extract `triggerClipboardImageRead()` capturing `const gen = clipboardGenRef.current`; ignore resolution/rejection if `!mountedRef.current || gen !== clipboardGenRef.current` (#1).
  - In `usePaste((text) => { if (text.length === 0) { triggerClipboardImageRead(); return; } insertPastedText(text); })` (#2).
  - In `insertPastedText`: pass `{ imagesSupported }` to `imageFromPastedText` so unsupported `agy` triggers `onAttachError` without reading the file (#4).
- `src/acp/client.ts`:
  - In `sendPrompt`, move `if (images.length > 0 && !this.imagePromptsSupported) { throw new Error(IMAGES_UNSUPPORTED_MESSAGE); }` to right after `await this.waitForRecovery();` (#3).
- `src/ui/App.tsx`:
  - In `handleSubmitPrompt`: parse `const slash = parseSlashCommand(attachments?.displayText ?? text);`. If `slash !== null && (attachments?.images?.length ?? 0) > 0`, call `setBannerError("Images can't be attached to slash commands."); return;` (#5).
  - On the no-session `<PromptInput />` (`App.tsx:868`), pass `imagesSupported={client.supportsImagePrompts?.() ?? false}`, `onAttachError={setBannerError}`, and `{...(readClipboardImage ? { readClipboardImage } : {})}` (#6).
- `src/store/session-store.ts`:
  - In `applySessionUpdate` (`user_message_chunk`): handle `u.content.type === "image"` by counting existing `[Image #N]` occurrences in `turn.text` and appending `[Image #${nextIndex}]` (space-separated if `turn.text` is non-empty and doesn't end with whitespace) (#7).
- `src/acp/debug-log.ts`:
  - Export `redactDebugPayload(payload: unknown): unknown` and use a `JSON.stringify` replacer in `log()` so any object with `type === "image"` and `typeof data === "string"` logs `data: "[<len> chars base64 omitted]"` without mutating the input (#8).

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/types/acp.ts src/input/clipboard.ts src/input/image-path.ts src/acp/client.ts src/acp/debug-log.ts src/store/session-store.ts src/ui/PromptInput.tsx src/ui/App.tsx tests/input/image-path.test.ts tests/ui/prompt-images.test.tsx tests/acp/client.test.ts tests/store/session-store.test.ts tests/acp/debug-log.test.ts tests/ui/app-integration.test.tsx
git commit -m "fix(images): harden clipboard races, magic-byte MIME, resume, and debug redaction"
```

---

### Task 4: Fix Forward Delete, Modal Ctrl+C, Hyperlinks, `sessions.json` Races & Failed Close (`BUGS_OPEN` #9–#13)

**Files:**
- Modify: `src/ui/PromptInput.tsx:497-504`
- Modify: `src/ui/AskQuestionPicker.tsx:1-35,85-95`
- Modify: `src/ui/App.tsx:303-331,430-463,972-979`
- Modify: `src/ui/terminal.ts:70-100`
- Modify: `src/store/local-session-meta.ts:131-193`
- Test: `tests/ui/prompt-images.test.tsx`, `tests/ui/ask-question-picker.test.tsx`, `tests/ui/app-integration.test.tsx`, `tests/ui/terminal.test.ts`, `tests/store/local-session-meta.test.ts`, `tests/ui/session-switcher.test.tsx`

**Interfaces:**
- Produces (`src/ui/AskQuestionPicker.tsx`):
  - `export interface AskQuestionPickerHandle { clearOther(): boolean }`
  - `AskQuestionPickerProps.ref?: React.Ref<AskQuestionPickerHandle>`

- [ ] **Step 1: Write failing tests covering `BUGS_OPEN` #9–#13**

1. `tests/ui/prompt-images.test.tsx` (#9, Review Focus #5):
   - Typing `"abc"`, moving left twice (cursor on `"b"`), and sending Forward Delete (`\x1b[3~`) deletes `"b"` → `"ac"` (cursor remains at index 1); sending Forward Delete at the end of input is a no-op.
   - Moving cursor onto an `[Image #1]` chip and sending `\x1b[3~` removes the chip and its attached image; sending `\x1b[3~` immediately *after* the chip does NOT remove the chip.
2. `tests/ui/ask-question-picker.test.tsx` & `tests/ui/app-integration.test.tsx` (#10, Review Focus #5):
   - With a draft typed in `PromptInput` and `/model` picker (or `PermissionModal` or `SessionSwitcher`) open, pressing Ctrl+C arms the exit notice and does **not** wipe the draft behind the overlay.
   - With `AskQuestionPicker` open and `"Other"` text typed, the first Ctrl+C clears `"Other"` (without wiping the background prompt draft or arming exit); a subsequent Ctrl+C on empty `"Other"` arms exit.
3. `tests/ui/terminal.test.ts` (#11):
   - `supportsHyperlinks({ COLORTERM: "truecolor" })` returns `false` (no longer assumes OSC 8 from truecolor alone).
   - `supportsHyperlinks({ WT_SESSION: "1" })`, `{ KITTY_WINDOW_ID: "1" }`, `{ VTE_VERSION: "5000" }`, `{ TERM_PROGRAM: "WezTerm" }`, `{ FORCE_HYPERLINK: "1" }` return `true`; `NO_HYPERLINKS: "1"` and `TERM: "dumb"` return `false`.
4. `tests/store/local-session-meta.test.ts` (#12, Review Focus #5):
   - Create two `createLocalSessionMetaStore(filePath)` instances `storeA` and `storeB`. `storeA.setSessionTitleOverride("s-1", "Alpha")`, then `storeB.setSessionColorOverride("s-2", "green")`, then `loadSessionMeta(filePath)` contains **both** `s-1: { title: "Alpha" }` and `s-2: { color: "green" }`. Clearing a color on `s-2` via `storeB` preserves `s-1` written by `storeA`.
5. `tests/ui/session-switcher.test.tsx` (or `tests/ui/app-integration.test.tsx`) (#13):
   - When `client.closeSession` rejects while the switcher is open and `loadingPast` was `true` (e.g. initial `listSessions` was still pending when `handleCloseSession` bumped `listRequestSeqRef`), the failed close resets `loadingPast` to `false` (or refreshes) so Home never stays stuck on `"Loading past sessions…"`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run tests/ui/prompt-images.test.tsx tests/ui/ask-question-picker.test.tsx tests/ui/app-integration.test.tsx tests/ui/terminal.test.ts tests/store/local-session-meta.test.ts tests/ui/session-switcher.test.tsx`
Expected: FAIL on all newly added assertions.

- [ ] **Step 3: Implement fixes for `BUGS_OPEN` #9–#13**

- `src/ui/PromptInput.tsx` (#9):
  - Split `if (key.backspace || key.delete)` into:
    - `if (key.backspace)`: if `current.cursor > 0`, `commitState(deleteCharAt(current, current.cursor - 1))`.
    - `if (key.delete)`: if `current.cursor < current.value.length`, `commitState(deleteCharAt(current, current.cursor))`.
- `src/ui/AskQuestionPicker.tsx` & `src/ui/App.tsx` (#10):
  - In `AskQuestionPicker`, track `otherTextRef` alongside `otherText` and expose `useImperativeHandle(ref, () => ({ clearOther: () => { if (otherTextRef.current.length === 0) return false; otherTextRef.current = ""; setOtherText(""); return true; } }), [])`.
  - In `App.tsx`, hold `askQuestionRef = useRef<AskQuestionPickerHandle>(null)` and compute `const overlayOpen = switcherOptions !== null || activePicker !== null || pendingPermission !== null || pendingAskQuestions !== null;` (stored in a ref or accessible inside the Ctrl+C `useInput` handler):
    - If `pendingAskQuestions !== null`: if `askQuestionRef.current?.clearOther()`, `disarmExit(); return;`; else fall through to exit arm/exit (do NOT clear `promptInputRef`).
    - Else if `!overlayOpen`: if `promptInputRef.current?.clear()`, `disarmExit(); return;`.
    - Else (other overlay open): skip `promptInputRef.current?.clear()` and run double-Ctrl+C exit arm/exit.
- `src/ui/terminal.ts` (#11):
  - Delete lines 95–98 (`COLORTERM === "truecolor" || "24bit"` check) from `supportsHyperlinks()`.
- `src/store/local-session-meta.ts` (#12):
  - In `createLocalSessionMetaStore`, before mutating in `updateEntry` and `setSessionColorOverride(..., undefined)`, reload `const latest = loadSessionMeta(filePath)` and merge the single-session patch onto `latest`, save `nextMap`, and set `currentMap = nextMap`.
- `src/ui/App.tsx` (#13):
  - In `SessionSwitcherOverlay.handleCloseSession`: inside `.catch(...)`, if `mountedRef.current`, call `setLoadingPast(false)` (or `void refreshPastSessions()` in `.finally` so the list reconciles even after a close error and `loadingPast` always settles to `false`).

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/ui/PromptInput.tsx src/ui/AskQuestionPicker.tsx src/ui/App.tsx src/ui/terminal.ts src/store/local-session-meta.ts tests/ui/prompt-images.test.tsx tests/ui/ask-question-picker.test.tsx tests/ui/app-integration.test.tsx tests/ui/terminal.test.ts tests/store/local-session-meta.test.ts tests/ui/session-switcher.test.tsx
git commit -m "fix(ui,store): forward delete, modal Ctrl+C, hyperlinks, sessions.json merge, and close recovery"
```

---

### Task 5: Docs Sync & Full Build Verification

**Files:**
- Modify: `docs/superpowers/plans/BUGS_OPEN.md`
- Modify: `docs/superpowers/plans/BUGS_FIXED.md`
- Modify: `docs/superpowers/plans/PROJECT_SCOPE.md`
- Modify: `docs/superpowers/plans/ROADMAP.md`
- Delete: `docs/superpowers/plans/BATCH_4_PLAN.md` (once all tasks above are committed, keeping the plans folder clean)

- [ ] **Step 1: Update project docs to reflect Batch 4**

- `BUGS_FIXED.md`: add `## Batch 4 — Speed, Clean Status Bar & Open Bugs` table with commits for Tasks 1–4 (moving `BUGS_OPEN.md` #1–#14 into history).
- `BUGS_OPEN.md`: remove #1–#14, leaving only #15 (`ConfigPicker` overflow, targeted by Batch 5) and `## Not yet verified`.
- `PROJECT_SCOPE.md`: update `Status line` (no `Turn:`, active-pool circular quota ring, 400K auto-compact context `%`), `Quota` (`quota-cache.json` + parallel startup probe), `Debug log` (base64 image redaction), `Session names and colors` (read-merge-write `sessions.json`), and `Layout` (`supportsHyperlinks` without `COLORTERM`).
- `ROADMAP.md`: move Batch 4 under `Already Done` linking to `BUGS_FIXED.md`.
- Remove `docs/superpowers/plans/BATCH_4_PLAN.md`.

- [ ] **Step 2: Run full verification suite**

Run: `npm test && npx tsc --noEmit && npm run build`
Expected: Full vitest suite passes, `tsc --noEmit` exits 0, `npm run build` exits 0.

- [ ] **Step 3: Commit**

```bash
git add -A docs/superpowers/plans/
git commit -m "docs: record Batch 4 completion and sync scope, roadmap, and bug lists"
```
