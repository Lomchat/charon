# Themes and screenshots

Choose a theme in **Settings → General**. It applies to every open tab and
device, and to the terminal and the editor.

| | |
| --- | --- |
| **Nordic Tokyo** (default) ![Nordic Tokyo](./img/dashboard.png) | **Daylight** ![Daylight](./img/theme-daylight.png) |
| **Etonc** ![Etonc](./img/theme-etonc.png) | **Cupertino** ![Cupertino](./img/theme-cupertino.png) |
| **Cupertino Night** ![Cupertino Night](./img/theme-cupertino-night.png) | |

**Adding one:** a block of tokens in `app/themes.css` and an entry in
`app/themes.ts`. `tests/themes.test.ts` fails if a token is missing or a
stylesheet hard-codes a colour.

## Recapture

Sessions, accounts and servers are fictitious; files, Git, editor and terminal
are live, served by an isolated agent. Needs a Linux machine with Node 24,
Python 3.10+ and SSH to itself. The setup resets `/srv/checkout-service` and the
`charondemo` user: keep both for this.

```sh
# in a separate checkout (npm run build would also deploy)
npm ci && node scripts/build-client.mjs && node scripts/build-server.mjs
npm install --no-save --package-lock=false playwright && npx playwright install chromium

export DATABASE_URL=./data/demo.db SESSION_SECRET=… MASTER_PASSWORD=… MASTER_SALT=…
node scripts/migrate.mjs && node scripts/demo-seed.mjs && sudo bash scripts/demo-agent-setup.sh
NODE_ENV=production PORT=10999 CHARON_DISABLE_AUTOCONNECT=1 node server.js   # another terminal

node scripts/demo-shots.mjs      # → docs/img; SHOTS=dashboard,editor for some
```

Look at every image before committing it.
