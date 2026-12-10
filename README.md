# Supergravity (`sgy`)

An improved terminal UI for Google's Antigravity CLI (`agy`).

With **Gemini 4 Neon** putting Antigravity back on the map — and Google's student perks bringing a wave of new developers to `agy` — Supergravity gives `agy` a faster, cleaner, keyboard-first terminal interface. It is a pure ACP client for **unmodified** `agy acp` over JSON-RPC stdio, built with React 19, Ink 8, and TypeScript.

## Why Supergravity?

- **Multi-session workflow:** Run sessions in parallel, switch or manage them from the **Agents view** (`←`), and pick up where you left off with `/resume`, `/fork`, `/reload`, `/restart`, and `/add-dir`.
- **Zero prompt overhead:** Changing `/model`, `/effort`, or permission mode (`Shift+Tab`), answering `ask_question` prompts, and approving tool calls all go through native ACP RPCs. Your prompts are sent verbatim.
- **Live quota & context bar:** Always-visible one-line footer showing permission mode, account quota, and context usage against the auto-compact window — plus full `/context`, `/usage`, and `/config` panels.
- **Fast terminal ergonomics:** Fuzzy `/` slash menu and `@` file mentions, `Ctrl+V` image paste and path drop, mouse wheel scrolling, drag-to-copy selection, `/focus` mode, and per-model themes.
- **Policy-safe by design:** Uses only unmodified `agy acp`, `agy usage --json` (agy 1.5.22+), and `agy remote-control`. Never reads agy credentials, keyrings, or `~/.gemini/`. Turn quota polling off anytime with `/quota off`.

## Install

Requires **Node.js 24+** and **`agy`** (Antigravity CLI 1.5.0+) logged in via `agy acp --login`.

```bash
npm i -g supergravity-cli
```

### From source

```bash
git clone https://github.com/JoaoPedroCS/Supergravity-cli.git
cd Supergravity-cli
npm install
npm run build
npm link
```

## Usage

```bash
sgy              # start Supergravity
sgy --isolated   # one agy process per session (--process-per-session)
sgy --debug      # write JSON-RPC debug log (or set SUPERGRAVITY_DEBUG=1)
sgy --no-mouse   # disable mouse reporting
sgy --help
sgy --version
```

`supergravity-cli` is also installed as a full alias for `sgy`.

## Highlights & Shortcuts

| Shortcut / Command | What it does |
|---|---|
| `Shift+Tab` | Cycle permission mode (`default` → `accept-edits` → `auto` → `plan`) |
| `←` (empty prompt) | Open the Agents view (manage parallel sessions) |
| `/` · `@` | Fuzzy slash-command menu · workspace file mentions |
| `Ctrl+V` | Paste text or clipboard images (`[Image #N]` chips) |
| `PgUp` / `PgDn` · Wheel | Scroll chat history (drag to auto-copy) |
| `Esc` / `Ctrl+X` | Interrupt the running turn |
| `/model` · `/effort` | Switch model and reasoning effort mid-session |
| `/context` · `/usage` | Inspect context breakdown and account quota |
| `/focus` · `/config` | Toggle compact focus mode or open settings |
| `/restart` · `/reload` | Restart `agy acp` in place or replay session history |
| `?` / `/commands` | Show all shortcuts and available commands |

## State Directory

Local config, session metadata, and usage stats are stored in `~/.local/state/supergravity/` (respects `$XDG_STATE_HOME`). Existing data from `anti-friction/` (the former name) is migrated automatically on first launch.

## Platform Support

Tested on Linux (Wayland, Konsole and Zed). X11 clipboard image paste, macOS, and Windows have not been verified yet — cross-platform support is tracked in [docs/FUTURE_IDEAS.md](./docs/FUTURE_IDEAS.md).

## Disclaimers

- Not affiliated with or endorsed by Google.
- Not related to the other `supergravity` npm package (`mithun50/SuperGravity`).

## License

[MIT](./LICENSE)
