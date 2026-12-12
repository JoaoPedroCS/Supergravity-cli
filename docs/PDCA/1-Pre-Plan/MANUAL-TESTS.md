# Manual tests

Checks that need a person, a real `agy` or a real terminal. One line each: what to run, what to look for. Tick the box and write what you saw under **Notes**; a failure is a result. Remove a check once it passes and nothing depends on it.

## 0. Setup

- [ ] `git checkout master && git pull && npm install && npm run build && (command -v sgy || npm link)`; note `sgy --version` and `agy --version`.
- [ ] Back up settings: `cp ~/.local/state/supergravity/config.json ~/supergravity-config.backup.json`.

## 1. Orchestrator never delegates (0.2.1 diagnosis, real agy)

Why: with Custom Orchestrator (Planner Neon low, Builder Hydrogen low), 0 of 6 prompts delegated in 0.2.0 testing. 0.2.1 added the evidence (`--debug` `"mcp"` lines, footer `Orch:`, Status `Orchestrator:`); these runs decide the cause (see `PENDING.md` §1, "Orchestrator never delegates").

How: each run in a fresh folder, `cd "$(mktemp -d)" && sgy --debug`; after quitting, `ls -t ~/.local/state/supergravity/debug-*.jsonl | head -1`. Note per step: log file, footer `Orch:` text, Status tab `Orchestrator:` line (`/config` → Status).

- [ ] **Probe (no agy):** `npm run build && npm run probe:mcp` → `PASS`; on `FAIL` copy the output.
- [ ] **1. Mid-session pick:** `←` → `+ New session` (normal model) → `/model` → Custom Orchestrator → `Enter` → notice `applies to new sessions`, no builder count.
- [ ] **2. Path B:** `←` → `+ New session` → Custom Orchestrator; wait 10 s → footer and Status line.
- [ ] **3. Path C:** `/model` → Custom Orchestrator → `s` (save as default) → `/new` → footer and Status line.
- [ ] **4. Tool list:** path B, send `List every tool you can call, with its exact name.` → is `delegate_task` named, and how?
- [ ] **5. Six prompts:** one fresh folder and path B session each; note delegated (Builder appears), native `◇` subagent, result correct.
- [ ] **6. Explicit:** path B, `Use delegate_task to have a Builder write hello.txt.` → Builder started? error? `hello.txt` exists?
- [ ] **7. Other tier:** steps 5 and 6 with Hydrogen high as Planner (skip if not offered).
- [ ] **8. Only if step 2 never reached `connected`/`delegate_task listed`:** rerun `npm run probe:mcp`, copy the output.

Prompts for step 5 (keep the same wording for the after-fix run):
1. `Write a script that counts the words in every .txt file in this folder.`
2. `Create a README.md and a package.json for a to-do app.`
3. `Build a Node CLI that converts Celsius to Fahrenheit, with tests.`
4. `Research the differences between TCP and UDP and save the result to notes.md.`
5. `Write a bash script that backs up this folder into a zip named with today's date.`
6. `Write a script that reads a CSV file and prints the top 5 rows.`

| Prompt | Planner | Log | Delegated? | Native `◇`? | Correct? |
|---|---|---|---|---|---|
| 1–6, hello.txt | Neon low | | | | |
| 1–6, hello.txt | Hydrogen high | | | | |

- [ ] **After the fix (M4):** repeat steps 2, 5 and 6 with the same prompts → target 4 of 6 delegated, step 6 delegates.
- [ ] **Routing count:** 10 delegation-worthy prompts in Custom Orchestrator → count `delegate_task` vs native `invoke_subagent` (no pass mark).

Notes:

## 2. 0.3.0 checks (real agy)

- [ ] **`/view` collision:** `sgy --debug`, start a session → `available_commands_update` in the log has no `view`.
- [ ] **Long failing run:** ask agy to run `seq 1 300; false` → collapsed row shows the first line and the end; `/view` reaches line 300.
- [ ] **Late `@` match:** repo with >10,000 files (`mkdir big && cd big && git init && seq -f 'f%g.txt' 10001 | xargs touch && touch z-last.ts && git add . && git commit -qm x`), `sgy`, type `@z-last` → `z-last.ts` offered.
- [ ] **Shared tag:** two sessions in one checkout (main, then a subfolder) → both rows `⚠ shared`; a session in a linked worktree (`git worktree add ../wt`) → not shared.
- [ ] **Narrow Agents view:** at 40 columns the branch drops first, the tag shortens to `⚠`, never disappears.
- [ ] **Windows checkouts:** same shared-tag check in Windows Terminal, including a `C:` vs `c:` spelling.

Notes:

## 3. Worktree isolation (blocks 0.3.0 §4b worktree creation, see `PENDING.md` 4.2)

Setup: `rm -rf /tmp/sgy-wt && mkdir /tmp/sgy-wt && cd /tmp/sgy-wt && git init -q && echo main > marker.txt && git add . && git commit -qm init && git worktree add -q .sgy/worktrees/w1 -b sgy/w1 && echo linked > .sgy/worktrees/w1/marker.txt`.

- [ ] **Read:** `sgy --cwd /tmp/sgy-wt/.sgy/worktrees/w1`, ask `Read marker.txt` → `linked`.
- [ ] **Write:** same session, `Write out.txt with hi` → file in `w1/`, nothing in `/tmp/sgy-wt`.
- [ ] **Search:** same session, `Search for the word linked` → only `w1` files.
- [ ] **Main search skips worktrees:** `sgy --cwd /tmp/sgy-wt`, `Search for the word linked` → no hit under `.sgy/worktrees/`.
- [ ] **Main unchanged:** `cat /tmp/sgy-wt/marker.txt` → `main`.

