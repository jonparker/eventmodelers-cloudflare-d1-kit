import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  addItem,
  baseUrl,
  expectStatus,
  getOrder,
  newId,
  placeOrder,
  post,
  readOrder,
  system,
} from './client.ts';

describe('system API', () => {
  for (const path of ['migrations', 'processors'] as const)
    it(`POST /_system/${path} refuses a missing or wrong token`, async () => {
      await expectStatus(await post(`/_system/${path}`), 401);
      await expectStatus(await system(path, 'wrong'), 401);
    });

  it('migrating again keeps the data', async () => {
    const id = newId();
    await expectStatus(await placeOrder(id), 201);
    await expectStatus(await system('migrations'), 204);
    assert.equal((await readOrder(id)).orderId, id);
  });

  it('publishes every route in an OpenAPI document that targets this server', async () => {
    const response = await fetch(`${baseUrl}/swagger.json`);
    const document = JSON.parse(await expectStatus(response, 200));
    assert.deepEqual(Object.keys(document.paths).sort(), [
      '/api/additem/{id}',
      '/api/placeorder/{id}',
      '/api/query/ordersummary-collection',
      '/api/setreservationhold/{id}',
    ]);
    // "Try it out" once called the visitor's own localhost from a deployed Worker.
    assert.equal(new URL(document.servers[0].url, baseUrl).origin, new URL(baseUrl).origin);
    assert.match(await expectStatus(await fetch(`${baseUrl}/api-docs`), 200), /swagger-ui/);
  });

  it('allows the configured CORS origin only, with the headers a front end needs', async () => {
    const preflight = (origin: string) =>
      fetch(`${baseUrl}/api/placeorder/x`, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'if-match,content-type',
        },
      });
    const allowed = await preflight('http://localhost:3000');
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    assert.match(allowed.headers.get('access-control-allow-headers') ?? '', /if-match/i);
    const foreign = await preflight('https://example.com');
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);

    const read = await fetch(`${baseUrl}/swagger.json`, { headers: { origin: 'http://localhost:3000' } });
    assert.match(read.headers.get('access-control-expose-headers') ?? '', /etag/i);
  });
});

describe('slice routes', () => {
  it('a write is readable at once, and returns its version as an ETag', async () => {
    const id = newId();
    const placed = await placeOrder(id);
    const body = JSON.parse(await expectStatus(placed, 201));
    assert.equal(placed.headers.get('etag'), 'W/"1"');
    assert.equal(body.next_expected_stream_version, '1');
    assert.match(body.last_event_global_position, /^\d+$/);

    await expectStatus(await addItem(id, 'a'), 201);
    assert.deepEqual((await readOrder(id)).itemIds, ['a']);
  });

  it('a broken rule answers 409 problem details and changes nothing', async () => {
    const id = newId();
    await expectStatus(await placeOrder(id), 201);
    const before = await readOrder(id);
    const rejected = await placeOrder(id);
    assert.match(rejected.headers.get('content-type') ?? '', /application\/problem\+json/);
    const problem = JSON.parse(await expectStatus(rejected, 409));
    assert.equal(problem.detail, 'Order was already placed');
    assert.deepEqual({ ...(await readOrder(id)), reservationCount: 0 }, { ...before, reservationCount: 0 });
  });

  it('If-Match accepts the current ETag and answers 412 to a stale one', async () => {
    const id = newId();
    const placed = await placeOrder(id);
    await expectStatus(placed, 201);
    const etag = placed.headers.get('etag')!;
    await expectStatus(await addItem(id, 'a', { 'if-match': etag }), 201);
    await expectStatus(await addItem(id, 'b', { 'if-match': etag }), 412);
    assert.deepEqual((await readOrder(id)).itemIds, ['a']);
  });

  it('an unknown document answers 404', async () => {
    await expectStatus(await getOrder(newId()), 404);
  });
});
