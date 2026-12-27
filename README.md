# Charon

[![CI](https://github.com/Lomchat/charon/actions/workflows/ci.yml/badge.svg)](https://github.com/Lomchat/charon/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Lomchat/charon)](https://github.com/Lomchat/charon/releases/latest)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**Claude Code, Codex, Antigravity and Grok Build (Cursor) in one browser tab, on your
computer and on all your servers.** Start a session at your desk, approve its
next step from your phone. Self-hosted, for one person.

![Charon: machines and sessions on the left, a Claude conversation in the middle, the project's files on the right](./docs/img/dashboard.png)

## Install

**Linux or macOS**

```bash
curl -fsSL https://github.com/Lomchat/charon/releases/latest/download/install.sh | sh
```

**Windows** (PowerShell; runs in WSL2, installed if needed)

```powershell
irm https://github.com/Lomchat/charon/releases/latest/download/install.ps1 | iex
```

No Node, Python, compiler or root needed. Charon opens in your browser, signed
in, with **this computer** as its first machine: sign in to Claude, Codex… and
start a session.

| Command | |
| --- | --- |
| `charon` | open it (so does its icon in your applications) |
| `charon status` · `start` · `stop` · `logs` | the service, started with your session |
| `charon update` | the latest release; undone if it does not start |
| `charon password` | to sign in from another device |
| `charon uninstall` | keeps your data; `--purge` removes it |

Works on macOS 13.5+, Windows 10 2004+, and Linux with glibc 2.33+ (Ubuntu
22.04, Debian 12, RHEL 9…), x64 or ARM. For a server, Docker or Alpine:
[docs/server.md](./docs/server.md).

> **macOS support is new.** Something off?
> [Tell us](https://github.com/Lomchat/charon/issues/new?template=bug_report.yml).

## What it does

### Sessions

- **They keep going.** Close the tab, lose the network, restart Charon: the
  session runs on, and the page replays what it missed.
- **Read as it writes.** Claude's answer appears word by word, like Codex's;
  **Settings → Claude → Live text** shows each paragraph whole instead.
- **Sign in once.** An account works on every machine. Keep several per
  provider, watch their quotas, move a session from one to another.
- **Approve from anywhere.** Commands, edits and questions arrive as cards, with
  push or Telegram notifications.
- **Go back.** Fork from any message, even into another provider; rewind, or
  edit the history itself.
- **Work together.** Every session has an `@handle`. _"Ask `@api-review` to check
  this migration"_: the message is delivered and the answer comes back. A
  session can also open its own sub-sessions.
- **See what you use.** Per account, project, model and session: tokens, what they
  would cost at API prices, and which session filled your weekly limit.
- **Ask for later.** _"Tomorrow at 9, tell me how the tests went"_, _"every
  Monday"_: the session gets its reminder in the same conversation, asleep or
  not, with no browser open.
- **Routines** run a prompt on a schedule, each time in a new session.
- **Find anything** with `Ctrl/⌘+K`: sessions, messages, files, projects.

| | Claude | Codex | Antigravity | Grok Build (Cursor) |
| --- | :---: | :---: | :---: | :---: |
| Approval cards | ✓ | ✓ | ✓ | its own modes |
| Fork, compact, import past sessions | ✓ | ✓ | ✓ | ✓ |
| Rewind, edit the history | ✓ | ✓ | | |
| Context gauge, quotas | ✓ | ✓ | ✓ | |
| Compatible third-party endpoints | ✓ | ✓ | | |

Antigravity and Grok Build are off until you enable them in **Settings**.

### Files and git

<img src="./docs/img/editor.png" alt="The editor, with the project's files beside it" width="49%"> <img src="./docs/img/diff.png" alt="The side-by-side diff reader" width="49%">

- **Explorer** with git status, and a mark on the files an agent is reading or
  writing. Upload, download, search in the project.
- **Editor** with diagnostics, go-to-definition and rename when the language
  server is installed. It never overwrites a file that changed meanwhile.
- **Git**: diffs, commits of the files you tick, push, pull, branches, history.
  Nothing forced, nothing reset.
- **Viewers** for images, PDF, Office, notebooks, SQLite, 3D models, archives,
  and a live preview of HTML pages.

### Terminals

<img src="./docs/img/shell.png" alt="A persistent terminal next to the sessions" width="70%">

They survive restarts of the browser, of Charon and of its agent, scrollback
included.

### On your phone

<img src="./docs/img/mobile-select.png" alt="The session list on a phone" width="24%"> <img src="./docs/img/mobile-chat.png" alt="A conversation on a phone" width="24%">

The same interface, reflowed. [Five themes](./docs/screenshots.md), light and
dark.

## Add a server

**Machines & paths → + machine**, then **install**. It only needs SSH by key (and
`git`, for source control): Charon installs its agent, the provider runtimes, and
Python if it is missing. Debian/Ubuntu, Fedora/RHEL, Arch and Alpine. Each machine's chips
say what is not ready and fix it in one click.

## How it works

```
Browser ◄── HTTPS ──► Charon ◄── SSH, or direct on this computer ──► charon-agent, one per machine
                      SQLite                                          sessions · files · git · terminals
```

- **Charon** is a single Node process: Hono, React, SQLite.
- **`charon-agent`** is a Python file with no dependency. It runs the official
  SDKs and CLIs under your user, listens on a private Unix socket, opens no port,
  and logs every event so nothing is lost while Charon is away.
- There is no Charon cloud: conversations and credentials stay on your machines,
  and stored credentials are encrypted.

**Permission modes are not a sandbox.** A session allowed to run commands can
reach whatever its user can. Give code you don't trust a session without bypass,
under a user that holds nothing else. More in [SECURITY.md](./SECURITY.md).

## Non-goals

- Several users, roles, SSO, a hosted version.
- Replacing a desktop IDE or a full git client.
- \*BSD, Windows without WSL2, macOS over SSH.

## More

[Server, Docker, configuration](./docs/server.md) ·
[Automation API](./docs/api.md) ·
[Contributing](./CONTRIBUTING.md) ·
[Architecture](./docs/adr-001-charon-agent.md) ·
[Security](./SECURITY.md) ·
[Code of conduct](./CODE_OF_CONDUCT.md)

[Apache 2.0](./LICENSE) © Lomchat. Screenshots use fictitious data.
