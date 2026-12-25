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
delete process.env.ENABLE_OPS_SIMULATION;
delete process.env.GROQ_API_KEY; // Normal test runs never contact an external model.
const pool = new Pool({ connectionString: url });
const query = (text, ...params) => pool.query(text, params);
const row = async (...args) => (await query(...args)).rows[0];
const explain = (...args) => { if (process.env.TOMATO_REHEARSAL === 'true') console.log(...args); };
const near = { lat: 21.17, lng: 72.83 };
let buyers, available, app, base, buyer, shop, stranger, otherShop, rider, otherRider, admin;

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
  if (process.env.TOMATO_REHEARSAL === 'true') require('@nestjs/common').Logger.overrideLogger(false);
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl() + '/api';
  const actors = await post('/eval/actors', null,
    { customers: 50, restaurants: 2, riders: 100, near, rider_capacity: 2 }, 201);
  buyers = actors.customers;
  stranger = buyers.pop();
  [shop, otherShop] = actors.restaurants;
  available = actors.riders;
  const { id } = await row("INSERT INTO actors(role) VALUES ('admin') RETURNING id");
  admin = { token: app.get(require('../dist/auth').Tokens).issue(id, 'admin') };
});
test.beforeEach(async () => {
  [rider,otherRider] = available.splice(0,2);
  buyer = buyers.pop();
  await query('DELETE FROM rider_locations');
});
after(async () => { await app?.close(); await pool.end(); });

test('signed bytes, freshness, amount, event schema and payment gate', async () => {
  const id = await place();
  const raw = event(id);
  await change(id, shop, 'ACCEPTED', 409);
  await change(id, shop, 'READY', 409);
  await pay(raw, 401, '');
  await pay(raw, 401, sign(raw) + ',v1=123');
  const tampered = await pay(raw.trim() + ' ', 401, sign(raw));
  for (const offset of [-400, 400]) await pay(raw, 401, sign(raw, Math.floor(Date.now()/1000) + offset));
  await pay(event(id, 100), 400);
  await pay(raw.replace('249.99', '249.990000000000000001'), 400);
  await pay(raw.replace('payment.succeeded', 'payment.failed'), 400);
  await pay(event(randomUUID()), 404);
  await change(id, shop, 'ACCEPTED', 409);
  await pay(raw);
  assert.equal((await row('SELECT status FROM orders WHERE id=$1', id)).status, 'PLACED');
  const replay = await pay(raw, 409);
  explain('Payment | Modified bytes', tampered.http, '| Replayed ID', replay.http, '| Paid order still PLACED until restaurant accepts');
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
  explain('Race | 8 ready orders, 12 concurrent polls, 20 accepts | unique assignments',
    new Set([...a,...b].map(f => f.order_id)).size, '| rider counters', counts.rows);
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
    const late = await pending;
    explain('Lock wait | Request began before expiry, acquired rider lock too late | HTTP',late.http);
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
    explain('Offer | Nearest rider has 30 real seconds. Leave it unanswered…');
    const second = await waitForOffer(otherRider, 37000);
    assert.equal(second.order_id, id);
    const interval = await row(`SELECT current.offered_at >= prior.expires_at AS after_deadline,
      prior.state FROM offers prior,offers current WHERE prior.id=$1 AND current.id=$2`, first.offer_id, second.offer_id);
    assert.deepEqual(interval, { after_deadline: true, state: 'EXPIRED' });
    const stale = await accept(rider, first.offer_id, 409);
    const accepted = await accept(otherRider, second.offer_id);
    explain('Reassignment | First offer',interval.state,stale.http,'| next rider accepted',accepted.http);
    assert.deepEqual(await slots(), { active: 0, reserved: 0 });
    await change(id, otherRider, 'PICKED_UP');
    await change(id, otherRider, 'DELIVERED');
  } finally {
    worker.kill('SIGTERM');
    await exited;
  }
});

const stream = (id, actor = buyer, signal = AbortSignal.timeout(15000)) => fetch(base+'/orders/'+id+'/track', {
  signal, headers: { Authorization: 'Bearer '+actor.token },
});
async function snapshots(id, actor = buyer) {
  const res = await stream(id, actor);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'),/text\/event-stream/);
  const reader = res.body.getReader();
  let buffer = '';
  return {
    async next(predicate = () => true) {
      for (;;) {
        if (!buffer.includes('\n\n')) {
          const { done, value } = await reader.read();
          if (done) return null;
          buffer += Buffer.from(value).toString();
          continue;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0,end);
        buffer = buffer.slice(end+2);
        if (frame.startsWith('data: ')) {
          const data = JSON.parse(frame.slice(6));
          if (predicate(data)) return data;
        }
      }
    },
    close: () => reader.cancel(),
  };
}

