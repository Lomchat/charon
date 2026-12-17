# Contributing to Charon

Thanks for contributing. This is the minimum you need to be productive.

## Development setup

```bash
git clone https://github.com/Lomchat/charon.git
cd charon
cp .env.example .env  # fill in MASTER_PASSWORD, MASTER_SALT, SESSION_SECRET, SYNC_TOKEN
npm ci
npm run db:migrate
npm run dev           # http://127.0.0.1:10556
```

`npm run dev` runs `server.js` with the UI served by Vite (hot reload) and the
server bundle rebuilt on every change; `npm start` runs the production build.
`HOST` / `PORT` override the defaults. Your own computer is enough to test
against (**Machines & paths → + this computer**); over SSH, any throwaway box.

## Repo map

- `app/` — the UI (React): one responsive UI at `/`; `web/` — the page entries
  (HTML + mount) Vite builds.
- `server/api/**/route.ts` — the API routes, served by the Hono router
  (`server/apiRouter.ts`).
- `lib/` — server logic (DB, auth, crypto, agent client pool, bootstrap) and
  shared types.
- `agent/charon_agent/` — the Python daemon run on each VPS; `agent/tests/` its
  `unittest` suites; `agent/dist/charon-agent.pyz` the built zipapp,
  **committed** and diffed by CI.
- `server/http/` — the HTTP app (Hono): auth gate + CSRF `Origin` check
  (`gate.ts`), pages, login, client build files.
- `server.js` — the process; the shell WebSocket at `/api/shells/<id>/ws`
  authenticates against SQLite itself (the gate never sees an upgrade).
- `tests/` — Vitest suites for the hub.
- `drizzle/` — SQL migrations + journal.
- `scripts/` — `migrate.mjs`, the prebuild `check-protocol-sync.mjs`, CI's
  `check-agent-version-bump.mjs`, smoke and demo-capture scripts.
- `docs/` — hosting guide, ADR-001, screenshot guide, systemd example.
- `docker/` — entrypoint + the bind-mounted `docker/ssh` (gitignored).
- `bin/charon.mjs`, `install.sh`, `install.ps1` — the installed product;
  `.github/workflows/release.yml` tests it on every system, then publishes.
- `.github/workflows/ci.yml` — the gates your PR must pass.

The JSON-RPC spec is the code: `agent/charon_agent/protocol.py` (`METHODS`)
mirrored by `lib/server/agent/types.ts`; the build fails on drift. The DB schema
is `lib/db/schema.ts`. Maintainers keep a private operational guide; nothing in
it is required to contribute.

## Common tasks

### Add a database migration

```bash
# edit lib/db/schema.ts
npm run db:generate                   # → drizzle/NNNN_<name>.sql — inspect it
npm run db:migrate
git add drizzle/*.sql drizzle/meta/   # commit BOTH
```

### Add a JSON-RPC method

1. Handler in `agent/charon_agent/server.py`, routed through exactly one of
   `_META_METHODS`, `_SESSION_METHODS` or `_SHELL_METHODS` (helpers live in the
   session modules, `shell.py`, `fsnav.py`, `filetools.py`, `git.py`, `lsp.py`…).
2. The name in `METHODS` (`agent/charon_agent/protocol.py`).
3. The TypeScript mirror: `AgentMethodName` (and event types) in
   `lib/server/agent/types.ts`, a wrapper in `lib/server/agent/AgentClient.ts`.

Then bump `__version__` in `agent/charon_agent/__init__.py` and run
`bash agent/build.sh`. Tests assert `METHODS` is exactly the union of the
dispatch sets; the prebuild check asserts Python and TypeScript agree.

### Add an API route

`server/api/<path>/route.ts` (then `node scripts/gen-api-routes.mjs`), a client
wrapper in `lib/api.ts`, typed bodies in `lib/types/api.ts`.

### Modify the UI

State mostly lives in `app/HubPanel.tsx` (the shell) and
`app/SessionView.tsx` (the chat), which share the `useSessionStream`
hook. Check it before adding another `useEffect`.

## Conventions

- **TypeScript** for the hub; no new `any`.
- **Formatting**: no enforced formatter — match the file (two spaces,
  semicolons, single quotes).
- **Commits / PR titles**: imperative subject ("fix permission queue race"),
  short body if needed.
- **Comments**: English for new code; some existing comments are French.
- **Docs**: `README.md` for what a user must know, in as few words as possible
  (`docs/server.md` for hosting), an ADR when an architectural
  decision changes. Stale docs are bugs.

## Tests

```bash
npm test            # Vitest — tests/**/*.test.ts + lib/**/*.test.ts
npm run test:watch
npm run test:py     # stdlib unittest — agent/tests/ (newest python3.13…3.10)
```

Add a regression test with a bug fix and coverage for new pure logic. What needs
a browser or a live VPS isn't unit-testable: describe your
manual verification in the PR.

## Submitting a PR

1. Fork, branch from `main`, keep the PR to one logical change.
2. If you change observable behaviour (protocol, schema, API shape, build,
   env vars, deployment, agent lifecycle), say so in the PR body.
3. Run the CI gates:

   ```bash
   npm run typecheck
   npm test && npm run test:py
   DATABASE_URL=/tmp/charon-ci.db npm run db:migrate   # fresh DB
   npm run build                                        # protocol sync + Vite + server bundle
   bash agent/build.sh                                  # if you touched agent/
   git diff --exit-code agent/dist/charon-agent.pyz     # must be clean
   ```

   The pyz build is byte-reproducible; an `agent/` change without a bumped
   `__version__` and a rebuilt, committed pyz fails CI. CI also runs a blocking
   `npm audit --omit=dev --audit-level=high` and a Docker job.

   On an installed checkout, `npm run build` also migrates the database and
   triggers the local auto-deploy: use an isolated checkout and database if you
   don't mean to deploy.
4. Open the PR and link related issues. For architectural changes (protocol,
   persistence, SSH transport), open an issue first.

## Reporting bugs

Use the bug report template with: commit SHA, Node and Python versions, VPS
distro, steps to reproduce (observed vs expected), and relevant
`journalctl -u charon` or `~/.charon/agent.log` lines.

## Security

**Do not** open a public issue for vulnerabilities: see [SECURITY.md](./SECURITY.md).
