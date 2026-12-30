import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  drainProcessors,
  expectStatus,
  newId,
  placeOrder,
  readOrder,
  setHold,
  system,
} from './client.ts';

// On Cloudflare the Cron Trigger also runs the processors during these tests, so none of them
// assumes that an order is still unreserved just because the test has not run the processors yet.

describe('automations', () => {
  // The earlier files left orders behind that nothing has reacted to yet.
  before(async () => void (await drainProcessors()));

  it('a processor run reacts to every new event, once', async () => {
    const ids = Array.from({ length: 5 }, newId);
    for (const id of ids) await expectStatus(await placeOrder(id), 201);
    await expectStatus(await system('processors'), 204);
    await expectStatus(await system('processors'), 204);
    for (const id of ids) assert.equal((await readOrder(id)).reservationCount, 1);
  });

  it('overlapping runs still react once', async () => {
    const ids = Array.from({ length: 5 }, newId);
    await Promise.all(ids.map(async (id) => expectStatus(await placeOrder(id), 201)));
    const runs = await Promise.all(Array.from({ length: 4 }, () => system('processors')));
    console.log(`overlapping runs answered ${runs.map((run) => run.status).join(', ')}`);
    // A run that lost a race may fail; a later one must catch up.
    await drainProcessors(5);
    for (const id of ids) assert.equal((await readOrder(id)).reservationCount, 1);
  });

  it('a failing event is reported and blocks later ones, and the next run after the fix catches up', async () => {
    const [failing, later] = [newId(), newId()];
    await expectStatus(await setHold(failing, true), 201);
    try {
      await expectStatus(await placeOrder(failing), 201);
      await expectStatus(await placeOrder(later), 201);
      for (let run = 0; run < 2; run++) {
        const problem = await expectStatus(await system('processors'), 500);
        assert.match(problem, /reservestock-automation failed on OrderPlaced .*Reservation is on hold/);
      }
      assert.equal((await readOrder(failing)).reservationCount, 0);
      assert.equal((await readOrder(later)).reservationCount, 0);
    } finally {
      await expectStatus(await setHold(failing, false), 201);
    }
    // A cron run that started before the release may still be failing.
    await drainProcessors(5);
    assert.equal((await readOrder(failing)).reservationCount, 1);
    assert.equal((await readOrder(later)).reservationCount, 1);
  });
});
