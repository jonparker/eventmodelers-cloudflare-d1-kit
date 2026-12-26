import type { WebApiSetup } from '@event-driven-io/emmett-honojs';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { env, waitUntil } from 'cloudflare:workers';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { emailSenderFromEnv, type SendEmail } from './email';
import { checkEmailCode, CODE_SECONDS, createEmailCode, emailCodesTable } from './emailCodes';
import { corsOrigins } from './origins';
import { passkeyPage } from './passkeyPage';
import { hashToken, nowInSeconds, randomToken } from './tokens';

// Sign-in with emailed codes and passkeys, opt-in through the PASSKEYS_ENABLED Worker variable. See README
// "Sign in with passkeys". A code creates the account and gets people back in when they have no passkey;
// a passkey is how they sign in the rest of the time.
//
// Accounts, passkeys and sessions are plain D1 tables next to the event store, not events: they are
// infrastructure, and deleting an account has to really remove it.

export type PasskeyUser = {
  // Stable account id. Store this, never the email, to record who did or owns something.
  id: string;
  // Verified by an emailed code, lower case.
  email: string;
};

export type PasskeyConfig = {
  enabled: boolean;
  // The domain passkeys belong to. Defaults to the hostname of the request.
  rpId?: string;
  // Who may create an account. Empty means nobody can, unless openSignup is set.
  allowedEmails: string[];
  openSignup: boolean;
  // Browser origins trusted besides the Worker's own.
  origins: string[];
  sendEmail?: SendEmail;
};

export const passkeyConfigFromEnv = (): PasskeyConfig => {
  const vars = env as {
    PASSKEYS_ENABLED?: string;
    PASSKEY_RP_ID?: string;
    PASSKEY_ALLOWED_EMAILS?: string;
    PASSKEY_OPEN_SIGNUP?: string;
  };
  return {
    enabled: vars.PASSKEYS_ENABLED === 'true',
    rpId: vars.PASSKEY_RP_ID || undefined,
    allowedEmails: (vars.PASSKEY_ALLOWED_EMAILS ?? '').split(',').map(normalizeEmail).filter(Boolean),
    openSignup: vars.PASSKEY_OPEN_SIGNUP === 'true',
    origins: corsOrigins,
    sendEmail: emailSenderFromEnv(),
  };
};

const CHALLENGE_SECONDS = 5 * 60;
const SESSION_SECONDS = 7 * 24 * 60 * 60;
// Adding or removing a passkey needs a sign-in at most this old.
const RECENT_SECONDS = 10 * 60;

// Everything else needs a session, so a route added later is protected by default.
const PUBLIC_PATHS = new Set([
  '/api-docs',
  '/swagger.json',
  '/api/auth',
  '/api/auth/email/send',
  '/api/auth/email/verify',
  '/api/auth/login/options',
  '/api/auth/login/verify',
  '/api/auth/logout',
]);
// The system routes check their own bearer token (src/common/systemApi.ts).
const isPublicPath = (path: string) => PUBLIC_PATHS.has(path) || path.startsWith('/_system/');

