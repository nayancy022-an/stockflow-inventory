/**
 * Live API smoke test for overselling protection.
 * Usage (PowerShell):
 *   $env:API_URL='http://localhost:4000/api/v1'
 *   $env:ACCESS_TOKEN='your-access-token'
 *   $env:PRODUCT_ID='1'
 *   $env:REQUESTS='20'
 *   node scripts/concurrency-smoke.mjs
 * Run against a disposable product/database: successful sales must never
 * exceed available stock. Each request uses a unique idempotency key.
 */
const api = process.env.API_URL ?? 'http://localhost:4000/api/v1';
const token = process.env.ACCESS_TOKEN;
const productId = Number(process.env.PRODUCT_ID);
const requests = Number(process.env.REQUESTS ?? 20);
if (!token || !Number.isInteger(productId) || productId <= 0 || !Number.isInteger(requests) || requests < 1) {
  console.error('Set ACCESS_TOKEN, PRODUCT_ID and optional REQUESTS before running.');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${token}` };
const beforeResponse = await fetch(`${api}/products/${productId}`, { headers });
if (!beforeResponse.ok) throw new Error(`Could not read product (${beforeResponse.status})`);
const beforeBody = await beforeResponse.json();
const before = beforeBody.data ?? beforeBody;
const available = Number(before.quantityInStock);

const results = await Promise.all(Array.from({ length: requests }, (_, i) => fetch(`${api}/orders`, {
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': `concurrency-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}` },
  body: JSON.stringify({ type: 'SALE', customerName: 'Concurrency smoke test', items: [{ productId, quantity: 1 }] }),
})));
const succeeded = results.filter((r) => r.status === 201).length;
const rejected = results.filter((r) => r.status === 409).length;
const unexpected = results.filter((r) => ![201, 409].includes(r.status));
const afterResponse = await fetch(`${api}/products/${productId}`, { headers });
const afterBody = await afterResponse.json();
const after = Number((afterBody.data ?? afterBody).quantityInStock);
console.log({ initialStock: available, attemptedOrders: requests, successfulOrders: succeeded, insufficientStockResponses: rejected, finalStock: after, unexpectedStatuses: unexpected.map((r) => r.status) });
if (succeeded > available || after < 0 || after !== available - succeeded || unexpected.length) {
  console.error('FAIL: stock invariant was violated or an unexpected response occurred.');
  process.exit(1);
}
console.log('PASS: no overselling detected.');
