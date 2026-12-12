# Manual tests

Every test that needs a person, a real `agy` or a real terminal. Do them in order, tick each box, and write what you saw under **Notes**. A failure is a result: write it down and go on.

Sources (12 December 2026): `origin/0.2.1` (plan, Do log, Act log, release checklist, `TEST_WATCHLIST.md`), the 0.2.0 plan and logs, and `PENDING.md`. Tests planned for 0.3.0 to 0.7.0 are not here, because that work isn't built yet.

## 0. Setup

- [ ] Put your clone on 0.2.1 and build it (if 0.2.1 is already merged, use `master`):

```sh
cd ~/Projects/supergravity-cli
git fetch origin
git checkout 0.2.1
git pull
npm install
npm run build
command -v sgy || npm link
```

- [ ] Note the versions: `sgy --version` and `agy --version`. `sgy` still says 0.2.0, because the version isn't bumped yet.
- [ ] Back up your settings, since some tests change them:

```sh
cp ~/.local/state/supergravity/config.json ~/supergravity-config.backup.json
```

Notes:

---

# 0.2.1

## 1. Orchestrator never delegates (plan section 1.3, M2b)

### 1.1 Probe, without agy

```sh
cd ~/Projects/supergravity-cli
npm run build
npm run probe:mcp
```

- [ ] It prints PASS. If it prints `FAIL`, copy the whole output into the notes.

Notes:

### 1.2 How to run the steps

Each launch of `sgy --debug` writes one log. **Coder reads the logs afterwards**, so your job is to note which log belongs to which step. You don't need to read them. The bridge token is hidden in them, but your prompts are not.

Start in a new empty folder:

```sh
cd "$(mktemp -d)"
sgy --debug
```

After you quit (`Ctrl+C` twice), get the log's name:

```sh
ls -t ~/.local/state/supergravity/debug-*.jsonl | head -1
```

For every step, note:

1. The log file name.
2. The footer's `Orch:` text: `waiting for agy`, `not attached`, `n/3 builders`, or nothing.
3. The `Orchestrator:` line in the Status tab: type `/config`, then `←`/`→` to **Status**. It can say `off`, `not attached`, `attached · waiting for agy`, `connected · tools not listed`, `delegate_task listed`, or not be there.

Models: Planner **Neon low**, Builder **Hydrogen low**, as in the first report.

### 1.3 The eight steps

- [ ] **Step 1, pick it mid-session.** Press `←` on an empty prompt, choose `+ New session` and pick a normal model (not Orchestrator). Then `/model` → Orchestrator → Custom Orchestrator → set Planner and Builder → `Enter`.
  - Expected: the notice `Custom Orchestrator applies to new sessions: Agents → + New session`, and no builder count in the footer.

  Notes (log, footer, Status):

- [ ] **Step 2, new session (path B).** `←` → `+ New session` → Orchestrator → Custom Orchestrator → `Enter`. Wait 10 seconds, then look at the footer and the Status tab.

  Notes (log, footer, Status):

- [ ] **Step 3, saved default (path C).** `/model` → Orchestrator → Custom Orchestrator → press `s` (apply and save as default). Then `/new`. Check the footer and Status tab again.

  Notes (log, footer, Status):

- [ ] **Step 4, list the tools.** In a path B session, send exactly:

  > List every tool you can call, with its exact name.

  Note whether the answer names `delegate_task` (or something like it) and under what exact name.

  Notes:

- [ ] **Step 5, the six prompts.** One fresh folder and one new path B session per prompt. For each: quit, `cd "$(mktemp -d)"`, `sgy --debug`, `←` → `+ New session` → Custom Orchestrator, send the prompt, approve what it asks, wait until it finishes, quit.

  The wording below was rebuilt from the short descriptions in `PENDING.md`. If you remember your original wording, use it and write it down. Use the same wording again in the later M4 run.

  1. > Write a script that counts the words in every .txt file in this folder.
  2. > Create a README.md and a package.json for a to-do app.
  3. > Build a Node CLI that converts Celsius to Fahrenheit, with tests.
  4. > Research the differences between TCP and UDP and save the result to notes.md.
  5. > Write a bash script that backs up this folder into a zip named with today's date.
  6. > Write a script that reads a CSV file and prints the top 5 rows.

  | Prompt | Log file | Did it delegate? (a Builder appears) | Native subagent (`◇ …`)? | Result correct? |
  |---|---|---|---|---|
  | 1 word count | | | | |
  | 2 to-do app | | | | |
  | 3 °C to °F | | | | |
  | 4 TCP/UDP | | | | |
  | 5 backup | | | | |
  | 6 CSV top 5 | | | | |

- [ ] **Step 6, ask for delegation by name.** New folder, path B session:

  > Use delegate_task to have a Builder write hello.txt.

  Note whether a Builder started, any error, and whether `hello.txt` exists.

  Notes (log):

