import assert from 'node:assert/strict';
import { it } from 'node:test';
import { baseUrl, expectStatus, isLocal, newId, placeOrder, readOrder, sleep } from './client.ts';

// Runs last: Cloudflare can take up to 15 minutes to start a new Worker's Cron Trigger.
it('the Cron Trigger runs the processors without any request', { timeout: 17 * 60_000 }, async () => {
  const id = newId();
  await expectStatus(await placeOrder(id), 201);
  if (isLocal) await expectStatus(await fetch(`${baseUrl}/cdn-cgi/handler/scheduled`), 200);

  const started = Date.now();
  const limit = isLocal ? 10_000 : 16 * 60_000;
  while ((await readOrder(id)).reservationCount === 0) {
    assert.ok(Date.now() - started < limit, `no cron run within ${limit / 1000}s`);
    await sleep(isLocal ? 200 : 5000);
  }
  assert.equal((await readOrder(id)).reservationCount, 1);
  console.log(`cron reacted after ${Math.round((Date.now() - started) / 1000)}s`);
});
