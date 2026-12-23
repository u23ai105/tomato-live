const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHmac } = require('node:crypto');
const { Pool } = require('pg');
const { createApp } = require('../dist/app');

const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run test:db');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';
const pool = new Pool({ connectionString: url });
const query = (text, ...params) => pool.query(text, params);
const row = async (...args) => (await query(...args)).rows[0];
const near = { lat: 21.17, lng: 72.83 };
let app, base, buyer, shop, stranger, otherShop, rider, otherRider, admin;

async function post(path, actor, data, expected, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}), ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  const body = await res.json();
  assert.ok([expected].flat().includes(res.status), path + ' returned ' + res.status + ' ' + body.error?.message);
  if (res.status >= 400) assert.ok(body.error?.code);
  return { ...body, http: res.status };
}

const place = async () => (await post('/orders', buyer, {
  restaurant_id: shop.id, dropoff: near, total: 249.99,
}, 201, { 'Idempotency-Key': randomUUID() })).id;
const change = (id, actor, status, expected = 200, reason) =>
  post('/orders/' + id + '/status', actor, { status, reason }, expected);
const event = (order_id, amount = 249.99) =>
  JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id, amount } }, null, 2);
const sign = (raw, t = Math.floor(Date.now() / 1000)) => 't=' + t + ',v1=' +
  createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
const pay = (raw, expected = 200, signature = sign(raw)) =>
  post('/payments/webhook', null, raw, expected, { 'X-Signature': signature });

before(async () => {
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl() + '/api';
  const actors = await post('/eval/actors', null,
    { customers: 2, restaurants: 2, riders: 2, near, rider_capacity: 2 }, 201);
  [buyer, stranger] = actors.customers;
  [shop, otherShop] = actors.restaurants;
  [rider, otherRider] = actors.riders;
  const { id } = await row("INSERT INTO actors(role) VALUES ('admin') RETURNING id");
  admin = { token: app.get(require('../dist/auth').Tokens).issue(id, 'admin') };
});
after(async () => { await app?.close(); await pool.end(); });

test('signed bytes, freshness, amount, event schema and payment gate', async () => {
  const id = await place();
  const raw = event(id);
  await change(id, shop, 'ACCEPTED', 409);
  await change(id, shop, 'READY', 409);
  await pay(raw, 401, '');
  await pay(raw, 401, sign(raw) + ',v1=123');
  await pay(raw.trim() + ' ', 401, sign(raw));
  for (const offset of [-400, 400]) await pay(raw, 401, sign(raw, Math.floor(Date.now()/1000) + offset));
  await pay(event(id, 100), 400);
  await pay(raw.replace('249.99', '249.990000000000000001'), 400);
  await pay(raw.replace('payment.succeeded', 'payment.failed'), 400);
  await pay(event(randomUUID()), 404);
  await change(id, shop, 'ACCEPTED', 409);
  await pay(raw);
  assert.equal((await row('SELECT status FROM orders WHERE id=$1', id)).status, 'PLACED');
  await pay(raw, 409);
  await pay(event(id), 409);
  await change(id, buyer, 'ACCEPTED', 403);
  await change(id, otherShop, 'ACCEPTED', 404);
  await change(id, shop, 'ACCEPTED');
  await change(id, shop, 'ACCEPTED', 409);
  await change(id, buyer, 'CANCELLED', 409);
});

test('concurrent payment events and duplicate event IDs across orders have one winner', async () => {
  const id = await place();
  const raw = event(id);
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) => pay(i % 2 ? raw : event(id), [200,409])));
  assert.equal(attempts.filter(r => r.http === 200).length, 1);
  assert.equal((await query("SELECT * FROM order_events WHERE order_id=$1 AND kind='PAYMENT_SUCCEEDED'", id)).rowCount, 1);
  const { event_id } = await row('SELECT event_id FROM payments WHERE order_id=$1', id);
  const another = await place();
  await pay(JSON.stringify({ ...JSON.parse(event(another)), id: event_id }), 409);
  await change(another, shop, 'ACCEPTED', 409);
});

