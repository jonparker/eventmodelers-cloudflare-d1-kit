import { env } from 'cloudflare:workers';

// The origins a browser front end may call the API from: CORS (src/index.ts) and passkey sign-in
// (src/common/passkeys.ts) both trust this list.
export const corsOrigins = (
  (env as { CORS_ORIGINS?: string }).CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3001'
)
  .split(',')
  .map((origin) => origin.trim());
