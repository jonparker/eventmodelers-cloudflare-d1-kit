import { env } from 'cloudflare:workers';

export type Email = { to: string; subject: string; text: string };
export type SendEmail = (email: Email) => Promise<unknown>;

// The only place that knows how email is sent. To use another provider, replace the call in here.
// Undefined until the EMAIL binding and PASSKEY_EMAIL_FROM are both set.
export const emailSenderFromEnv = (): SendEmail | undefined => {
  const { EMAIL, PASSKEY_EMAIL_FROM: from } = env as {
    EMAIL?: { send(email: Email & { from: string }): Promise<unknown> };
    PASSKEY_EMAIL_FROM?: string;
  };
  if (!EMAIL || !from) return undefined;
  return (email) => EMAIL.send({ from, ...email });
};
