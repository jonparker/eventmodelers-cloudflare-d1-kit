import assert from 'node:assert/strict';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run the suite through run.ts.`);
  return value;
};

export const baseUrl = required('VERIFY_URL');
export const isLocal = process.env.VERIFY_LOCAL === '1';

export type OrderSummary = {
  _id: string;
  orderId: string;
  sku: string;
  itemIds: string[];
  reservationCount: number;
};

export const newId = () => `verify-${crypto.randomUUID()}`;

export const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export const placeOrder = (id: string, headers?: Record<string, string>) =>
  post(`/api/placeorder/${id}`, { sku: 'sku-1' }, headers);

export const addItem = (id: string, itemId: string, headers?: Record<string, string>) =>
  post(`/api/additem/${id}`, { itemId }, headers);

export const setHold = (id: string, held: boolean) => post(`/api/setreservationhold/${id}`, { held });

export const getOrder = (id: string) =>
  fetch(`${baseUrl}/api/query/ordersummary-collection?_id=${id}`);

export const readOrder = async (id: string) => {
  const response = await getOrder(id);
  assert.equal(response.status, 200, `reading ${id}: ${await response.clone().text()}`);
  return (await response.json()) as OrderSummary;
};

export const system = (path: 'migrations' | 'processors', token = required('VERIFY_TOKEN')) =>
  post(`/_system/${path}`, undefined, { authorization: `Bearer ${token}` });

export const expectStatus = async (response: Response, status: number) => {
  const text = await response.text();
  assert.equal(response.status, status, `${response.url}: ${text}`);
  return text;
};

// Runs the processors until a run reports that nothing is left. Returns every run's status: more than one means that
// a run failed part-way and a later one carried on from its checkpoint.
export const drainProcessors = async (maxRuns = 60) => {
  const statuses: number[] = [];
  while (statuses.at(-1) !== 204) {
    assert.ok(statuses.length < maxRuns, `still failing after ${maxRuns} runs`);
    if (statuses.length > 0) await sleep(1000);
    const response = await system('processors');
    const text = await response.text();
    if (!response.ok) console.log(`processor run ${statuses.length + 1}: ${response.status} ${text.slice(0, 300)}`);
    statuses.push(response.status);
  }
  return statuses;
};

export const countBy = (statuses: number[]) => {
  const counts: Record<number, number> = {};
  for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
