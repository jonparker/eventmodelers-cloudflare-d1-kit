import type { WebApiSetup } from '@event-driven-io/emmett-honojs';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { env } from 'cloudflare:workers';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { corsOrigins } from './origins';
import { passkeyPage } from './passkeyPage';

// Passkey sign-in, opt-in through the PASSKEYS_ENABLED Worker variable. See README "Sign in with passkeys".
//
// Accounts, passkeys and sessions are plain D1 tables next to the event store, not events: they are
// infrastructure, and deleting an account has to really remove it.

export type PasskeyUser = {
  // Stable account id. Use this, never the name, to decide who owns something.
  id: string;
  // Whatever the person typed when signing up: neither verified nor unique.
  name: string;
};

export type PasskeyConfig = {
  enabled: boolean;
  // The domain passkeys belong to. Defaults to the hostname of the request.
  rpId?: string;
  // Needed to create an account. Without it, sign-up is closed unless openSignup is set.
  signupCode?: string;
  openSignup: boolean;
  // Browser origins trusted besides the Worker's own.
  origins: string[];
};

export const passkeyConfigFromEnv = (): PasskeyConfig => {
  const vars = env as {
    PASSKEYS_ENABLED?: string;
    PASSKEY_RP_ID?: string;
    PASSKEY_SIGNUP_CODE?: string;
    PASSKEY_OPEN_SIGNUP?: string;
  };
  return {
    enabled: vars.PASSKEYS_ENABLED === 'true',
    rpId: vars.PASSKEY_RP_ID || undefined,
    signupCode: vars.PASSKEY_SIGNUP_CODE || undefined,
    openSignup: vars.PASSKEY_OPEN_SIGNUP === 'true',
    origins: corsOrigins,
  };
};

const CHALLENGE_SECONDS = 5 * 60;
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MAX_NAME_LENGTH = 64;

// Everything else needs a session, so a route added later is protected by default.
const PUBLIC_PATHS = new Set([
  '/api-docs',
  '/swagger.json',
  '/api/auth',
  '/api/auth/register/options',
  '/api/auth/register/verify',
  '/api/auth/login/options',
  '/api/auth/login/verify',
  '/api/auth/logout',
]);
// The system routes check their own bearer token (src/common/systemApi.ts).
const isPublicPath = (path: string) => PUBLIC_PATHS.has(path) || path.startsWith('/_system/');

// Creates the passkey tables. Runs wherever the event store schema is migrated.
export const migratePasskeys = async (config = passkeyConfigFromEnv()): Promise<void> => {
  if (!config.enabled) return;

  await env.DB.batch(
    [
      `CREATE TABLE IF NOT EXISTS passkey_users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS passkey_credentials (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES passkey_users(id) ON DELETE CASCADE,
        public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS passkey_sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES passkey_users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS passkey_challenges (
        token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL,
        user_id TEXT, new_user_name TEXT, expires_at INTEGER NOT NULL)`,
    ].map((sql) => env.DB.prepare(sql)),
  );
};

