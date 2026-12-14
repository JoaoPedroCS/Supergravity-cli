# Supergravity (`sgy`)

[![CI](https://github.com/JoaoPedroCS/Supergravity-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/JoaoPedroCS/Supergravity-cli/actions/workflows/ci.yml)

Supergravity is a keyboard-first terminal UI for Google's Antigravity CLI. Run parallel sessions, search their transcripts and review working-tree changes. Supergravity connects to unmodified `agy acp` over JSON-RPC and sends your prompts verbatim.

**0.8.0 is already published.** It adds first-launch setup, retryable session listings and clearer diffs. The [changelog](./CHANGELOG.md) also covers the 0.7.0 work that merged without a separate npm release.

## Install from source

Use Node.js 22.15+ and Antigravity CLI 1.5.0+ on your `PATH`. Sign in once with `agy acp --login`. From the root of the [source checkout](https://github.com/JoaoPedroCS/Supergravity-cli) you want to run, build and link both `sgy` and `supergravity-cli`.

```bash
npm ci
npm run build
npm link
sgy --version
```

Run `sgy` in your project folder in an interactive terminal. On first launch, use the arrows to preview settings, then press Enter to save or Esc to skip. Reopen setup from `/config`.

![First launch showing the Neon artwork and a live preview of theme, layout and hints](docs/images/first-launch.png)

Press ← at an empty prompt to open **Agents**. Select a session with ↑ or ↓ and press Enter to open it. Wide terminals show the model and latest activity beside each title.

![Agents showing one working session and four idle sessions with their latest activity](docs/images/agents-view.png)

Both screenshots use synthetic sessions and quota data. Quota reporting requires agy 1.5.22+ and uses `agy usage --json`. Run `/quota off` to stop polling. Supergravity never reads agy credentials or the keyring.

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

New sessions use the launch folder unless you pass `--cwd`. Invalid options and non-interactive input or output exit with code 2. Setup errors exit with code 1.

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

### Local commands

Type `!` alone in an empty session prompt. Check for the `!` marker, enter a command and press Enter. It runs with your permissions. The command and output stay local. Esc stops the command.

Each invocation starts in the session folder with no interactive input. It uses an absolute `$SHELL` or `/bin/sh` on POSIX and a fully qualified `ComSpec` or the system `cmd.exe` on Windows. A `cd` lasts for that invocation. Run one command per session alongside an agy turn. Inspect output with `/view` or search with `Ctrl+T`. Supergravity keeps the first 64 KiB and last 192 KiB and marks any missing middle. Reloading the transcript drops local rows.

Use ↑ or `Ctrl+R` in command mode for that session's in-memory command history. It clears on close. Backspace or Esc leaves an empty command. A pasted line starting with `!` in the ordinary prompt stays ordinary text. A batch containing `!command` and Enter waits for another key. Terminals that split an unbracketed paste into individual keystrokes make it indistinguishable from typing. Check the prompt marker before submitting sensitive text.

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
