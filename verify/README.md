# Verifying the kit

Checks that a change to `templates/` still gives a working API, locally and deployed to Cloudflare. Nothing in this
folder is installed into a user's project.

```bash
cd verify
node run.ts local                # after every change, no Cloudflare account needed
node run.ts cloudflare --load    # before a release, after `wrangler login`
```

You need Node.js 22.18 or later and pnpm. For `cloudflare`, log in with `npx wrangler login` or set
`CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` if you have several accounts).

## What a run does

1. Copies `templates/root` to a temporary folder, adds the slices in `fixture/`, and registers them in the template's
   own `slices.ts` and `eventStore.ts`.
2. Runs the project's `pnpm install`, `pnpm test` and `pnpm build`.
3. `local`: checks that a fresh database works in development and that production only gets its schema from
   `POST /_system/migrations`, then starts the Worker as production.
   `cloudflare`: runs the template's `pnpm deploy` to a new Worker named `d1-kit-verify-<random>`.
4. Runs `suite/` against the URL, over HTTP only.
5. `cloudflare`: deletes the Worker and its database, also after a failure. If that fails, it prints the commands to
   run by hand.

| Option | Effect |
|---|---|
| `--load` | Adds the load test: `--requests` (default 1000) in total, `--concurrency` (default 10) at a time |
| `--keep` | Keeps the project, Worker and database, and prints how to run the suite again and how to delete them |

`VERIFY_TOKEN=<token> node run.ts url <url>` runs the suite again on a kept Worker. The suite writes test orders and
only works with the fixture slices, so it cannot be pointed at a real application.

## What is tested, and what is left to Emmett

| Tested here, because the kit decides it | Left to Emmett and Pongo |
|---|---|
| Deploy script, migration endpoint, no schema changes from requests in production | The schema and its migrations |
| Tokens on `/_system/*`, CORS, OpenAPI document | |
| `409`, `412` and `404` responses, database errors as `500` or `503` without SQL, ETag and `If-Match` | Appends being atomic, version checks in SQL |
| One event store and one Pongo client shared by concurrent requests | Transactions and locking in D1 |
| Projections registered inline, so a write is readable at once | How projections are applied |
| Processors draining from cron and on demand, overlapping runs, failure, retry and catching up | How checkpoints are stored |

The concurrency tests use Emmett but only assert what a caller of the API sees. If one fails, first check whether the
kit's use of Emmett is at fault, and report it to Emmett if not.

## What is left to you

- **Speed.** The load test fails on errors and wrong data, never on latency. Compare its table with one from before your
  change, run from the same place.
- **Processor runs.** The load test prints the status of each run it needed for the backlog. One run handles
  everything in a single Worker invocation, at about 5 D1 calls per event for the fixture. Cloudflare
  [limits the queries per invocation](https://developers.cloudflare.com/d1/platform/limits/) and a local Worker does
  not, so on Cloudflare a large backlog may take several runs, the earlier ones answering `500`.
- **Time and quota.** The cron test waits for a real Cron Trigger, which can take up to 15 minutes on a new Worker.
  Each run counts towards the account's Workers and D1 usage.
- **The build agent.** The fixture is hand-written after the build skills. When a skill's code pattern changes, change the
  fixture too. Whether the agent follows the skills only shows in a project it generated.
