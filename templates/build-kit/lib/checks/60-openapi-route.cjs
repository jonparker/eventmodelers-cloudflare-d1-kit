'use strict';

// Every HTTP handler in a slice's routes.ts must be registered with
// `router.openapi(createRoute({ ... }), handler)`. A handler registered with
// plain `router.get(...)` / `router.post(...)` works, but nothing validates its
// request and it never appears in Swagger UI (/api-docs) or /swagger.json. See
// the build-state-change / build-state-view SKILL.md files for the route
// template and the slice.json -> Zod field mapping.
//
// Heuristic, not a parser: it looks for the plain registration calls, for the
// raw body read that bypasses validation, and for a path written with Hono's
// ":param" instead of "{param}". Whether a schema matches its handler is
// checked by TypeScript (the tsc-build check).

const fs = require('fs');
const path = require('path');

const ROUTES_FILE = /^src\/slices\/[^/]+\/[^/]+\/routes\.ts$/;
const PLAIN_ROUTE = /\brouter\s*\.\s*(get|post|put|patch|delete|all|on)\s*(?:<[^>]*>)?\s*\(/g;
const RAW_BODY = /\breq\s*\.\s*(json|text|parseBody|formData|arrayBuffer|blob)\s*(?:<[^()]*>)?\s*\(/g;
const ROUTE_PATH = /\bpath\s*:\s*(['"`])([^'"`]+)\1/g;

module.exports = {
  name: 'openapi-route',
  run(ctx) {
    const violations = [];

    for (const { path: p } of ctx.changes) {
      if (!ROUTES_FILE.test(p)) continue;

      let content;
      try {
        content = fs.readFileSync(path.join(ctx.repoRoot, p), 'utf8');
      } catch {
        continue; // deleted — nothing to check
      }

      for (const [, method] of content.matchAll(PLAIN_ROUTE)) {
        violations.push({
          path: p,
          reason: `router.${method}(...) skips request validation and is missing from /api-docs and /swagger.json — register the handler with router.openapi(createRoute({ ... }), handler)`,
        });
      }

      for (const [, reader] of content.matchAll(RAW_BODY)) {
        violations.push({
          path: p,
          reason: `context.req.${reader}() reads the body without validating it — declare the body in createRoute and read it with context.req.valid('json')`,
        });
      }

      for (const [, , routePath] of content.matchAll(ROUTE_PATH)) {
        if (!/\/:/.test(routePath)) continue;
        violations.push({
          path: p,
          reason: `createRoute path "${routePath}" must write its parameters as "{param}", not ":param"`,
        });
      }
    }

    return violations;
  },
};
