import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { isAccessEnabled, readWranglerConfig } from './wrangler-config.ts';

const outputFile = '.wrangler/deploy-output.json';
const token = randomBytes(32).toString('hex');
const accessEnabled = isAccessEnabled(readWranglerConfig());

// Checked before deploying: a Worker with Access on but no Access settings refuses every /api/* request.
if (accessEnabled && !process.env.CLOUDFLARE_ACCESS_API_TOKEN) {
  console.error(
    '❌ ACCESS_ENABLED is "true" in wrangler.jsonc, so the deploy also sets up Cloudflare Access, which needs\n' +
      '   CLOUDFLARE_ACCESS_API_TOKEN (see README "Restrict the API with Cloudflare Access"). Nothing was deployed.',
  );
  process.exit(1);
}

rmSync(outputFile, { force: true });

execSync('wrangler deploy', {
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: outputFile },
});

execSync('wrangler secret put MIGRATION_TOKEN', {
  input: token,
  stdio: ['pipe', 'inherit', 'inherit'],
});

const deployment = readFileSync(outputFile, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { type: string; targets?: string[] })
  .find((entry) => entry.type === 'deploy');
const targets = deployment?.targets ?? [];
// The workers.dev URL first: a custom domain may sit behind Cloudflare Access, which would stop this call.
// /_system/* has its own MIGRATION_TOKEN check either way.
const url = targets.find((target) => /^https:\/\/[^/]+\.workers\.dev\b/.test(target)) ?? targets[0];
if (!url) throw new Error('Wrangler did not report a deployment URL.');

execSync(
  `curl --fail-with-body --retry 5 --retry-all-errors --request POST --header @- ${url}/_system/migrations`,
  {
    input: `Authorization: Bearer ${token}`,
    stdio: ['pipe', 'inherit', 'inherit'],
  },
);

console.log(`Deployed to ${url}`);

// Creates or updates the Access application for the custom domain and stores ACCESS_AUD / ACCESS_TEAM_DOMAIN.
if (accessEnabled) {
  execSync('node scripts/access.ts setup', { stdio: 'inherit' });
}
