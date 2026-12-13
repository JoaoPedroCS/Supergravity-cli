# Supergravity (`sgy`)

[![CI](https://github.com/JoaoPedroCS/Supergravity-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/JoaoPedroCS/Supergravity-cli/actions/workflows/ci.yml)

An improved terminal UI for Google's Antigravity CLI (`agy`).

![Supergravity start screen with the Gemini 4 Neon theme, showing the model, effort, permission mode and weekly quota](docs/images/start-screen-neon.png)

With **Gemini 4 Neon** putting Antigravity back on the map — and Google's student perks bringing a wave of new developers to `agy` — Supergravity gives `agy` a faster, cleaner, keyboard-first terminal interface. It is a pure ACP client for **unmodified** `agy acp` over JSON-RPC stdio, built with React 19, Ink 8, and TypeScript.

## Why Supergravity?

- **Multi-session workflow:** Run sessions in parallel, switch or manage them from the **Agents view** (`←`), and pick up where you left off with `/resume`, `/fork`, `/reload`, `/restart`, and `/add-dir`.
- **Zero prompt overhead:** Changing `/model`, `/effort`, or permission mode (`Shift+Tab`), answering `ask_question` prompts, and approving tool calls all go through native ACP RPCs. Your prompts are sent verbatim.
- **Live quota & context bar:** Always-visible one-line footer showing permission mode, account quota, and context usage against the auto-compact window — plus full `/context`, `/usage`, and `/config` panels.
- **Fast terminal ergonomics:** Fuzzy `/` slash menu and `@` file mentions, `Ctrl+V` image paste and path drop, mouse wheel scrolling, drag-to-copy selection, `/focus` mode, and per-model themes.
- **Policy-safe by design:** Uses only unmodified `agy acp`, `agy usage --json` (agy 1.5.22+), and `agy remote-control`. Never reads agy credentials, keyrings, or `~/.gemini/`. Turn quota polling off anytime with `/quota off`.

## Screenshots

**Agents view:** run and switch between parallel sessions.

![Agents view listing five parallel sessions, with the quota line and the new chat prompt at the bottom](docs/images/agents-view.png)

**Usage panel:** account quota and context usage at a glance.

![Usage panel showing weekly and 5-hour quota bars for Gemini and for Claude and GPT models, plus context window usage](docs/images/usage-panel.png)

**Config panel:** defaults for model, mode, effort, layout and orchestration.

![Config panel listing settings such as default model, default mode, quota polling, chat view and max parallel builders](docs/images/config-panel.png)

## Install

Requires **Node.js 22.15+** (22 LTS or 24+) and **`agy`** (Antigravity CLI 1.5.0+) logged in via `agy acp --login`.

### From source (recommended until published to npm)

```bash
git clone https://github.com/JoaoPedroCS/Supergravity-cli.git
cd Supergravity-cli
npm install
npm run build
npm link
```

Once published to npm:

```bash
npm i -g supergravity-cli
```

## Usage

```bash
sgy              # start Supergravity
sgy --isolated   # one agy process per session (--process-per-session)
sgy --debug      # write a bounded JSON-RPC debug log (or set SUPERGRAVITY_DEBUG=1)
sgy --no-mouse   # disable mouse reporting
sgy --cwd ../web # open sessions in another folder (default: the folder you launch from)
sgy --help       # requirements, options, environment, files and in-app keys
sgy --version
```

`supergravity-cli` is also installed as a full alias for `sgy`. It needs an interactive terminal: when stdin or stdout is not a TTY, or an option is unknown, it exits with code 2. New sessions open in the folder you launch from, not the repository root; `--cwd` picks another folder (for example the repository root). A setup error prints its own `sgy:` line and exits with code 1.

### Environment

| Variable | Effect |
|---|---|
| `NODE_ENV` | Unset: sgy runs React's production build and gives agy, git and every other child exactly your environment. Any value, even empty, is kept and React applies its own rule; `NODE_ENV=development` runs the slower development build |
| `NO_COLOR=1` | No colors (bold and inverse stay, so the caret shows); model tiles and animations off |
| `FORCE_COLOR=0\|1\|2\|3` | No color, 16 colors, or the full palette |
| `COLORFGBG` | Fallback light/dark hint when `theme` is `auto` and the terminal does not answer an OSC 11 background query |
| `SUPERGRAVITY_DEBUG=1` | Same as `--debug`. Prints surviving log paths again on exit except after SIGHUP |
| `SUPERGRAVITY_REDUCED_MOTION=1` | Stop animations (also `reducedMotion` in `config.json`, or Settings › Config › Reduced motion) |
| `XDG_STATE_HOME` | Base directory for the state directory (`%LOCALAPPDATA%` on Windows) |

### Themes

Supergravity supports dark, light, and colorblind-safe palettes via two `config.json` settings — `theme` (`"auto" | "dark" | "light"`, default `"auto"`) and `colorblind` (`true | false`, default `false`). With `theme: "auto"`, Supergravity queries the terminal background at startup via OSC 11 and falls back to `COLORFGBG`, then dark. Change them live in **Settings › Config** (`/config`) or with `/config set theme light` / `/config set colorblind true`.

## What's new in 0.6.0

- **Force-send moved from `Ctrl+G` to `Ctrl+X Ctrl+S`.** The first key interrupts a running turn immediately. Press the second within 1.5 seconds to send the draft or the next queued prompt. `Ctrl+Enter` still works in terminals that report it.
- **Edit with `Ctrl+G`** in chat or Agents on Linux and macOS. Supergravity tries `$VISUAL`, then `$EDITOR` if unset, then `vi`. For a GUI editor, use a wait flag such as `VISUAL="code --wait"`. Save and close to return to the draft. Editing alone never sends it. Keep image labels intact. Windows editing awaits terminal input and signal verification.
- **Run a local command** by typing `!` alone in an empty session prompt. Check for the `!` marker, type or paste the command, then press Enter separately. The command runs immediately with your permissions. Supergravity sends neither the command nor its output to agy. Use `Esc` to stop it. While it stops, further presses are ignored. A fresh `Esc` then interrupts agy.
- A real prompt takes priority over a Planner cache refresh. Large diffs keep more unchanged lines between scattered edits.

### Local commands

Each invocation starts in the session folder with no interactive input. It uses an absolute `$SHELL` or `/bin/sh` on POSIX and a fully qualified `ComSpec` or the system `cmd.exe` on Windows. A `cd` lasts for that invocation. Run one command per session alongside an agy turn. Inspect output with `/view` or search with `Ctrl+T`. Supergravity keeps the first 64 KiB and last 192 KiB and marks any missing middle. Reloading the transcript drops local rows.

Use ↑ or `Ctrl+R` in command mode for that session's in-memory command history. It clears on close. Backspace or Esc leaves an empty command. A pasted line starting with `!` in the ordinary prompt stays ordinary text. A batch containing `!command` and Enter waits for another key. Terminals that split an unbracketed paste into individual keystrokes make it indistinguishable from typing. Check the prompt marker before submitting sensitive text.

## What's new in 0.5.0

- **Find a turn** with `Ctrl+T` or `/find [text]`. Type to filter, press `Enter` or `↑` for older matches and `↓` for newer ones. `Tab` and `Shift+Tab` cycle through text, failures and edits. `Ctrl+U` clears the query.
- **Inspect a match** with `Ctrl+O` to toggle that entry or `→` to open the matched tool call in `/view`. `Esc` leaves the viewer, then another `Esc` restores your original scroll position. Press `Ctrl+T` to stay where you are. Your prompt draft stays in place.
- **Search help** by typing a shortcut, command or action. Try `queue`. The first `q` now starts a search. `Esc` clears the filter, then closes help. With an empty filter, `?` also closes it.
- **Make room for chat** in Settings → Config → Chrome. Compact mode uses a one-line header and a top rule above the prompt. With a pinned header and an empty prompt, an idle 80×24 window has 20 conversation rows. Standard remains the default. Both modes show the branch or detached commit when space permits.
- **Edit drafts in Agents** with the main editor, including multiline input, selection, images, `@` completion and `Ctrl+R` history in the launch folder. Arrows navigate sessions only on an empty draft. While editing, `↑` and `↓` stop at the first and last line.
- **Read untrusted text** with hidden direction overrides and zero-width marks shown as escapes such as `\u202e`. Ordinary language marks remain in prose. Tool commands, paths and output reveal the full set. A link labeled with a different host shows its actual destination host beside it.

## Highlights & Shortcuts

| Shortcut / Command | What it does |
|---|---|
| `Shift+Tab` | Cycle permission mode (`default` → `accept-edits` → `auto` → `plan`) |
| `←` (empty prompt) | Open the Agents view (manage parallel sessions; `⚠ shared` marks sessions editing the same checkout) |
| `/` · `@` | Fuzzy slash-command menu · workspace file mentions including `@path#Lx-y` line ranges (a prompt that starts with a path like `/etc/hosts` is sent as a prompt) |
| `Ctrl+V` | Paste text or clipboard images (`[Image #N]` chips) |
| `PgUp` / `PgDn` · Wheel | Scroll chat history (drag to auto-copy) |
| `Ctrl+Home` / `Ctrl+End` | Jump to the top of the chat / back to the latest output |
| `↑` / `↓` · `Ctrl+R` | Prompt history · search it (`Ctrl+S` for newer matches) |
| `Home` / `End` · `Alt+←` / `Alt+→` | Start / end of the prompt row · move by word |
| `Ctrl+Y` · `Ctrl+D` · `Alt+D` | Paste the last deleted text · delete forward · delete the next word |
| `Ctrl+L` | Clear and repaint the screen |
| `Ctrl+Z` | Suspend to the shell (`fg` resumes; agy pauses with it). Not on Windows |
| `Esc` / `Ctrl+X` | Interrupt the running turn |
| `Ctrl+X Ctrl+S` / `Ctrl+Enter` | Interrupt and send the draft now (an empty draft sends the next queued prompt) |
| `!` at an empty session prompt | Enter local command mode. Esc stops a running command |
| `Ctrl+G` | Edit the draft in `$VISUAL` / `$EDITOR`; nothing is sent until you press `Enter`. Not on Windows yet |
| `/model` · `/effort` | Switch model and reasoning effort mid-session |
| `/context` · `/usage` | Inspect context breakdown and account quota |
| `/focus` · `/config` | Toggle compact focus mode or open settings |
| `/restart` · `/reload` | Restart `agy acp` in place or replay session history |
| `Ctrl+T` · `/find [text]` | Search chat, tool output, failures and edits locally |
| `Ctrl+O` | Toggle transcript detail for the session, or just the current hit during search |
| `/view` | Page through a tool call's whole command, diff and output (`[` / `]` for other calls) |
| `/diff` | Review the repository's staged, unstaged and untracked changes (read-only; `n` / `p` move between hunks) |
| `?` / `/help` | Search shortcuts and commands by typing in help |

## State Directory

Local config, session metadata, and usage stats are stored in `~/.local/state/supergravity/` (respects `$XDG_STATE_HOME`). Existing data from `anti-friction/` (the former name) is migrated automatically on first launch.

Debug logs can contain prompts and tool output. Logging is off by default. Each run keeps two parts of up to 10 MiB each. Oversized records become size notices. Rotation requires hard links. If the filesystem cannot create one, logging stops and the current file stays in place. Starting a debug run keeps the newest five runs and protects recent files and runs whose owners are alive or cannot be checked.

## Platform Support

- **Linux:** Tested on Wayland (Konsole, Zed) and X11 (`wl-clipboard`, `xclip`/`xsel`).
- **macOS** uses `pbpaste` and `pbcopy` for text and `pngpaste` or `osascript` for images.
- **Windows** uses PowerShell for the clipboard and stores state under `%LOCALAPPDATA%\supergravity`. Put agy in an absolute PATH folder. Supergravity checks `.exe`, `.com`, `.cmd` and `.bat` in that order and skips relative folders.
- CI runs on Linux, macOS and Windows. Real-terminal verification is still pending for some terminals and keyboard combinations.
- **SSH / tmux:** Copies try the native clipboard tool first, then `tmux load-buffer` inside tmux, then OSC 52 (sent both raw and tmux-wrapped). A copy that only went out by OSC 52 says "Sent to terminal clipboard (OSC 52)", since the terminal can't confirm it.

## Benchmarks

Recorded benchmark reports (JSON artifacts and summary tables per commit on `master`) are available in the [Benchmarks workflow](https://github.com/JoaoPedroCS/Supergravity-cli/actions/workflows/bench.yml). Run locally with `npm run build && npm run bench`.

## Disclaimers

- Not affiliated with or endorsed by Google.
- Not related to the other `supergravity` npm package (`mithun50/SuperGravity`).

## License

[MIT](./LICENSE)
