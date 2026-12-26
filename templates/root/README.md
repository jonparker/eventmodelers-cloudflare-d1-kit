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
| `src/common/passkeys.ts` | Optional sign-in with emailed codes and passkeys: `/api/auth/*`, sessions, and the check in front of every other route |
| `src/common/emailCodes.ts` | Creates and checks the one-time codes, and limits how many can be requested |
| `src/common/email.ts` | Sends email through Cloudflare |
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

With this on, every route needs a sign-in except `/api-docs`, `/swagger.json` and the sign-in routes themselves
(`/_system/*` keeps its own token). There are no passwords:

1. A new person enters their email address and gets a one-time code. That creates their account.
2. They create a passkey, and from then on sign in with their fingerprint, face or device PIN.
3. If they lose their passkeys, an emailed code gets them back into the same account.

Accounts, passkeys and sessions are stored in the project's D1 database. Codes are sent with
[Cloudflare Email Sending](https://developers.cloudflare.com/email-service/), which needs the Workers Paid plan and a
domain on Cloudflare.

### Turn it on

1. Serve the Worker on your own domain first. A passkey only works on the domain it was created on, so after a move
   from `workers.dev` everyone has to create a new one.
2. In the Cloudflare dashboard, set up your domain for Email Sending.
3. In `wrangler.jsonc`, uncomment `send_email`, set `PASSKEY_EMAIL_FROM` to an address on that domain (for example
   `signin@example.com`), and set `PASSKEYS_ENABLED` to `"true"`. Then run `pnpm run deploy`.
4. Say who may create an account, as a comma-separated list. It is a secret so that the addresses stay out of git:

   ```bash
   pnpm exec wrangler secret put PASSKEY_ALLOWED_EMAILS
   ```

5. Open `https://<your domain>/api/auth` and sign in. *Try it out* on `/api-docs` then works in the same browser.

If no code arrives, run `pnpm exec wrangler tail` and ask for another one. The page never says whether an address may
sign in, so a failed send, or an address that is not on the list, looks the same as a sent code.

To try it locally, uncomment `send_email` and set `PASSKEYS_ENABLED=true` in `.dev.vars`, then open
http://localhost:8787/api/auth and use an address from `PASSKEY_ALLOWED_EMAILS`. Wrangler does not send the email:
it prints the path of a file with the text, including the code, in the terminal. Use `localhost`, not `127.0.0.1`: passkeys do not work on IP addresses.

| Setting | Default | What it does |
|---|---|---|
| `PASSKEYS_ENABLED` | `"false"` | `"true"` turns sign-in on |
| `PASSKEY_EMAIL_FROM` | not set | The address codes are sent from. Until this and `send_email` are set, no codes can be sent |
| `PASSKEY_ALLOWED_EMAILS` (secret) | not set | Who may create an account. While it is not set, nobody new can; existing accounts keep working |
| `PASSKEY_OPEN_SIGNUP` | not set | `"true"` lets anyone with an email address create an account |
| `PASSKEY_RP_ID` | the request's hostname | The domain passkeys belong to. Set it to the shared parent (`example.com`) when the front end and the API are on different subdomains |

### How it is protected

- A code works once, for 10 minutes, in the browser that asked for it, and allows 5 tries.
- Each email address can be sent 5 codes an hour, and each network can ask for 20. For a public API, also add a
  [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for `/api/auth/*`.
- Adding a passkey needs a sign-in from the last 10 minutes. Removing one needs that sign-in to be with a passkey.
- Anyone who can read a person's email can get into their account, as with most password resets.

### Manage accounts

A session lasts 7 days. Removing a passkey ends the sessions it started. To remove a person, take them out of
`PASSKEY_ALLOWED_EMAILS` **and** delete their account, which also ends their sessions and removes their passkeys.
Doing only one of the two is not enough:

```bash
pnpm exec wrangler d1 execute DB --remote --command "SELECT id, email FROM passkey_users"
pnpm exec wrangler d1 execute DB --remote --command "DELETE FROM passkey_users WHERE id = '<id>'"
```

### Use it from code

- **Slices:** `getPasskeyUser(context)` from `src/common/passkeys.ts` returns the caller as `{ id, email }`. Store the
  `id` in events, never the email: events are permanent. Sign-in only decides who gets in: every signed-in person can
  call every route until a slice checks more.
- **Your own front end:** make the calls that `src/common/passkeyPage.ts` makes. The session is a `SameSite=Lax`
  cookie, so the front end must be on the same site as the API: the same origin, or another subdomain of the same
  domain. For another origin, list it in `CORS_ORIGINS`, send requests with `credentials: 'include'`, and set
  `PASSKEY_RP_ID`. A local dev server that proxies `/api` to the Worker also needs its origin (for example
  `http://localhost:5173`) in `CORS_ORIGINS`.
- **Another email provider:** change `src/common/email.ts`. Nothing else knows how email is sent.
- **Scripts and other services:** there are no API keys. They cannot sign in while passkeys are on.

## Learn more

- [Eventmodelers](https://eventmodelers.ai)
- [Emmett documentation](https://event-driven-io.github.io/emmett/)
- [Cloudflare D1](https://developers.cloudflare.com/d1/)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
