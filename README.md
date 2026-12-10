# Supergravity

Formerly Anti-Friction.

A Claude Code-style terminal UI for Google's Antigravity CLI. It is an ACP client for the **unmodified** `agy acp`, talking JSON-RPC over stdin/stdout.

## Install

```bash
npm i -g supergravity-cli
```

Requires Node 24+ and `agy` (Antigravity CLI) installed and logged in (`agy acp --login`).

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
sgy              # start the TUI
sgy --isolated   # one agy process per session (--process-per-session)
sgy --debug      # write a debug log (or set SUPERGRAVITY_DEBUG=1)
sgy --no-mouse   # disable mouse reporting
sgy --help
sgy --version
```

`supergravity-cli` also works as the full command alias for `sgy`.

## Features

- Keyboard-first pickers (`/model`, `/effort`, `/mode`), approvals and `ask_question` answers. Nothing is added to your prompts.
- Parallel background sessions, with an Agents view on `←`, plus `/resume`, `/fork` and `/add-dir`.
- Token, context (`/context`) and account quota (`/usage`) visibility. Quota uses only `agy usage --json` (agy 1.5.22+) and never reads agy credentials. `/quota off` turns it off.
- Image paste (Ctrl+V or a pasted path), `@` file mentions, and a permission-mode bar (`Shift+Tab`).

## State directory

`~/.local/state/supergravity/` (respects `$XDG_STATE_HOME`). The data is migrated automatically, once, from `anti-friction/`.

## Platform support

Tested on Linux (Wayland, Konsole and Zed). X11 clipboard image paste, macOS, and Windows have not been verified yet.

## Disclaimers

- Not affiliated with or endorsed by Google.
- Not related to the other `supergravity` npm package (`mithun50/SuperGravity`).

## License

[MIT](./LICENSE)
