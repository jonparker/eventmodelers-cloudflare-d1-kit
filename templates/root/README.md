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

With Access on, every `/api/*` endpoint needs a sign-in with a one-time code sent by email, while `/api-docs` and
`/swagger.json` stay public. [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/) handles the login
on your custom domain. The Worker also checks Access's signed token on every `/api/*` request
(`src/common/access.ts`), so the `workers.dev` URL cannot be used to get around it: there, `/api/*` always answers
`401`.

Setting it up takes three steps: create one Access application, then set three Worker variables. Wrangler has no
Zero Trust commands, so Wrangler users do step 2 in the dashboard; the `cf` CLI can do it from the terminal.

### 1. Once per account: Zero Trust and the email code login

- In the Cloudflare dashboard, open **Zero Trust** and choose a team name; the free plan is enough. Your team domain
  is `<team>.cloudflareaccess.com`.
- Add **One-time PIN** as a login method, under the identity provider (login method) settings.

### 2. Create the Access application

Access protects a hostname, so the API must be served on a custom domain. The application covers
`<custom domain>/api` only, so the docs and `/_system/*` stay outside it.

**In the dashboard** (works with either CLI): *Zero Trust → Access → Applications → Add an application →
Self-hosted*:
- domain: your custom domain, with path `api`;
- session duration: 24 hours;
- login methods: One-time PIN only, with *Instant Auth* on, so people go straight to the email box;
- policy: action *Allow*, include *Emails*, listing the people allowed to sign in.

**With the `cf` CLI** (add `--dry-run` first to check the request):

```bash
cf zero-trust access applications create --body '{
  "name": "My API",
  "type": "self_hosted",
  "domain": "api.example.com/api",
  "session_duration": "24h",
  "policies": [
    { "name": "Allowed people", "decision": "allow",
      "include": [{ "email": { "email": "you@example.com" } }] }
  ]
}'
```

If the account has login methods other than One-time PIN, limit the application to One-time PIN in the dashboard.

Either way, note the application's **AUD tag**. It is on the application's page in the dashboard, and in the `aud`
field of the `cf` output (`cf zero-trust access applications get <app-id>` shows it again).

### 3. Switch it on in the Worker

Set these three Worker variables and deploy. None of them is secret: the AUD is inside every Access token, and the
team domain is in the login URL.

| Variable | Value |
|---|---|
| `ACCESS_ENABLED` | `"true"` |
| `ACCESS_TEAM_DOMAIN` | `"<team>.cloudflareaccess.com"` |
| `ACCESS_AUD` | the AUD tag from step 2 |

- **Wrangler:** fill in the three keys already in `wrangler.jsonc` `"vars"`, then run `pnpm run deploy`.
- **`cf`:** put them under `worker.env` in `cloudflare.config.ts` (`cf migrate` brings them over from
  `wrangler.jsonc`), then run `cf deploy`.

If `ACCESS_ENABLED` is `"true"` but the other two are empty, every `/api/*` request gets `503` rather than going
unchecked. Local development and tests stay unprotected: `.dev.vars` and `vitest.config.ts` set
`ACCESS_ENABLED=false`. To turn Access off, set `ACCESS_ENABLED` back to `"false"` and deploy; delete the application
in Zero Trust if you no longer need it.

### Who can sign in

Change the emails in the application's policy:
- **Dashboard:** *Access → Applications → your application → Policies*.
- **`cf`:** run `cf zero-trust access applications update <app-id> --body '…'` with the same body as in step 2 and the
  new email list.

Changes apply straight away, with no redeploy. Cloudflare sends no invitation: send people
`https://<custom domain>/api/login`. The code arrives when they use it, and only addresses on the list get one.

### Signing in from a browser

- *Sign in* on `/api-docs` opens `/api/login?return_to=%2Fapi-docs`.
- Access redirects to its own login page on your team domain
  (`/cdn-cgi/access/login/<custom domain>?kid=<AUD>&redirect_url=…`).
- You enter your email, then the code, which is valid for 10 minutes.
- Cloudflare sets a 24-hour session and sends you back to `/api/login`. The Worker then redirects to `return_to`; only
  paths on the same site are accepted.
- `/api-docs` now shows *Signed in as …*, and Swagger's *Try it out* works. Before signing in, *Try it out* fails
  with "Failed to fetch".
- `GET /api/me` returns who is signed in, as `{ "email", "id", "expiresAt" }`.
- *Sign out* (`/cdn-cgi/access/logout`) ends the session for this site. *Sign out everywhere*
  (`https://<team>.cloudflareaccess.com/cdn-cgi/access/logout`) also ends your team session, so the next sign-in
  needs a new code.
- From a terminal: `cloudflared access login https://<custom domain>/api/me` signs in once, then
  `cloudflared access curl https://<custom domain>/api/...` sends the session with each request.

Slice routes do not check sign-in themselves. To know who is calling, use `getAccessUser(context)` from
`src/common/access.ts`.

## Learn more

- [Eventmodelers](https://eventmodelers.ai)
- [Emmett documentation](https://event-driven-io.github.io/emmett/)
- [Cloudflare D1](https://developers.cloudflare.com/d1/)
- [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