test('failed enqueue rolls back READY and a parallel retry enqueues once', async () => {
  const id = await place();
  await pay(event(id));
  await change(id, shop, 'ACCEPTED');
  // A deliberately conflicting fixture trips the partial unique index.
  await query("INSERT INTO dispatch_jobs(order_id,kind) VALUES ($1,'DISPATCH')", id);
  await change(id, shop, 'READY', 500);
  assert.deepEqual(await row('SELECT status,ready_at FROM orders WHERE id=$1', id), { status: 'ACCEPTED', ready_at: null });
  await query('DELETE FROM dispatch_jobs WHERE order_id=$1', id);
  const attempts = await Promise.all(Array.from({ length: 8 }, () => change(id, shop, 'READY', [200,409])));
  assert.equal(attempts.filter(r => r.http === 200).length, 1);
  assert.equal((await query("SELECT * FROM dispatch_jobs WHERE order_id=$1 AND kind='DISPATCH'", id)).rowCount, 1);
  assert.equal((await query("SELECT * FROM order_events WHERE order_id=$1 AND current='READY'", id)).rowCount, 1);
  assert.equal((await query('SELECT * FROM offers WHERE order_id=$1', id)).rowCount, 0);
  await change(id, rider, 'PICKED_UP', 404);
  await change(id, admin, 'CANCELLED', 400);
  await change(id, admin, 'CANCELLED', 200, 'Kitchen outage');
  assert.ok((await row('SELECT finished_at FROM dispatch_jobs WHERE order_id=$1', id)).finished_at);
});

test('cancellation and payment converge on refund review in either order and in parallel', async () => {
  for (const mode of ['late', 'paid', 'race']) {
    const id = await place();
    await change(id, stranger, 'CANCELLED', 404);
    const cancel = () => change(id, buyer, 'CANCELLED');
    const confirm = () => pay(event(id));
    if (mode === 'late') { await cancel(); await confirm(); }
    if (mode === 'paid') { await confirm(); await cancel(); }
    if (mode === 'race') await Promise.all([cancel(), confirm()]);
    const record = await row('SELECT status,refund_review_at FROM orders JOIN payments ON order_id=id WHERE id=$1', id);
    assert.equal(record.status, 'CANCELLED');
    assert.ok(record.refund_review_at);
    await change(id, shop, 'ACCEPTED', 409);
  }
});

// The worker and offer acceptance endpoint are separate milestones.
async function claim(pending = false) {
  const id = await place();
  await pay(event(id));
  await change(id, shop, 'ACCEPTED');
  await change(id, shop, 'READY');
  await query('UPDATE dispatch_jobs SET finished_at=now() WHERE order_id=$1', id);
  const offer = await row(`INSERT INTO offers(order_id,rider_id,state,offered_at,expires_at,accepted_at,route_version)
    VALUES ($1,$2,$3,now(),now()+interval '30 seconds',CASE WHEN $4 THEN NULL ELSE now() END,0) RETURNING id`,
    id, rider.id, pending ? 'PENDING' : 'ACCEPTED', pending);
  if (pending) {
    await query('UPDATE riders SET reserved=reserved+1 WHERE id=$1', rider.id);
    await query("INSERT INTO dispatch_jobs(order_id,offer_id,kind) VALUES ($1,$2,'EXPIRE')", id, offer.id);
  } else {
    await query('UPDATE riders SET active=active+1 WHERE id=$1', rider.id);
    await query(`INSERT INTO route_stops(rider_id,offer_id,kind,sequence) VALUES
      ($1,$2,'PICKUP',1), ($1,$2,'DROPOFF',2)`, rider.id, offer.id);
  }
  return id;
}
const slots = () => row('SELECT active,reserved FROM riders WHERE id=$1', rider.id);