test('SSE validates ownership, follows real pickup, location and ETA, and ends at delivery', async () => {
  const id = await place();
  assert.equal((await stream(id, stranger)).status,404);
  assert.equal((await stream(id, rider)).status,403);
  const live = await snapshots(id);
  const initial = await live.next();
  assert.equal(initial.status,'PLACED');
  assert.equal(initial.eta_seconds,null);
  await pay(event(id));
  await change(id,shop,'ACCEPTED');
  await live.next(d => d.status==='ACCEPTED');
  await ping(rider,farther);
  await change(id,shop,'READY');
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const assigned = await live.next(d => !!d.location);
  assert.equal(assigned.rider_id,rider.id);
  assert.match(assigned.timestamp,/T.*Z$/);
  assert.match(assigned.location.seen_at,/T.*Z$/);
  assert.ok(assigned.eta_seconds>120);
  await ping(rider);
  const arrived = await live.next(d => d.location?.lat===near.lat);
  assert.equal(arrived.eta_seconds,120);
  await change(id,rider,'PICKED_UP');
  assert.equal((await live.next(d => d.status==='PICKED_UP')).eta_seconds,0);
  await change(id,rider,'DELIVERED');
  const terminal = await live.next(d => d.status==='DELIVERED');
  assert.equal(terminal.location,null);
  assert.equal(terminal.rider_id,null);
  assert.equal(terminal.eta_seconds,0);
  explain('Customer SSE | ETA seconds at assignment, arrival and delivery',
    [assigned.eta_seconds,arrived.eta_seconds,terminal.eta_seconds], '| final location',terminal.location);
  assert.equal(await live.next(),null);
});

test('SSE survives listener loss, stale timer, new GPS, and cancellation', async () => {
  const id = await claim();
  const live = await snapshots(id);
  assert.equal((await live.next()).location.lat,near.lat);
  await query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='tomato-tracking'");
  await ping(rider,farther);
  await live.next(d => d.location?.lat===farther.lat);
  await query("UPDATE rider_locations SET seen_at=now()-interval '59 seconds' WHERE rider_id=$1",rider.id);
  const stale = await live.next(d => d.stale);
  assert.equal(stale.eta_seconds,null);
  assert.equal(stale.location,null);
  await ping(rider);
  await live.next(d => !d.stale);
  await live.close();
  const reconnect = await snapshots(id);
  assert.equal((await reconnect.next()).location.lat,near.lat);
  await cancel(id);
  const terminal = await reconnect.next(d => d.status==='CANCELLED');
  assert.equal(terminal.location,null);
  assert.equal(terminal.eta_seconds,null);
  assert.equal(await reconnect.next(),null);
});

test('shared route ETA includes earlier stops without leaking another customer destination', async () => {
  const first = await claim();
  const second = (await post('/orders',stranger,{ restaurant_id:shop.id,dropoff:farther,total:249.99 },201,
    { 'Idempotency-Key':randomUUID() })).id;
  await pay(event(second));
  await change(second,shop,'ACCEPTED');
  await change(second,shop,'READY');
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const a = await snapshots(first);
  const b = await snapshots(second,stranger);
  const one = await a.next(), two = await b.next();
  assert.equal(one.eta_seconds,240);
  assert.ok(two.eta_seconds>=300);
  assert.ok(!JSON.stringify(one).includes(second) && !JSON.stringify(one).includes(String(farther.lat)));
  assert.ok(!JSON.stringify(two).includes(first));
  await cancel(first);
  await b.next(data => data.eta_seconds < two.eta_seconds);
  await cancel(second);
  await a.close();
  await b.close();
});

test('rate limits are isolated, return Retry-After, and leave accept usable', async () => {
  const id = await claim(true);
  const [offer] = await list(rider);
  const url = base+'/riders/'+rider.id+'/location';
  const send = i => fetch(url,{ method:'POST', body:JSON.stringify(near), headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+rider.token,'X-Forwarded-For':'192.0.2.'+i,
  } });
  const replies = await Promise.all(Array.from({length:8},(_,i) => send(i)));
  const rejected = replies.find(r => r.status===429);
  assert.ok(rejected);
  assert.equal(rejected.headers.get('retry-after'),'1');
  assert.equal((await rejected.json()).error.code,'TOO_MANY_REQUESTS');
  await ping(otherRider);
  await accept(rider,offer.offer_id);
  await wait(1050);
  assert.equal((await send(9)).status,200);
  await cancel(id);
});