// Creates the sign-in tables. Runs wherever the event store schema is migrated.
export const migratePasskeys = async (config = passkeyConfigFromEnv()): Promise<void> => {
  if (!config.enabled) return;

  await env.DB.batch(
    [
      `CREATE TABLE IF NOT EXISTS passkey_users (
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS passkey_credentials (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES passkey_users(id) ON DELETE CASCADE,
        public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER)`,
      // credential_id is the passkey that started the session, or NULL for an emailed code. Removing a
      // passkey therefore also ends the sessions it started.
      `CREATE TABLE IF NOT EXISTS passkey_sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES passkey_users(id) ON DELETE CASCADE,
        credential_id TEXT REFERENCES passkey_credentials(id) ON DELETE CASCADE,
        authenticated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS passkey_challenges (
        token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL,
        user_id TEXT, expires_at INTEGER NOT NULL)`,
      emailCodesTable,
    ].map((sql) => env.DB.prepare(sql)),
  );
};

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const isEmail = (email: string) => email.length <= 254 && /^[^\s@,<>"]+@[^\s@,<>"]+\.[^\s@,<>"]+$/.test(email);

const isHttps = (context: Context) => new URL(context.req.url).protocol === 'https:';

type CookieName = 'session' | 'passkey_challenge' | 'email_code';

// "__Host-" pins a cookie to this exact host. It needs HTTPS, which local development does not have.
const cookieName = (context: Context, name: CookieName) => (isHttps(context) ? `__Host-${name}` : name);

const readCookie = (context: Context, name: CookieName) => getCookie(context, cookieName(context, name));

const writeCookie = (context: Context, name: CookieName, value: string, maxAge: number) =>
  setCookie(context, cookieName(context, name), value, {
    httpOnly: true,
    secure: isHttps(context),
    sameSite: 'Lax',
    path: '/',
    maxAge,
  });

const clearCookie = (context: Context, name: CookieName) =>
  deleteCookie(context, cookieName(context, name), { path: '/', secure: isHttps(context) });

const trustedOrigins = (context: Context, config: PasskeyConfig) => [
  new URL(context.req.url).origin,
  ...config.origins,
];

const rpIdOf = (context: Context, config: PasskeyConfig) => config.rpId ?? new URL(context.req.url).hostname;

type Challenge = {
  kind: 'register' | 'login';
  challenge: string;
  // The account that must answer, or null when any may (a normal sign-in).
  user_id: string | null;
};

const saveChallenge = async (context: Context, { kind, challenge, user_id }: Challenge) => {
  const token = randomToken();
  const now = nowInSeconds();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      'INSERT INTO passkey_challenges (token_hash, kind, challenge, user_id, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(await hashToken(token), kind, challenge, user_id, now + CHALLENGE_SECONDS),
  ]);
  writeCookie(context, 'passkey_challenge', token, CHALLENGE_SECONDS);
};

// Reads and deletes in one statement, so a challenge can never be answered twice.
const takeChallenge = async (context: Context, kind: Challenge['kind']): Promise<Challenge | null> => {
  const token = readCookie(context, 'passkey_challenge');
  if (!token) return null;
  clearCookie(context, 'passkey_challenge');
  return env.DB.prepare(
    `DELETE FROM passkey_challenges WHERE token_hash = ? AND kind = ? AND expires_at > ?
     RETURNING kind, challenge, user_id`,
  )
    .bind(await hashToken(token), kind, nowInSeconds())
    .first<Challenge>();
};

type Session = {
  user: PasskeyUser;
  // The passkey used to sign in, or null for an emailed code.
  credentialId: string | null;
  isRecent: boolean;
};

const endSession = async (context: Context) => {
  const token = readCookie(context, 'session');
  if (token)
    await env.DB.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
};

