import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Email } from './email';
import { networkOf } from './emailCodes';
import { getPasskeyUser, migratePasskeys, passkeyApi, passkeyGuard, type PasskeyConfig } from './passkeys';

const origin = 'https://api.example.com';
const sam = 'sam@example.com';

let outbox: Email[] = [];

const appWith = (overrides: Partial<PasskeyConfig> = {}) => {
  const config: PasskeyConfig = {
    enabled: true,
    allowedEmails: [sam, 'alex@example.com'],
    openSignup: false,
    origins: [],
    sendEmail: async (email) => outbox.push(email),
    ...overrides,
  };
  const app = new Hono();
  app.use('*', passkeyGuard(config));
  passkeyApi(config)(app);
  app.get('/api/query/stories', (context) => context.json({ caller: getPasskeyUser(context)?.email ?? null }));
  app.post('/api/addstory', (context) => context.body(null, 201));
  app.get('/api-docs', (context) => context.text('docs'));
  app.post('/_system/migrations', (context) => context.body(null, 204));
  return app;
};

// A browser: sends its Origin on writes and keeps cookies.
const browser = (app: Hono, pageOrigin = origin, ip = '203.0.113.1') => {
  const cookies = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`${origin}${path}`, {
      method,
      headers: {
        Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        'CF-Connecting-IP': ip,
        ...(method === 'GET' ? {} : { Origin: pageOrigin, 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) cookies.set(name!, value);
      else cookies.delete(name!);
    }
    return response;
  };
  return {
    cookies,
    get: (path: string) => send('GET', path),
    post: (path: string, body?: unknown) => send('POST', path, body),
    delete: (path: string) => send('DELETE', path),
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

const requestCode = async (client: Browser, email = sam) => {
  expect((await client.post('/api/auth/email/send', { email })).status).toBe(200);
  return /is (\d{8})/.exec(outbox.at(-1)?.text ?? '')?.[1] ?? 'none';
};

const signInByEmail = async (client: Browser, email = sam) =>
  client.post('/api/auth/email/verify', { code: await requestCode(client, email) });

const challengeFrom = async (response: Response) => {
  expect(response.status).toBe(200);
  return ((await response.json()) as { challenge: string }).challenge;
};

const addPasskey = async (client: Browser, passkey: Passkey, overrides = {}) => {
  const challenge = await challengeFrom(await client.post('/api/auth/register/options'));
  return client.post('/api/auth/register/verify', await passkey.create(challenge, overrides));
};

const signIn = async (client: Browser, passkey: Passkey, overrides = {}) => {
  const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
  return client.post('/api/auth/login/verify', await passkey.get(challenge, overrides));
};

// An account with one passkey, made in a browser that is then thrown away.
const accountWithPasskey = async (app: Hono, email = sam) => {
  const client = browser(app);
  const passkey = await createPasskey();
  expect((await signInByEmail(client, email)).status).toBe(200);
  expect((await addPasskey(client, passkey)).status).toBe(201);
  return passkey;
};

const callerOf = async (client: Browser) => (await client.get('/api/query/stories')).json();
const countOf = (table: string) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');
const ageSessions = () => env.DB.prepare('UPDATE passkey_sessions SET authenticated_at = 1').run();

beforeEach(async () => {
  outbox = [];
  await migratePasskeys({ enabled: true, allowedEmails: [], openSignup: false, origins: [] });
  await env.DB.batch(
    ['passkey_users', 'passkey_challenges', 'passkey_email_codes'].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

describe('sign-in guard', () => {
  it('does nothing when passkeys are off', async () => {
    const client = browser(appWith({ enabled: false }));

    expect(await callerOf(client)).toEqual({ caller: null });
    expect((await client.get('/api/auth')).status).toBe(404);
  });

  it.each([
    '/api/query/stories',
    '/%61pi/query/stories',
    '/api/auth/me',
    '/api/auth/passkeys',
    '/a-route-added-later',
  ])('refuses %s without a session', async (path) => {
    expect((await browser(appWith()).get(path)).status).toBe(401);
  });

  it.each(['/api/auth/register/options', '/api/auth/register/verify'])('refuses %s without a session', async (path) => {
    expect((await browser(appWith()).post(path)).status).toBe(401);
  });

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
    await signInByEmail(client);
    const evil = browser(app, 'https://evil.example.com');
    client.cookies.forEach((value, name) => evil.cookies.set(name, value));

    expect((await client.post('/api/addstory')).status).toBe(201);
    expect((await evil.post('/api/addstory')).status).toBe(403);
  });
});

describe('emailed codes', () => {
  it('creates an account on first use and returns to it afterwards', async () => {
    const app = appWith();
    const first = browser(app);
    expect((await signInByEmail(first)).status).toBe(200);
    const me = await (await first.get('/api/auth/me')).json();
    expect(me).toEqual({ id: expect.any(String), email: sam });

    const second = browser(app);
    await signInByEmail(second, ' Sam@Example.com ');
    expect(await (await second.get('/api/auth/me')).json()).toEqual(me);
    expect(outbox.map(({ to }) => to)).toEqual([sam, sam]);
  });

  it('sets a host-only, HttpOnly, Secure session cookie and stores only its hash', async () => {
    const client = browser(appWith());
    const response = await signInByEmail(client);
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith('__Host-session='));

    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    const stored = await env.DB.prepare('SELECT token_hash FROM passkey_sessions').first<string>('token_hash');
    expect(stored).not.toBe(client.cookies.get('__Host-session'));
  });

  it('answers the same for an address that may not sign up, but sends nothing', async () => {
    const app = appWith();
    const allowed = await browser(app).post('/api/auth/email/send', { email: sam });
    const stranger = await browser(app).post('/api/auth/email/send', { email: 'eve@example.com' });

    expect(stranger.status).toBe(allowed.status);
    expect(await stranger.json()).toEqual(await allowed.json());
    expect(outbox.map(({ to }) => to)).toEqual([sam]);
  });

  it('lets an existing account in after it leaves the list, and nobody new', async () => {
    await signInByEmail(browser(appWith()));
    const closed = appWith({ allowedEmails: [] });

    expect((await signInByEmail(browser(closed))).status).toBe(200);
    await requestCode(browser(closed), 'alex@example.com');
    expect(outbox.filter(({ to }) => to === 'alex@example.com')).toEqual([]);
  });

  it('lets anyone sign up when sign-up is open', async () => {
    const client = browser(appWith({ allowedEmails: [], openSignup: true }));

    expect((await signInByEmail(client, 'eve@example.com')).status).toBe(200);
  });

  it.each(['', 'sam', 'sam@localhost', 'sam@example.com, eve@example.com', 'a\nb@example.com', 42])(
    'refuses %j as an address',
    async (email) => {
      expect((await browser(appWith()).post('/api/auth/email/send', { email })).status).toBe(400);
    },
  );

  it('says so when email is not set up', async () => {
    const client = browser(appWith({ sendEmail: undefined }));

    expect((await client.post('/api/auth/email/send', { email: sam })).status).toBe(503);
  });

  it('accepts a code once, and only in the browser that asked for it', async () => {
    const app = appWith();
    const client = browser(app);
    const code = await requestCode(client);
    const codeCookie = client.cookies.get('__Host-email_code')!;

    expect((await browser(app).post('/api/auth/email/verify', { code })).status).toBe(401);
    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(200);
    client.cookies.set('__Host-email_code', codeCookie);
    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(401);
  });

  it('accepts a code once even when it is sent twice at the same moment', async () => {
    const client = browser(appWith());
    const code = await requestCode(client);

    const answers = await Promise.all([1, 2, 3].map(() => client.post('/api/auth/email/verify', { code })));

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401, 401]);
  });

  it('stops accepting a code after 5 wrong tries', async () => {
    const client = browser(appWith());
    const code = await requestCode(client);
    const wrong = code === '00000000' ? '00000001' : '00000000';

    for (let attempt = 0; attempt < 5; attempt++)
      expect((await client.post('/api/auth/email/verify', { code: wrong })).status).toBe(401);
    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(401);
  });

  it('refuses an expired code', async () => {
    const client = browser(appWith());
    const code = await requestCode(client);
    await env.DB.prepare('UPDATE passkey_email_codes SET created_at = created_at - 601').run();

    expect((await client.post('/api/auth/email/verify', { code })).status).toBe(401);
  });

  it('limits codes per address, even from different networks and in parallel', async () => {
    const app = appWith();
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        browser(app, origin, `203.0.113.${n}`).post('/api/auth/email/send', { email: sam }),
      ),
    );

    expect(answers.filter(({ status }) => status === 200)).toHaveLength(5);
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(3);
    expect(outbox).toHaveLength(5);
  });

  it('limits codes per network, and forgets after an hour', async () => {
    const app = appWith({ openSignup: true });
    const ask = async (n: number, ip: string) =>
      (await browser(app, origin, ip).post('/api/auth/email/send', { email: `p${n}@example.com` })).status;
    for (let n = 0; n < 20; n++) expect(await ask(n, `2001:db8:0:1::${n}`)).toBe(200);

    expect(await ask(20, '2001:db8:0:1:ffff::1')).toBe(429);
    expect(await ask(20, '2001:db8:0:2::1')).toBe(200);
    await env.DB.prepare('UPDATE passkey_email_codes SET created_at = created_at - 3600').run();
    expect(await ask(21, '2001:db8:0:1::1')).toBe(200);
  });

  it.each([
    ['203.0.113.9', '203.0.113.9'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2'],
    ['2001:db8::1', '2001:db8:0:0'],
    ['::1', '0:0:0:0'],
  ])('groups %s as %s', (ip, network) => {
    expect(networkOf(ip)).toBe(network);
  });
});

