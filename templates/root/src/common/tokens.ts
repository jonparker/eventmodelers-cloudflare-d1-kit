const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export const randomToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

// Only hashes of cookie values are stored, so reading the database does not give anyone a session.
export const hashToken = async (token: string) =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));

export const nowInSeconds = () => Math.floor(Date.now() / 1000);