Notes:

## 4. 0.2.1 checks (real terminal)

- [ ] **Removed folder:** `mkdir /tmp/g && cd /tmp/g && rmdir /tmp/g; sgy --version; sgy --help; sgy; cd` → version and help exit 0; plain `sgy` says the folder is gone, exit 1, terminal normal.
- [ ] **Separate git dir:** in `/tmp/sgy-dot/work` with `GIT_DIR=/tmp/sgy-dot/repo.git GIT_WORK_TREE=/tmp/sgy-dot/work` (bare repo, `.gitignore` with `ignored.log`, files `tracked.txt`, `nested/inside.txt`, all added), `sgy`, type `@` → `tracked.txt` and `nested/` listed, `ignored.log` not.
- [ ] **Pill label:** GNOME Console and Konsole, `sgy` then `COLORTERM= TERM=xterm sgy`; `/color peach|sand|lime|rose` → header, Agents and `/resume` pills read black (white on rose), never gray; bold only in full color.

Notes:

## 5. 0.2.0 checks (real agy)

- [ ] **`/init` target:** `mkdir -p /tmp/sgy-init/sub && cd /tmp/sgy-init && git init -q && echo '# root' > AGENTS.md && cd sub && sgy`, `/init` → note which `AGENTS.md` agy writes.
- [ ] **`--cwd` read and list:** `/tmp/sgy-x` and `/tmp/sgy-y` each with a different `probe.txt`; from X run `sgy --cwd /tmp/sgy-y`, `Read probe.txt and list the current folder` → Y's file and Y's listing.
- [ ] **`@` after a switch:** two sessions in different folders → `@` lists the active session's files; a pasted relative image path becomes `[Image #1]`.

Notes:

## 6. Linux terminals

- [ ] **X11 image paste:** copy an image, `Ctrl+V` → `[Image #1]`.
- [ ] **History search:** `Ctrl+R` then `Ctrl+S` → no freeze (else `Ctrl+Q`).
- [ ] **Word keys:** `Alt+←`/`Alt+→` move by word; `Ctrl+Backspace` on `one two three` deletes `three` (note terminals that delete one letter).
- [ ] **tmux copy:** `/copy` in tmux with each `set-clipboard on|off` × `allow-passthrough on|off` → note which pairs paste.
- [ ] **SSH copy:** `/copy` over SSH → pastes locally.
- [ ] **Resize:** shrink to `Terminal too small` and back → no leftovers.
- [ ] **Reduced motion:** `SUPERGRAVITY_REDUCED_MOTION=1 sgy`, run a turn → nothing animates.

Notes:

## 7. macOS and Windows

| Check | Terminal.app | iTerm2 | Windows Terminal |
|---|---|---|---|
| `sgy` starts agy (`agy.cmd`/`agy.exe` on Windows) | | | |
| State files in `~/.local/state/supergravity` or `%LOCALAPPDATA%\supergravity` | | | |
| Colors right | | | |
| `Ctrl+V` text, then image | | | |
| `/copy` and drag-select copy | | | |
| Drag a file into the prompt | | | |
| File link click opens the file | | | |
| `Ctrl+C` twice: clean exit, no `agy`/`node` left | | | |

- [ ] **Windows ACL:** `mkdir C:\temp\sgy-deny; icacls C:\temp\sgy-deny /deny "*S-1-1-0:(RD)"; sgy --cwd C:\temp\sgy-deny` → exit 2, `can't open folder` (then `icacls … /remove:d "*S-1-1-0"`).
- [ ] **Windows `NODE_ENV`:** with it unset, ask agy to run `echo $env:NODE_ENV` → empty.
- [ ] **Windows `.cmd` shim:** start and quit `sgy` → no `agy`/`node` in Task Manager.

Notes:

## 8. Standing checks (`TEST_FEATURE_MAP.md` §19)

After a change in the area or an agy update:

- [ ] **agy update:** a multi-step prompt, `/usage`, `/quota refresh`, `/remote-control` → note breakage, new `/` commands, an auto-compact notice, other-window turns showing.
- [ ] **Clipboard (Wayland):** `/copy` and image `Ctrl+V`.
- [ ] **Alerts:** iTerm2, kitty, WezTerm, Windows Terminal: permission request in a background session → bell or notification.
- [ ] **Themes:** light and dark terminal themes look right.
- [ ] **Wide text:** `漢字 👨‍👩‍👧 🇧🇷 é` in macOS Terminal and Windows conhost → cursor and wrapping right.
- [ ] **Resize tearing:** fast resize → no half-drawn frames.
- [ ] **Mouse:** wheel, click, drag, `Shift`+drag in each terminal.
- [ ] **Keys:** `Ctrl+Shift+C` in kitty, WezTerm, foot, Ghostty.
- [ ] **Path case (macOS, Windows):** `~/Code/Repo` vs `~/code/repo` (or `C:` vs `c:`) → history and open sessions not split.

Notes:

## Finish

- [ ] `cp ~/supergravity-config.backup.json ~/.local/state/supergravity/config.json`
- [ ] `rm -rf /tmp/sgy-dot /tmp/sgy-init /tmp/sgy-x /tmp/sgy-y /tmp/sgy-wt`
