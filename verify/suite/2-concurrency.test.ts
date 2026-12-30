import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addItem, countBy, expectStatus, newId, placeOrder, readOrder } from './client.ts';

// Whether D1 appends are atomic is Emmett's to prove. These cover what the kit adds around them: one event store
// and one Pongo client shared by every request of an isolate, and races that must reach the caller as 409 or 412.
const statusesOf = async (requests: Promise<Response>[]) =>
  Promise.all(
    (await Promise.all(requests)).map(async (response) => {
      const text = await response.text();
      assert.ok(response.status < 500, `${response.status}: ${text}`);
      return response.status;
    }),
  );

describe('concurrent requests', () => {
  it('writes to 25 different orders do not disturb each other', async () => {
    const ids = Array.from({ length: 25 }, newId);
    await Promise.all(
      ids.map(async (id) => {
        await expectStatus(await placeOrder(id), 201);
        await expectStatus(await addItem(id, `item-of-${id}`), 201);
        assert.deepEqual((await readOrder(id)).itemIds, [`item-of-${id}`]);
      }),
    );
  });

  it('one of 10 identical commands wins, the others get 409 or 412', async () => {
    const id = newId();
    const counts = countBy(await statusesOf(Array.from({ length: 10 }, () => placeOrder(id))));
    assert.equal(counts[201], 1, JSON.stringify(counts));
    assert.equal((counts[409] ?? 0) + (counts[412] ?? 0), 9, JSON.stringify(counts));
  });

  it('one of 10 writes with the same If-Match wins, the others get 412', async () => {
    const id = newId();
    const placed = await placeOrder(id);
    await expectStatus(placed, 201);
    const headers = { 'if-match': placed.headers.get('etag')! };
    const counts = countBy(
      await statusesOf(Array.from({ length: 10 }, (_, item) => addItem(id, `${item}`, headers))),
    );
    assert.deepEqual(counts, { 201: 1, 412: 9 });
    assert.equal((await readOrder(id)).itemIds.length, 1);
  });

  it('racing writes never break a rule, and the read model holds exactly the accepted ones', async () => {
    const id = newId();
    await expectStatus(await placeOrder(id), 201);
    const accepted: string[] = [];
    // Ten clients, each trying until the order is full.
    await Promise.all(
      Array.from({ length: 10 }, async (_, client) => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const itemId = `${client}-${attempt}`;
          const [status] = await statusesOf([addItem(id, itemId)]);
          if (status === 201) accepted.push(itemId);
          else if (status === 409) return;
          else assert.equal(status, 412);
        }
      }),
    );
    assert.equal(accepted.length, 5);
    assert.deepEqual((await readOrder(id)).itemIds.sort(), accepted.sort());
  });
});
