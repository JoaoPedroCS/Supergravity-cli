# Supergravity: open improvement points

Reviewed on 10 December 2026 against the two other terminal UIs built for `agy`, then trimmed on 11 December 2026 against master at `3b22c07`. Items that master already implements, or that the owner has settled, were removed (see the end of this file). The rival facts below were not re-checked after the review.

| Short name | Project | Commit reviewed | Stack | Licence |
|---|---|---|---|---|
| **Rust TUI** | [jswysnemc/agy-tui](https://github.com/jswysnemc/agy-tui) | `9aa3d04` | Rust, ratatui | AGPL-3.0 |
| **OpenTUI** | [Deepanshu-Khokhar/agy-tui](https://github.com/Deepanshu-Khokhar/agy-tui) | `4ec6733` | Bun, Solid, OpenTUI | No licence file |

When you carry out an item, move it into a shipped batch in `ROADMAP.md`, record the behavior in `PROJECT_SCOPE.md`, and delete it here. Delete this file when it is empty.

## Summary

1. **Ship it.** The Rust TUI has downloadable builds for five platforms. Supergravity has to be cloned and built (B1, B5).
2. **Give parallel sessions their own worktrees (C1).** This is the largest hole in the headline feature, and it matters more now that the orchestrator runs parallel builders in one folder. The Rust TUI offers worktrees only for its spawned workers, so doing it for ordinary sessions would put Supergravity ahead.
3. **Close the everyday-comfort gaps** (launch options, light theme, finished-turn alerts, a better resume picker).

### How to read this

- **Reproduced**: triggered in the built app, using a scripted stand-in for `agy`.
- **Code**: confirmed by reading the source.
- **Effort** is an estimate: S is under half a day, M is one to three days, L is a week or more.

### Limits of the review

- Nothing was tested against the real `agy`, because the reviewer had no login.
- The rivals were compared from source and docs. Neither was run.
- macOS and Windows were not tested.

---

## 1. Where you stand against the other agy TUIs

| Capability | Supergravity | Rust TUI | OpenTUI |
|---|---|---|---|
| Parallel live sessions | **Yes** | Yes | No, one at a time |
| Worktree isolation | No | Workers only | No |
| Account quota | **Yes** | No | No |
| Fork a session | **Yes** | No | No |
| Add extra folders | **Yes** | No | No |
| Recover sessions after `agy` crashes | **Yes** | Not found | No, shows an error |
| Usage stats over time | **Yes** | No | No |
| `NO_COLOR` support | **Yes** | No | No |
| Prompt queue while busy | Yes | Yes, plus "steer" mode | No |
| Image input | Yes | Yes | No |
| Full command shown before approval | Yes | Shows raw input | No, title only |
| Queued approvals | **Yes** | No | No |
| Long pastes folded | Yes | Yes | No |
| Rejects unknown flags | Yes | Yes | Yes |
| One-key approve or reject | No | `y` / `n` | `a` / `A` / `d` / `D` |
| External editor | No | `Ctrl+G` | No |
| Resume from the command line | No | `--resume <id>` | `-c`, `-r <id>` |
| Choose the working folder | No | `--cwd`, `/new <dir>` | Uses the current folder |
| Themes | One dark palette with per-model accents | 14, three of them light, plus custom | 10, one of them light |
| Git branch shown | No | Yes | No |
| Per-turn speed and cache stats | No | Partial | **Yes** |
| Inline images, Mermaid, LaTeX | No | **Yes** | No |
| Other ACP agents | No | **Yes**, `--cmd` | No |
| Multi-agent orchestration | Yes, opt-in (batch 21) | **Yes** | No |
| Offline demo mode | No | **Yes** | No |
| Prebuilt downloads | No | **Yes**, five targets | No |
| Screenshots in README | No | No | **Yes** |
| CI platforms | **Linux, macOS, Windows** | Linux, macOS, Windows | Linux |
| Automated tests | **About 1,750 cases** (507 `it` blocks) | 199 | Smaller suite, about 3,800 lines |

**Reading it:** Supergravity leads on session management, account visibility and test depth. It trails on getting started, everyday input comfort and isolation.

---

## 2. Priority list

| ID | Improvement | Priority | Effort | Evidence |
|---|---|---|---|---|
| [B1](#b1-publish-to-npm) | Publish to npm with releases | P1 | S | Confirmed |
| [B2](#b2-support-node-22) | Support Node 22 | P1 | S | Reproduced |
| [B3](#b3-launch-options) | Launch options (`--resume`, `--cwd`, ...) | P1 | M | Reproduced |
| [B4](#b4-respect-the-folder-you-launch-from) | Respect the launch folder | P1 | M | Reproduced |
| [B5](#b5-show-the-product-in-the-readme) | Screenshots, GIF, demo mode | P1 | M | Confirmed |
| [C1](#c1-worktree-per-session) | Worktree per session | P1 | L | Code |
| [C2](#c2-a-diff-view) | `/diff` view | P1 | L | Code |
| [C3](#c3-tell-people-when-work-finishes) | Alert when a turn finishes | P1 | S | Code |
| [C4](#c4-a-better-resume-picker) | Resume picker: newest first, time, scope | P1 | S | Code |
| [D1](#d1-light-terminals-are-hard-to-read) | Light theme | P1 | M | Measured |
| [D2](#d2-faster-approvals) | One-key approvals | P2 | S | Code |
| [D3](#d3-external-editor) | External editor | P2 | S | Code |
| [D4](#d4-per-turn-stats) | Per-turn stats | P2 | S | Code |
| [D5](#d5-git-branch-in-the-header) | Git branch in header | P2 | S | Code |
| [D7](#d7-inline-images-and-diagrams) | Inline images and diagrams | P3 | L | Code |
| [E2](#e2-track-agy-releases) | Track `agy` releases | P1 | M | Confirmed |

---

## 3. B: Getting people in the door

### B1. Publish to npm

**P1 · S**

`supergravity-cli` is not on npm (`README.md` still says "once published") and the repository has no tags or releases. Installing means clone, install, build and link. The Rust TUI offers Windows, Linux (x64, arm64) and macOS (arm64, x64) archives with checksums.

**Fix:**

- Publish `0.1.0` from a tagged GitHub Actions workflow, with npm provenance. `prepublishOnly` already runs typecheck, build and tests.
- Add a `CHANGELOG.md`. The roadmap batches are most of the content already.
- Drop declaration and source-map files from the package (`files` is just `dist`). At review time it was 387 files and 2.0 MB unpacked.
- Test `npx supergravity-cli` on a clean machine.

**Naming:** an unrelated `supergravity` package for Antigravity already exists on npm. Lead with `sgy` in headings and commands to reduce mix-ups.

### B2. Support Node 22

**P1 · S · Reproduced**

`package.json` requires Node `>=24` and CI runs only Node 24, but Ink 8 only needs 22. The built app started normally on Node 22.23.5, and the test-redesign measurements were taken on Node 22.

**Fix:** set `engines` to `>=22` and add Node 22 to the CI matrix.

### B3. Launch options

**P1 · M · Reproduced**

Unknown flags are now rejected (exit 2), but `parseCliFlags` (`src/cli.ts`) still knows only `--isolated`, `--process-per-session`, `--debug`, `--no-mouse`, `--help` and `--version`. There is no way to start in a given state:

| Add | Purpose | Who has it |
|---|---|---|
| `-c`, `--continue` | Reopen the latest session here | `agy`, OpenTUI |
| `-r`, `--resume <id>` | Reopen a given session | Rust TUI, OpenTUI; `agy` uses `--conversation` |
| `--cwd <dir>` | Choose the folder | Rust TUI |
| `--model`, `--effort`, `--mode` | Set up one launch | `agy` |
| `sgy "prompt"` | Start with a prompt | `agy -i` |

Node's built-in `util.parseArgs` covers this with no new dependency. Keep the exit-2 rule for unknown flags.

### B4. Respect the folder you launch from

**P1 · M · Reproduced**

`resolveWorkspaceRoot` (`src/acp/workspace.ts`) maps the launch folder to the enclosing git toplevel, and `src/cli.ts` uses that as the session folder. Launching from `packages/api` opens the session at the repository root, which gives the agent a wider scope than the user chose in a monorepo. OpenTUI uses the current folder.

**Fix:** separate two ideas that currently share one value.

- **Session folder:** where the user launched, or `--cwd`.
- **Project root:** the git root, used to group sessions in `/resume` and the Agents view.

Let `/new <dir>` open a session elsewhere, as the Rust TUI does. Offer a "start at repo root" setting for people used to the current behaviour.

### B5. Show the product in the README

**P1 · M**

This is a visual tool, and `README.md` has no screenshot, GIF or demo. OpenTUI's README shows five screenshots, rendered from its own test renderer against a fake agent, so no account details appear.

**Fix:**

- Put a short GIF at the top: two sessions running, one asks for approval, switch, approve.
- Add stills of the chat, Agents view, `/usage` and `/context`.
- Add `sgy --demo`, which replays a scripted session with no login. The Rust TUI has one. `tests/helpers/fake-agy.ts` is a good starting point, and the demo can also generate the screenshots.
- Add a short "Why not plain `agy`?" table. Be honest that `agy` has rewind, voice and a diff viewer.

---

## 4. C: Make parallel sessions the best in class

### C1. Worktree per session

**P1 · L · Code**

Parallel sessions, and the orchestrator's parallel builders, all work in the same folder. File locking is a non-goal, so two agents editing one file can overwrite each other. Nothing in `src/` creates a worktree today.

**Rivals:** the Rust TUI creates worktrees for workers it spawns, with a merge command and cleanup. Its docs show no such option for ordinary sessions. Outside the terminal, [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/README.md) offers one per thread.

**Suggested first version:**

1. `/new --worktree [name]`, plus a toggle in the `+ New session` picker.
2. Create the worktree in the state folder, on a branch such as `sgy/<name>`.
3. Show the branch and changed-file count on the session's row.
4. On close, offer **keep**, **merge** or **discard**. Never discard uncommitted work without asking.

**Watch for:** ignored files such as `.env` and `node_modules` won't exist in a new worktree. Offer an optional setup command, and say so in the UI. Check it against the "never create branches" expectations users may have: the branch is created in the user's repo, so it must be opt-in.

**Cheaper step now:** warn when two live sessions edit the same file. The paths of edit calls are already parsed.

**Done when:** two sessions can edit the same file at once, and both results survive.

### C2. A diff view

**P1 · L · Code**

Edits show inline previews of up to 8 lines, but there is no place to review everything. Native `agy` has [`/diff`](https://antigravity.google/docs/cli/reference/) for changes, turns and commits. Neither agy TUI has a full-screen review. (A related idea, clearer inline diffs, is Future Idea 3 in `ROADMAP.md`.)

**Suggested first version:** a full-screen list of changed files from `git diff`, with the selected file's diff beside it. Reuse `src/util/diff.ts` and the rendering in `permission-details.ts`.

**Later:** filter to the current session, and comment on a line to add it to the prompt.

This runs locally, so it needs nothing from `agy` and keeps the invariants intact.

### C3. Tell people when work finishes

**P1 · S · Code**

`use-attention.ts` rings the bell and sends the OSC 9 notification only when a *background* session reaches `waiting_approval` or `waiting_input`. Nothing signals that a long turn finished, or that the session on screen needs you while you are in another window. The Rust TUI has no turn-finished bell or desktop alert either.

**Fix:**

- Alert when any turn longer than about 30 seconds ends.
- Use terminal focus reporting (`?1004h`) to alert for the visible session only when the window is unfocused. This is the "Focus-aware bell" open decision in `ROADMAP.md`.
- Make the setting three-way: off, needs me, needs me and finished.

### C4. A better resume picker

**P1 · S · Code**

`/resume` now filters as you type with the fuzzy matcher, but it still shows only title and folder. `updatedAt` is fetched (`src/acp/session-lifecycle.ts`) and typed in `ResumePicker.tsx`, yet never shown or used for ordering.

**Fix:**

- Sort newest first and show relative time.
- `Tab` to switch between this project and all projects.
- An error state with `r` to retry when `session/list` fails (already listed under "Follow-ups" in `ROADMAP.md`).

---

## 5. D: Everyday comfort

### D1. Light terminals are hard to read

**P1 · M · Measured**

There is one truecolor palette, tuned for dark backgrounds. On white, most colours fall far below the 4.5:1 contrast that WCAG recommends for text (measured at review time):

| Colour | Used for | On black | On white |
|---|---|---|---|
| `#86EFAC` | Strings in code | 15.0 | **1.4** |
| `#5EEAD4` | File paths | 14.2 | **1.5** |
| `#4ADE80` | Added lines, success | 12.1 | **1.7** |
| `#FBBF24` | Approval box, warnings | 12.6 | **1.7** |
| `#F87171` | Removed lines, errors | 7.6 | **2.8** |
| `#E2F1FF` | Hydrogen accent | 18.3 | **1.2** |

The approval box is the one that matters most for safety. `ROADMAP.md` lists "Light, daltonized and background-aware palettes" as an open owner decision.

**Rivals:** the Rust TUI has three light themes and a transparent one. OpenTUI has one light theme.

**Fix:**

- Add a light `SemanticPalette` and light model accents.
- Detect the background with OSC 11, with a `theme: auto | dark | light` setting.
- Add a test that checks contrast for every text colour in both palettes.

Skip a 14-theme catalogue for now. Two correct palettes are worth more.

### D2. Faster approvals

**P2 · S · Code**

Approving takes arrows and Enter (`PermissionModal.tsx` handles only arrows and Enter). Native `agy` and the Rust TUI use `y` and `n`. OpenTUI separates once (`a`, `d`) from always (`A`, `D`). `ROADMAP.md` lists "Number keys in the permission modal" as an open decision.

**Fix:** use `y` for allow once, `n` for reject, and number keys for the rest. Match on the option's `kind`, not its position. The 250 ms Enter guard and the unarmed start with a draft already protect Enter, so apply the same guard to the letter keys.

### D3. External editor

**P2 · S · Code**

There is no way to write a long prompt in `$EDITOR`. Native `agy` and the Rust TUI both use `Ctrl+G`, which Supergravity uses for "send now". `ROADMAP.md` lists this under the open key-remap decisions, so the owner must first free `Ctrl+G` or pick another key.

### D4. Per-turn stats

**P2 · S · Code**

OpenTUI ends each reply with a line like this:

```text
Turn 3.2s   first text 420ms   96 out   30 tok/s avg   62.5% cache hit
```

Token counts are already received and stored in `stats.jsonl`. Showing duration and cache hits would suit the focus on quota. Follow OpenTUI's good rule: show "n/a" for anything `agy` did not report, never a guess. Show the line in `detailed` mode only.

### D5. Git branch in the header

**P2 · S · Code**

The header shows only the folder name. The Rust TUI shows the branch. It becomes essential once [C1](#c1-worktree-per-session) exists. Read `.git/HEAD` directly, handle worktrees (where `.git` is a file), and refresh after each turn.

### D7. Inline images and diagrams

**P3 · L · Code**

The Rust TUI draws images, Mermaid, LaTeX and SVG in the terminal. It looks impressive, but it accounts for several of that project's heavier dependencies. Supergravity now has five runtime dependencies (the ACP SDK, Ink, React, `string-width`, `wrap-ansi`), which is worth protecting.

If you do one piece, make it image previews through the Kitty protocol, so people can check what they pasted.

---

## 6. E: Engineering health

### E2. Track agy releases

**P1 · M**

The verified baseline is agy 1.5.25. A [third-party version tracker](https://www.turboai.dev/blog/antigravity-cli-versions) listed changes that affect the project:

| Version | Change | What to do |
|---|---|---|
| 1.5.25 | Advertises `autoReview` metadata for auto-approved calls | Re-check the "undocumented" ruling, then consider marking auto-approved calls |
| 1.5.26 | Default ACP mode accepts HTTP MCP servers | No action needed unless MCP servers are passed (the orchestrator passes `mcpServers: []`) |
| 1.5.27 | Audio, video and PDF prompts over ACP | Allow PDFs first, when `agy` advertises support |

The same tracker counts 104 releases between 1 June and 3 December, so manual checking won't hold.

**Fix:** turn the probe in the `ROADMAP.md` watch list into `npm run probe` (there is only `npm run bench` today). It should run the steps the watch list describes, save the result as a fixture, and print what changed since the last version.

---

## 7. What not to copy

| Rival feature | Why to skip it |
|---|---|
| **WeChat bridge** (Rust TUI) | A large area to maintain and secure. Supergravity already wraps `agy remote-control`. |
| **Third-party proxy on by default** (OpenTUI) | Its README says the proxy can see model requests and keep local history. The direct connection is a selling point. |
| **Reading `~/.gemini` for subagent progress** (Rust TUI) | It gives richer subagent views, but breaks the privacy invariant. |
| **A custom default agent** (OpenTUI) | Changes `agy`'s behaviour, which the invariants forbid. |
| **Support for every ACP agent** (Rust TUI) | Toad and T3 Code already do this with far more reach. Depth on `agy` is the niche. |

**Licences:** take ideas, not code. The Rust TUI is AGPL, so copying its code into this MIT project would bring AGPL obligations. OpenTUI has no licence file, so there is no stated permission to reuse it.

---

## 8. Suggested order

**Release 0.1: easy to install**

- [ ] B2 Node 22
- [ ] B5 GIF and screenshots
- [ ] B1 publish

**Release 0.2: easy to live in**

- [ ] B3 launch options
- [ ] B4 launch folder
- [ ] C3 finished alerts
- [ ] C4 resume picker
- [ ] D1 light theme
- [ ] D2 one-key approvals
- [ ] D3 external editor
- [ ] D5 git branch

**Release 0.3: the reason to switch**

- [ ] C1 worktree per session
- [ ] C2 diff view
- [ ] D4 per-turn stats
- [ ] E2 release probe

**Positioning once 0.3 is out:** *the safest way to run several `agy` sessions at once.* Queued approvals, isolated sessions and a direct connection would back that up, and neither agy TUI offers all three today.

---

## Removed on 11 December 2026

Already on master, verified in the source:

- **A1** session titles: `use-attention.ts` and the session store strip terminal controls (C0 and C1) before the OSC 9 alert and when titles are listed or saved.
- **A2** overlapping approvals: `PermissionBroker` keeps a FIFO queue per session with a position and length.
- **A3** accidental Enter: `PERMISSION_ENTER_GUARD_MS = 250`, and no option is selected while the prompt holds a draft.
- **A4** history: per-workspace cap of 500 with an overall ceiling, and `record()` re-reads the file before writing. (Concurrent writers can still race; `ROADMAP.md` lists asynchronous history writes as an open decision.)
- **A5** long pastes: pastes of 10 or more lines fold into `[Pasted N lines]` chips that expand verbatim on send, and the prompt height is capped at 40% of the terminal.
- **B3, partly:** unknown flags exit with code 2.
- **C4, partly:** `/resume` filters as you type.
- **E1** flaky test: the test was rewritten in the test redesign and no longer exists under that name.
- **E3** doc drift: the stale `AGENTS.md` entries and the `docs/plan/` paths are gone, and the roadmap now covers batches 1–21.

Settled or out of date:

- **A6** permission mode: the owner decided that `defaultMode` defaults to `auto` and applies only to new sessions (`PROJECT_SCOPE.md`).
- **D6** visual cleanups: the `[completed]` suffix is gone from tool rows and the settled reply label comes from `ChatEntryView`. Not re-checked in a live session.
- **"Postpone the orchestrator":** the orchestrator shipped as batch 21. The reason to isolate sessions (C1) now applies to its builders too.