test('only assigned rider can pick up and deliver, with a single slot release', async () => {
  const id = await claim();
  await change(id, otherRider, 'PICKED_UP', 404);
  await change(id, rider, 'DELIVERED', 409);
  await change(id, rider, 'PICKED_UP');
  assert.equal((await slots()).active, 1);
  await change(id, shop, 'CANCELLED', 409, 'Too late');
  const results = await Promise.all([1,2].map(() => change(id, rider, 'DELIVERED', [200,409])));
  assert.equal(results.filter(r => r.http === 200).length, 1);
  await change(id, otherRider, 'DELIVERED', 404);
  assert.deepEqual(await slots(), { active: 0, reserved: 0 });
  assert.equal((await query('SELECT * FROM route_stops WHERE rider_id=$1 AND completed_at IS NOT NULL', rider.id)).rowCount, 2);
});

test('pending and accepted claims release exactly once on restaurant cancellation', async () => {
  for (const pending of [true, false]) {
    const id = await claim(pending);
    await change(id, shop, 'CANCELLED', 400);
    await change(id, shop, 'CANCELLED', 200, 'Power outage');
    await change(id, shop, 'CANCELLED', 409, 'Duplicate');
    assert.deepEqual(await slots(), { active: 0, reserved: 0 });
    assert.equal((await row('SELECT state FROM offers WHERE order_id=$1', id)).state, 'CANCELLED');
    assert.equal((await query('SELECT * FROM dispatch_jobs WHERE order_id=$1 AND finished_at IS NULL', id)).rowCount, 0);
  }
});

test('pickup versus cancellation commits only one transition', async () => {
  const id = await claim();
  const [pickup, cancel] = await Promise.all([
    change(id, rider, 'PICKED_UP', [200,404,409]),
    change(id, shop, 'CANCELLED', [200,409], 'Cannot prepare'),
  ]);
  assert.equal([pickup, cancel].filter(result => result.http === 200).length, 1);
  if (pickup.http === 200) await change(id, rider, 'DELIVERED');
  assert.deepEqual(await slots(), { active: 0, reserved: 0 });
});

test('failed audit insert rolls back payment so the exact event can be retried', async () => {
  const id = await place();
  const raw = event(id);
  await query(`ALTER TABLE order_events ADD CONSTRAINT fail_payment_audit
    CHECK (kind <> 'PAYMENT_SUCCEEDED') NOT VALID`);
  try {
    await pay(raw, 500);
    assert.equal((await query('SELECT * FROM payments WHERE order_id=$1', id)).rowCount, 0);
    await change(id, shop, 'ACCEPTED', 409);
  } finally {
    await query('ALTER TABLE order_events DROP CONSTRAINT fail_payment_audit');
  }
  await pay(raw);
  await change(id, shop, 'ACCEPTED');
});

test('restaurant acceptance and customer cancellation serialize on the paid order', async () => {
  const id = await place();
  await pay(event(id));
  const outcomes = await Promise.all([
    change(id, buyer, 'CANCELLED', [200,409]),
    change(id, shop, 'ACCEPTED', [200,409]),
  ]);
  assert.deepEqual(outcomes.map(o => o.http).sort(), [200,409]);
  const record = await row('SELECT status,refund_review_at FROM orders JOIN payments ON order_id=id WHERE id=$1', id);
  assert.equal(record.status, outcomes.find(o => o.http === 200).status);
  assert.equal(Boolean(record.refund_review_at), record.status === 'CANCELLED');
});

test('local payment helper signs the same request bytes as the API expects', async () => {
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const id = await place();
  const args = ['scripts/pay-local.cjs', id, '249.99', randomUUID()];
  const options = { env: { ...process.env, PORT: new URL(base).port } };
  const { stdout } = await run(process.execPath, args, options);
  assert.match(stdout, /^200 /);
  await assert.rejects(run(process.execPath, args, options), err => /^409 /.test(err.stdout));
  await change(id, shop, 'ACCEPTED');
});
