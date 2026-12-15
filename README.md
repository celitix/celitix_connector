# node-prisma-starter-template

Express 5 + Prisma 7 (MariaDB driver adapter) + TypeScript starter, with linting,
tests, git hooks, and CI wired up.

## Requirements

- Node `>=20` (`.nvmrc` pins 24)
- A MariaDB/MySQL instance, or Docker

## Getting started

```bash
npm install
cp .env.example .env   # then fill in real credentials
npx prisma generate
npm start
```

`npm start` runs `tsx --watch`, so edits reload automatically.

> `npx prisma generate` is required before the first `typecheck`, `lint`, or
> `test` run — `src/lib/prisma.ts` imports the generated client from
> `generated/`, which is gitignored.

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

## Environment

Every variable is validated at boot by a Zod schema in
[`src/lib/env.ts`](src/lib/env.ts). A missing or malformed value exits with a
listed reason instead of failing later with an opaque driver error. Import `env`
from that module rather than reading `process.env` directly — it is typed, and
numeric values are already coerced.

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

Run the migration once against your database:

```bash
npx prisma migrate deploy
```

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
