# UI Contract — take the operation from the generated OpenAPI document

Used by the `ui-contract` skill. This stack generates its OpenAPI document from the `createRoute`
definition of every handler (guarded by the `openapi-route` commit check). The contract **is** that
operation — publish it as is, don't translate it into another shape.

1. Run `npm run openapi`. It starts the Worker locally, writes the document to `openapi.json` (gitignored)
   and stops. Take this slice's entry under `paths` — one path, one verb — and write it as YAML.
2. Keep it keyed by its path (`/api/...:` → `get:`/`post:`), with `summary`, `description`, `parameters`,
   `requestBody` and every `responses` entry. Follow a `$ref` into `components.schemas` and inline it, so
   the operation is self-contained.
3. Drop `tags` and anything internal. Add nothing the document doesn't say — examples come from the document.
4. Write it as the ```` ```yaml ui-contract ```` block of the `## UI Contract` section, with real line
   breaks and 2-space indentation (see the skill's formatting rule).