test('stream quota releases on disconnect and JWT expiry closes open streams', async () => {
  const id = (await post('/orders',stranger,{restaurant_id:shop.id,dropoff:near,total:249.99},201,
    {'Idempotency-Key':randomUUID()})).id;
  const streams = await Promise.all(Array.from({length:5},() => snapshots(id,stranger)));
  try {
    assert.equal((await stream(id,stranger)).status,429);
    await streams[0].close();
    await wait(100);
    const jwt = new (require('@nestjs/jwt').JwtService)();
    const token = jwt.sign({sub:stranger.id,role:'customer',evaluation:true},{
      secret:process.env.JWT_SECRET, issuer:'tomato-live',audience:'tomato-api',expiresIn:2,
    });
    const short = await snapshots(id,{token});
    assert.equal((await short.next()).order_id,id);
    assert.equal(await short.next(),null);
  } finally {
    await Promise.all(streams.map(s=>s.close()));
    await cancel(id);
  }
});

test('speed smoothing discards implausible jumps and tracking flags a stationary rider', async () => {
  const id = await claim();
  await query(`UPDATE rider_locations SET seen_at=now()-interval '5 seconds',
    sampled_at=now()-interval '5 seconds' WHERE rider_id=$1`,rider.id);
  await ping(rider,{...near,lat:near.lat+0.0005});
  const speed = await row('SELECT speed_mps FROM rider_locations WHERE rider_id=$1',rider.id);
  assert.ok(speed.speed_mps>=6 && speed.speed_mps<=8);
  await query("UPDATE rider_locations SET seen_at=now()-interval '5 seconds' WHERE rider_id=$1",rider.id);
  await ping(rider,{...near,lat:near.lat+0.1});
  assert.deepEqual(await row('SELECT speed_mps FROM rider_locations WHERE rider_id=$1',rider.id),speed);
  await query(`UPDATE rider_locations SET stationary_since=now()-interval '91 seconds',
    seen_at=now()-interval '5 seconds' WHERE rider_id=$1`,rider.id);
  await ping(rider,{...near,lat:near.lat+0.1});
  const live = await snapshots(id);
  assert.equal((await live.next()).stationary,true);
  await live.close();
  await cancel(id);
});

test('streaming client reconnects with authorization after its server socket closes', async () => {
  const { track } = await import('../scripts/track.mjs');
  const { Gateway } = require('../dist/tracking/gateway');
  const id = await claim();
  const controller = new AbortController();
  const seen = [];
  const client = track(base+'/orders/'+id+'/track', buyer.token, data => seen.push(data),
    AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]));
  try {
    const until = async predicate => {
      for (let i=0;i<120;i++) {
        if (predicate()) return;
        await wait(40);
      }
      assert.fail('Expected stream update');
    };
    await until(()=>seen.length>0);
    for (const res of app.get(Gateway).feeds.get(id).clients) res.destroy();
    await ping(rider,farther);
    await until(()=>seen.some(d=>d.location?.lat===farther.lat));
    await cancel(id);
    await client;
    assert.equal(seen.at(-1).status,'CANCELLED');
  } finally { controller.abort(); }
});

const ask = (order_id,question,actor=buyer,expected=200) =>
  post('/support/ask',actor,{order_id,question},expected);
const where = 'Where is my order?';
const why = 'Why is it late?';

async function operations(actor,expected=200) {
  const res = await fetch(base+'/admin/delays',{headers:{Authorization:'Bearer '+actor.token}});
  assert.equal(res.status,expected);
  return res.json();
}

