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
| `pnpm run deploy` | Deploy to Cloudflare and migrate the production schema (`run` is needed: `pnpm deploy` is a different, built-in pnpm command) |
| `pnpm run access:setup --host <domain>` | Create or update the Cloudflare Access login for `/api/*`, then print the Worker variables that switch it on |
| `pnpm run access:users add\|remove\|list` | Manage who may sign in; add `--log` to save a timestamped copy of the list to `.access/users.log` |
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
| `scripts/openapi.ts` | Builds the OpenAPI document from the `@openapi` blocks in `src/slices/**/routes.ts` |
| `src/common/access.ts` | Cloudflare Access check for `/api/*`, `GET /api/me`, `GET /api/login`, and the sign-in line on `/api-docs` |
| `scripts/deploy.ts` | Deploys, rotates `MIGRATION_TOKEN` and migrates the schema |
| `scripts/access.ts` | Sets up Cloudflare Access (email code login) and manages who may sign in, through the Cloudflare API only |

The event store owns the whole schema: its event tables, its migration ledger and every read model collection. There
are no SQL migration files. Inline projections update the read models in the same D1 transaction that appends the
events, so reads never lag behind writes.

`CORS_ORIGINS` (comma-separated, set in `wrangler.jsonc` `vars` or `.dev.vars`) lists the origins a browser front end
may call the API from; it defaults to `http://localhost:3000,http://localhost:3001`.

## Deploy to Cloudflare

```bash
pnpm exec wrangler login
pnpm run deploy
```

`wrangler deploy` creates the D1 database on the first deploy (the `DB` binding in `wrangler.jsonc` has no
`database_id`) and reuses it afterwards. The script then stores a fresh random `MIGRATION_TOKEN` with
`wrangler secret put` and calls `POST /_system/migrations` to create or update the schema. Production never changes
the schema from an ordinary request.

By default the deployed API has no authentication: anyone with the URL can call it. Use a development account and
synthetic data only, or turn on the email code login below before exposing real data.

## Restrict the API with Cloudflare Access (email code login)

With `ACCESS_ENABLED` on, every `/api/*` endpoint needs a sign-in with a one-time code sent by email.
`/api-docs` and `/swagger.json` stay public. [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/)
handles the login on your custom domain, and the Worker also checks Access's signed token on every `/api/*` request,
so the `workers.dev` URL cannot be used to get around it (there, `/api/*` always answers `401`).

### Turn it on

1. **Zero Trust, once per account.** Open Zero Trust in the Cloudflare dashboard and choose a team name; the free
   plan is enough. Your team domain is then `<team>.cloudflareaccess.com`. Optionally brand the login page under
   *Settings → Custom pages*.
2. **A custom domain.** Access protects a hostname, so the API must be served on one, through a custom-domain
   route in your Worker config. The Worker accepts tokens from a single Access application, so use one custom
   domain for the API.
3. **An API token for Access**, created under *My Profile → API Tokens* with these **Account** permissions:
   *Access: Apps and Policies* (Edit), *Access: Organizations, Identity Providers, and Groups* (Edit) and
   *Zero Trust* (Edit). Keep it in `CLOUDFLARE_ACCESS_API_TOKEN`, not `CLOUDFLARE_API_TOKEN`: your deploy CLI would
   pick that up instead of its own login.
4. **Create the Access pieces:**

   ```bash
   export CLOUDFLARE_ACCESS_API_TOKEN=<token>
   export CLOUDFLARE_ACCOUNT_ID=<account id>
   pnpm run access:setup --host api.example.com
   ```

   `scripts/access.ts` only talks to the Cloudflare API; it reads no Wrangler or `cf` config and changes no Worker.
   It creates or updates:
   - the One-time PIN login method;
   - a Zero Trust email list `<name> users` (named after `package.json` `name`; override with `--name`);
   - an Access policy that allows that list;
   - an Access application on `<custom domain>/api`.

   Running it again changes nothing that is already in step. At the end it prints the values for step 5.