describe('passkeys on an account', () => {
  it('adds one after an emailed code, and signs in with it', async () => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);
    const client = browser(app);

    expect((await signIn(client, passkey)).status).toBe(200);
    expect(await callerOf(client)).toEqual({ caller: sam });
    expect(await (await client.get('/api/auth/passkeys')).json()).toEqual([
      { id: expect.any(String), createdAt: expect.any(String), lastUsedAt: expect.any(String), current: true },
    ]);
  });

  it.each([
    ['another site', { origin: 'https://evil.example.com' }],
    ['another domain', { rpId: 'evil.example.com' }],
    ['a device that did not verify the person', { userVerified: false }],
  ])('refuses a new passkey from %s', async (_case, overrides) => {
    const client = browser(appWith());
    await signInByEmail(client);

    expect((await addPasskey(client, await createPasskey(), overrides)).status).toBe(400);
    expect(await countOf('passkey_credentials')).toBe(0);
  });

  it('accepts a front end on another trusted origin with a shared RP ID', async () => {
    const frontEnd = 'https://app.example.com';
    const client = browser(appWith({ rpId: 'example.com', origins: [frontEnd] }), frontEnd);
    await signInByEmail(client);

    const response = await addPasskey(client, await createPasskey(), { origin: frontEnd, rpId: 'example.com' });

    expect(response.status).toBe(201);
  });

  it('needs a recent sign-in to add one, and says which kind', async () => {
    const app = appWith();
    const client = browser(app);
    await signInByEmail(client);
    await ageSessions();
    const withoutPasskey = await client.post('/api/auth/register/options');
    expect(withoutPasskey.status).toBe(403);
    expect(await withoutPasskey.json()).toMatchObject({ reason: 'code-needed' });

    const passkey = await accountWithPasskey(app);
    await ageSessions();
    const withPasskey = await client.post('/api/auth/register/options');
    expect(await withPasskey.json()).toMatchObject({ reason: 'passkey-needed' });

    expect((await signIn(client, passkey)).status).toBe(200);
    expect((await addPasskey(client, await createPasskey())).status).toBe(201);
  });

  it('does not add a passkey to another account than the one that asked', async () => {
    const app = appWith();
    const client = browser(app);
    await signInByEmail(client);
    const challenge = await challengeFrom(await client.post('/api/auth/register/options'));
    await signInByEmail(client, 'alex@example.com');

    const passkey = await createPasskey();
    expect((await client.post('/api/auth/register/verify', await passkey.create(challenge))).status).toBe(400);
  });

  it('removes one only after a recent passkey sign-in, and ends its sessions', async () => {
    const app = appWith();
    const lost = await accountWithPasskey(app);
    const thief = browser(app);
    await signIn(thief, lost);

    const client = browser(app);
    await signInByEmail(client);
    const [{ id: lostId }] = (await (await client.get('/api/auth/passkeys')).json()) as [{ id: string }];
    expect((await client.delete(`/api/auth/passkeys/${lostId}`)).status).toBe(403);

    const replacement = await createPasskey();
    await addPasskey(client, replacement);
    await signIn(client, replacement);
    await ageSessions();
    expect((await client.delete(`/api/auth/passkeys/${lostId}`)).status).toBe(403);
    await signIn(client, replacement);
    expect((await client.delete(`/api/auth/passkeys/${lostId}`)).status).toBe(204);

    expect((await thief.get('/api/query/stories')).status).toBe(401);
    expect((await signIn(browser(app), lost)).status).toBe(401);
    expect(await callerOf(client)).toEqual({ caller: sam });
  });

  it("does not remove someone else's passkey", async () => {
    const app = appWith();
    await accountWithPasskey(app, 'alex@example.com');
    const alexPasskeyId = await env.DB.prepare('SELECT id FROM passkey_credentials').first<string>('id');
    const client = browser(app);
    await signIn(client, await accountWithPasskey(app));

    expect((await client.delete(`/api/auth/passkeys/${alexPasskeyId}`)).status).toBe(404);
    expect(await countOf('passkey_credentials')).toBe(2);
  });

  it('gets back in by email after every passkey is gone', async () => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);
    await env.DB.prepare('DELETE FROM passkey_credentials').run();
    const client = browser(app);

    expect((await signIn(client, passkey)).status).toBe(401);
    expect((await signInByEmail(client)).status).toBe(200);
    expect((await addPasskey(client, await createPasskey())).status).toBe(201);
    expect(await countOf('passkey_users')).toBe(1);
  });
});