test('support tools follow payment, kitchen, dispatch, assignment and delivery',async () => {
  const id = await place();
  const initial = await ask(id,where);
  assert.equal(initial.trace.tool,'get_order_tracking');
  assert.equal(initial.trace.mode,'local');
  assert.equal(initial.status,'PLACED');
  assert.match(initial.answer,/not been confirmed/);
  await pay(event(id));
  await change(id,shop,'ACCEPTED');
  const cooking = await ask(id,why);
  assert.equal(cooking.delay.reason,'NO_CONFIRMED_DELAY');
  assert.match(cooking.answer,/do not confirm a delay/);
  await change(id,shop,'READY');
  await query("UPDATE orders SET ready_at=now()-interval '65 seconds' WHERE id=$1",id);
  const waiting = await ask(id,why);
  assert.equal(waiting.trace.tool,'explain_order_delay');
  assert.equal(waiting.delay.reason,'WAITING_FOR_RIDER');
  assert.equal(waiting.delay.estimate_missed,false);
  const ops = (await operations(admin)).orders.find(o=>o.order_id===id);
  assert.equal(ops.reason,waiting.delay.reason);
  explain('Support | Simulated 65s wait |',waiting.trace.mode,waiting.trace.tool,'| ops agrees',ops.reason);
  explain(waiting.answer);
  assert.equal(ops.location,undefined);
  await operations(buyer,403);
  await ping(rider,farther);
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const assigned = await ask(id,where);
  assert.equal(assigned.rider_id,rider.id);
  assert.equal(assigned.location.lat,farther.lat);
  assert.ok(assigned.eta_seconds>120);
  await change(id,rider,'PICKED_UP');
  await change(id,rider,'DELIVERED');
  const done = await ask(id,where);
  assert.equal(done.status,'DELIVERED');
  assert.equal(done.eta_seconds,0);
  assert.equal(done.location,null);
  assert.match(done.answer,/was delivered/);
  assert.ok(!(await operations(admin)).orders.some(o=>o.order_id===id));
});

test('stale GPS is a tracking gap and a late payment cannot revive a cancelled order', async () => {
  const id = await claim();
  await query("UPDATE rider_locations SET seen_at=now()-interval '65 seconds' WHERE rider_id=$1",rider.id);
  const result = await ask(id,'Is it traffic?');
  assert.equal(result.delay.reason,'TRACKING_GAP');
  assert.equal(result.location,null);
  assert.equal(result.eta_seconds,null);
  assert.doesNotMatch(result.answer,/traffic/i);
  await cancel(id);
  const late = await place();
  await change(late,buyer,'CANCELLED');
  await pay(event(late));
  const cancelled = await ask(late,why);
  assert.equal(cancelled.status,'CANCELLED');
  assert.equal(cancelled.delay.reason,'CLOSED');
  assert.doesNotMatch(cancelled.answer,/refunded/i);
});

test('a month-old GPS row returns an unknown ETA on tracking and support', async()=>{
  const id=await claim();
  await query("UPDATE rider_locations SET seen_at=now()-interval '31 days' WHERE rider_id=$1",rider.id);
  const answer=await ask(id,why);
  assert.equal(answer.delay.reason,'TRACKING_GAP');
  const live=await snapshots(id);
  const state=await live.next();
  assert.ok(state.stale);
  assert.equal(state.location,null);
  assert.equal(state.eta_seconds,null);
  await live.close();
  await cancel(id);
});

function provider(t,handler) {
  const original = global.fetch;
  process.env.ENABLE_GROQ='true';
  process.env.GROQ_API_KEY=randomBytes(32).toString('hex');
  global.fetch = async (url,options) => {
    if (url!=='https://api.groq.com/openai/v1/chat/completions') return original(url,options);
    return handler(JSON.parse(options.body),options);
  };
  t.after(()=>{ global.fetch=original; delete process.env.GROQ_API_KEY; delete process.env.ENABLE_GROQ; });
}
const choice = (name,args='{}') => Response.json({choices:[{message:{
  content:'Your food was delivered by a fictional driver.',
  tool_calls:[{type:'function',function:{name,arguments:args}}],
}}]});

test('a saved provider key alone cannot trigger a model request',async t=>{
  let calls=0;
  provider(t,()=>{calls++;return choice('get_order_tracking');});
  delete process.env.ENABLE_GROQ;
  const id=await place();
  const answer=await ask(id,where);
  assert.equal(answer.trace.reason,'disabled');
  assert.equal(answer.trace.tool,'get_order_tracking');
  assert.equal(answer.status,'PLACED');
  assert.equal(calls,0);
});