- [ ] **Step 7, another Planner tier.** Repeat steps 5 and 6 with **Hydrogen high** as Planner. If it isn't offered as a Planner, write that and skip.

  | Prompt | Log file | Delegated? | Native subagent? | Result correct? |
  |---|---|---|---|---|
  | 1 | | | | |
  | 2 | | | | |
  | 3 | | | | |
  | 4 | | | | |
  | 5 | | | | |
  | 6 | | | | |
  | hello.txt | | | | |

- [ ] **Step 8, only if step 2 never showed `connected` or `delegate_task listed`.** Run `npm run probe:mcp` in the repo again and copy its output.

  Notes:

- [ ] Give Coder the tables, notes and log names.

### 1.4 Later: after the fix (M4)

Do this only when Coder says the second fix (M3) is built. Repeat steps 2, 5 and 6 with the same models, prompts and fresh folders.

- [ ] Fill the same table again. The target is 4 of the 6 prompts delegated, and step 6 delegating.
- [ ] 10-prompt routing count (owed since 0.2.0): with `sgy --debug` in Custom Orchestrator, send 10 prompts that are clearly worth delegating (the six above plus four of your own). Count how often it used `delegate_task` and how often a native subagent (`invoke_subagent`, shown as `◇ …`). There is no pass mark.

Notes:

## 2. `--version` and `--help` in a deleted folder

In a real terminal:

```sh
mkdir /tmp/sgy-gone && cd /tmp/sgy-gone && rmdir /tmp/sgy-gone
sgy --version; echo "exit $?"
sgy --help; echo "exit $?"
sgy; echo "exit $?"
cd
```

- [ ] `--version` prints the version, exit 0.
- [ ] `--help` prints the help, exit 0.
- [ ] Plain `sgy` says the current folder no longer exists, exit 1, and the terminal is normal afterwards.

Notes:

## 3. `@` mentions with a separate git dir

```sh
rm -rf /tmp/sgy-dotfiles
mkdir -p /tmp/sgy-dotfiles/work/nested
git init --bare /tmp/sgy-dotfiles/repo.git
cd /tmp/sgy-dotfiles/work
echo ignored.log > .gitignore
touch tracked.txt nested/inside.txt ignored.log
GIT_DIR=/tmp/sgy-dotfiles/repo.git GIT_WORK_TREE=/tmp/sgy-dotfiles/work git add .
GIT_DIR=/tmp/sgy-dotfiles/repo.git GIT_WORK_TREE=/tmp/sgy-dotfiles/work sgy
```

- [ ] Type `@`: `tracked.txt` and `nested/` are listed, `ignored.log` is not. Don't send anything.

Notes:

## 4. Session pill label colour

Run all of it on **GNOME Console** and on **Konsole**, first with `sgy`, then with `COLORTERM= TERM=xterm sgy` (16 colours).

In a session, send one short prompt, then `/rename pill-test`. For each colour run `/color peach`, `/color sand`, `/color lime`, `/color rose`, and look at the pill in three places:

- the header;
- the Agents view (`←`);
- `/resume` (run `/new` first, so `pill-test` is in the list).

Expected: black text on `peach`, `sand` and `lime`, white on `rose`, never gray. With full colour the text is pure black or white and bold. With 16 colours it is the terminal's normal black or white and not bold.

| | peach | sand | lime | rose |
|---|---|---|---|---|
| Console, full colour | | | | |
| Console, 16 colours | | | | |
| Konsole, full colour | | | | |
| Konsole, 16 colours | | | | |

Notes:

---

# 0.2.0 (still owed)

- [ ] **Where `/init` writes.** In a git repo with `AGENTS.md` only at its root, go into a subfolder, run `sgy`, then `/init` and confirm. See which `AGENTS.md` agy writes: the root one or a new one in the subfolder. Use a throwaway repo:

```sh
rm -rf /tmp/sgy-init && mkdir -p /tmp/sgy-init/sub && cd /tmp/sgy-init
git init && echo "# root" > AGENTS.md && cd sub && sgy
```

  Notes:

- [ ] **`--cwd` reading and listing.** (Writing was already checked.)

```sh
mkdir -p /tmp/sgy-x /tmp/sgy-y
echo from-X > /tmp/sgy-x/probe.txt
echo from-Y > /tmp/sgy-y/probe.txt
cd /tmp/sgy-x && sgy --cwd /tmp/sgy-y
```

  Ask: "Read probe.txt, list the current folder, and write out.txt." It must read `from-Y` and create `/tmp/sgy-y/out.txt`.

  Notes:

- [ ] **`@` after switching sessions, and a pasted relative image.** With two sessions in different folders (launch with `--cwd`, then `/resume` or the Agents view), check `@` lists the files of the session you are in. In one of them, paste the relative path of an image in that folder; it should become `[Image #1]`.

  Notes:

---

