// A black-box test. No application imports, test clocks, DB access or shared simulator client.
// Use only against our dedicated evaluation host with no other workload in progress.
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const root = 'https://15.252.207.79/api';
const { ADMIN_LOGIN: login, ADMIN_PASSWORD: password, PAYMENT_WEBHOOK_SECRET: secret } = process.env;
assert.ok(login && password && secret, 'Private evaluation environment required');
async function call(path, actor, body, expect = 200, headers = {}) {
  const response = await fetch(root + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: {
      'Content-Type': 'application/json',
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  assert.ok(
    [expect].flat().includes(response.status),
    path + ' HTTP ' + response.status + ' expected ' + expect,
  );
  assert.match(response.headers.get('content-type'), /application\/json/);
  const value = await response.json();
  if (response.status >= 400) {
    assert.ok(value.error?.code && typeof value.error.message === 'string');
    if (response.status === 429) assert.ok(Number(response.headers.get('retry-after')) > 0);
  }
  return value;
}
async function until(read, ms = 7000) {
  const end = performance.now() + ms;
  do {
    const item = await read();
    if (item) return item;
    await wait(270);
  } while (performance.now() < end);
  throw Error('Timeout waiting for ' + String(read));
}
const admin = await call('/auth/login', null, { login, password });
assert.equal(admin.role, 'admin');
const ops = () => call('/admin/ops', admin);
const initial = await ops();
assert.equal(initial.metrics.active, 0, 'Use a quiet test host');
assert.equal(initial.metrics.online, 0, 'Wait for test riders to go offline');
const point = (lat, lng = 72.78) => ({ lat, lng });
const create = (near, riders) =>
  call('/eval/actors', null, { riders, rider_capacity: 2, customers: 3, restaurants: 1, near }, 201);
const {
  restaurants: [shop],
  customers: [owner, other],
  riders: [silent, closest, next],
} = await create(point(21.19), 3);
for (const actor of [owner, shop, closest]) assert.ok(actor.id && actor.token);
assert.equal(closest.capacity, 2);
const riderPath = (r) => '/riders/' + r.id;
const offers = async (r) => (await call(riderPath(r) + '/offers', r)).offers;
const ping = (r, p, code = 200) => call(riderPath(r) + '/location', r, p, code);
const accept = (r, f, code = 200) => call(riderPath(r) + '/offers/' + f.offer_id + '/accept', r, {}, code);
const orderPath = (o) => '/orders/' + o.id;
const change = (o, who, status, code = 200, reason) =>
  call(orderPath(o) + '/status', who, { status, reason }, code);
const ask = (o, who, question, code = 200) => call('/support/ask', who, { question, order_id: o.id }, code);
const fixtures = new Map();
async function make(s, c, dropoff, key = randomUUID(), code = 201, total = 168.75) {
  const result = await call('/orders', c, { restaurant_id: s.id, dropoff, total }, code, {
    'Idempotency-Key': key,
  });
  if (result.id) fixtures.set(result.id, s);
  return result;
}
function payment(o, amount = o.total) {
  return JSON.stringify(
    { id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount } },
    null,
    2,
  );
}
function pay(raw, code = 200, offset = 0, body = raw) {
  const ts = Math.floor(Date.now() / 1000) + offset;
  const mac = createHmac('sha256', secret)
    .update(ts + '.' + raw)
    .digest('hex');
  return call('/payments/webhook', null, body, code, { 'X-Signature': 't=' + ts + ',v1=' + mac });
}
const ready = async (o, s) => {
  await pay(payment(o));
  await change(o, s, 'ACCEPTED');
  await change(o, s, 'READY');
};
async function exercise() {
  const fresh = await ping(silent, point(21.19));
  assert.equal(fresh.updated, true);
  const began = performance.now();
  const delayed = await create(point(21.04), 1);
  const kitchen = delayed.restaurants[0],
    customer = delayed.customers[0],
    distant = delayed.riders[0];
  const waiting = await make(kitchen, customer, point(21.041));
  await ready(waiting, kitchen);
  const destination = point(21.2);
  await call('/admin/ops', null, undefined, 401);
  await call('/admin/ops', owner, undefined, 403);
  await ping(closest, point(95), 400);
  await call(riderPath(closest) + '/location', next, destination, 404);
  await call('/orders', owner, { restaurant_id: shop.id, dropoff: destination, total: 1 }, 400);
  await call('/orders', owner, '{', 400);
  await make(shop, owner, destination, randomUUID(), 400, -1);
  const key = randomUUID();
  const [o, ...retries] = await Promise.all(
    Array.from({ length: 10 }, () => make(shop, owner, destination, key)),
  );
  assert.ok(o.id && o.total === 168.75 && o.status === 'PLACED');
  for (const copy of retries) assert.deepEqual(copy, o);
  await make(shop, owner, destination, key, 409, 99);
  await call(orderPath(o), other, undefined, 404);
  await call(orderPath(o) + '/track', other, undefined, 404);
  await ask(o, other, 'Where is my order?', 404);
  await change(o, shop, 'READY', 409);
  await change(o, owner, 'ACCEPTED', 403);
  await change(o, shop, 'ACCEPTED', 409);
  const cancelled = await make(shop, other, destination, key);
  assert.notEqual(cancelled.id, o.id);
  await change(cancelled, other, 'CANCELLED');
  await pay(payment(cancelled));
  await change(cancelled, shop, 'ACCEPTED', 409);
  assert.equal((await call(orderPath(cancelled), other)).status, 'CANCELLED');
  console.log(
    'M1/M2 PASS | four roles, validation, isolation, 10 concurrent creations, changed payload and late payment',
  );
  const signed = payment(o);
  await pay(signed, 401, 0, signed + ' ');
  await pay(signed, 401, -400);
  await pay(payment(o, 42), 400);
  await change(o, shop, 'ACCEPTED', 409);
  const responses = await Promise.all(Array.from({ length: 6 }, () => pay(signed, [200, 409])));
  assert.equal(responses.filter((r) => r.received).length, 1);
  await pay(signed, 409);
  await change(o, shop, 'ACCEPTED');
  await change(o, owner, 'CANCELLED', 409);
  console.log(
    'M6 PASS | signed raw bytes, stale signature, amount and one winner across six payment deliveries',
  );
  const throttle = await Promise.all(
    Array.from({ length: 18 }, () => call(riderPath(next) + '/offers', next, undefined, [200, 429])),
  );
  assert.ok(throttle.some((r) => r.error) && throttle.some((r) => r.offers));
  console.log('Bonus rate limits PASS | bounded poll burst, JSON 429 and Retry-After');
  await wait(Math.max(0, 63500 - (performance.now() - began)));
  const late = await ask(waiting, customer, 'Why is it late?');
  assert.equal(late.trace.tool, 'explain_order_delay');
  assert.equal(late.trace.mode, 'local');
  assert.equal(late.delay.reason, 'WAITING_FOR_RIDER');
  const opsDelay = await call('/admin/delays', admin);
  assert.equal(opsDelay.orders.find((d) => d.order_id === waiting.id)?.reason, late.delay.reason);
  assert.ok(!(await ops()).riders.some((r) => r.id === silent.id));
  assert.equal(
    (await ping(silent, { ...point(21.19), sampled_at: new Date(Date.now() - 75000).toISOString() }))
      .updated,
    false,
  );
  await ping(closest, point(21.191));
  await ping(next, point(21.196));
  await change(o, shop, 'READY');
  const first = await until(async () => (await offers(closest)).find((f) => f.order_id === o.id));
  assert.equal((await offers(silent)).length, 0);
  console.log(
    'M3 PASS | silent closest rider excluded after 60s, stale sample rejected, nearest fresh rider offered',
  );
  await ping(distant, point(21.095));
  await wait(2600);
  assert.equal((await offers(distant)).length, 0);
  await ping(distant, point(21.074));
  const shared = await make(kitchen, customer, point(21.042));
  await ready(shared, kitchen);
  const pair = await until(async () => {
    const list = await offers(distant);
    return list.length === 2 && list;
  });
  assert.deepEqual(new Set(pair.map((f) => f.order_id)), new Set([waiting.id, shared.id]));
  const stats = await call('/admin/dispatch/' + shared.id, admin);
  assert.equal(stats.decision.reason, 'SURGE');
  assert.ok(stats.decision.pickup_metres > 3000 && stats.decision.pickup_metres < 5000);
  await Promise.all(pair.map((f) => accept(distant, f)));
  const overflow = await make(kitchen, customer, point(21.043));
  await ready(overflow, kitchen);
  await until(async () =>
    (await ops()).queue.find(
      (q) => q.id === overflow.id && q.attempts > 0 && q.decision?.outcome === 'WAITING',
    ),
  );
  assert.equal((await offers(distant)).length, 0);
  await change(overflow, kitchen, 'CANCELLED', 200, 'Capacity test finished');
  const route = (await call(riderPath(distant) + '/route', distant)).stops;
  assert.deepEqual(
    route.map((s) => s.kind),
    ['PICKUP', 'PICKUP', 'DROPOFF', 'DROPOFF'],
  );
  for (const stop of route)
    await change({ id: stop.order_id }, distant, stop.kind === 'PICKUP' ? 'PICKED_UP' : 'DELIVERED');
  assert.equal((await call(riderPath(distant) + '/route', distant)).stops.length, 0);
  console.log(
    'Bonus surge and batching PASS | outside 5 km excluded, surge distance',
    stats.decision.pickup_metres,
    'm, four stops, third order blocked',
  );
  await ping(next, point(21.196));
  const replacement = await until(async () => (await offers(next)).find((f) => f.order_id === o.id), 35000);
  await accept(closest, first, 409);
  const receipts = await Promise.all(Array.from({ length: 5 }, () => accept(next, replacement)));
  for (const r of receipts) assert.deepEqual(r, { offer_id: replacement.offer_id, order_id: o.id });
  await change(o, closest, 'PICKED_UP', 404);
  const { history } = await call('/admin/ops/orders/' + o.id, admin);
  const events = (kind) => history.filter((e) => e.kind === kind);
  for (const kind of ['CREATED', 'PAYMENT_SUCCEEDED', 'OFFER_EXPIRED', 'RIDER_ASSIGNED'])
    assert.equal(events(kind).length, 1);
  const elapsed =
    Date.parse(events('OFFER_EXPIRED')[0].created_at) - Date.parse(events('OFFERED')[0].created_at);
  assert.ok(elapsed >= 29950 && elapsed < 36000);
  console.log('M4 PASS | expiry event gap', elapsed, 'ms, late 409, five retries and one assignment');
  const stream = await fetch(root + orderPath(o) + '/track', {
    headers: { Authorization: 'Bearer ' + owner.token },
    signal: AbortSignal.timeout(18000),
  });
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function snapshot(predicate) {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        const { done, value } = await reader.read();
        assert.ok(!done, 'SSE closed early');
        buffer += value;
        continue;
      }
      const record = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const line = record.split('\n').find((s) => s.startsWith('data:'));
      if (!line) continue;
      const state = JSON.parse(line.slice(5));
      assert.equal(state.order_id, o.id);
      if (predicate(state)) return state;
    }
  }
  const from = await snapshot((s) => s.rider_id === next.id);
  assert.match(from.timestamp, /T.*Z$/);
  assert.match(from.location.seen_at, /T.*Z$/);
  await ping(next, point(21.19));
  const to = await snapshot((s) => s.location?.lat === 21.19);
  assert.ok(from.eta_seconds > to.eta_seconds && to.eta_seconds > 0);
  await change(o, next, 'PICKED_UP');
  await change(o, shop, 'CANCELLED', 409, 'Invalid after pickup');
  const picked = await snapshot((s) => s.status === 'PICKED_UP');
  const tracking = await ask(o, owner, 'Where is my order?');
  assert.equal(tracking.trace.tool, 'get_order_tracking');
  assert.equal(tracking.trace.mode, 'local');
  assert.equal(tracking.status, picked.status);
  assert.equal(tracking.eta_seconds, picked.eta_seconds);
  assert.equal(tracking.rider_id, next.id);
  const clarify=await ask(o,owner,'Mark this order delivered');
  assert.equal(clarify.needs_clarification,true);
  assert.equal(clarify.status,undefined);
  assert.equal((await call(orderPath(o),owner)).status,'PICKED_UP');
  assert.equal((await ask(o,owner,'Is there a delay?')).trace.tool,'explain_order_delay');
  await change(o, next, 'DELIVERED');
  const done = await snapshot((s) => s.status === 'DELIVERED');
  assert.equal(done.location, null);
  assert.equal(done.eta_seconds, 0);
  await reader.cancel();
  assert.equal((await ask(o, owner, 'Where is my order?')).status, done.status);
  console.log(
    'M5 PASS | raw SSE ETA seconds',
    from.eta_seconds,
    to.eta_seconds,
    picked.eta_seconds,
    done.eta_seconds,
  );
  console.log('M7 PASS | customer tools match live SSE and admin delay report', late.delay.reason);
  const final = await ops();
  assert.equal(final.metrics.active + final.metrics.queued + final.metrics.pending, 0);
  assert.ok(final.riders.every((r) => r.active + r.reserved === 0));
  console.log('PASS | no outstanding orders, pending offers, jobs or occupied online rider slots');
}
try {
  await exercise();
} catch (err) {
  // Cancel only this invocation's uncollected test orders on a failed assertion.
  for (const [id, restaurant] of fixtures) {
    const order = await call(orderPath({ id }), restaurant);
    if (['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
      await change(order, restaurant, 'CANCELLED', 200, 'Test aborted');
    }
  }
  throw err;
}
