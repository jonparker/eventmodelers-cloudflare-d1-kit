import { env } from 'cloudflare:workers';
import { hashToken, nowInSeconds, randomToken } from './tokens';

// One-time codes that prove someone can read an email address. This file only creates and checks them:
// src/common/email.ts sends them, and src/common/passkeys.ts decides who gets one.

export const CODE_SECONDS = 10 * 60;
const MAX_ATTEMPTS = 5;
const LIMIT_WINDOW_SECONDS = 60 * 60;
const MAX_CODES_PER_EMAIL = 5;
const MAX_CODES_PER_NETWORK = 20;

// Rows are kept for the whole limit window, so the same table counts recent requests.
export const emailCodesTable = `CREATE TABLE IF NOT EXISTS passkey_email_codes (
  token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, network TEXT NOT NULL, code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`;

// One home connection usually gets a whole IPv6 /64, so its addresses count as one.
export const networkOf = (ip: string): string => {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array<string>(Math.max(0, 8 - start.length - end.length)).fill('0');
  return [...start, ...zeros, ...end].slice(0, 4).join(':');
};

const randomCode = () =>
  (crypto.getRandomValues(new BigUint64Array(1))[0]! % 100_000_000n).toString().padStart(8, '0');

// The token goes in the browser's cookie and is part of the hash, so the stored hash alone cannot be guessed.
const hashCode = (token: string, code: string) => hashToken(`${token}:${code}`);

// Returns null when this address or network has asked too often.
export const createEmailCode = async (email: string, ip: string): Promise<{ token: string; code: string } | null> => {
  const token = randomToken();
  const code = randomCode();
  const now = nowInSeconds();
  const network = networkOf(ip);
  await env.DB.prepare('DELETE FROM passkey_email_codes WHERE created_at <= ?').bind(now - LIMIT_WINDOW_SECONDS).run();
  // Counting and inserting in one statement, so parallel requests cannot slip past the limits.
  const { meta } = await env.DB.prepare(
    `INSERT INTO passkey_email_codes (token_hash, email, network, code_hash, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE (SELECT COUNT(*) FROM passkey_email_codes WHERE email = ?2) < ?6
       AND (SELECT COUNT(*) FROM passkey_email_codes WHERE network = ?3) < ?7`,
  )
    .bind(
      await hashToken(token),
      email,
      network,
      await hashCode(token, code),
      now,
      MAX_CODES_PER_EMAIL,
      MAX_CODES_PER_NETWORK,
    )
    .run();
  return meta.changes === 1 ? { token, code } : null;
};

// Returns the email address the code was sent to, or null. Each code works once and allows a few tries.
export const checkEmailCode = async (token: string, code: string): Promise<string | null> => {
  const tokenHash = await hashToken(token);
  // The try is counted before the code is compared, so parallel guesses are all counted.
  const row = await env.DB.prepare(
    `UPDATE passkey_email_codes SET attempts = attempts + 1
     WHERE token_hash = ? AND attempts < ? AND created_at > ? RETURNING email, code_hash`,
  )
    .bind(tokenHash, MAX_ATTEMPTS, nowInSeconds() - CODE_SECONDS)
    .first<{ email: string; code_hash: string }>();
  if (!row || row.code_hash !== (await hashCode(token, code))) return null;

  const { meta } = await env.DB.prepare(
    "UPDATE passkey_email_codes SET attempts = ?2, code_hash = '' WHERE token_hash = ?1 AND code_hash <> ''",
  )
    .bind(tokenHash, MAX_ATTEMPTS)
    .run();
  return meta.changes === 1 ? row.email : null;
};