test('wrong owner, missing order, invalid role and private text never reach a provider',async t=>{
  let calls=0;
  provider(t,()=>{calls++;return choice('get_order_tracking');});
  const id=await place();
  await ask(id,where,null,401);
  await ask(id,where,stranger,404);
  await ask(randomUUID(),where,buyer,404);
  await ask(id,where,admin,403);
  await ask(id,where,rider,403);
  await ask(id,'  ',buyer,400);
  const privateResult=await ask(id,'Where is my order? My phone is 1234567890');
  assert.equal(privateResult.trace.reason,'privacy');
  assert.equal(privateResult.status,'PLACED');
  const ambiguous=await ask(id,'help');
  assert.equal(ambiguous.needs_clarification,true);
  assert.equal(ambiguous.status,undefined);
  assert.equal(calls,0);
});

test('provider can select only a scoped tool and its prose cannot invent a status',async t=>{
  const id=await place();
  const sent=[];
  provider(t,async payload=>{
    sent.push(payload);
    if(sent.length===1) {
      // A concurrent cancellation commits during inference. The tool must read it.
      await change(id,buyer,'CANCELLED');
      return choice('get_order_tracking');
    }
    if(sent.length===2) return choice('explain_order_delay');
    if(sent.length===3) return choice('get_order_tracking',JSON.stringify({order_id:randomUUID()}));
    return choice('pretend_delivered');
  });
  const result=await ask(id,where);
  assert.equal(result.trace.mode,'groq');
  assert.equal(result.status,'CANCELLED');
  assert.doesNotMatch(result.answer,/delivered/i);
  assert.equal((await ask(id,why)).trace.tool,'explain_order_delay');
  assert.equal((await ask(id,where)).trace.reason,'invalid_selection');
  assert.equal((await ask(id,where)).trace.mode,'local');
  assert.equal(sent.length,4);
  assert.equal(sent[0].messages[1].content,'where is my order');
  for(const value of [id,buyer.token,buyer.id,shop.id,'CANCELLED','PLACED']) assert.ok(!JSON.stringify(sent).includes(value));
});

test('parallel routing shares the budget and leaves customer limits independent',async t=>{
  await query("DELETE FROM quota_windows WHERE scope LIKE 'groq:%'");
  let calls=0;
  provider(t,()=>{calls++;return choice('get_order_tracking');});
  const actors=buyers.slice(0,12);
  const ids=await Promise.all(actors.map(async actor=>(await post('/orders',actor,{
    restaurant_id:shop.id,dropoff:near,total:249.99,
  },201,{'Idempotency-Key':randomUUID()})).id));
  // Use the daily ceiling so the test is stable across a minute boundary.
  await query("INSERT INTO quota_windows(scope,window_start,used) VALUES ('groq:day',date_trunc('day',now(),'UTC'),87)");
  const replies=await Promise.all(actors.map((actor,i)=>ask(ids[i],where,actor)));
  assert.equal(calls,3);
  assert.equal(replies.filter(r=>r.trace.reason==='quota').length,9);
  assert.equal(replies.filter(r=>r.trace.mode==='groq').length,3);
  assert.ok(replies.every((r,i)=>r.order_id===ids[i] && r.status==='PLACED'));
  assert.equal((await row("SELECT sum(used)::int n FROM quota_windows WHERE scope='groq:minute'")).n,3);
});

test('timeout, quota exhaustion and provider cooldown retain grounded answers',async t=>{
  await query("DELETE FROM quota_windows WHERE scope LIKE 'groq:%'");
  const id=await place();
  let calls=0;
  provider(t,async (_,options)=>{
    if(++calls===1) {
      await wait(4000,undefined,{signal:options.signal});
      throw new Error('timeout expected');
    }
    return new Response('',{status:429,headers:{'Retry-After':'60'}});
  });
  const slow=await ask(id,where);
  assert.equal(slow.trace.reason,'provider_unavailable');
  assert.equal(slow.status,'PLACED');
  assert.ok(slow.trace.latency_ms<4000);
  await query("UPDATE quota_windows SET used=90 WHERE scope='groq:day'");
  assert.equal((await ask(id,why)).trace.reason,'quota');
  assert.equal((await row("SELECT sum(used)::int n FROM quota_windows WHERE scope='groq:minute'")).n,1);
  await query("DELETE FROM quota_windows WHERE scope LIKE 'groq:%'");
  assert.equal((await ask(id,why)).trace.reason,'provider_http_429');
  assert.equal((await ask(id,why)).trace.reason,'cooldown');
  assert.equal(calls,2);
});

