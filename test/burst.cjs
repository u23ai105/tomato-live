// Integration benchmark. Runs only in the disposable test database.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHmac } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { Pool } = require('pg');
const { createApp } = require('../dist/app');

const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run test:burst');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';
const pool = new Pool({ connectionString: url });
const query = async text => (await pool.query(text)).rows;
const workers = [];
const near = { lat: 21.17, lng: 72.83 };
let base, app, timer, pingError;
async function api(path, actor, data, headers = {}) {
  const res = await fetch(base + path, {
    method: data ? 'POST' : 'GET', body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', ...headers,
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
  });
  assert.ok(res.ok, path + ' HTTP ' + res.status);
  return res.json();
}
async function mapLimit(items, fn) {
  const pending = items.slice();
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (pending.length) await fn(pending.shift());
  }));
}
const move = (id, actor, status) => api('/orders/' + id + '/status', actor, { status });

async function main() {
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl() + '/api';
  const { riders, restaurants: [shop], customers } = await api('/eval/actors', null, {
    riders: 100, restaurants: 1, customers: 300, rider_capacity: 2, near,
  });
  let tick = 0;
  const ping = () => {
    const step = tick++;
    return Promise.all(riders.map((r,i) => api('/riders/' + r.id + '/location', r, {
      lat: near.lat + 0.0001*i, lng: near.lng + 0.00001*step,
    })));
  };
  await ping();
  timer = setInterval(() => ping().catch(err => { pingError = err; }), 5000);
  const started = Date.now();
  for (let i=0; i<2; i++) {
    const child = spawn(process.execPath, ['dist/dispatch/main.js'], { stdio: 'inherit' });
    workers.push({ child, exit: once(child, 'exit') });
  }
  await mapLimit(customers, async buyer => {
    const { id, total } = await api('/orders', buyer, { restaurant_id: shop.id, dropoff: near, total: 100 },
      { 'Idempotency-Key': randomUUID() });
    const body = { id: randomUUID(), type: 'payment.succeeded', data: { order_id:id, amount:total } };
    const t = Math.floor(Date.now()/1000);
    const mac = createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(t+'.'+JSON.stringify(body)).digest('hex');
    await api('/payments/webhook', null, body, { 'X-Signature': 't='+t+',v1='+mac });
    await move(id, shop, 'ACCEPTED');
    await move(id, shop, 'READY');
  });
  const delivered = new Set();
  for (const expected of [200,100]) {
    const deadline = Date.now()+20000;
    while (true) {
      if (pingError) throw pingError;
      const [{ n }] = await query("SELECT count(*)::int n FROM offers WHERE state='PENDING'");
      if (n === expected) break;
      assert.ok(Date.now()<deadline, 'Waiting for '+expected+' offers, saw '+n);
      await wait(100);
    }
    const [{ waiting }] = await query("SELECT count(*)::int waiting FROM dispatch_jobs WHERE kind='DISPATCH' AND finished_at IS NULL");
    assert.equal(waiting, expected===200 ? 100 : 0);
    if (expected === 200) {
      const [firstWave] = await query(`SELECT count(*)::int AS offered,
        round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM offered_at-ready_at))*1000)::numeric)
        AS first_wave_p95_ms FROM offers JOIN orders ON orders.id=offers.order_id`);
      console.log(firstWave);
    }
    const wave = [];
    await mapLimit(riders, async rider => {
      const { offers } = await api('/riders/'+rider.id+'/offers', rider);
      assert.ok(offers.length <= rider.capacity);
      for (const offer of offers) {
        assert.ok(!delivered.has(offer.order_id));
        delivered.add(offer.order_id);
        wave.push({ rider, ...offer });
      }
    });
    assert.equal(wave.length, expected);
    await mapLimit(wave, ({ rider,offer_id }) =>
      api('/riders/'+rider.id+'/offers/'+offer_id+'/accept', rider, {}));
    const [{ peak, active }] = await query('SELECT max(active) peak,sum(active)::int active FROM riders');
    assert.ok(peak<=2);
    assert.equal(active,expected);
    console.log({ active, peak, waiting });
    await mapLimit(wave, async ({ rider,order_id }) => {
      await move(order_id,rider,'PICKED_UP');
      await move(order_id,rider,'DELIVERED');
    });
  }
  assert.equal(delivered.size,300);
  assert.equal((await query("SELECT id FROM orders WHERE status<>'DELIVERED'")).length,0);
  assert.equal((await query('SELECT id FROM riders WHERE active+reserved<>0')).length,0);
  assert.equal((await query('SELECT id FROM dispatch_jobs WHERE finished_at IS NULL')).length,0);
  assert.equal((await query("SELECT order_id FROM offers GROUP BY order_id HAVING count(*)<>1")).length,0);
  if (pingError) throw pingError;
  const [latency] = await query(`SELECT round((percentile_cont(0.95) WITHIN GROUP
    (ORDER BY extract(epoch FROM offered_at-ready_at))*1000)::numeric) AS p95_ms_including_capacity_wait
    FROM offers JOIN orders ON orders.id=offers.order_id`);
  console.log({ delivered:delivered.size, seconds:(Date.now()-started)/1000, pingRounds:tick, ...latency });
}
main().finally(async () => {
  clearInterval(timer);
  for (const { child } of workers) child.kill('SIGTERM');
  await Promise.all(workers.map(w => w.exit));
  await app?.close();
  await pool.end();
});
