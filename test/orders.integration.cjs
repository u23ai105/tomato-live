const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');
const argon = require('argon2');
const { createApp } = require('../dist/app');

const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run test:db');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';
const pool = new Pool({ connectionString: url });
let app, base, buyer, stranger, shop, otherShop, rider, body;
const near = { lat: 21.17, lng: 72.83 };
const batch = { customers: 300, restaurants: 2, riders: 100, near, rider_capacity: 2 };

async function request(path, expected, actor, payload, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (actor) headers.Authorization = 'Bearer ' + actor.token;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(base + '/api/' + path, {
    method: payload ? 'POST' : 'GET', headers, body: JSON.stringify(payload),
  });
  const json = await res.json();
  assert.equal(res.status, expected, path + ' ' + (json.error?.message ?? res.status));
  if (expected >= 400) assert.ok(json.error.code);
  return json;
}

before(async () => {
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  const actors = await request('eval/actors', 201, null, batch);
  assert.equal(actors.customers.length, 300);
  assert.equal(actors.riders.length, 100);
  [buyer, stranger] = actors.customers;
  [shop, otherShop] = actors.restaurants;
  [rider] = actors.riders;
  assert.equal(rider.capacity, 2);
  body = { restaurant_id: shop.id, dropoff: near, total: 249.99 };
});
after(async () => { await app?.close(); await pool.end(); });

test('guards reject bad credentials, wrong roles, invalid amounts and actor escalation', async () => {
  await request('orders', 401, null, body, 'missing');
  await request('orders', 401, { token: buyer.token + 'x' }, body, 'bad');
  await request('orders', 403, rider, body, 'wrong');
  await request('orders', 400, buyer, body);
  await request('orders', 400, buyer, { ...body, total: 1.005 }, 'bad-price');
  await request('orders', 400, buyer, { ...body, dropoff: { ...near, lat: 91 } }, 'bad-geo');
  await request('eval/actors', 400, null, { ...batch, admins: 1 });
});

test('100 concurrent HTTP creates commit one order and event, with owner-scoped reads', async () => {
  const results = await Promise.all(Array.from({length: 100}, () => request('orders', 201, buyer, body, 'retry')));
  const order = results[0];
  assert.equal(order.status, 'PLACED');
  assert.equal(order.total, body.total);
  for (const result of results) assert.deepEqual(result, order);
  const { rows } = await pool.query(`SELECT o.id,e.kind FROM orders o LEFT JOIN order_events e
    ON o.id=e.order_id WHERE customer_id=$1`, [buyer.id]);
  assert.deepEqual(rows, [{ id: order.id, kind: 'CREATED' }]);
  const path = 'orders/' + order.id;
  await request(path, 200, buyer);
  await request(path, 200, shop);
  for (const actor of [otherShop, stranger, rider]) await request(path, 404, actor);
  const conflict = await request('orders', 409, buyer, { ...body, total: 10 }, 'retry');
  assert.equal(conflict.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const independent = await request('orders', 201, stranger, body, 'retry');
  assert.notEqual(independent.id, order.id);
  await pool.query("UPDATE orders SET status='READY' WHERE id=$1", [order.id]);
  assert.deepEqual(await request('orders', 201, buyer, body, 'retry'), order);
  assert.equal((await request(path, 200, buyer)).status, 'READY');
});

test('menu checkout snapshots prices and prevents cross-restaurant and client overrides', async () => {
  const { items } = await request('restaurants/' + shop.id + '/menu', 200, buyer);
  const lines = items.map(item => ({ menu_item_id: item.id, quantity: 2 }));
  const cart = { restaurant_id: shop.id, items: lines, dropoff: near };
  await request('orders', 400, buyer, { ...cart, restaurant_id: otherShop.id }, 'cart');
  await request('orders', 400, buyer, { ...cart, total: 1 }, 'cart');
  await request('orders', 400, buyer, { ...cart, items: [{ ...lines[0], price: 1 }] }, 'cart');
  const result = await request('orders', 201, buyer, cart, 'cart');
  assert.equal(result.total, 339);
  await pool.query('UPDATE menu_items SET price_paise=100 WHERE restaurant_id=$1', [shop.id]);
  assert.deepEqual(await request('orders', 201, buyer, { ...cart, items: lines.reverse() }, 'cart'), result);
  assert.equal((await request('orders', 201, buyer, cart, 'new-cart')).total, 4);
});

test('real logins support admin and customer without granting direct totals', async () => {
  for (const role of ['admin', 'customer']) {
    const password = randomBytes(20).toString('hex');
    if (role === 'admin') {
      require('node:child_process').execFileSync(process.execPath, ['dist/db/create-admin.js'], {
        env: { ...process.env, ADMIN_LOGIN: role, ADMIN_PASSWORD: password },
      });
    } else {
      await pool.query("INSERT INTO actors(role,login,password_hash) VALUES ('customer',$1,$2)", [role, await argon.hash(password)]);
    }
    await request('auth/login', 401, null, { login: role, password: 'wrong' });
    const actor = await request('auth/login', 200, null, { login: role, password });
    assert.equal(actor.role, role);
    await request('orders', 403, actor, body, 'direct');
    if (role === 'customer') {
      await request('restaurants/' + shop.id + '/menu', 404, actor);
      const shopId = (await pool.query("INSERT INTO actors(role) VALUES ('restaurant') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO restaurants(id,pickup) VALUES ($1,'POINT(72 21)')", [shopId]);
      const item = (await pool.query("INSERT INTO menu_items(restaurant_id,name,price_paise) VALUES ($1,'Dosa',12345) RETURNING id", [shopId])).rows[0];
      const cart = { restaurant_id: shopId, dropoff: near, items: [{ menu_item_id: item.id, quantity: 2 }] };
      assert.equal((await request('orders', 201, actor, cart, 'normal')).total, 246.9);
      await request('orders', 404, buyer, { ...body, restaurant_id: shopId }, 'cross');
    }
  }
});

test('disabling evaluation invalidates issued evaluation tokens', async () => {
  process.env.ENABLE_EVAL = 'false';
  await request('eval/actors', 404, null, batch);
  await request('orders', 401, buyer, body, 'disabled');
});