const nowInSeconds = () => Math.floor(Date.now() / 1000);

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const randomToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = (value: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
// Only hashes of cookie values are stored, so reading the database does not give anyone a session.
const hashToken = async (token: string) => toHex(new Uint8Array(await sha256(token)));

const sameSecret = async (given: string, expected: string) =>
  crypto.subtle.timingSafeEqual(await sha256(given), await sha256(expected));

const isHttps = (context: Context) => new URL(context.req.url).protocol === 'https:';

// "__Host-" pins a cookie to this exact host. It needs HTTPS, which local development does not have.
const cookieName = (context: Context, name: 'session' | 'passkey_challenge') =>
  isHttps(context) ? `__Host-${name}` : name;

const writeCookie = (context: Context, name: 'session' | 'passkey_challenge', value: string, maxAge: number) =>
  setCookie(context, cookieName(context, name), value, {
    httpOnly: true,
    secure: isHttps(context),
    sameSite: 'Lax',
    path: '/',
    maxAge,
  });

const clearCookie = (context: Context, name: 'session' | 'passkey_challenge') =>
  deleteCookie(context, cookieName(context, name), { path: '/', secure: isHttps(context) });

const trustedOrigins = (context: Context, config: PasskeyConfig) => [
  new URL(context.req.url).origin,
  ...config.origins,
];

const rpIdOf = (context: Context, config: PasskeyConfig) => config.rpId ?? new URL(context.req.url).hostname;

type Challenge = {
  kind: 'register' | 'login';
  challenge: string;
  user_id: string | null;
  // Set when verifying also creates the account.
  new_user_name: string | null;
};

const saveChallenge = async (context: Context, { kind, challenge, user_id, new_user_name }: Challenge) => {
  const token = randomToken();
  const now = nowInSeconds();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      `INSERT INTO passkey_challenges (token_hash, kind, challenge, user_id, new_user_name, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(await hashToken(token), kind, challenge, user_id, new_user_name, now + CHALLENGE_SECONDS),
  ]);
  writeCookie(context, 'passkey_challenge', token, CHALLENGE_SECONDS);
};

// Reads and deletes in one statement, so a challenge can never be answered twice.
const takeChallenge = async (context: Context, kind: Challenge['kind']): Promise<Challenge | null> => {
  const token = getCookie(context, cookieName(context, 'passkey_challenge'));
  if (!token) return null;
  clearCookie(context, 'passkey_challenge');
  return env.DB.prepare(
    `DELETE FROM passkey_challenges WHERE token_hash = ? AND kind = ? AND expires_at > ?
     RETURNING kind, challenge, user_id, new_user_name`,
  )
    .bind(await hashToken(token), kind, nowInSeconds())
    .first<Challenge>();
};

const startSession = async (context: Context, userId: string) => {
  const token = randomToken();
  const now = nowInSeconds();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('INSERT INTO passkey_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(
      await hashToken(token),
      userId,
      now + SESSION_SECONDS,
    ),
  ]);
  writeCookie(context, 'session', token, SESSION_SECONDS);
};

const findSessionUser = async (context: Context): Promise<PasskeyUser | null> => {
  const token = getCookie(context, cookieName(context, 'session'));
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.name FROM passkey_sessions s JOIN passkey_users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await hashToken(token), nowInSeconds())
    .first<PasskeyUser>();
};

const users = new WeakMap<Request, PasskeyUser>();

// The signed-in caller of a protected request, or undefined when passkeys are off.
export const getPasskeyUser = (context: Context): PasskeyUser | undefined => users.get(context.req.raw);

export const passkeyGuard =
  (config = passkeyConfigFromEnv()): MiddlewareHandler =>
  async (context, next) => {
    // CORS preflights carry no cookies; the CORS middleware in src/index.ts answers them.
    if (!config.enabled || context.req.method === 'OPTIONS') return next();

    // The session is a cookie, so a write from a page we do not trust is refused. Non-browser clients send no Origin.
    const origin = context.req.header('Origin');
    const isRead = context.req.method === 'GET' || context.req.method === 'HEAD';
    if (!isRead && origin !== undefined && !trustedOrigins(context, config).includes(origin))
      return context.json({ error: 'Origin not allowed' }, 403);

    if (isPublicPath(context.req.path)) return next();

    const user = await findSessionUser(context);
    if (!user) return context.json({ error: 'Sign-in required' }, 401);
    users.set(context.req.raw, user);

    return next();
  };

// A malformed body is treated like an empty one: the checks below refuse both.
const readBody = async <T extends object>(context: Context): Promise<Partial<T>> => {
  const body: unknown = await context.req.json().catch(() => null);
  return typeof body === 'object' && body !== null ? (body as Partial<T>) : {};
};

export const passkeyApi =
  (config = passkeyConfigFromEnv()): WebApiSetup =>
  (router) => {
    if (!config.enabled) return;

    // A small sign-in page, so the API is usable before the project has a front end.
    router.get('/api/auth', (context) =>
      context.html(passkeyPage(config.openSignup ? 'open' : config.signupCode ? 'code' : 'closed')),
    );

    // Who is signed in. Not a public path, so the guard has already answered 401 for everyone else.
    router.get('/api/auth/me', (context) => context.json(getPasskeyUser(context)));

    // Signed in: adds another passkey to the account. Signed out: creates an account.
    router.post('/api/auth/register/options', async (context) => {
      const body = await readBody<{ name: string; signupCode: string }>(context);
      const currentUser = await findSessionUser(context);
      const name = currentUser?.name ?? (typeof body.name === 'string' ? body.name.trim() : '');

      if (!currentUser) {
        if (!config.openSignup) {
          if (!config.signupCode) return context.json({ error: 'Sign-up is closed' }, 403);
          if (typeof body.signupCode !== 'string' || !(await sameSecret(body.signupCode, config.signupCode)))
            return context.json({ error: 'Wrong sign-up code' }, 403);
        }
        if (!name || name.length > MAX_NAME_LENGTH)
          return context.json({ error: `A name of 1 to ${MAX_NAME_LENGTH} characters is required` }, 400);
      }

      const userId = currentUser?.id ?? crypto.randomUUID();
      const { results: existing } = await env.DB.prepare('SELECT id FROM passkey_credentials WHERE user_id = ?')
        .bind(userId)
        .all<{ id: string }>();
      const rpID = rpIdOf(context, config);
      const options = await generateRegistrationOptions({
        rpName: rpID,
        rpID,
        userID: new Uint8Array(new TextEncoder().encode(userId)),
        userName: name,
        userDisplayName: name,
        excludeCredentials: existing,
        // Discoverable, so signing in needs no username; user verification, because it is the only factor.
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });

      await saveChallenge(context, {
        kind: 'register',
        challenge: options.challenge,
        user_id: userId,
        new_user_name: currentUser ? null : name,
      });
      return context.json(options);
    });

    router.post('/api/auth/register/verify', async (context) => {
      const response = await readBody<RegistrationResponseJSON>(context);
      const pending = await takeChallenge(context, 'register');
      if (!pending?.user_id) return context.json({ error: 'Registration expired, try again' }, 400);

      const verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: trustedOrigins(context, config),
        expectedRPID: rpIdOf(context, config),
        requireUserVerification: true,
      }).catch(() => undefined);
      if (!verification?.verified) return context.json({ error: 'The passkey could not be verified' }, 400);

      const { credential } = verification.registrationInfo;
      const insertUser = env.DB.prepare('INSERT INTO passkey_users (id, name) VALUES (?, ?)').bind(
        pending.user_id,
        pending.new_user_name,
      );
      const insertCredential = env.DB.prepare(
        'INSERT INTO passkey_credentials (id, user_id, public_key, counter, transports) VALUES (?, ?, ?, ?, ?)',
      ).bind(
        credential.id,
        pending.user_id,
        credential.publicKey,
        credential.counter,
        JSON.stringify(credential.transports ?? []),
      );
      // One batch is one transaction: no account without a passkey.
      await env.DB.batch(pending.new_user_name === null ? [insertCredential] : [insertUser, insertCredential]);

      await startSession(context, pending.user_id);
      return context.json({ ok: true }, 201);
    });

    router.post('/api/auth/login/options', async (context) => {
      const options = await generateAuthenticationOptions({
        rpID: rpIdOf(context, config),
        userVerification: 'required',
      });
      await saveChallenge(context, {
        kind: 'login',
        challenge: options.challenge,
        user_id: null,
        new_user_name: null,
      });
      return context.json(options);
    });

    router.post('/api/auth/login/verify', async (context) => {
      const response = await readBody<AuthenticationResponseJSON>(context);
      const pending = await takeChallenge(context, 'login');
      if (!pending) return context.json({ error: 'Sign-in expired, try again' }, 401);

      const stored =
        typeof response.id === 'string'
          ? await env.DB.prepare(
              'SELECT id, user_id, public_key, counter FROM passkey_credentials WHERE id = ?',
            )
              .bind(response.id)
              .first<{ id: string; user_id: string; public_key: number[]; counter: number }>()
          : null;
      if (!stored) return context.json({ error: 'Unknown passkey' }, 401);

      const verification = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: trustedOrigins(context, config),
        expectedRPID: rpIdOf(context, config),
        credential: { id: stored.id, publicKey: new Uint8Array(stored.public_key), counter: stored.counter },
        requireUserVerification: true,
      }).catch(() => undefined);
      if (!verification?.verified) return context.json({ error: 'The passkey could not be verified' }, 401);

      await env.DB.prepare('UPDATE passkey_credentials SET counter = ? WHERE id = ?')
        .bind(verification.authenticationInfo.newCounter, stored.id)
        .run();

      await startSession(context, stored.user_id);
      return context.json({ ok: true });
    });

    router.post('/api/auth/logout', async (context) => {
      const token = getCookie(context, cookieName(context, 'session'));
      if (token)
        await env.DB.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
      clearCookie(context, 'session');
      return context.body(null, 204);
    });
  };