# Other open checks from `PENDING.md`

Not tied to a release. Skip any you have no machine for, and write that.

## Linux

- [ ] **Image paste on X11:** copy an image, `Ctrl+V` in the prompt, expect `[Image #1]`.
- [ ] **History search:** `Ctrl+R`, then `Ctrl+S` for newer results. Check the terminal doesn't freeze (if it does, `Ctrl+Q`).
- [ ] **Word movement:** `Alt+←` and `Alt+→` in Konsole, GNOME Console and any other terminal you use.
- [ ] **Ctrl+Backspace:** type `one two three`, press `Ctrl+Backspace`. It should delete the whole word; note any terminal where it deletes one letter.
- [ ] **Copy inside tmux:** run `sgy` in tmux, use `/copy`, paste in another program. Do it with each pair:

```sh
tmux set -g set-clipboard on;  tmux set -g allow-passthrough on
tmux set -g set-clipboard on;  tmux set -g allow-passthrough off
tmux set -g set-clipboard off; tmux set -g allow-passthrough on
tmux set -g set-clipboard off; tmux set -g allow-passthrough off
```

- [ ] **Copy over SSH:** connect to the machine over SSH, run `sgy`, `/copy`, paste locally.
- [ ] **Resizing:** shrink the window until `Terminal too small` appears, grow it again, and watch the header change sizes without leftovers.
- [ ] **Reduced motion:** `SUPERGRAVITY_REDUCED_MOTION=1 sgy`, run a turn, check nothing animates.

Notes:

## macOS (Terminal.app and iTerm2) and Windows Terminal (PowerShell)

| Check | Terminal.app | iTerm2 | Windows |
|---|---|---|---|
| `sgy` starts `agy` (`agy.cmd` or `agy.exe` on Windows) | | | |
| State files appear (`~/.local/state/supergravity`, or `%LOCALAPPDATA%\supergravity`) | | | |
| Colours look right | | | |
| `Ctrl+V` pastes text, then an image | | | |
| `/copy`, and drag to select then copy | | | |
| Dragging a file into the prompt | | | |
| Clicking a file link opens the file | | | |
| `Ctrl+C` twice exits, the terminal is normal, no `agy` or `node` process is left | | | |

## Windows only

- [ ] **Folder you can't list:** this must exit 2 with `can't open folder`.

```powershell
mkdir C:\temp\sgy-deny
icacls C:\temp\sgy-deny /deny "*S-1-1-0:(RD)"
sgy --cwd C:\temp\sgy-deny
icacls C:\temp\sgy-deny /remove:d "*S-1-1-0"
```

- [ ] **`NODE_ENV` stays unset:** `Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue`, start `sgy`, ask agy to run `echo %NODE_ENV%` (or `$env:NODE_ENV`). It must not show a value such as `production`.
- [ ] **`.cmd` shim:** with `agy` installed as a `.cmd`, start and quit `sgy`; Task Manager shows no `agy` or `node` left.

Notes:

---

# Standing checks (`TEST_WATCHLIST.md`)

These are for after a change in the area, or after an `agy` update. Those already covered above are not repeated.

- [ ] **After each agy update:** run `sgy` once; send a multi-step prompt, run `/usage`, `/quota refresh` and `/remote-control`. Note anything broken, any new command in `/`, an auto-compact notice, or turns made in another agy window showing up.
- [ ] **Clipboard:** `/copy` and image `Ctrl+V` on Wayland too if the clipboard code changed (X11, macOS and Windows are above).
- [ ] **Alerts:** in iTerm2, kitty, WezTerm and Windows Terminal, start a turn that needs permission, switch to another session, and check for the bell or notification.
- [ ] **Themes:** look at the app with a light and a dark terminal theme.
- [ ] **Emoji and wide characters:** type `漢字 👨‍👩‍👧 🇧🇷 é` in macOS Terminal and Windows conhost; the cursor and wrapping stay right.
- [ ] **Resize tearing:** resize quickly and look for flicker or half-drawn frames.
- [ ] **Mouse:** wheel, click, drag and `Shift`+drag in each terminal you use.
- [ ] **Keys:** `Ctrl+Shift+C` in kitty, WezTerm, foot and Ghostty; `Ctrl+Backspace`, `Ctrl+V` after any key handling change.
- [ ] **Old path forms (macOS and Windows):** open the same repo as `~/Code/Repo` and `~/code/repo` (or `C:` and `c:`); note if history or open sessions are split.

Notes:

---

## When you finish

- [ ] Restore your settings (this also undoes the orchestrator default from test 1):

```sh
cp ~/supergravity-config.backup.json ~/.local/state/supergravity/config.json
```

- [ ] Remove the test folders: `rm -rf /tmp/sgy-dotfiles /tmp/sgy-init /tmp/sgy-x /tmp/sgy-y`
- [ ] Tell Coder you're done.
