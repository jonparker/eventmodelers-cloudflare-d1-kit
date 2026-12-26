import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { getPasskeyUser, migratePasskeys, passkeyApi, passkeyGuard, type PasskeyConfig } from './passkeys';

const origin = 'https://api.example.com';
const signupCode = 'let-me-in';

const appWith = (overrides: Partial<PasskeyConfig> = {}) => {
  const config: PasskeyConfig = { enabled: true, signupCode, openSignup: false, origins: [], ...overrides };
  const app = new Hono();
  app.use('*', passkeyGuard(config));
  passkeyApi(config)(app);
  app.get('/api/query/stories', (context) => context.json({ caller: getPasskeyUser(context)?.name ?? null }));
  app.post('/api/addstory', (context) => context.body(null, 201));
  app.get('/api-docs', (context) => context.text('docs'));
  app.post('/_system/migrations', (context) => context.body(null, 204));
  return app;
};

// A browser: sends its Origin on writes and keeps cookies.
const browser = (app: Hono, pageOrigin = origin) => {
  const cookies = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`${origin}${path}`, {
      method,
      headers: {
        Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(method === 'GET' ? {} : { Origin: pageOrigin, 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
  return {
    cookies,
    get: (path: string) => send('GET', path),
    post: (path: string, body?: unknown) => send('POST', path, body),
  };
};
type Browser = ReturnType<typeof browser>;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const concat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((part) => [...part]));
const sha256 = async (data: Uint8Array | string) =>
  new Uint8Array(
    await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data),
  );

// WebCrypto signs ECDSA as r || s; WebAuthn sends ASN.1 DER.
const toDer = (signature: Uint8Array) => {
  const integer = (bytes: Uint8Array) => {
    const start = bytes.findIndex((byte) => byte !== 0);
    const trimmed = bytes.slice(start);
    const value = trimmed[0]! & 0x80 ? [0, ...trimmed] : [...trimmed];
    return [0x02, value.length, ...value];
  };
  const body = [...integer(signature.slice(0, 32)), ...integer(signature.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
};

// A software passkey (ES256, "none" attestation) that answers like a real authenticator.
const createPasskey = async () => {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const point = new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer);
  const id = crypto.getRandomValues(new Uint8Array(32));
  let counter = 0;

  type Overrides = { origin?: string; rpId?: string; userVerified?: boolean; counter?: number };
  const clientData = (type: string, challenge: string, overrides: Overrides) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin: overrides.origin ?? origin }));
  const authenticatorData = async (attested: Uint8Array | null, overrides: Overrides) => {
    const flags = 0x01 | (overrides.userVerified === false ? 0 : 0x04) | (attested ? 0x40 : 0);
    const count = overrides.counter ?? ++counter;
    return concat(await sha256(overrides.rpId ?? 'api.example.com'), [flags, 0, 0, 0, count], attested ?? []);
  };
  const credential = { id: base64url(id), rawId: base64url(id), type: 'public-key', clientExtensionResults: {} };

  return {
    create: async (challenge: string, overrides: Overrides = {}) => {
      // CBOR map {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
      const coseKey = concat(
        [0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 32],
        point.slice(1, 33),
        [0x22, 0x58, 32],
        point.slice(33),
      );
      const authData = await authenticatorData(concat(new Uint8Array(16), [0, id.length], id, coseKey), overrides);
      const text = (value: string) => [0x60 + value.length, ...new TextEncoder().encode(value)];
      // CBOR map {fmt: "none", attStmt: {}, authData: bytes}
      const attestationObject = concat(
        [0xa3, ...text('fmt'), ...text('none'), ...text('attStmt'), 0xa0, ...text('authData'), 0x58, authData.length],
        authData,
      );
      return {
        ...credential,
        response: {
          clientDataJSON: base64url(clientData('webauthn.create', challenge, overrides)),
          attestationObject: base64url(attestationObject),
          transports: ['internal'],
        },
      };
    },
    get: async (challenge: string, overrides: Overrides = {}) => {
      const client = clientData('webauthn.get', challenge, overrides);
      const authData = await authenticatorData(null, overrides);
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        concat(authData, await sha256(client)),
      );
      return {
        ...credential,
        response: {
          clientDataJSON: base64url(client),
          authenticatorData: base64url(authData),
          signature: base64url(toDer(new Uint8Array(signature))),
        },
      };
    },
  };
};
type Passkey = Awaited<ReturnType<typeof createPasskey>>;

const challengeFrom = async (response: Response) => {
  expect(response.status).toBe(200);
  return ((await response.json()) as { challenge: string }).challenge;
};