5. **Switch it on in the Worker.** Add the three variables that `access:setup` printed to your Worker config, then
   deploy as usual. None of them is secret: the AUD is inside every Access token, and the team domain is in the
   login URL.

   | Variable | Value |
   |---|---|
   | `ACCESS_ENABLED` | `"true"` |
   | `ACCESS_TEAM_DOMAIN` | `"<team>.cloudflareaccess.com"` |
   | `ACCESS_AUD` | the Access application's AUD tag |

   - **Wrangler:** `wrangler.jsonc` already has the three keys in `"vars"` (off and empty); fill them in, then
     `pnpm run deploy`.
   - **`cf`:** put them under `worker.env` in `cloudflare.config.ts` (`cf migrate` carries the `vars` from
     `wrangler.jsonc` over), then deploy with `cf deploy`.

   If `ACCESS_ENABLED` is `"true"` but the other two are empty, every `/api/*` request gets `503` rather than
   going unchecked.

6. **Allow people to sign in:**

   ```bash
   pnpm run access:users add you@example.com grandma@example.com --log
   pnpm run access:users remove grandma@example.com --log
   pnpm run access:users list --log
   ```

   A change takes effect straight away, with no redeploy. Cloudflare sends no invitation: send people the sign-in
   link `https://<custom domain>/api/login`, and the code arrives when they use it. `--log` appends a timestamped
   copy of the whole list to `.access/users.log`, for reference. It is gitignored because it holds email addresses.

Local development and tests never sit behind Access: `.dev.vars` and `vitest.config.ts` set `ACCESS_ENABLED=false`.

### How signing in works in a browser

Cloudflare renders the login and code pages on your team domain. The Worker only serves `/api-docs`, which shows
*Sign in*, or *Signed in as …* with the sign-out links.

1. *Sign in* on `/api-docs` opens `/api/login?return_to=%2Fapi-docs`.
2. Access has no session for you yet, so it redirects to
   `https://<team>.cloudflareaccess.com/cdn-cgi/access/login/<custom domain>?kid=<app AUD>&redirect_url=…`.
   Cloudflare builds that URL; `redirect_url` carries the original path and query.
3. You enter your email. A 6-digit code is emailed only if the address is on the list, and it is valid for
   10 minutes. You enter the code.
4. Cloudflare sets its session cookies (24 hours) and sends you back to `/api/login?return_to=%2Fapi-docs`.
   Now the request reaches the Worker, which checks the signed `Cf-Access-Jwt-Assertion` header and redirects to
   `return_to`. Only paths on the same site are accepted; anything else goes to `/api-docs`.
5. On `/api-docs`, Swagger's *Try it out* now works, because it sends the session cookie. Before signing in, it fails
   with "Failed to fetch": the API call is redirected to the login page.

`GET /api/me` returns who is signed in, as `{ "email", "id", "expiresAt" }`. Opened while signed out, it goes through
the same login first.

There are two levels of signing out:
- *Sign out* (`/cdn-cgi/access/logout` on your domain) ends the session for this site. Your Cloudflare team session
  stays, so *Sign in* can let you straight back in without a new code until that session expires.
- *Sign out everywhere* (`https://<team>.cloudflareaccess.com/cdn-cgi/access/logout`) ends the team session too, so
  the next sign-in needs a new code.

Outside a browser, a request without a session gets a redirect to the login page. For testing from a terminal,
`cloudflared access login https://<custom domain>/api/me` signs in through your browser once. After that,
`cloudflared access curl https://<custom domain>/api/...` sends the session with each request. Access for
unattended clients (service tokens) is not set up by this kit.

Slice routes do not check sign-in themselves. To know who is calling, use `getAccessUser(context)` from
`src/common/access.ts`.

To turn Access off again, set `ACCESS_ENABLED` back to `"false"` and deploy. The Access application, policy and list
stay in Zero Trust until you delete them in the dashboard.

## Learn more

- [Eventmodelers](https://eventmodelers.ai)
- [Emmett documentation](https://event-driven-io.github.io/emmett/)
- [Cloudflare D1](https://developers.cloudflare.com/d1/)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
