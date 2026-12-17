# Running Charon on a server

For a hub that stays up and is reachable from every device. On your own
computer, the [installer](../README.md#install) does all of this.

## From the sources

Needs Node.js ≥ 24, `openssl` and an `ssh` client. On Linux, glibc 2.33+ or musl.

```bash
git clone https://github.com/Lomchat/charon.git && cd charon
cp .env.example .env     # a password of 12+ characters, and three secrets:
                         # openssl rand -hex 32 for MASTER_SALT, SESSION_SECRET, SYNC_TOKEN
npm ci
npm run build            # also applies the database migrations
npm start                # http://127.0.0.1:10556
```

As a service: [charon.service.example](./charon.service.example).

**Update:** stop the hub, `git pull && npm ci && npm run build`, start it.
Sessions keep running meanwhile.

Whatever the install, Charon asks GitHub once an hour for a newer release: an
arrow on the logo then gives the command. It never updates itself.

## With Docker

```bash
git clone https://github.com/Lomchat/charon.git && cd charon
cp .env.example .env                                # filled as above
install -m 600 ~/.ssh/id_ed25519 docker/ssh/        # the key to your servers, no passphrase
docker compose up -d --build                        # http://127.0.0.1:10556
```

**Update:** `git pull && docker compose up -d --build`.

The database is in `./data`. `HOST` from `.env` is ignored: the `ports:` line of
`docker-compose.yml` decides who can reach it. A key with an unusual name goes
in **Settings → SSH key** as `/home/charon/.ssh/<name>`. The container itself is
not offered as a machine.

## Behind a reverse proxy

Charon listens on `127.0.0.1:10556` and expects HTTPS in front. Caddy needs
nothing more:

```
charon.example.com {
  reverse_proxy 127.0.0.1:10556
}
```

nginx must also forward the WebSocket upgrade (terminals) and not buffer
(live events):

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }   # in http {}

server {
  listen 443 ssl;
  server_name charon.example.com;
  ssl_certificate ...; ssl_certificate_key ...;

  location / {
    proxy_pass http://127.0.0.1:10556;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
    proxy_read_timeout 1h; proxy_send_timeout 1h;
  }
}
```

Set the **public URL** in Settings so notifications link to it.
`GET /api/health` answers 200 or 503 without a login.

## Configuration

`.env`, read at start:

| Variable | |
| --- | --- |
| `MASTER_PASSWORD` | **Required.** The login, and half of the key that encrypts stored credentials. 12 characters or more. |
| `MASTER_SALT` | **Required.** The other half. |
| `SESSION_SECRET` | **Required.** Signs the logins; changing it signs everyone out. |
| `SYNC_TOKEN` | **Required.** Bearer token of `POST /api/sync`, which adds machines from another tool. |
| `HOST`, `PORT` | Default `127.0.0.1`, `10556`. |
| `DATABASE_URL` | Default `./data/charon.db`. |
| `VAPID_SUBJECT` | `mailto:` or `https:` contact for Web Push. |
| `CHARON_SESSION_DAYS` | Days a browser stays signed in without use. Default 1. |
| `CHARON_API_TOKEN` | 32+ characters. Lets a program create and drive sessions with `Authorization: Bearer` ([automation API](./api.md)). As powerful as an SSH key. |
| `CHARON_INSTANCE` | A name, when two hubs manage the same machine: each gets its own agent. |
| `CHARON_LOCAL_MACHINE` | `false` hides "this computer". |
| `CHARON_CLAUDE_SETTING_SOURCES` | First default for the [settings files](#claude-settings-files), on a new database only. |
| `CHARON_AUTH_REQUIRED`, `CHARON_ALLOWED_HOSTS` | [Without a password](#without-a-password). |

An Anthropic API key in **Settings → Claude** is optional: it drafts commit
messages and refreshes the model list. Nothing else uses it.

### The password

Never edit `MASTER_PASSWORD` or `MASTER_SALT` by hand: the stored credentials
would be lost. Stop the hub and run `node scripts/rotate-master-password.mjs`,
which re-encrypts them. Conversations are not encrypted: protect the database and
its backups.

### Without a password

`CHARON_AUTH_REQUIRED=false` removes the login. Anyone who reaches the port then
controls every machine, so only where the port is already private (loopback, VPN,
SSH tunnel). Such a hub answers only to `localhost`, IP addresses, one-word and
`.local`/`.lan`/`.internal` names, and its public URL; list any other name in
`CHARON_ALLOWED_HOSTS`.

### Claude settings files

| Scope | File |
| --- | --- |
| `user` | `~/.claude/settings.json` on the machine |
| `project` | `<folder>/.claude/settings.json`, and the folder's `CLAUDE.md` |
| `local` | `<folder>/.claude/settings.local.json` |

Chosen in **Settings → Claude**, then per machine and per session. Default:
`project` on a server, all three with the installer. `user` may hold an API key,
which moves sessions to API billing.

## Troubleshooting

| | |
| --- | --- |
| A machine is red | Its chips in **Machines & paths** name the problem and offer the fix. |
| Terminals loop on "reconnecting…" | The proxy does not forward the WebSocket upgrade. |
| "this Charon has no password, so it only answers to names it knows" | Add the name to `CHARON_ALLOWED_HOSTS`. |
| Docker: the port refuses connections | Something sets `HOST` in the container. Remove it. |
| Docker: every server fails, or `SQLITE_CANTOPEN` | Wrong owner on a mount. `docker compose logs` names the file. |
| A session stays on "thinking" | **Force stop**: it can be resumed. |