const signUp = async (client: Browser, passkey: Passkey, name = 'Sam', overrides = {}) => {
  const challenge = await challengeFrom(await client.post('/api/auth/register/options', { name, signupCode }));
  return client.post('/api/auth/register/verify', await passkey.create(challenge, overrides));
};

const signIn = async (client: Browser, passkey: Passkey, overrides = {}) => {
  const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
  return client.post('/api/auth/login/verify', await passkey.get(challenge, overrides));
};

const countOf = (table: string) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');

beforeEach(async () => {
  await migratePasskeys({ enabled: true, openSignup: false, origins: [] });
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_users'),
    env.DB.prepare('DELETE FROM passkey_challenges'),
  ]);
});

describe('passkey guard', () => {
  it('does nothing when passkeys are off', async () => {
    const client = browser(appWith({ enabled: false }));

    expect(await (await client.get('/api/query/stories')).json()).toEqual({ caller: null });
    expect((await client.get('/api/auth')).status).toBe(404);
  });

  it.each(['/api/query/stories', '/%61pi/query/stories', '/api/auth/me', '/a-route-added-later'])(
    'refuses %s without a session',
    async (path) => {
      expect((await browser(appWith()).get(path)).status).toBe(401);
    },
  );

  it('refuses a made-up session', async () => {
    const client = browser(appWith());
    client.cookies.set('__Host-session', 'f'.repeat(64));

    expect((await client.get('/api/query/stories')).status).toBe(401);
  });

  it('leaves the docs, the system routes and CORS preflights alone', async () => {
    const app = appWith();

    expect((await browser(app).get('/api-docs')).status).toBe(200);
    expect((await browser(app).post('/_system/migrations')).status).toBe(204);
    expect((await app.request(`${origin}/api/addstory`, { method: 'OPTIONS' })).status).not.toBe(401);
  });

  it('refuses a write from an untrusted page, even with a session', async () => {
    const app = appWith();
    const client = browser(app);
    await signUp(client, await createPasskey());
    const evil = browser(app, 'https://evil.example.com');
    client.cookies.forEach((value, name) => evil.cookies.set(name, value));

    expect((await client.post('/api/addstory')).status).toBe(201);
    expect((await evil.post('/api/addstory')).status).toBe(403);
  });
});

describe('sign-up', () => {
  it('creates an account and signs it in', async () => {
    const client = browser(appWith());

    expect((await signUp(client, await createPasskey())).status).toBe(201);
    expect(await (await client.get('/api/query/stories')).json()).toEqual({ caller: 'Sam' });
    expect(await (await client.get('/api/auth/me')).json()).toEqual({ id: expect.any(String), name: 'Sam' });
  });

  it('sets a host-only, HttpOnly, Secure session cookie and stores only its hash', async () => {
    const client = browser(appWith());
    const response = await signUp(client, await createPasskey());
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith('__Host-session='));

    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    const stored = await env.DB.prepare('SELECT token_hash FROM passkey_sessions').first<string>('token_hash');
    expect(stored).not.toBe(client.cookies.get('__Host-session'));
  });

  it.each([
    ['a wrong code', {}, { name: 'Sam', signupCode: 'guess' }, 403],
    ['no code', {}, { name: 'Sam' }, 403],
    ['no code configured', { signupCode: undefined }, { name: 'Sam', signupCode: '' }, 403],
    ['no name', {}, { signupCode }, 400],
    ['a name that is too long', {}, { name: 'x'.repeat(65), signupCode }, 400],
  ])('is refused with %s', async (_case, config, body, status) => {
    expect((await browser(appWith(config)).post('/api/auth/register/options', body)).status).toBe(status);
  });

  it('needs no code when sign-up is open', async () => {
    const client = browser(appWith({ signupCode: undefined, openSignup: true }));

    expect((await client.post('/api/auth/register/options', { name: 'Sam' })).status).toBe(200);
  });

  it.each([
    ['another site', { origin: 'https://evil.example.com' }],
    ['another domain', { rpId: 'evil.example.com' }],
    ['a device that did not verify the person', { userVerified: false }],
  ])('refuses a passkey from %s', async (_case, overrides) => {
    const client = browser(appWith());

    expect((await signUp(client, await createPasskey(), 'Sam', overrides)).status).toBe(400);
    expect(await countOf('passkey_users')).toBe(0);
  });

  it('adds a second passkey to the signed-in account without a code', async () => {
    const app = appWith();
    const client = browser(app);
    const second = await createPasskey();
    await signUp(client, await createPasskey());

    const challenge = await challengeFrom(await client.post('/api/auth/register/options'));
    expect((await client.post('/api/auth/register/verify', await second.create(challenge))).status).toBe(201);

    expect(await countOf('passkey_users')).toBe(1);
    const other = browser(app);
    expect((await signIn(other, second)).status).toBe(200);
    expect(await (await other.get('/api/query/stories')).json()).toEqual({ caller: 'Sam' });
  });

  it('accepts a front end on another trusted origin with a shared RP ID', async () => {
    const frontEnd = 'https://app.example.com';
    const client = browser(appWith({ rpId: 'example.com', origins: [frontEnd] }), frontEnd);

    const response = await signUp(client, await createPasskey(), 'Sam', { origin: frontEnd, rpId: 'example.com' });

    expect(response.status).toBe(201);
  });
});

