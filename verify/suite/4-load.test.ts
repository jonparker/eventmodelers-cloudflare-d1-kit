import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addItem, drainProcessors, getOrder, newId, placeOrder, readOrder } from './client.ts';

const requests = Number(process.env.VERIFY_REQUESTS);
const concurrency = Number(process.env.VERIFY_CONCURRENCY);

// Fails on errors and wrong data, never on speed: latency depends on where this runs and where D1 put the
// database. Compare the printed table with the one from before your change, taken from the same place.
describe('load', () => {
  const orders: string[] = [];

  it(`${requests} requests, ${concurrency} at a time`, async () => {
    const samples = new Map<string, number[]>();
    const failures: string[] = [];
    let started = 0;

    const timed = async (name: string, status: number, send: () => Promise<Response>) => {
      const from = performance.now();
      const response = await send();
      const text = await response.text();
      samples.set(name, [...(samples.get(name) ?? []), performance.now() - from]);
      if (response.status !== status) failures.push(`${name} ${response.status}: ${text.slice(0, 200)}`);
    };

    const from = performance.now();
    // Each client works through whole orders: place, add two items, read.
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (started < requests) {
          started += 4;
          const id = newId();
          await timed('place order', 201, () => placeOrder(id));
          await timed('add item', 201, () => addItem(id, 'a'));
          await timed('add item', 201, () => addItem(id, 'b'));
          await timed('read order', 200, () => getOrder(id));
          orders.push(id);
        }
      }),
    );
    const seconds = (performance.now() - from) / 1000;

    const percentile = (sorted: number[], p: number) =>
      Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
    console.table(
      Object.fromEntries(
        [...samples].map(([name, times]) => {
          const sorted = times.sort((a, b) => a - b);
          return [
            name,
            {
              requests: sorted.length,
              'p50 ms': percentile(sorted, 0.5),
              'p95 ms': percentile(sorted, 0.95),
              'p99 ms': percentile(sorted, 0.99),
              'max ms': Math.round(sorted.at(-1)!),
            },
          ];
        }),
      ),
    );
    console.log(`${(started / seconds).toFixed(1)} requests/s, ${failures.length} failed`);
    assert.deepEqual(failures.slice(0, 10), []);
  });

  // A run drains everything in one Worker invocation, so a large backlog meets Cloudflare's
  // per-invocation limits, which a local Worker does not enforce.
  it('processor runs work off the backlog, reacting once to each order', { timeout: 10 * 60_000 }, async () => {
    const from = performance.now();
    const statuses = await drainProcessors();
    console.log(
      `${orders.length} orders worked off in ${((performance.now() - from) / 1000).toFixed(1)}s, runs answered ${statuses.join(', ')}`,
    );

    const wrong: unknown[] = [];
    for (let index = 0; index < orders.length; index += concurrency)
      await Promise.all(
        orders.slice(index, index + concurrency).map(async (id) => {
          const order = await readOrder(id);
          if (order.reservationCount !== 1 || order.itemIds.join() !== 'a,b') wrong.push(order);
        }),
      );
    assert.deepEqual(wrong, []);
  });
});
