import { Hono } from 'hono';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  accessDocsBanner,
  createAccessApi,
  createAccessGuard,
  getAccessUser,
  safeReturnTo,
  type AccessConfig,
} from './access';

const teamDomain = 'kit-test.cloudflareaccess.com';
const aud = 'test-application-aud';

let privateKey: CryptoKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256', { extractable: true });
  privateKey = keys.privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'RS256' }] });
});

// A token shaped like the one Access puts in Cf-Access-Jwt-Assertion.
const accessToken = (overrides: { issuer?: string; audience?: string; expiresIn?: string | number } = {}) =>
  new SignJWT({ email: 'parent@example.com', type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject('7335d417-61da-459d-899c-0a01c76a2f94')
    .setIssuer(overrides.issuer ?? `https://${teamDomain}`)
    .setAudience(overrides.audience ?? aud)
    .setIssuedAt()
    .setExpirationTime(overrides.expiresIn ?? '1h')
    .sign(privateKey);

// The guard and Access routes in front of stand-ins for a slice route, the docs and a system route.
const appWith = (config: Partial<AccessConfig> = {}) => {
  const full: AccessConfig = { enabled: true, teamDomain, aud, jwks, ...config };
  const app = new Hono();
  app.use('*', createAccessGuard(full));
  createAccessApi(full)(app);
  app.get('/api/query/stories', (context) => context.json({ caller: getAccessUser(context)?.email ?? null }));
  app.get('/api-docs', (context) => context.text('docs'));
  app.post('/_system/migrations', (context) => context.body(null, 204));
  return app;
};

const get = async (app: Hono, path: string, token?: string) =>
  app.request(path, token ? { headers: { 'Cf-Access-Jwt-Assertion': token } } : {});

describe('Cloudflare Access guard', () => {
  it('lets a valid Access token through and exposes the caller', async () => {
    const response = await get(appWith(), '/api/query/stories', await accessToken());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ caller: 'parent@example.com' });
  });

  it('refuses an /api/ request without a token', async () => {
    const response = await get(appWith(), '/api/query/stories');

    expect(response.status).toBe(401);
  });

  it.each([
    ['another application', { audience: 'some-other-aud' }],
    ['another team', { issuer: 'https://someone-else.cloudflareaccess.com' }],
    ['an expired session', { expiresIn: Math.floor(Date.now() / 1000) - 60 }],
  ])('refuses a token from %s', async (_case, overrides) => {
    const response = await get(appWith(), '/api/query/stories', await accessToken(overrides));

    expect(response.status).toBe(401);
  });

  it('refuses a token signed with a key Access does not publish', async () => {
    const stranger = await generateKeyPair('RS256');
    const forged = await new SignJWT({ email: 'intruder@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setSubject('intruder')
      .setIssuer(`https://${teamDomain}`)
      .setAudience(aud)
      .setExpirationTime('1h')
      .sign(stranger.privateKey);

    const response = await get(appWith(), '/api/query/stories', forged);

    expect(response.status).toBe(401);
  });

  it('leaves the docs and the system routes to their own rules', async () => {
    const app = appWith();

    expect((await get(app, '/api-docs')).status).toBe(200);
    expect((await app.request('/_system/migrations', { method: 'POST' })).status).toBe(204);
  });

  it('lets CORS preflights through', async () => {
    const response = await appWith().request('/api/query/stories', { method: 'OPTIONS' });

    expect(response.status).not.toBe(401);
  });

  it('does nothing when Access is off', async () => {
    const response = await get(appWith({ enabled: false }), '/api/query/stories');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ caller: null });
  });

  it('fails closed when Access is on but its settings are missing', async () => {
    const response = await get(appWith({ aud: undefined }), '/api/query/stories', await accessToken());

    expect(response.status).toBe(503);
  });
});

describe('Access routes', () => {
  it('GET /api/me returns the signed-in identity', async () => {
    const response = await get(appWith(), '/api/me', await accessToken());
    const me = (await response.json()) as { email: string; id: string; expiresAt: string };

    expect(response.status).toBe(200);
    expect(me.email).toBe('parent@example.com');
    expect(me.id).toBe('7335d417-61da-459d-899c-0a01c76a2f94');
    expect(Date.parse(me.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('GET /api/login sends a signed-in browser on to return_to', async () => {
    const response = await get(appWith(), '/api/login?return_to=%2Fapi-docs%3Ftab%3D1', await accessToken());

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/api-docs?tab=1');
  });

  it.each(['//evil.example/phish', 'https://evil.example', '/\\evil.example', '', undefined])(
    'GET /api/login never redirects off-site (return_to=%s)',
    async (returnTo) => {
      const query = returnTo === undefined ? '' : `?return_to=${encodeURIComponent(returnTo)}`;
      const response = await get(appWith(), `/api/login${query}`, await accessToken());

      expect(response.headers.get('Location')).toBe('/api-docs');
    },
  );

  it('registers no routes when Access is off', async () => {
    const response = await get(appWith({ enabled: false }), '/api/me');

    expect(response.status).toBe(404);
  });
});

describe('docs page sign-in line', () => {
  it('links to sign in, sign out and sign out everywhere when Access is on', () => {
    const banner = accessDocsBanner({ enabled: true, teamDomain, aud });

    expect(banner).toContain('href="/api/login?return_to=%2Fapi-docs"');
    expect(banner).toContain('href="/cdn-cgi/access/logout"');
    expect(banner).toContain(`href="https://${teamDomain}/cdn-cgi/access/logout"`);
  });

  it('is empty when Access is off', () => {
    expect(accessDocsBanner({ enabled: false })).toBe('');
  });

  it('accepts only same-site return paths', () => {
    expect(safeReturnTo('/api/query/storylist-collection')).toBe('/api/query/storylist-collection');
    expect(safeReturnTo('//evil.example')).toBe('/api-docs');
  });
});