test('support tool failure returns 503 without an invented answer',async t=>{
  const tools=app.get(require('../dist/support/tools').SupportTools);
  const original=tools.execute;
  t.after(()=>{tools.execute=original;});
  tools.execute=async()=>{throw new Error('private database diagnostic');};
  const result=await ask(await place(),where,buyer,503);
  assert.equal(result.error.message,'Order data unavailable');
  assert.equal(result.answer,undefined);
});

async function readyAt(dropoff,restaurant=shop) {
  const id = (await post('/orders',buyer,{
    restaurant_id:restaurant.id, dropoff, total:249.99,
  },201,{'Idempotency-Key':randomUUID()})).id;
  await pay(event(id));
  await change(id,restaurant,'ACCEPTED');
  await change(id,restaurant,'READY');
  return id;
}

async function inspect(path,actor,expected=200) {
  const reply=await fetch(base+path,{headers:{Authorization:'Bearer '+actor.token}});
  assert.equal(reply.status,expected);
  return reply.json();
}
const route = () => inspect('/riders/'+rider.id+'/route',rider);
const report = async id => (await inspect('/admin/dispatch/'+id,admin)).decision;
const north = metres => ({...near,lat:near.lat+metres/110700});

test('surge reaches a rider at 3.8 km immediately, never offers beyond 5 km, and honors the service cap',async()=>{
  await ping(rider,north(3800));
  await ping(otherRider,north(5300));
  const id=await ready();
  const original=process.env.DISPATCH_RADIUS_METERS;
  try {
    process.env.DISPATCH_RADIUS_METERS='3000';
    await queue().processNext();
    const limited=await report(id);
    assert.equal(limited.reason,'SURGE');
    assert.equal(limited.radius,3000);
    assert.equal(limited.outcome,'WAITING');
    await cancel(id);
  } finally {
    if(original===undefined) delete process.env.DISPATCH_RADIUS_METERS;
    else process.env.DISPATCH_RADIUS_METERS=original;
  }
  const next=await ready();
  await queue().processNext();
  const d=await report(next);
  assert.equal(d.slots,0);
  assert.equal(d.demand,1);
  assert.equal(d.reason,'SURGE');
  assert.equal(d.radius,5000);
  assert.ok(d.pickup_metres>3700 && d.pickup_metres<3900);
  assert.equal((await list(rider))[0].order_id,next);
  await inspect('/admin/dispatch/'+next,buyer,403);
  await cancel(next);
  await ping(rider,north(5100));
  const outside=await ready();
  await queue().processNext();
  assert.equal((await report(outside)).outcome,'WAITING');
  assert.deepEqual(await list(otherRider),[]);
  await cancel(outside);
});

test('surge never bypasses closer capacity-one rider and reservations consume the local slot',async()=>{
  await query('UPDATE riders SET capacity=1 WHERE id=$1',rider.id);
  await ping(rider,north(1200));
  await ping(otherRider,north(3800));
  const first=await ready(), second=await ready();
  await queue().processNext();
  assert.equal((await report(first)).reason,'SURGE');
  assert.equal((await list(rider))[0].order_id,first);
  await queue().processNext();
  assert.equal((await report(second)).slots,0);
  assert.equal((await list(otherRider))[0].order_id,second);
  await cancel(first);
  await cancel(second);
});

test('opposite destinations exclude a nearby reserved rider and expand on the next scheduled retry',async()=>{
  await ping(rider);
  await ping(otherRider,north(3800));
  const first=await readyAt(north(2000));
  await queue().processNext();
  const second=await readyAt(north(-2000));
  await queue().processNext();
  const skipped=await report(second);
  assert.equal(skipped.reason,'LOCAL');
  assert.equal(skipped.skipped,1);
  assert.equal(skipped.outcome,'WAITING');
  assert.equal((await slots()).reserved,1);
  await wait(2050);
  await queue().processNext();
  assert.equal((await report(second)).reason,'RETRY');
  assert.equal((await list(otherRider))[0].order_id,second);
  await cancel(first);
  await cancel(second);
});

