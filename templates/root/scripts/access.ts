// Cloudflare Access (email code login) for this Worker's /api/* endpoints.
//
//   node scripts/access.ts setup                        create or update everything; run by `pnpm run deploy`
//   node scripts/access.ts users add <email...> [--log]
//   node scripts/access.ts users remove <email...> [--log]
//   node scripts/access.ts users list [--log]
//
// `--log` appends the action and the full list of allowed emails, with a timestamp, to .access/users.log
// (gitignored: it holds email addresses).
//
// Needs CLOUDFLARE_ACCESS_API_TOKEN: an API token with these Account permissions: Access: Apps and Policies
// (Edit); Access: Organizations, Identity Providers, and Groups (Edit); Zero Trust (Edit). It is deliberately
// not CLOUDFLARE_API_TOKEN, which would make Wrangler stop using your `wrangler login` session.
// The account comes from CLOUDFLARE_ACCOUNT_ID or "account_id" in wrangler.jsonc.

import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { customDomainHosts, readWranglerConfig, type WranglerConfig } from './wrangler-config.ts';

const API_BASE = (process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
const LOG_FILE = '.access/users.log';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type CloudflareEnvelope<T> = { success?: boolean; result?: T; errors?: Array<{ code: number; message: string }> };
type IdentityProvider = { id: string; name: string; type: string };
type ZeroTrustList = { id: string; name: string; type: string };
type ListItem = { value: string };
type AccessPolicy = { id: string; name: string };
type AccessApp = {
  id: string;
  name: string;
  domain: string;
  aud: string;
  allowed_idps?: string[];
  auto_redirect_to_identity?: boolean;
  policies?: Array<{ id: string }>;
};

const fail = (message: string): never => {
  throw new Error(message);
};

const settings = (config: WranglerConfig) => {
  const token =
    process.env.CLOUDFLARE_ACCESS_API_TOKEN ||
    fail(
      'CLOUDFLARE_ACCESS_API_TOKEN is not set. Create an API token with the Account permissions ' +
        '"Access: Apps and Policies" (Edit), "Access: Organizations, Identity Providers, and Groups" (Edit) and ' +
        '"Zero Trust" (Edit), then: export CLOUDFLARE_ACCESS_API_TOKEN=<token>',
    );
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID ||
    config.account_id ||
    fail('No Cloudflare account: set "account_id" in wrangler.jsonc or export CLOUDFLARE_ACCOUNT_ID.');
  const name = config.name || fail('wrangler.jsonc has no "name".');
  return { token, accountId, name, usersName: `${name} users`, appName: `${name} API` };
};

type Settings = ReturnType<typeof settings>;

const api = async <T>(s: Settings, method: string, path: string, body?: unknown): Promise<T> => {
  const url = `${API_BASE}/accounts/${s.accountId}${path}`;
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const envelope = (await response.json().catch(() => null)) as CloudflareEnvelope<T> | null;
  if (!response.ok || !envelope?.success) {
    const errors = envelope?.errors?.map((error) => `${error.code}: ${error.message}`).join('; ') || response.statusText;
    throw new Error(`Cloudflare API ${method} /accounts/<account>${path} failed (HTTP ${response.status}): ${errors}`);
  }
  return envelope.result as T;
};

const teamDomain = async (s: Settings): Promise<string> => {
  const organization = await api<{ auth_domain?: string } | null>(s, 'GET', '/access/organizations');
  return (
    organization?.auth_domain ||
    fail(
      'No Zero Trust organization found. Open Zero Trust in the Cloudflare dashboard once and choose a team ' +
        'name (the free plan is enough), then run this again.',
    )
  );
};

const ensureOneTimePin = async (s: Settings): Promise<string> => {
  const providers = await api<IdentityProvider[]>(s, 'GET', '/access/identity_providers');
  const existing = providers.find((provider) => provider.type === 'onetimepin');
  if (existing) return existing.id;
  console.log('  + One-time PIN login method');
  const created = await api<IdentityProvider>(s, 'POST', '/access/identity_providers', {
    name: 'One-time PIN',
    type: 'onetimepin',
    config: {},
  });
  return created.id;
};

const findUserList = async (s: Settings): Promise<ZeroTrustList | undefined> => {
  const lists = await api<ZeroTrustList[]>(s, 'GET', '/gateway/lists');
  return lists.find((list) => list.name === s.usersName && list.type === 'EMAIL');
};

const ensureUserList = async (s: Settings): Promise<string> => {
  const existing = await findUserList(s);
  if (existing) return existing.id;
  console.log(`  + Zero Trust list "${s.usersName}"`);
  const created = await api<ZeroTrustList>(s, 'POST', '/gateway/lists', {
    name: s.usersName,
    type: 'EMAIL',
    description: `People allowed to sign in to the ${s.name} API with an email code. Managed by scripts/access.ts.`,
    items: [],
  });
  return created.id;
};

const ensurePolicy = async (s: Settings, listId: string): Promise<string> => {
  const policies = await api<AccessPolicy[]>(s, 'GET', '/access/policies');
  const existing = policies.find((policy) => policy.name === s.usersName);
  const body = { name: s.usersName, decision: 'allow', include: [{ email_list: { id: listId } }] };
  if (existing) {
    await api(s, 'PUT', `/access/policies/${existing.id}`, body);
    return existing.id;
  }
  console.log(`  + Access policy "${s.usersName}"`);
  const created = await api<AccessPolicy>(s, 'POST', '/access/policies', body);
  return created.id;
};

const ensureApp = async (s: Settings, host: string, idpId: string, policyId: string): Promise<AccessApp> => {
  const domain = `${host}/api`;
  const body = {
    name: `${s.appName} (${host})`,
    domain,
    type: 'self_hosted',
    session_duration: '24h',
    allowed_idps: [idpId],
    auto_redirect_to_identity: true,
    policies: [{ id: policyId, precedence: 1 }],
  };
  const apps = await api<AccessApp[]>(s, 'GET', '/access/apps');
  const existing = apps.find((app) => app.domain === domain);
  if (!existing) {
    console.log(`  + Access application for ${domain}`);
    return api<AccessApp>(s, 'POST', '/access/apps', body);
  }
  const inStep =
    existing.auto_redirect_to_identity === true &&
    existing.allowed_idps?.length === 1 &&
    existing.allowed_idps[0] === idpId &&
    existing.policies?.length === 1 &&
    existing.policies[0].id === policyId;
  if (inStep) return existing;
  console.log(`  ~ Access application for ${domain} (back in step with this project)`);
  return api<AccessApp>(s, 'PUT', `/access/apps/${existing.id}`, body);
};

const putSecret = (name: string, value: string) => {
  execSync(`wrangler secret put ${name}`, { input: value, stdio: ['pipe', 'inherit', 'inherit'] });
};

const setup = async (config: WranglerConfig) => {
  const s = settings(config);
  const hosts = customDomainHosts(config);
  if (!hosts.length) {
    fail(
      'Cloudflare Access needs a custom domain: add a "routes" entry with "custom_domain": true to wrangler.jsonc. ' +
        'Without one, every /api/* request would be refused.',
    );
  }
  if (hosts.length > 1) {
    fail(
      `wrangler.jsonc has ${hosts.length} custom domains (${hosts.join(', ')}). The Worker accepts one Access ` +
        'application (ACCESS_AUD), so keep a single custom domain while Access is on.',
    );
  }
  const [host] = hosts;

  console.log(`🔐 Cloudflare Access for https://${host}/api/*`);
  const team = await teamDomain(s);
  const idpId = await ensureOneTimePin(s);
  const listId = await ensureUserList(s);
  const policyId = await ensurePolicy(s, listId);
  const app = await ensureApp(s, host, idpId, policyId);

  putSecret('ACCESS_TEAM_DOMAIN', team);
  putSecret('ACCESS_AUD', app.aud);

  console.log(`✅ Access is on: https://${host}/api/* needs an email code (team ${team}); /api-docs stays public.`);
  console.log(`   Allow someone:  pnpm run access:users add someone@example.com`);
  console.log(`   Sign in at:     https://${host}/api/login`);
};

const listEmails = async (s: Settings, listId: string): Promise<string[]> => {
  // The items endpoint has returned both a flat array and an array of pages; accept either.
  const items = await api<Array<ListItem | ListItem[]>>(s, 'GET', `/gateway/lists/${listId}/items`);
  return (items ?? []).flat().map((item) => item.value).sort();
};

const writeLog = (s: Settings, action: string, emails: string[]) => {
  mkdirSync('.access', { recursive: true });
  const lines = [
    `## ${new Date().toISOString()} — ${action}`,
    `list: ${s.usersName}`,
    ...(emails.length ? emails.map((email) => `- ${email}`) : ['(no one)']),
    '',
  ];
  appendFileSync(LOG_FILE, `${lines.join('\n')}\n`);
  console.log(`📝 Logged to ${LOG_FILE}`);
};

const users = async (config: WranglerConfig, args: string[]) => {
  const log = args.includes('--log');
  const [action, ...rest] = args.filter((arg) => arg !== '--log');
  const emails = rest.map((email) => email.trim().toLowerCase());
  if (action !== 'list' && action !== 'add' && action !== 'remove') {
    fail('Usage: pnpm run access:users add|remove <email...> [--log]   or   pnpm run access:users list [--log]');
  }
  if (action !== 'list') {
    if (!emails.length) fail(`Name at least one email to ${action}.`);
    const invalid = emails.filter((email) => !EMAIL.test(email));
    if (invalid.length) fail(`Not an email address: ${invalid.join(', ')}`);
  }

  const s = settings(config);
  const listId =
    action === 'add'
      ? await ensureUserList(s)
      : ((await findUserList(s))?.id ?? fail(`No Zero Trust list "${s.usersName}" yet: run pnpm run access:setup first.`));

  if (action === 'add') {
    const current = new Set(await listEmails(s, listId));
    const append = emails.filter((email) => !current.has(email)).map((value) => ({ value }));
    if (append.length) await api(s, 'PATCH', `/gateway/lists/${listId}`, { append });
  } else if (action === 'remove') {
    await api(s, 'PATCH', `/gateway/lists/${listId}`, { remove: emails });
  }

  const now = await listEmails(s, listId);
  console.log(`${s.usersName} (${now.length}):`);
  for (const email of now) console.log(`  ${email}`);
  if (action === 'add') {
    const [host] = customDomainHosts(config);
    if (host) console.log(`Send them the sign-in link: https://${host}/api/login (the email code arrives when they use it).`);
  }
  if (log) writeLog(s, action === 'list' ? 'list' : `${action} ${emails.join(', ')}`, now);
};

const main = async () => {
  const [command, ...args] = process.argv.slice(2);
  const config = readWranglerConfig();
  if (command === 'setup') return setup(config);
  if (command === 'users') return users(config, args);
  fail('Usage: node scripts/access.ts setup | users add|remove|list [email...] [--log]');
};

main().catch((error: unknown) => {
  console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
