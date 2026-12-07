# Supergravity — Open Bugs (to fix)

These are the bugs still open after Batch 6 (fixed bugs are in `BUGS_FIXED.md`; scope and decisions are in `PROJECT_SCOPE.md`).

## Not yet verified
- Prompts whose first chip is an image (`[Image #1] /etc/hosts …`) send image blocks before the text block so the prompt never starts with `/x` text. Not verified live whether agy parses a `/command` from a text block that is not the first block (e.g. `[Image #1] /compact` could run an advertised agy command).
- Nothing has been smoke-tested against a real `agy acp` in a real terminal. That includes the alternate screen, resize, mascot rendering, Ctrl+V on Wayland/X11, dragging files in, and the mouse wheel.

## Parked after Batch 6 final review
- Permission modal long-title wrap: `permissionModalRows` in `src/ui/PermissionModal.tsx` assumes the title row never wraps; a long tool title on a terminal under about 65 columns overflows the frame by one row (content stays untruncated, the prompt row can be pushed off by one).
- Test gap: no test for non-empty `additionalDirectories` with the capability absent (`src/acp/session-lifecycle.ts`, `src/acp/client.ts`); code is correct, a regression could slip through.
- `reloadingSessions` guard in `src/acp/client.ts` is set before the `try`, so a throw in between would leak the guard and block later `/reload`; `warning` closure narrowing in `src/ui/app/use-agents-draft.ts`.

## Deferred minors (user-visible, from Batch 6 reviews)
- Agents view mounted with zero sessions pins selection to "new" even after sessions arrive (`src/ui/SessionSwitcher.tsx`, `selectedKey`).
- Selection resets to the first row after the new-session defaults picker closes (`src/ui/app/SessionsOverlay.tsx`).
- A failed `/fork` copy load leaves the agy-side fork behind with no local session (`src/acp/session-lifecycle.ts`).
- A second `/logout` after success re-sends `logout`; guard on `loggedOutMessage` (`src/ui/app/OverlayHost.tsx`, `src/ui/LogoutConfirm.tsx`).
- `⇄ remote` can stay stale after a failed post-start/stop status call (`src/acp/remote-control.ts`, `src/ui/StatusLine.tsx`).
- The activity dock collapses to its summary line whenever the full dock does not fit with subagents present, instead of windowing (`src/ui/ActivityDock.tsx`).
- `update_steps` checklist at `maxRows` 2-3 hides steps without a marker (`src/ui/TaskChecklist.tsx`).
