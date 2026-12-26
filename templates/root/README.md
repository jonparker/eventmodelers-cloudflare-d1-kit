# Cloudflare Workers + D1 Event-Sourced Service

An event-sourced backend scaffolded by [`@eventmodelers/cli`](https://www.npmjs.com/package/@eventmodelers/cli).
It runs as a [Cloudflare Worker](https://developers.cloudflare.com/workers/): [Emmett](https://event-driven-io.github.io/emmett/)
stores the events in [Cloudflare D1](https://developers.cloudflare.com/d1/),
[Pongo](https://github.com/event-driven-io/Pongo) read models live in the same D1 database, and
[Hono](https://hono.dev/) routes the HTTP requests.

Features are built as **vertical slices** under `src/slices/`, generated from the slices on your
Eventmodelers board by the agent in `.build-kit/`.

## Prerequisites

- Node.js 24 (see `.nvmrc`)
- [pnpm](https://pnpm.io/) (recommended) or npm
- [Claude Code](https://claude.com/claude-code) if you want to run the build agent

No Docker and no Cloudflare account are needed to run locally.

## Run locally

1. Create the local secrets file:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

2. Install the dependencies:

   ```bash
   pnpm install
   ```

   `pnpm-workspace.yaml` sets `minimumReleaseAge: 4320`, so pnpm only installs package versions published at
   least 3 days ago. A compromised release that is caught and removed in its first days never reaches this project.
   Installing also generates the Worker types (`worker-configuration.d.ts`) and the OpenAPI document
   (`src/common/openapi.json`).

3. Start the Worker:

   ```bash
   pnpm dev
   ```

Wrangler serves the API at http://localhost:8787 against a local D1 database in `.wrangler/state`, so you can develop
without logging in to Cloudflare. Outside production the schema is created on the first request. Swagger UI is at
http://localhost:8787/api-docs and the OpenAPI document at http://localhost:8787/swagger.json.

"Outside production" means `ENVIRONMENT` is not `production`. `wrangler.jsonc` sets it to `production` for
deploys; `pnpm dev` and the `ENVIRONMENT=development` line in `.dev.vars` override it locally. If a request fails
with `D1_ERROR: no such table`, the Worker is running as production (for example, `.dev.vars` predates that line
and Wrangler was started without `pnpm dev`). Add the line, or run the migrations once by hand:

```bash
curl -X POST http://localhost:8787/_system/migrations \
  --header 'Authorization: Bearer local-migration-token'
```

### Automations

Automation slices react to events with a reactor (`src/slices/**/processor.ts`). A Worker cannot keep a polling loop
running, so the reactors run every minute from the Cron Trigger in `wrangler.jsonc`. To run them now:

```bash
curl -X POST http://localhost:8787/_system/processors \
  --header 'Authorization: Bearer local-migration-token'
```

`pnpm dev` also starts Wrangler with `--test-scheduled`, so `curl http://localhost:8787/cdn-cgi/handler/scheduled`
fires the Cron Trigger by hand.

## Scripts

| Script | What it does |
|---|---|
| `pnpm dev` | Start the Worker locally on a local D1 database |
| `pnpm test` | Run the tests (`src/**/*.test.ts`) with Vitest inside the Workers runtime |
| `pnpm build:ts` | Regenerate the Worker types and the OpenAPI document, then type-check |
| `pnpm build` | `build:ts`, then bundle the Worker with a Wrangler dry run (no deploy) |
| `pnpm deploy` | Deploy to Cloudflare and migrate the production schema |
| `pnpm run:checks` | Run the slice commit-scope checks against the uncommitted changes |

## How it fits together

| File | Role |
|---|---|
| `src/index.ts` | Worker entry point: Hono app (CORS, system routes, slice routes) and the Cron Trigger handler |
| `src/common/eventStore.ts` | Emmett event store on D1; slices register their read model projections here |
| `src/common/pongo.ts` | Pongo client that slices use to query their read models |
| `src/common/slices.ts` | Every slice's routes and processors, registered by the build agent |
| `src/common/processors.ts` | Runs every automation processor until it has caught up |
| `src/common/systemApi.ts` | `POST /_system/migrations`, `POST /_system/processors`, `/swagger.json`, `/api-docs` |
| `src/common/passkeys.ts` | Optional passkey sign-in: `/api/auth/*`, sessions, and the check in front of every other route |
| `src/common/passkeyPage.ts` | The built-in sign-in page at `/api/auth` |
| `scripts/openapi.ts` | Builds the OpenAPI document from the `@openapi` blocks in `src/slices/**/routes.ts` |
| `scripts/deploy.ts` | Deploys, rotates `MIGRATION_TOKEN` and migrates the schema |

The event store owns the schema: its event tables, its migration ledger and every read model collection. The only
other tables are the `passkey_*` ones, created by the same migration call when passkeys are on. There are no SQL
migration files. Inline projections update the read models in the same D1 transaction that appends the
events, so reads never lag behind writes.

`CORS_ORIGINS` (comma-separated, set in `wrangler.jsonc` `vars` or `.dev.vars`) lists the origins a browser front end
may call the API from; it defaults to `http://localhost:3000,http://localhost:3001`.

## Deploy to Cloudflare

```bash
pnpm exec wrangler login
pnpm deploy
```

`wrangler deploy` creates the D1 database on the first deploy (the `DB` binding in `wrangler.jsonc` has no
`database_id`) and reuses it afterwards. The script then stores a fresh random `MIGRATION_TOKEN` with
`wrangler secret put` and calls `POST /_system/migrations` to create or update the schema. Production never changes
the schema from an ordinary request.

By default the deployed API has no authentication: anyone with the URL can call it. Use a development account and
synthetic data only, or turn on passkeys below before exposing real data.

## Sign in with passkeys

With passkeys on, every route needs a sign-in except `/api-docs`, `/swagger.json` and the sign-in routes themselves
(`/_system/*` keeps its own token). People sign in with their fingerprint, face or device PIN: there are no passwords,
no emails and no other service to set up. Accounts, passkeys and sessions are stored in the project's D1 database.

### Turn it on

1. Choose the domain first. A passkey only works on the domain it was created on, so moving from `workers.dev` to a
   custom domain later means everyone has to sign up again.
2. In `wrangler.jsonc`, set `PASSKEYS_ENABLED` to `"true"` and run `pnpm run deploy`.
3. Set the code people need to create an account. Make it long and random, because anyone who has it can sign up:

   ```bash
   pnpm exec wrangler secret put PASSKEY_SIGNUP_CODE
   ```

4. Open `https://<your domain>/api/auth`, enter a name and the code, and create your passkey. *Try it out* on
   `/api-docs` then works in the same browser.

To try it locally, set `PASSKEYS_ENABLED=true` and `PASSKEY_SIGNUP_CODE` in `.dev.vars` and open
http://localhost:8787/api/auth. Use `localhost`, not `127.0.0.1`: passkeys do not work on IP addresses.

| Setting | Default | What it does |
|---|---|---|
| `PASSKEYS_ENABLED` | `"false"` | `"true"` turns sign-in on |
| `PASSKEY_SIGNUP_CODE` (secret) | not set | Needed to create an account. While it is not set, sign-up is closed and existing accounts keep working |
| `PASSKEY_OPEN_SIGNUP` | not set | `"true"` lets anyone create an account, without a code |
| `PASSKEY_RP_ID` | the request's hostname | The domain passkeys belong to. Set it to the shared parent (`example.com`) when the front end and the API are on different subdomains |

### Manage accounts

There is no account recovery, so ask people to add a second passkey (*Add another passkey* on `/api/auth`) unless
theirs syncs between devices. Someone who loses every passkey has to sign up again and gets a new account id.

A session lasts 7 days. Removing an account also ends its sessions and removes its passkeys:

```bash
pnpm exec wrangler d1 execute DB --remote --command "SELECT id, name, created_at FROM passkey_users"
pnpm exec wrangler d1 execute DB --remote --command "DELETE FROM passkey_users WHERE id = '<id>'"
```

### Use it from code

- **Slices:** `getPasskeyUser(context)` from `src/common/passkeys.ts` returns the caller as `{ id, name }`. The name is
  whatever the person typed, so use the `id` to decide who owns something. Passkeys only decide who gets in: every
  signed-in person can call every route until a slice checks more.
- **Your own front end:** make the calls that `src/common/passkeyPage.ts` makes. The session is a `SameSite=Lax`
  cookie, so the front end must be on the same site as the API: the same origin, or another subdomain of the same
  domain. For another origin, list it in `CORS_ORIGINS`, send requests with `credentials: 'include'`, and set
  `PASSKEY_RP_ID`. A local dev server that proxies `/api` to the Worker also needs its origin (for example
  `http://localhost:5173`) in `CORS_ORIGINS`.
- **Scripts and other services:** there are no API keys. They cannot sign in while passkeys are on.

The sign-in routes have no rate limit of their own. For a public API, add a
[rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for `/api/auth/*`.

## Learn more

- [Eventmodelers](https://eventmodelers.ai)
- [Emmett documentation](https://event-driven-io.github.io/emmett/)
- [Cloudflare D1](https://developers.cloudflare.com/d1/)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
