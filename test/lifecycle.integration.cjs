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

const { DispatchQueue } = require('../dist/dispatch/queue');
const { Database } = require('../dist/db/database');
const queue = () => new DispatchQueue(app.get(Database));
const ping = (who, point = near) => post('/riders/' + who.id + '/location', who, point, 200);
const accept = (who, offerId, expected = 200) =>
  post('/riders/' + who.id + '/offers/' + offerId + '/accept', who, {}, expected);
async function list(who) {
  const response = await fetch(base + '/riders/' + who.id + '/offers', {
    headers: { Authorization: 'Bearer ' + who.token },
  });
  assert.equal(response.status, 200);
  return (await response.json()).offers;
}
async function ready() {
  const id = await place();
  await pay(event(id));
  await change(id, shop, 'ACCEPTED');
  await change(id, shop, 'READY');
  return id;
}
async function claim(pending = false) {
  await ping(rider);
  const id = await ready();
  assert.equal(await queue().processNext(), true);
  const [offer] = await list(rider);
  assert.equal(offer.order_id, id);
  if (!pending) await accept(rider, offer.offer_id);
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

const cancel = id => change(id, shop, 'CANCELLED', 200, 'Test cleanup');
const farther = { lat: near.lat + 0.005, lng: near.lng };
const wait = require('node:timers/promises').setTimeout;

test('location ownership, update ordering, 60-second cutoff, radius and return online', async () => {
  await post('/riders/' + rider.id + '/location', otherRider, near, 404);
  await post('/riders/' + rider.id + '/location', buyer, near, 403);
  await post('/riders/' + rider.id + '/location', rider, { ...near, lng: 200 }, 400);
  await ping(rider);
  const late = await ping(rider, { ...farther, sampled_at: new Date(Date.now()-5000).toISOString() });
  assert.equal(late.updated, false);
  assert.equal((await row('SELECT ST_Y(position::geometry) lat FROM rider_locations WHERE rider_id=$1', rider.id)).lat, near.lat);
  await ping(otherRider, { ...near, lat: near.lat + 1 });
  await query("UPDATE rider_locations SET seen_at=now()-interval '60 seconds' WHERE rider_id=$1", rider.id);
  const id = await ready();
  await queue().processNext();
  assert.deepEqual(await list(rider), []);
  assert.deepEqual(await list(otherRider), []);
  assert.equal((await row('SELECT finished_at FROM dispatch_jobs WHERE order_id=$1', id)).finished_at, null);
  await ping(otherRider, farther);
  await query('UPDATE dispatch_jobs SET due_at=now() WHERE order_id=$1', id);
  await queue().processNext();
  assert.equal((await list(otherRider))[0].order_id, id);
  await cancel(id);
  await ping(rider);
  const next = await ready();
  await queue().processNext();
  assert.equal((await list(rider))[0].order_id, next);
  await cancel(next);
});

test('lease recovery fences an old claimant and rollback restores a failed reservation', async () => {
  await ping(rider);
  const id = await ready();
  const first = queue(), second = queue();
  const lost = await first.claim();
  await query("UPDATE dispatch_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", lost.id);
  const replacement = await second.claim();
  assert.equal(lost.id, replacement.id);
  assert.notEqual(lost.claim_token, replacement.claim_token);
  await first.process(lost);
  assert.deepEqual(await list(rider), []);
  await query("ALTER TABLE dispatch_jobs ADD CONSTRAINT reject_expiry CHECK(kind<>'EXPIRE') NOT VALID");
  try {
    await assert.rejects(second.process(replacement), err => err.cause?.constraint === 'reject_expiry');
    assert.deepEqual(await slots(), { active: 0, reserved: 0 });
    assert.deepEqual(await list(rider), []);
  } finally {
    await query('ALTER TABLE dispatch_jobs DROP CONSTRAINT reject_expiry');
  }
  await second.process(replacement);
  assert.equal((await list(rider)).length, 1);
  await cancel(id);
});

test('concurrent workers respect two capacities, and racing HTTP accepts consume each slot once', async () => {
  await ping(rider);
  await ping(otherRider, farther);
  const ids = await Promise.all(Array.from({ length: 8 }, ready));
  await Promise.all(Array.from({ length: 12 }, () => queue().processNext()));
  const [a,b] = await Promise.all([list(rider), list(otherRider)]);
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  assert.equal(new Set([...a,...b].map(f => f.order_id)).size, 4);
  await accept(otherRider, a[0].offer_id, 404);
  await post('/riders/' + rider.id + '/offers/' + a[0].offer_id + '/accept', otherRider, {}, 404);
  await Promise.all([[rider,a],[otherRider,b]].flatMap(([who,offers]) =>
    offers.flatMap(offer => Array.from({ length: 5 }, () => accept(who, offer.offer_id)))));
  const counts = await query('SELECT active,reserved FROM riders WHERE id=ANY($1::uuid[])', [rider.id,otherRider.id]);
  assert.deepEqual(counts.rows, [{ active: 2,reserved: 0 },{ active: 2,reserved: 0 }]);
  assert.equal((await query("SELECT * FROM order_events WHERE order_id=ANY($1::uuid[]) AND kind='RIDER_ASSIGNED'", ids)).rowCount, 4);
  assert.equal((await query('SELECT * FROM route_stops WHERE completed_at IS NULL')).rowCount, 8);
  await Promise.all(ids.map(cancel));
  assert.equal((await query('SELECT * FROM riders WHERE active+reserved<>0')).rowCount, 0);
  assert.equal((await query('SELECT * FROM dispatch_jobs WHERE finished_at IS NULL')).rowCount, 0);
});

test('acceptance waiting on rider lock loses after deadline even with expiry worker stopped', async () => {
  await ping(rider);
  const id = await ready();
  await queue().processNext();
  const [offer] = await list(rider);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE', [rider.id]);
    await query(`UPDATE offers SET offered_at=now()-interval '29 seconds',
      expires_at=now()+interval '1 second' WHERE id=$1`, offer.offer_id);
    const pending = accept(rider, offer.offer_id, 409);
    await wait(1150);
    await client.query('COMMIT');
    await pending;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.deepEqual(await list(rider), []);
  assert.deepEqual(await slots(), { active: 0, reserved: 1 });
  await cancel(id);
});

test('standalone worker expires the real 30-second offer and reassigns to next nearest rider', { timeout: 50000 }, async () => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  await ping(rider);
  await ping(otherRider, farther);
  const id = await ready();
  const worker = spawn(process.execPath, ['dist/dispatch/main.js'], { stdio: 'inherit' });
  const exited = once(worker, 'exit');
  async function waitForOffer(who, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const [offer] = await list(who);
      if (offer) return offer;
      await wait(200);
    }
    assert.fail('No offer before timeout');
  }
  try {
    const first = await waitForOffer(rider, 6000);
    assert.equal(first.order_id, id);
    const second = await waitForOffer(otherRider, 37000);
    assert.equal(second.order_id, id);
    const interval = await row(`SELECT current.offered_at >= prior.expires_at AS after_deadline,
      prior.state FROM offers prior,offers current WHERE prior.id=$1 AND current.id=$2`, first.offer_id, second.offer_id);
    assert.deepEqual(interval, { after_deadline: true, state: 'EXPIRED' });
    await accept(rider, first.offer_id, 409);
    await accept(otherRider, second.offer_id);
    assert.deepEqual(await slots(), { active: 0, reserved: 0 });
    await change(id, otherRider, 'PICKED_UP');
    await change(id, otherRider, 'DELIVERED');
  } finally {
    worker.kill('SIGTERM');
    await exited;
  }
});
