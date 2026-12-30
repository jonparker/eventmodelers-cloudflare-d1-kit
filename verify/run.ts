// Verifies the kit's templates end to end. See README.md.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, cpSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    load: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    requests: { type: 'string', default: '1000' },
    concurrency: { type: 'string', default: '10' },
  },
});
const mode = positionals[0];
const here = import.meta.dirname;
const templateRoot = join(here, '../templates/root');
const workerPrefix = 'd1-kit-verify-';

const step = (text: string) => console.log(`\n=== ${text}`);
const run = (cwd: string, command: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });

const replaceOnce = (file: string, search: string, replacement: string) => {
  const text = readFileSync(file, 'utf8');
  if (text.split(search).length !== 2)
    throw new Error(`Expected exactly one ${JSON.stringify(search)} in ${file}. Did the template change?`);
  writeFileSync(file, text.replace(search, () => replacement));
};

// Copies the template and registers the fixture slices in it the way the build skills tell the agent to:
// imports plus array entries. The template's own files are used, never copies kept here.
const scaffold = (name: string) => {
  const project = mkdtempSync(join(tmpdir(), workerPrefix));
  cpSync(templateRoot, project, {
    recursive: true,
    filter: (source) => !/[\\/](node_modules|\.wrangler|dist|\.dev\.vars)$/.test(source),
  });
  cpSync(join(here, 'fixture'), project, { recursive: true });

  const slices = join(project, 'src/common/slices.ts');
  const eventStore = join(project, 'src/common/eventStore.ts');
  const register = (file: string, declaration: string, entries: string[]) =>
    replaceOnce(file, `${declaration} = [\n];`, `${declaration} = [\n  ${entries.join(',\n  ')},\n];`);
  const addImports = (file: string, lines: string[]) =>
    writeFileSync(file, `${lines.join('\n')}\n${readFileSync(file, 'utf8')}`);

  const routes = ['PlaceOrder', 'AddItem', 'SetReservationHold', 'OrderSummary'];
  register(slices, 'export const sliceApis: WebApiSetup[]', routes.map((slice) => `${slice}Api()`));
  register(slices, 'export const sliceProcessors: SQLiteReactorOptions<any>[]', ['ReserveStockProcessor']);
  addImports(slices, [
    ...routes.map((slice) => `import { api as ${slice}Api } from '../slices/orders/${slice}/routes';`),
    `import { processor as ReserveStockProcessor } from '../slices/orders/ReserveStock/processor';`,
  ]);
  register(eventStore, 'const readModelProjections: SQLiteProjectionDefinition<any>[]', [
    'orderSummaryProjection',
  ]);
  addImports(eventStore, [
    `import { orderSummaryProjection } from '../slices/orders/OrderSummary/OrderSummaryProjection';`,
  ]);
  replaceOnce(join(project, 'wrangler.jsonc'), '"name": "project"', `"name": "${name}"`);

  return project;
};

const waitFor = async (what: string, seconds: number, attempt: () => Promise<boolean>) => {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await attempt().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out after ${seconds}s waiting for ${what}`);
};

const runSuite = (url: string, token: string, local: boolean) => {
  const env = {
    VERIFY_URL: url.replace(/\/$/, ''),
    VERIFY_TOKEN: token,
    VERIFY_LOCAL: local ? '1' : '',
    VERIFY_REQUESTS: values.requests,
    VERIFY_CONCURRENCY: values.concurrency,
  };
  step(`Suite against ${url}`);
  // One file at a time, in the order of their numbers: every file shares the one automation processor.
  const files = ['1-api', '2-concurrency', '3-automation', ...(values.load ? ['4-load'] : []), '5-cron'].map(
    (name) => join(here, `suite/${name}.test.ts`),
  );
  run(here, 'node', ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files], env);
};

const placeOrder = (url: string) =>
  fetch(`${url}/api/placeorder/${crypto.randomUUID()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku: 'runner' }),
  });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const stop = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  // The whole process group: pnpm -> wrangler -> workerd.
  process.kill(-child.pid!, 'SIGTERM');
  await exited;
};

const withDevServer = async (
  project: string,
  command: string[],
  use: (url: string) => Promise<void>,
) => {
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const log = openSync(join(project, 'wrangler-dev.log'), 'a');
  const child = spawn('pnpm', [...command, '--port', String(port)], {
    cwd: project,
    stdio: ['ignore', log, log],
    detached: true,
  });
  closeSync(log);
  const interrupted = () => void stop(child).then(() => process.exit(130));
  process.once('SIGINT', interrupted);
  try {
    await waitFor('the Worker to start', 60, async () => {
      return (await fetch(`${url}/swagger.json`)).ok;
    });
    await use(url);
  } finally {
    process.off('SIGINT', interrupted);
    await stop(child);
  }
};

