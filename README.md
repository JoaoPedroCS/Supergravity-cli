# Supergravity

Formerly Anti-Friction.

A Claude Code-style terminal UI for Google's Antigravity CLI. It is an ACP client for the **unmodified** `agy acp`, talking JSON-RPC over stdin/stdout.

## Install

```bash
npm i -g supergravity-cli
```

Requires Node 24+ and `agy` (Antigravity CLI) installed and logged in (`agy acp --login`).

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

- ACP client for the unmodified `agy acp`: keyboard-first pickers and approvals, parallel background sessions, token and context visibility, and images.
- Permissions mode bar under the prompt; press `Shift+Tab` to cycle modes. It uses `session/set_config_option`, so nothing is added to your prompts.
- `/quota` and `/usage` show **% used** for Gemini and Claude/GPT, and a compact segment appears in the status line. This needs `agy` 1.5.22 or newer and uses only the first-party `agy usage --json`. It never reads agy credentials or tokens. `/quota off` turns it off.

## State directory

`~/.local/state/supergravity/` (respects `$XDG_STATE_HOME`). The data is migrated automatically, once, from `anti-friction/`.

## Disclaimers

- Not affiliated with or endorsed by Google.
- Not related to the other `supergravity` npm package (`mithun50/SuperGravity`).