describe('sign-in', () => {
  it('signs in with an existing passkey, and out again', async () => {
    const app = appWith();
    const passkey = await createPasskey();
    await signUp(browser(app), passkey);

    const client = browser(app);
    expect((await signIn(client, passkey)).status).toBe(200);
    expect((await client.get('/api/query/stories')).status).toBe(200);

    const session = client.cookies.get('__Host-session')!;
    expect((await client.post('/api/auth/logout')).status).toBe(204);
    // The session itself is gone, not only the cookie.
    client.cookies.set('__Host-session', session);
    expect((await client.get('/api/query/stories')).status).toBe(401);
  });

  it.each([
    ['another site', { origin: 'https://evil.example.com' }],
    ['another domain', { rpId: 'evil.example.com' }],
    ['a device that did not verify the person', { userVerified: false }],
    ['a cloned passkey (counter did not advance)', { counter: 1 }],
  ])('refuses an answer from %s', async (_case, overrides) => {
    const app = appWith();
    const passkey = await createPasskey();
    await signUp(browser(app), passkey);

    expect((await signIn(browser(app), passkey, overrides)).status).toBe(401);
  });

  it('refuses an unknown passkey, and one with the right id but another key', async () => {
    const app = appWith();
    const passkey = await createPasskey();
    const stranger = await createPasskey();
    await signUp(browser(app), passkey);

    expect((await signIn(browser(app), stranger)).status).toBe(401);

    const client = browser(app);
    const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
    const { id, rawId } = await passkey.get(challenge);
    const forged = { ...(await stranger.get(challenge, { counter: 9 })), id, rawId };
    expect((await client.post('/api/auth/login/verify', forged)).status).toBe(401);
  });

  it('accepts each challenge once, and only in the browser that asked for it', async () => {
    const app = appWith();
    const passkey = await createPasskey();
    await signUp(browser(app), passkey);

    const client = browser(app);
    const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
    const challengeCookie = client.cookies.get('__Host-passkey_challenge')!;
    const answer = await passkey.get(challenge);

    expect((await browser(app).post('/api/auth/login/verify', answer)).status).toBe(401);
    expect((await client.post('/api/auth/login/verify', answer)).status).toBe(200);
    client.cookies.set('__Host-passkey_challenge', challengeCookie);
    expect((await client.post('/api/auth/login/verify', answer)).status).toBe(401);
  });

  it('refuses expired challenges and expired sessions', async () => {
    const app = appWith();
    const passkey = await createPasskey();
    const client = browser(app);
    await signUp(client, passkey);

    await env.DB.prepare('UPDATE passkey_sessions SET expires_at = 1').run();
    expect((await client.get('/api/query/stories')).status).toBe(401);

    const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
    await env.DB.prepare('UPDATE passkey_challenges SET expires_at = 1').run();
    expect((await client.post('/api/auth/login/verify', await passkey.get(challenge))).status).toBe(401);
  });

  it('refuses a malformed answer', async () => {
    const client = browser(appWith());
    await client.post('/api/auth/login/options');
    expect((await client.post('/api/auth/login/verify', [])).status).toBe(401);

    await client.post('/api/auth/register/options', { name: 'Sam', signupCode });
    expect((await client.post('/api/auth/register/verify', { id: 1 })).status).toBe(400);
  });

  it('deleting an account ends its sessions and removes its passkeys', async () => {
    const app = appWith();
    const passkey = await createPasskey();
    const client = browser(app);
    await signUp(client, passkey);

    await env.DB.prepare("DELETE FROM passkey_users WHERE name = 'Sam'").run();

    expect((await client.get('/api/query/stories')).status).toBe(401);
    expect((await signIn(browser(app), passkey)).status).toBe(401);
  });
});