const verifyLocally = async (project: string) => {
  const devVars = join(project, '.dev.vars');

  step('Development mode: a fresh database works without a migration call');
  cpSync(join(project, '.dev.vars.example'), devVars);
  // Started without "pnpm dev", only .dev.vars says that this is not production.
  for (const command of [['dev'], ['exec', 'wrangler', 'dev']]) {
    await withDevServer(project, command, async (url) => {
      const { status } = await placeOrder(url);
      if (status !== 201)
        throw new Error(`First request under "pnpm ${command.join(' ')}" answered ${status}, expected 201`);
    });
    rmSync(join(project, '.wrangler/state'), { recursive: true, force: true });
  }

  step('Production mode: no request creates the schema, only POST /_system/migrations does');
  const token = randomBytes(16).toString('hex');
  writeFileSync(devVars, `MIGRATION_TOKEN=${token}\nENVIRONMENT=production\n`);
  await withDevServer(project, ['exec', 'wrangler', 'dev', '--test-scheduled'], async (url) => {
    for (const [what, response] of [
      ['write', await placeOrder(url)],
      ['read', await fetch(`${url}/api/query/ordersummary-collection`)],
    ] as const) {
      const problem = await response.text();
      if (response.status !== 500 || /D1_|SQLITE|no such table/i.test(problem))
        throw new Error(
          `A ${what} before the migration answered ${response.status}, expected 500 without SQL details: ${problem}`,
        );
    }
    // Also proves that the 500s came from the missing schema and not from something else.
    await waitFor('the hidden database error in the Worker log', 10, async () =>
      readFileSync(join(project, 'wrangler-dev.log'), 'utf8').includes('no such table'),
    );
    const migration = await fetch(`${url}/_system/migrations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    if (migration.status !== 204) throw new Error(`Migration answered ${migration.status}, expected 204`);
    runSuite(url, token, true);
  });
};

// Only ever deletes what this run created: the names carry the run's random suffix.
const tearDown = (project: string, name: string) => {
  if (!name.startsWith(workerPrefix)) throw new Error(`Refusing to delete ${name}`);
  step(`Deleting Worker ${name} and database ${name}-db`);
  for (const args of [
    ['delete', name, '--force'],
    ['d1', 'delete', `${name}-db`, '--skip-confirmation'],
  ])
    try {
      run(project, 'pnpm', ['exec', 'wrangler', ...args]);
    } catch {
      process.exitCode = 1;
      console.error(`CLEAN-UP FAILED, run by hand: wrangler ${args.join(' ')}`);
    }
};

const verifyOnCloudflare = async (project: string, name: string) => {
  let kept = false;
  // Ctrl+C reaches the running child too, which makes execFileSync throw and the finally below clean up.
  const ignoreInterrupt = () => {};
  process.on('SIGINT', ignoreInterrupt);
  try {
    step(`Deploying ${name} with the template's own deploy script`);
    run(project, 'pnpm', ['run', 'deploy']);
    const url = readFileSync(join(project, '.wrangler/deploy-output.json'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; targets?: string[] })
      .find((entry) => entry.type === 'deploy')!.targets![0];

    // deploy.ts keeps its token to itself, so give this disposable Worker one the suite knows.
    const token = randomBytes(32).toString('hex');
    execFileSync('pnpm', ['exec', 'wrangler', 'secret', 'put', 'MIGRATION_TOKEN'], {
      cwd: project,
      input: token,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    // Several in a row, so that no edge location still serves the version with the old secret.
    let accepted = 0;
    await waitFor('the new secret to reach the edge', 120, async () => {
      const { status } = await fetch(`${url}/_system/migrations`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      accepted = status === 204 ? accepted + 1 : 0;
      return accepted >= 5;
    });

    if (values.keep) {
      kept = true;
      console.log(`\nKept for re-runs:\n  VERIFY_TOKEN=${token} node run.ts url ${url}`);
      console.log(`Delete it with:\n  wrangler delete ${name} --force && wrangler d1 delete ${name}-db`);
    }
    runSuite(url, token, false);
  } finally {
    if (!kept) tearDown(project, name);
    process.off('SIGINT', ignoreInterrupt);
  }
};

if (mode === 'url') {
  const url = positionals[1];
  const token = process.env.VERIFY_TOKEN;
  if (!url || !token) throw new Error('Usage: VERIFY_TOKEN=<MIGRATION_TOKEN> node run.ts url <url>');
  runSuite(url, token, false);
} else if (mode === 'local' || mode === 'cloudflare') {
  const name = `${workerPrefix}${randomBytes(4).toString('hex')}`;
  const project = scaffold(name);
  try {
    step(`Building the template with the fixture slices in ${project}`);
    run(project, 'pnpm', ['install']);
    // Fails without a login that can reach D1, before anything is created ("wrangler whoami" would not).
    if (mode === 'cloudflare') run(project, 'pnpm', ['exec', 'wrangler', 'd1', 'list']);
    run(project, 'pnpm', ['test']);
    run(project, 'pnpm', ['build']);
    if (mode === 'local') await verifyLocally(project);
    else await verifyOnCloudflare(project, name);
    if (!values.keep) rmSync(project, { recursive: true, force: true });
    step(process.exitCode ? 'Verified, but clean-up failed (see above)' : 'Verified');
  } catch (error) {
    console.error(`\n=== FAILED: ${error instanceof Error ? error.message : error}`);
    console.error(`The project is kept in ${project} (local Worker output: wrangler-dev.log)`);
    process.exitCode = 1;
  }
} else {
  console.error('Usage: node run.ts <local|cloudflare|url <url>> [--load] [--requests 1000] [--concurrency 10] [--keep]');
  process.exitCode = 1;
}