test('route recomputation preserves a completed pickup and exposes stops only to the assigned rider',async()=>{
  await ping(rider);
  const first=await readyAt(north(800));
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const second=await readyAt(north(1000),otherShop);
  await queue().processNext();
  assert.equal((await report(second)).outcome,'SHARED_CANDIDATE');
  await change(first,rider,'PICKED_UP');
  await accept(rider,(await list(rider))[0].offer_id);
  const current=await route();
  assert.equal(current.route_version,3);
  assert.deepEqual(current.stops.map(s=>[s.kind,s.order_id]),[
    ['PICKUP',second],['DROPOFF',first],['DROPOFF',second],
  ]);
  await inspect('/riders/'+rider.id+'/route',otherRider,404);
  await inspect('/riders/'+rider.id+'/route',buyer,403);
  await change(second,rider,'PICKED_UP');
  await change(first,rider,'DELIVERED');
  assert.equal((await route()).stops[0].order_id,second);
  await change(second,rider,'DELIVERED');
  assert.deepEqual((await route()).stops,[]);
  assert.equal((await query('SELECT * FROM route_stops WHERE rider_id=$1 AND completed_at IS NOT NULL',rider.id)).rowCount,4);
});

test('infeasible acceptance after GPS movement releases once and sends the job to another rider',async()=>{
  await ping(rider);
  const first=await readyAt(north(2000));
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const second=await readyAt(north(2000));
  await queue().processNext();
  const [pending]=await list(rider);
  await change(first,rider,'PICKED_UP');
  await ping(rider,north(2000));
  await Promise.all([1,2].map(()=>accept(rider,pending.offer_id,409)));
  assert.deepEqual(await slots(),{active:1,reserved:0});
  assert.equal((await query('SELECT * FROM dispatch_jobs WHERE order_id=$1 AND finished_at IS NULL',second)).rowCount,1);
  await ping(otherRider,farther);
  await queue().processNext();
  assert.equal((await list(otherRider))[0].order_id,second);
  await change(first,rider,'DELIVERED');
  await cancel(second);
});

test('two different restaurants share pickup legs and a promise can rule a batch out',async()=>{
  const {restaurants:[partner]}=await post('/eval/actors',null,
    {customers:0,restaurants:1,riders:0,near:north(250),rider_capacity:2},201);
  await ping(rider);
  await ping(otherRider,north(1500));
  const first=await readyAt(north(900));
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const second=await readyAt(north(1050),partner);
  await queue().processNext();
  await accept(rider,(await list(rider))[0].offer_id);
  const pair=await route();
  assert.deepEqual(pair.stops.map(s=>s.kind),['PICKUP','PICKUP','DROPOFF','DROPOFF']);
  assert.equal(pair.stops[0].order_id,first);
  assert.equal(pair.stops[1].order_id,second);
  await change(second,partner,'CANCELLED',200,'Kitchen closed');
  assert.deepEqual((await route()).stops.map(s=>s.order_id),[first,first]);
  await query("UPDATE orders SET promised_at=now()+interval '6 minutes' WHERE id=$1",first);
  const third=await readyAt(north(1050),partner);
  await queue().processNext();
  assert.equal((await report(third)).skipped,1);
  assert.equal((await list(otherRider))[0].order_id,third);
  await cancel(first);
  await change(third,partner,'CANCELLED',200,'Cleanup');
});

test('dispatch walkthrough compares the same shortage with immediate expansion off and on',async()=>{
  const original=process.env.SURGE_ENABLED;
  try {
    for(const enabled of [false,true]) {
      process.env.SURGE_ENABLED=String(enabled);
      const worker=queue();
      await ping(rider,north(3800));
      await ping(otherRider,north(4200));
      const ids=[];
      for(const metres of [400,500,600,700]) ids.push(await readyAt(north(-metres)));
      for(const id of ids) {
        assert.ok(await worker.processNext());
        const first=await report(id);
        assert.equal(first.slots,0);
        assert.equal(first.reason,enabled?'SURGE':'LOCAL');
        assert.equal(first.outcome==='WAITING',!enabled);
      }
      if(!enabled) {
        await wait(2050);
        for(const id of ids) {
          assert.ok(await worker.processNext());
          assert.equal((await report(id)).reason,'RETRY');
        }
      }
      const stats=await row(`SELECT round((percentile_cont(0.95) WITHIN GROUP
          (ORDER BY extract(epoch FROM f.offered_at-o.ready_at))*1000)::numeric)::int p95_ms,
          count(DISTINCT f.order_id)::int offered
        FROM offers f JOIN orders o ON o.id=f.order_id WHERE o.id=ANY($1::uuid[])`,ids);
      assert.equal(stats.offered,4);
      const firstDecision=await report(ids[0]);
      const paths=[];
      for(const who of [rider,otherRider]) {
        const replies=await list(who);
        assert.equal(replies.length,2);
        if(who===rider) assert.ok(replies.some(o=>o.order_id===ids[0]));
        for(const f of replies) await accept(who,f.offer_id);
        const plan=await inspect('/riders/'+who.id+'/route',who);
        assert.deepEqual(plan.stops.map(s=>s.kind),['PICKUP','PICKUP','DROPOFF','DROPOFF']);
        paths.push(plan.stops.map(s=>s.kind+' '+(ids.indexOf(s.order_id)+1)).join(' -> '));
        for(const stop of plan.stops) await change(stop.order_id,who,stop.kind==='PICKUP'?'PICKED_UP':'DELIVERED');
      }
      if (process.env.TOMATO_REHEARSAL === 'true') {
        explain('Shortage | surge',enabled,'| p95 to offer',stats.p95_ms,'ms | route',paths[0]);
      } else console.log(JSON.stringify({surge:enabled,...stats,firstDecision,paths}));
    }
  } finally {
    if(original===undefined) delete process.env.SURGE_ENABLED;
    else process.env.SURGE_ENABLED=original;
  }
});