const startSession = async (context: Context, userId: string, credentialId: string | null) => {
  await endSession(context);
  const token = randomToken();
  const now = nowInSeconds();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      `INSERT INTO passkey_sessions (token_hash, user_id, credential_id, authenticated_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(await hashToken(token), userId, credentialId, now, now + SESSION_SECONDS),
  ]);
  writeCookie(context, 'session', token, SESSION_SECONDS);
};

const findSession = async (context: Context): Promise<Session | null> => {
  const token = readCookie(context, 'session');
  if (!token) return null;
  const now = nowInSeconds();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, s.credential_id, s.authenticated_at
     FROM passkey_sessions s JOIN passkey_users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await hashToken(token), now)
    .first<{ id: string; email: string; credential_id: string | null; authenticated_at: number }>();
  return (
    row && {
      user: { id: row.id, email: row.email },
      credentialId: row.credential_id,
      isRecent: row.authenticated_at > now - RECENT_SECONDS,
    }
  );
};

const sessions = new WeakMap<Request, Session>();

// The signed-in caller of a protected request, or undefined when passkeys are off.
export const getPasskeyUser = (context: Context): PasskeyUser | undefined => sessions.get(context.req.raw)?.user;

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

    const session = await findSession(context);
    if (!session) return context.json({ error: 'Sign-in required' }, 401);
    sessions.set(context.req.raw, session);

    return next();
  };

// A malformed body is treated like an empty one: the checks below refuse both.
const readBody = async <T extends object>(context: Context): Promise<Partial<T>> => {
  const body: unknown = await context.req.json().catch(() => null);
  return typeof body === 'object' && body !== null ? (body as Partial<T>) : {};
};

const findUserId = (email: string) =>
  env.DB.prepare('SELECT id FROM passkey_users WHERE email = ?').bind(email).first<string>('id');

const passkeysOf = async (userId: string) =>
  (
    await env.DB.prepare(
      'SELECT id, transports, created_at, last_used_at FROM passkey_credentials WHERE user_id = ? ORDER BY created_at',
    )
      .bind(userId)
      .all<{ id: string; transports: string; created_at: number; last_used_at: number | null }>()
  ).results;

export const passkeyApi =
  (config = passkeyConfigFromEnv()): WebApiSetup =>
  (router) => {
    if (!config.enabled) return;

    const maySignUp = (email: string) => config.openSignup || config.allowedEmails.includes(email);
    // The guard has already refused everyone without a session on the routes that use this.
    const sessionOf = (context: Context) => sessions.get(context.req.raw)!;

    // A small sign-in page, so the API is usable before the project has a front end.
    router.get('/api/auth', (context) => context.html(passkeyPage));

    router.get('/api/auth/me', (context) => context.json(sessionOf(context).user));

    // Emails a code. The answer is the same whether or not the address may sign in, so it cannot be used to
    // find out who has an account.
    router.post('/api/auth/email/send', async (context) => {
      const { sendEmail } = config;
      if (!sendEmail) {
        console.error('Cannot email a sign-in code: the EMAIL binding or PASSKEY_EMAIL_FROM is not set');
        return context.json({ error: 'Email sign-in is not set up' }, 503);
      }

      const body = await readBody<{ email: string }>(context);
      const email = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
      if (!isEmail(email)) return context.json({ error: 'A valid email address is required' }, 400);

      const created = await createEmailCode(email, context.req.header('CF-Connecting-IP') ?? 'unknown');
      if (!created) return context.json({ error: 'Too many codes requested. Try again in an hour.' }, 429);

      const known = await findUserId(email);
      if (known || maySignUp(email)) {
        // In the background, so the response time does not give the answer away either.
        waitUntil(
          sendEmail({
            to: email,
            subject: 'Your sign-in code',
            text: `Your code for ${new URL(context.req.url).host} is ${created.code}\n\nIt works for ${CODE_SECONDS / 60} minutes, in the browser where you asked for it. If you did not ask for it, ignore this email and do not share the code.`,
          }).catch((error: unknown) => console.error('Sending a sign-in code failed', error)),
        );
      }

      writeCookie(context, 'email_code', created.token, CODE_SECONDS);
      return context.json({ ok: true });
    });

    // Signs in, and creates the account on first use.
    router.post('/api/auth/email/verify', async (context) => {
      const body = await readBody<{ code: string }>(context);
      const token = readCookie(context, 'email_code');
      const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '') : '';
      const email = token && code ? await checkEmailCode(token, code) : null;
      if (!email) return context.json({ error: 'Wrong or expired code' }, 401);
      clearCookie(context, 'email_code');

      if (maySignUp(email))
        await env.DB.prepare('INSERT OR IGNORE INTO passkey_users (id, email, created_at) VALUES (?, ?, ?)')
          .bind(crypto.randomUUID(), email, nowInSeconds())
          .run();
      const userId = await findUserId(email);
      if (!userId) return context.json({ error: 'Wrong or expired code' }, 401);

      await startSession(context, userId, null);
      return context.json({ ok: true });
    });

    router.get('/api/auth/passkeys', async (context) => {
      const { user, credentialId } = sessionOf(context);
      const toDate = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());
      return context.json(
        (await passkeysOf(user.id)).map((passkey) => ({
          id: passkey.id,
          createdAt: toDate(passkey.created_at),
          lastUsedAt: toDate(passkey.last_used_at),
          current: passkey.id === credentialId,
        })),
      );
    });

    // Needs a recent sign-in of either kind: an emailed code is how a new person, or someone who lost their
    // passkeys, gets to this point.
    router.post('/api/auth/register/options', async (context) => {
      const { user, isRecent } = sessionOf(context);
      const existing = await passkeysOf(user.id);
      if (!isRecent)
        return context.json(
          existing.length > 0
            ? { error: 'Confirm with your passkey first', reason: 'passkey-needed' }
            : { error: 'Sign out, then sign in with a new code to create a passkey', reason: 'code-needed' },
          403,
        );

      const rpID = rpIdOf(context, config);
      const options = await generateRegistrationOptions({
        rpName: rpID,
        rpID,
        userID: new Uint8Array(new TextEncoder().encode(user.id)),
        userName: user.email,
        userDisplayName: user.email,
        excludeCredentials: existing.map(({ id, transports }) => ({
          id,
          transports: JSON.parse(transports) as string[],
        })),
        // Discoverable, so signing in needs no email; user verification makes the passkey two factors in one.
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });

      await saveChallenge(context, { kind: 'register', challenge: options.challenge, user_id: user.id });
      return context.json(options);
    });

    router.post('/api/auth/register/verify', async (context) => {
      const { user } = sessionOf(context);
      const response = await readBody<RegistrationResponseJSON>(context);
      const pending = await takeChallenge(context, 'register');
      if (pending?.user_id !== user.id) return context.json({ error: 'Registration expired, try again' }, 400);

      const verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: trustedOrigins(context, config),
        expectedRPID: rpIdOf(context, config),
        requireUserVerification: true,
      }).catch(() => undefined);
      if (!verification?.verified) return context.json({ error: 'The passkey could not be verified' }, 400);

      const { credential } = verification.registrationInfo;
      await env.DB.prepare(
        `INSERT INTO passkey_credentials (id, user_id, public_key, counter, transports, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          credential.id,
          user.id,
          credential.publicKey,
          credential.counter,
          JSON.stringify(credential.transports ?? []),
          nowInSeconds(),
        )
        .run();
      return context.json({ ok: true }, 201);
    });

    // Removing a passkey needs a recent sign-in with a passkey, not only access to the inbox.
    router.delete('/api/auth/passkeys/:id', async (context) => {
      const { user, credentialId, isRecent } = sessionOf(context);
      if (!credentialId || !isRecent)
        return context.json({ error: 'Confirm with your passkey first', reason: 'passkey-needed' }, 403);

      const { meta } = await env.DB.prepare('DELETE FROM passkey_credentials WHERE id = ? AND user_id = ?')
        .bind(context.req.param('id'), user.id)
        .run();
      return meta.changes > 0 ? context.body(null, 204) : context.json({ error: 'Unknown passkey' }, 404);
    });

    // Signed out: any account may answer. Signed in: confirms the current account, so only its passkeys may.
    router.post('/api/auth/login/options', async (context) => {
      const session = await findSession(context);
      const own = session ? await passkeysOf(session.user.id) : [];
      const options = await generateAuthenticationOptions({
        rpID: rpIdOf(context, config),
        userVerification: 'required',
        allowCredentials: own.map(({ id, transports }) => ({ id, transports: JSON.parse(transports) as string[] })),
      });
      await saveChallenge(context, {
        kind: 'login',
        challenge: options.challenge,
        user_id: session && own.length > 0 ? session.user.id : null,
      });
      return context.json(options);
    });

    router.post('/api/auth/login/verify', async (context) => {
      const response = await readBody<AuthenticationResponseJSON>(context);
      const pending = await takeChallenge(context, 'login');
      if (!pending) return context.json({ error: 'Sign-in expired, try again' }, 401);

      const stored =
        typeof response.id === 'string'
          ? await env.DB.prepare('SELECT id, user_id, public_key, counter FROM passkey_credentials WHERE id = ?')
              .bind(response.id)
              .first<{ id: string; user_id: string; public_key: number[]; counter: number }>()
          : null;
      if (!stored || (pending.user_id !== null && pending.user_id !== stored.user_id))
        return context.json({ error: 'Unknown passkey. Sign in with an emailed code instead.' }, 401);

      const verification = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: trustedOrigins(context, config),
        expectedRPID: rpIdOf(context, config),
        credential: { id: stored.id, publicKey: new Uint8Array(stored.public_key), counter: stored.counter },
        requireUserVerification: true,
      }).catch(() => undefined);
      if (!verification?.verified) return context.json({ error: 'The passkey could not be verified' }, 401);

      await env.DB.prepare('UPDATE passkey_credentials SET counter = ?, last_used_at = ? WHERE id = ?')
        .bind(verification.authenticationInfo.newCounter, nowInSeconds(), stored.id)
        .run();

      await startSession(context, stored.user_id, stored.id);
      return context.json({ ok: true });
    });

    router.post('/api/auth/logout', async (context) => {
      await endSession(context);
      clearCookie(context, 'session');
      return context.body(null, 204);
    });
  };
