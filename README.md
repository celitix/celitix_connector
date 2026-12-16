# Celitix Connector

Connects stores, CRMs, forms and Slack to Celitix: their events (orders, leads, tickets,
form responses...) send WhatsApp, SMS or Slack messages. Express 5, Prisma 7 on
MySQL/MariaDB, TypeScript.

Contents: [Setup](#setup) · [Environment](#environment) ·
[Database migrations](#database-migrations) · [Going live](#going-live) ·
[Moving from zalo/server](#moving-from-zaloserver) · [Connectors](#connectors)

## Setup

### Requirements

- Node 20 or newer (`.nvmrc` pins 24)
- MySQL 8 or MariaDB 10.6+ (or Docker, see [Docker](#docker))
- The panel backend running (`PANEL_API_BASE_URL`): it checks every panel login
- For OAuth sign-ins and webhooks: a public `https://` address for this server. Locally,
  use a tunnel (VS Code Dev Tunnels, ngrok, cloudflared)

### Steps

1. Install the packages (this also installs the git hooks):

   ```bash
   npm install
   ```

2. Create the database and a user for it (skip with Docker):

   ```sql
   CREATE DATABASE celitix_connector CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   CREATE USER 'celitix'@'%' IDENTIFIED BY 'a-strong-password';
   GRANT ALL PRIVILEGES ON celitix_connector.* TO 'celitix'@'%';
   ```

   `prisma migrate dev` also needs `CREATE` rights on the server for its shadow database;
   `prisma migrate deploy` (production) does not.

3. Create `.env` from the example and fill it in (see [Environment](#environment)):

   ```bash
   cp .env.example .env
   ```

   Generate the encryption key once and keep it safe:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

4. Generate the Prisma client (needed before `typecheck`, `lint`, `test` and `start`;
   `generated/` is not committed):

   ```bash
   npx prisma generate
   ```

5. Create the tables (see [Database migrations](#database-migrations)):

   ```bash
   npx prisma migrate deploy
   ```

6. Start the server (reloads on edits):

   ```bash
   npm start
   ```

   Check it: `GET http://localhost:<PORT>/health` returns `{ "status": "ok" }`.

7. Optional: run the checks.

   ```bash
   npm run typecheck && npm run lint && npm test
   ```

## Environment

Every variable is checked at start by the Zod schema in
[`src/lib/env.ts`](src/lib/env.ts); a missing or wrong value stops the server with the
reason. [`.env.example`](.env.example) lists them all with comments. Never commit `.env`.

### Required

| Variable                                                                                | What it is                                                                                  |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                          | `mysql://user:password@host:3306/db_name`, used by Prisma migrations                        |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME` | The same database, used by the server at run time                                           |
| `ENCRYPTION_KEY`                                                                        | 32 random bytes (base64 or 64 hex). Encrypts every stored credential and webhook payload    |
| `PANEL_API_BASE_URL`                                                                    | The panel backend; verifies the `Authorization: Bearer` login token and says the `userSrno` |

> **Never change or lose `ENCRYPTION_KEY`** once data exists: every stored token, key and
> payload becomes unreadable, and every connection has to be connected again. Keep it in
> your secrets manager, with a backup.

### Server

| Variable                                 | Default                   | What it is                                                         |
| ---------------------------------------- | ------------------------- | ------------------------------------------------------------------ |
| `NODE_ENV`                               | `development`             | `production` on servers (JSON logs, no `*` CORS)                   |
| `PORT`                                   | `3000`                    | Port to listen on                                                  |
| `LOG_LEVEL`                              | `info`                    | `fatal` … `trace`, or `silent`                                     |
| `PUBLIC_URL`                             | empty                     | Public `https://` URL of this server. OAuth and webhooks need it   |
| `PANEL_URL`                              | `http://localhost:5173`   | The panel web app; sign-ins return the browser here                |
| `CORS_ORIGIN`                            | `*`                       | Comma-separated allowed origins (`PANEL_URL` is always allowed)    |
| `TRUST_PROXY`                            | `0`                       | Proxies in front of the server (for the client IP rate limits use) |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX` | `60000`, `100`            | Requests allowed per address per window                            |
| `CELITIX_API_BASE_URL`                   | `https://api.celitix.com` | WhatsApp and SMS send API                                          |
| `EVENT_RETENTION_DAYS`                   | `30`                      | Days to keep processed payloads and activity logs                  |

### Connectors (each optional)

A connector whose variables are empty still loads; only its sign-in or webhooks are off,
and `/api/config` tells the panel so. Every redirect and webhook address below starts
with your `PUBLIC_URL`.

| Connector                | Variables                                                                                                                                                             | Set up on the platform                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shopify                  | `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_SCOPES`, `SHOPIFY_API_VERSION`                                                                                      | App URL redirect `/oauth/callback`; webhooks to `/webhooks/shopify`                                                                              |
| WooCommerce, LeadSquared | none                                                                                                                                                                  | Users connect with their own keys                                                                                                                |
| Google Sheets / Forms    | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_PICKER_API_KEY`, `GOOGLE_PROJECT_NUMBER` (optional: `GOOGLE_REDIRECT_URI`, `GOOGLE_*_SECONDS`, `GOOGLE_PUBSUB_*`) | Web OAuth client with redirect `/oauth/google/callback`; enable the Drive, Sheets, Forms and Picker APIs                                         |
| Zoho CRM / Desk          | `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET` (optional: `ZOHO_CLIENT_SECRET_IN/COM/EU/AU/JP`)                                                                               | Server-based client at api-console.zoho.com, redirect `/oauth/zoho/callback`. Without it users connect with a Self Client                        |
| Freshdesk / Freshsales   | none                                                                                                                                                                  | Users connect with their own API key                                                                                                             |
| Slack                    | `SLACK_APP_ID`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` (optional: `SLACK_REDIRECT_URI`)                                                     | Redirect `/oauth/slack/callback`; bot scopes `chat:write channels:read channels:history users:read im:write`; events to `/webhooks/slack/events` |
| Salesforce               | `SF_CLIENT_ID`, `SF_CLIENT_SECRET` (optional: `SF_REDIRECT_URI`, `SF_API_VERSION`, `SF_POLL_SECONDS`)                                                                 | External Client App, callback `/oauth/salesforce/callback`, scopes `api refresh_token`, PKCE required                                            |

Tests never read your `.env` values for these: [`vitest.config.ts`](vitest.config.ts)
pins them.

## Database migrations

The schema is [`prisma/schema.prisma`](prisma/schema.prisma); each change is a SQL file
under [`prisma/migrations`](prisma/migrations), applied in order. Every table has
`user_srno` (INT, the panel account number).

| Migration                              | Adds                                                         |
| -------------------------------------- | ------------------------------------------------------------ |
| `20261214000000_shopify_connector`     | All base tables: stores, events, rules, logs, sign-in states |
| `20261214120000_woocommerce_connector` | The per-store webhook secret                                 |
| `20261214150000_google_connector`      | Google rows (each sheet row or form response sent once)      |
| `20261216000000_user_srno_int`         | Changes `user_srno` from text to INT on every table          |

The later connectors (Zoho, Freshworks, Slack, Salesforce) need no schema change.

Without Prisma, [`database/schema.sql`](database/schema.sql) creates the whole schema in one
file, for an empty database: `mysql -u <user> -p <database> < database/schema.sql`.

### Apply them (every environment)

```bash
npx prisma migrate deploy   # applies only what is missing, never drops data
npx prisma migrate status   # shows what is applied
```

Run it before starting a new version of the server. It uses `DATABASE_URL`.

### Change the schema (development only)

1. Edit `prisma/schema.prisma`. A new table needs `userSrno` (`user_srno`), and a child
   table references its parent by `(id, user_srno)`.
2. Create the migration and apply it locally:

   ```bash
   npx prisma migrate dev --name short_description
   ```

3. Read the generated SQL, then commit it with the schema change.

Never edit a migration that has been applied anywhere; add a new one.

### When a migration fails

- **P3018 / P3009 (a migration failed part-way):** look at the error, fix the database by
  hand (for example drop a half-created table) or fix the cause, then mark it and rerun:

  ```bash
  npx prisma migrate resolve --rolled-back <migration_name>
  npx prisma migrate deploy
  ```

  If the change is in fact already in the database, use `--applied <migration_name>`.

- **Tables already exist but have no migration history** (a database created another
  way): back it up, then mark the base migration as applied with
  `npx prisma migrate resolve --applied 20261214000000_shopify_connector` and deploy.
- **Never run `prisma migrate reset` or `prisma db push` on a database with real data.**
  Both can drop data.

### Backups

Back up before every migration in production, for example
`mysqldump --single-transaction celitix_connector > backup.sql`. A backup is only useful
with the same `ENCRYPTION_KEY`.

## Going live

1. Set `NODE_ENV=production`, a real `PUBLIC_URL` (https) and `CORS_ORIGIN` (the panel's
   address), and `TRUST_PROXY` to the number of proxies in front.
2. Apply the migrations: `npx prisma migrate deploy`.
3. Build and run:

   ```bash
   npm run build
   npm run serve
   ```

   Or with Docker (see [Docker](#docker)). The image does not run migrations; run
   `npx prisma migrate deploy` against the database first.

4. On each platform, register the redirect and webhook addresses from
   [Connectors](#connectors-each-optional) with the production `PUBLIC_URL`.
5. Check `GET /health`, then connect one store and send a test message from the panel.

Run one server process per database for now: the background tasks (event worker,
Google checks, Zoho renewal, Salesforce polling) run inside the process.

## Moving from zalo/server

The old `zalo/server` kept its data in SQLite with its own encryption key and tenant ids.
That data is **not copied automatically**, on purpose:

- Its tokens and keys were encrypted with the old key; most OAuth tokens are also tied to
  the old redirect addresses, and connecting again gives fresh, scoped access.
- Every row here must belong to a panel account (`user_srno`), which the old tenant ids
  do not reliably map to.

To move over:

1. Set up this server and its database as above, alongside the old one.
2. Point each platform's redirect and webhook addresses at this server's `PUBLIC_URL`.
3. Each account connects its stores again from the panel, chooses its events and sets up
   its messages. Old Shopify, WooCommerce and Zoho webhooks are replaced when the store
   is connected here (Shopify and WooCommerce webhooks are re-registered; old ones can be
   removed in the platform).
4. When every account has moved, stop the old server and archive its SQLite file
   securely (it holds encrypted credentials).

Old event history and logs stay in the archived file; they are not needed here.

## Scripts

| Script               | Does                                           |
| -------------------- | ---------------------------------------------- |
| `npm start`          | Dev server with watch reload (`tsx`)           |
| `npm run build`      | `prisma generate` + bundle to `dist/` (`tsup`) |
| `npm run serve`      | Run the built bundle                           |
| `npm run typecheck`  | `tsc --noEmit`                                 |
| `npm run lint`       | ESLint (type-aware)                            |
| `npm run format`     | Prettier over the repo                         |
| `npm test`           | Vitest once                                    |
| `npm run test:watch` | Vitest in watch mode                           |

## Layout

```
src/
  app.ts          Express app + middleware + error handling (exported for tests)
  index.ts        Server entry: listen, graceful shutdown
  app.test.ts     Supertest coverage of the app
  lib/
    env.ts        Zod-validated, typed environment
    logger.ts     Pino logger (pretty in dev, JSON in prod)
    prisma.ts     PrismaClient on the MariaDB adapter
    errors.ts     HttpError / NotFoundError
```

`app.ts` is separate from `index.ts` so tests can import the app without
binding a port.

## Endpoints

| Method | Path      | Returns                    |
| ------ | --------- | -------------------------- |
| `GET`  | `/`       | `{ message: "Welcome" }`   |
| `GET`  | `/health` | `{ status: "ok", uptime }` |

## Connectors

Ported from the earlier `zalo/server` one connector at a time. **Shopify**,
**WooCommerce**, **LeadSquared**, **Google Sheets**, **Google Forms**, **Zoho CRM**,
**Zoho Desk**, **Freshdesk**, **Freshsales**, **Slack** and **Salesforce** are done:

| Area                         | Paths                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Shopify (signed, public)     | `GET /oauth/callback`, `POST /webhooks/shopify`                                                                   |
| WooCommerce (signed, public) | `POST /webhooks/woocommerce/:id`, `POST /oauth/woocommerce/callback`, `GET …/return`                              |
| Stores (panel login)         | `/api/me`, `/api/config`, `/api/stores…`, `/api/events…`, `/api/logs`                                             |
| WooCommerce (panel login)    | `POST /api/stores/woocommerce/connect`, `POST /api/stores/woocommerce/authorize/{start,complete}`                 |
| LeadSquared                  | `HEAD`/`POST /webhooks/leadsquared/:id?topic=…` (secret header), `POST /api/stores/leadsquared/connect`           |
| Google (public)              | `GET /oauth/google/callback`, `POST /webhooks/google/drive`, `POST /webhooks/google/pubsub`                       |
| Google (panel login)         | `POST /api/stores/google/oauth/{start,complete}`, `/api/stores/:id/google{,/picker,/inspect,/source,/tabs,/sync}` |
| Zoho (public)                | `GET /oauth/zoho/callback`, `POST /webhooks/zoho/:id`, `GET`/`POST /webhooks/zohodesk/:id?key=…`                  |
| Zoho (panel login)           | `POST /api/stores/{zoho,zohodesk}/connect`, `POST /api/stores/{zoho,zohodesk}/oauth/{start,complete}`             |
| Freshdesk / Freshsales       | `POST /webhooks/freshworks/:id?topic=…` (secret header), `POST /api/stores/{freshdesk,freshsales}/connect`        |
| Slack (public)               | `GET /oauth/slack/callback`, `POST /webhooks/slack/events` (Slack-signed)                                         |
| Salesforce                   | `GET /oauth/salesforce/callback`, `POST /api/stores/salesforce/oauth/{start,complete}` (records found by polling) |
| Slack (panel login)          | `POST /api/stores/slack/oauth/{start,complete}`, `/api/stores/:id/slack{,/channels,/users,/watch}`                |
| Manual webhook setup         | `GET /api/stores/:id/webhook-setup`, `POST /api/stores/:id/webhook-setup/auto` (Freshdesk automation rules)       |
| Integration screens          | `/api/v1/integrations` — connections, events, logs                                                                |
| WhatsApp / SMS messages      | `/api/v1/integrations/messaging/…`, `/api/v1/integrations/messages…`                                              |

Security:

- `/api` needs the panel's `Authorization: Bearer` token. The panel backend says which
  account it is; that `userSrno` scopes every query. A `?userSrno=` that differs is a 403.
- Shopify webhooks and the OAuth callback are checked by HMAC; OAuth codes are parked
  and can only be completed by the account that started the flow.
- WooCommerce webhooks are checked by HMAC with each store's own secret. Store addresses
  are the user's, so calls to them go only to public `https://` hosts, pinned to the
  checked address (no requests into your own network), without following redirects.
- LeadSquared keys are only sent to LeadSquared's own regional API hosts. Its webhooks
  carry a per-account secret header; only the lead fields that are used are stored.
- Google uses Sign in with Google with PKCE and the `drive.file` scope, so only the files
  the user picks in Google Picker are reachable. Calls go only to Google's own hosts. Drive
  notifications carry a per-connection secret token; Pub/Sub pushes are checked against
  Google's signing keys, audience and service account. Each row or response is sent once,
  and rows already in the sheet when it is connected are never sent. A connected tab or
  form belongs to one account; another account only sees that it is taken.
- Zoho CRM and Zoho Desk connect with Sign in with Zoho (one server client, one redirect
  address for both) or the user's own Self Client. Calls go only to Zoho's own hosts for
  the chosen data centre. CRM notifications must echo the connection's channel token and
  come from its own channel; each record is then read from Zoho and only the fields used
  are stored. Desk deliveries carry the connection's secret key, and events of another
  organization are dropped. CRM channels expire within a week and are renewed hourly.
  Disconnecting removes the channels or webhook and revokes the Zoho grant.
- Freshdesk and Freshsales keys are only sent to the account's own `<name>.freshdesk.com`
  or `<name>.myfreshworks.com` / `.freshsales.io` host. Freshsales webhooks are added by
  the user to a workflow from the setup screen, with the same per-account secret header.
  Freshdesk keys are only sent to its own host. Freshdesk
  has no webhook API, so the webhook is an automation rule (created by Celitix, or by
  the user from the setup screen) carrying a per-account secret header. Only the ticket
  fields that are used are stored; the setup screen, which shows the secret, is only for
  the owning account. Disconnecting removes our rules and forgets the key and secret.
- Salesforce connects with Sign in with Salesforce (authorization code with PKCE, at
  login.salesforce.com or a validated My Domain). Tokens are sent only to Salesforce hosts;
  records are polled every `SF_POLL_SECONDS`, starting from when an event is switched on,
  so no history is ever messaged. A revoked grant marks the connection for reconnecting.
- Slack connects with Sign in with Slack (one app, bot token, least scopes; the app id,
  token type and scopes are checked). Event deliveries must carry a valid Slack signature
  less than five minutes old; only ids and message text are stored, and names are read
  when the event is processed. Slack alerts post only to a workspace of the message's own
  account, to channels the app was invited to, and event values are escaped so they
  cannot mention `@channel`. An uninstall or revoked token pauses the workspace's alerts.
- Credentials, the Celitix API key and webhook payloads are stored AES-256-GCM encrypted.
- Rate limits per address and per account; JSON bodies capped at 100 KB, webhooks at 2 MB.

Data integrity: every table has `user_srno`. Child rows reference their parent by
`(id, user_srno)`, so the database refuses a row whose account differs from its store's.
A redelivered webhook is stored once (`UNIQUE(store_id, webhook_id)`), a Google row is
queued together with its "seen" mark in one transaction (`PRIMARY KEY(store_id, row_id)`),
a message runs once
per event (`UNIQUE(event_id, rule_id)`), and the same message twice for one event is refused.

See [Database migrations](#database-migrations).

## Docker

```bash
docker compose up --build
```

Brings up MariaDB plus the API. Compose overrides `DATABASE_HOST` to `db`; the
rest comes from your `.env`.

## Git hooks

Managed by Husky, installed automatically via the `prepare` script.

| Hook         | Runs                                    |
| ------------ | --------------------------------------- |
| `pre-commit` | `npm run typecheck`, then `lint-staged` |
| `commit-msg` | `commitlint` (Conventional Commits)     |
| `pre-push`   | `npm test`                              |

Commit messages must follow
[Conventional Commits](https://www.conventionalcommits.org/):

```
feat(auth): add refresh token rotation
fix: reject expired sessions
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`,
`build`, `ci`, `chore`, `revert`.

Bypass in an emergency with `git commit --no-verify` or `HUSKY=0 git commit`.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs typecheck, lint,
tests, and a Prettier check on every push to `main` and every PR, plus
commitlint across the PR's commit range.