test('operations requires admin, exposes consistent history and keeps simulation opt-in', async()=>{
  const id = await place();
  const path='/admin/ops';
  assert.equal((await fetch(base+path)).status,401);
  for (const actor of [buyer,rider,shop]) {
    await inspect(path,actor,403);
    await inspect(path+'/orders/'+id,actor,403);
    await post(path+'/simulation',actor,{scenario:'city'},403);
    await post(path+'/orders/'+id+'/ask',actor,{question:'Where is my order?'},403);
  }
  const data=await inspect(path,admin);
  assert.equal(data.simulation.enabled,false);
  assert.ok(data.orders.find(o=>o.id===id && o.status==='PLACED'));
  assert.equal(data.metrics.online,0);
  assert.ok(data.feed.some(e=>e.order_id===id));
  const detail=await inspect(path+'/orders/'+id,admin);
  assert.equal(detail.tracking.status,'PLACED');
  assert.equal(detail.history.length,1);
  assert.deepEqual(detail.stops,[]);
  await inspect(path+'/orders/'+randomUUID(),admin,404);
  await post(path+'/simulation',admin,{scenario:'city'},404);
  await post(path+'/simulation/finish',admin,{},404);
  await pay(event(id));
  await change(id,shop,'ACCEPTED');
  await change(id,shop,'READY');
  const queued=(await inspect(path,admin)).queue.find(o=>o.id===id);
  assert.equal(queued.attempts,0);
  assert.equal(queued.rider_id,null);
  await post(path+'/simulation',admin,{scenario:'unknown'},400);
  await post(path+'/orders/'+id+'/ask',admin,{question:'Where is my order?'},404);
});

test('readiness distinguishes missing polls, due work, a valid lease and a scheduled retry', async()=>{
  const { WorkerPulse,DispatchHealth }=require('../dist/dispatch/health');
  const db=app.get(require('../dist/db/database').Database);
  // Each new instance bypasses the public 1s single-flight cache for boundary checks.
  const check=()=>new DispatchHealth(db).ready();
  await query('DELETE FROM worker_heartbeats');
  assert.equal(await check(),false);
  const pulse=new WorkerPulse(db);
  const second=new WorkerPulse(db);
  try {
    await pulse.record();
    await second.record();
    await pulse.remove();
    assert.equal(await check(),true,'one live worker is enough');
    const id=await ready();
    await query("UPDATE dispatch_jobs SET due_at=now()-interval '91 seconds' WHERE order_id=$1",id);
    assert.equal(await check(),false,'unclaimed overdue job');
    await query("UPDATE dispatch_jobs SET claim_token=gen_random_uuid(),lease_until=now()+interval '5 seconds' WHERE order_id=$1",id);
    assert.equal(await check(),true,'in progress under a valid lease');
    await query("UPDATE dispatch_jobs SET lease_until=now()-interval '1 second' WHERE order_id=$1",id);
    assert.equal(await check(),false,'expired lease');
    await query("UPDATE dispatch_jobs SET due_at=now()+interval '2 seconds',claim_token=NULL,lease_until=NULL WHERE order_id=$1",id);
    assert.equal(await check(),true,'waiting for supply is healthy');
    await query("UPDATE worker_heartbeats SET last_poll=now()-interval '20 seconds'");
    assert.equal(await check(),false);
    await cancel(id);
  } finally {
    await pulse.remove();
    await second.remove();
  }
});
