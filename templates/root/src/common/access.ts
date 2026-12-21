import type { WebApiSetup } from '@event-driven-io/emmett-honojs';
import { env } from 'cloudflare:workers';
import type { Context, MiddlewareHandler } from 'hono';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// Cloudflare Access (email code login) for everything under /api/. Opt-in through three Worker variables:
// ACCESS_ENABLED, ACCESS_TEAM_DOMAIN and ACCESS_AUD, which `pnpm run access:setup --host <domain>` prints after it
// creates the Access application. Only env is read here, so it works whichever CLI deploys the Worker.
// See README "Restrict the API with Cloudflare Access".
//
// Access itself only guards the hostnames it is configured for (the custom domain). The Worker checks the
// signed Cf-Access-Jwt-Assertion header too, so the workers.dev URL cannot be used to get around it.

export type AccessUser = {
  // Absent only for non-person identities (service tokens), which this kit does not set up.
  email?: string;
  // The Access user id (the token's `sub`).
  id: string;
  expiresAt: string;
};

export type AccessConfig = {
  enabled: boolean;
  // The Zero Trust team domain, e.g. `yourteam.cloudflareaccess.com` (a leading https:// is ignored).
  teamDomain?: string;
  // The Access application's AUD tag.
  aud?: string;
  // Key source for verifying tokens. Defaults to the team domain's public keys; tests inject local ones.
  jwks?: JWTVerifyGetKey;
};

const API_PREFIX = '/api/';
const DEFAULT_RETURN_TO = '/api-docs';

export const accessConfigFromEnv = (): AccessConfig => {
  const vars = env as { ACCESS_ENABLED?: string; ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string };
  return {
    enabled: vars.ACCESS_ENABLED === 'true',
    teamDomain: vars.ACCESS_TEAM_DOMAIN || undefined,
    aud: vars.ACCESS_AUD || undefined,
  };
};

const normalizeTeamDomain = (teamDomain: string) => teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');

// One key set per team domain for the life of the isolate; jose caches the keys and refreshes them on a new kid.
const remoteKeySets = new Map<string, JWTVerifyGetKey>();
const remoteKeySet = (teamDomain: string) => {
  let keySet = remoteKeySets.get(teamDomain);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    remoteKeySets.set(teamDomain, keySet);
  }
  return keySet;
};

const users = new WeakMap<Request, AccessUser>();

// The signed-in caller of an /api/ request, or undefined when Access is off.
export const getAccessUser = (context: Context): AccessUser | undefined => users.get(context.req.raw);

const isApiPath = (path: string) => path === '/api' || path.startsWith(API_PREFIX);

export const createAccessGuard = (config: AccessConfig): MiddlewareHandler => async (context, next) => {
  // CORS preflights carry no credentials; the CORS middleware in src/index.ts answers them.
  if (!config.enabled || !isApiPath(context.req.path) || context.req.method === 'OPTIONS') return next();

  if (!config.teamDomain || !config.aud) {
    // Fail closed: Access is switched on, but the team domain and AUD from `access:setup` are not configured.
    return context.json({ error: 'Cloudflare Access is enabled but ACCESS_TEAM_DOMAIN / ACCESS_AUD are not set' }, 503);
  }

  const token = context.req.header('Cf-Access-Jwt-Assertion');
  if (!token) return context.json({ error: 'Sign-in required' }, 401);

  const teamDomain = normalizeTeamDomain(config.teamDomain);
  try {
    const { payload } = await jwtVerify(token, config.jwks ?? remoteKeySet(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience: config.aud,
      algorithms: ['RS256'],
    });
    if (typeof payload.sub !== 'string' || typeof payload.exp !== 'number') {
      return context.json({ error: 'Sign-in required' }, 401);
    }
    users.set(context.req.raw, {
      ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
      id: payload.sub,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    });
  } catch {
    return context.json({ error: 'Sign-in required' }, 401);
  }

  return next();
};

export const accessGuard = (): MiddlewareHandler => createAccessGuard(accessConfigFromEnv());

// Only same-site paths, so /api/login cannot be used to send someone to another site.
export const safeReturnTo = (value: string | undefined): string =>
  value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : DEFAULT_RETURN_TO;

// GET /api/me and GET /api/login, registered only when Access is on. Both sit under /api/, so a browser that is
// not signed in is sent through the Access email-code login before either handler runs.
export const createAccessApi = (config: AccessConfig): WebApiSetup => (router) => {
  if (!config.enabled) return;

  // Who is signed in: { email, id, expiresAt } from the verified Access token.
  router.get('/api/me', (context) => {
    const user = getAccessUser(context);
    if (!user) return context.json({ error: 'Sign-in required' }, 401);
    return context.json(user);
  });

  // The sign-in link. Access asks for the email code first, then this sends the browser on to `return_to`.
  router.get('/api/login', (context) => context.redirect(safeReturnTo(context.req.query('return_to')), 302));
};

export const accessApi = (): WebApiSetup => createAccessApi(accessConfigFromEnv());

// The sign-in status line for /api-docs: empty when Access is off.
export const accessDocsBanner = (config: AccessConfig = accessConfigFromEnv()): string => {
  if (!config.enabled) return '';
  const everywhere = config.teamDomain
    ? ` · <a href="https://${normalizeTeamDomain(config.teamDomain)}/cdn-cgi/access/logout">Sign out everywhere</a>`
    : '';
  return `<div id="access-status" style="font-family: sans-serif; padding: 8px 16px; background: #f4f4f4">
  <span id="access-signed-out">The API requires sign-in · <a href="/api/login?return_to=%2Fapi-docs">Sign in</a></span>
  <span id="access-signed-in" hidden>Signed in as <strong id="access-email"></strong> · <a href="/cdn-cgi/access/logout">Sign out</a>${everywhere}</span>
</div>
<script>
  // A redirect (not signed in) comes back as an opaque response with ok === false.
  fetch('/api/me', { redirect: 'manual', credentials: 'same-origin' })
    .then((response) => (response.ok ? response.json() : null))
    .then((me) => {
      if (!me) return;
      document.getElementById('access-email').textContent = me.email || me.id;
      document.getElementById('access-signed-out').hidden = true;
      document.getElementById('access-signed-in').hidden = false;
    })
    .catch(() => {});
</script>`;
};