describe('signing in with a passkey', () => {
  it('signs out for good', async () => {
    const app = appWith();
    const client = browser(app);
    await signIn(client, await accountWithPasskey(app));

    const session = client.cookies.get('__Host-session')!;
    expect((await client.post('/api/auth/logout')).status).toBe(204);
    // The session itself is gone, not only the cookie.
    client.cookies.set('__Host-session', session);
    expect((await client.get('/api/query/stories')).status).toBe(401);
  });

  it("confirms a signed-in account only with that account's passkey", async () => {
    const app = appWith();
    const mine = await accountWithPasskey(app);
    const other = await accountWithPasskey(app, 'alex@example.com');
    const client = browser(app);
    await signIn(client, mine);

    expect((await signIn(client, other)).status).toBe(401);
    expect(await callerOf(client)).toEqual({ caller: sam });
  });

  it.each([
    ['another site', { origin: 'https://evil.example.com' }],
    ['another domain', { rpId: 'evil.example.com' }],
    ['a device that did not verify the person', { userVerified: false }],
    ['a cloned passkey (counter did not advance)', { counter: 1 }],
  ])('refuses an answer from %s', async (_case, overrides) => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);

    expect((await signIn(browser(app), passkey, overrides)).status).toBe(401);
  });

  it('refuses an unknown passkey, and one with the right id but another key', async () => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);
    const stranger = await createPasskey();
    expect((await signIn(browser(app), stranger)).status).toBe(401);

    const client = browser(app);
    const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
    const { id, rawId } = await passkey.get(challenge);
    const forged = { ...(await stranger.get(challenge, { counter: 9 })), id, rawId };
    expect((await client.post('/api/auth/login/verify', forged)).status).toBe(401);
  });

  it('accepts each challenge once, and only in the browser that asked for it', async () => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);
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
    const passkey = await accountWithPasskey(app);
    const client = browser(app);
    await signIn(client, passkey);

    await env.DB.prepare('UPDATE passkey_sessions SET expires_at = 1').run();
    expect((await client.get('/api/query/stories')).status).toBe(401);

    const challenge = await challengeFrom(await client.post('/api/auth/login/options'));
    await env.DB.prepare('UPDATE passkey_challenges SET expires_at = 1').run();
    expect((await client.post('/api/auth/login/verify', await passkey.get(challenge))).status).toBe(401);
  });

  it('refuses malformed answers', async () => {
    const client = browser(appWith());
    await client.post('/api/auth/login/options');
    expect((await client.post('/api/auth/login/verify', [])).status).toBe(401);
    expect((await client.post('/api/auth/email/verify', { code: 1 })).status).toBe(401);

    await signInByEmail(client);
    await client.post('/api/auth/register/options');
    expect((await client.post('/api/auth/register/verify', { id: 1 })).status).toBe(400);
  });

  it('deleting an account ends its sessions and removes its passkeys', async () => {
    const app = appWith();
    const passkey = await accountWithPasskey(app);
    const client = browser(app);
    await signIn(client, passkey);

    await env.DB.prepare('DELETE FROM passkey_users WHERE email = ?').bind(sam).run();

    expect((await client.get('/api/query/stories')).status).toBe(401);
    expect((await signIn(browser(app), passkey)).status).toBe(401);
  });
});
