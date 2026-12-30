import { writeFileSync } from 'node:fs';
import { unstable_startWorker } from 'wrangler';

// The Worker builds its OpenAPI document at runtime from the slices' routes.
// This starts it locally, saves the document as openapi.json and stops it.
const worker = await unstable_startWorker({
  config: 'wrangler.jsonc',
  dev: { server: { port: 0 }, inspector: false, persist: false, watch: false },
});

try {
  const response = await worker.fetch('http://localhost/swagger.json');
  if (!response.ok) throw new Error(`GET /swagger.json: ${response.status} ${await response.text()}`);
  writeFileSync('openapi.json', `${JSON.stringify(await response.json(), null, 2)}\n`);
} finally {
  await worker.dispose();
}
