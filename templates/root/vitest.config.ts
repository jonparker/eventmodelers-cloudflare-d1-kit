import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.jsonc',
      },
      miniflare: {
        bindings: {
          ENVIRONMENT: 'test',
          MIGRATION_TOKEN: 'test-migration-token',
          // Slice tests run without sign-in; src/common/passkeys.test.ts turns it on explicitly.
          PASSKEYS_ENABLED: 'false',
        },
      },
    }),
  ],
  test: {
    include: ['src/**/*.test.ts'],
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
