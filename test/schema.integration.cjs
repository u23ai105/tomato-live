const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../dist/db/migrate');
const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== "127.0.0.1") throw new Error("Use npm run test:db");
const pool = new Pool({ connectionString: url });
const query = (sql, ...params) => pool.query(sql, params);
const id = async (...args) => (await query(...args)).rows[0].id;
let customer, restaurant, rider, other, order;

before(async () => {
  await applyMigrations(pool);
  await applyMigrations(pool);
  const actor = role => id('INSERT INTO actors(role) VALUES ($1) RETURNING id', role);
  customer = await actor('customer');
  restaurant = await actor('restaurant');
  rider = await actor('rider');
  other = await actor('rider');
  await query('INSERT INTO riders(id,capacity) VALUES ($1,1),($2,1)', rider, other);
  await query("INSERT INTO restaurants(id,pickup) VALUES ($1,'POINT(72 21)')", restaurant);
  order = await id(`INSERT INTO orders(customer_id, restaurant_id, total_paise, dropoff, status, ready_at)
    VALUES ($1,$2,24999,'POINT(72.01 21)','READY',now()) RETURNING id`, customer, restaurant);
});
after(() => pool.end());

test('role and amount checks, payment replay and creation key scope', async () => {
  await assert.rejects(query('INSERT INTO riders(id,capacity) VALUES ($1,1)', customer), { code: '23503' });
  const pay = (event, amount) => query('INSERT INTO payments(event_id,order_id,amount_paise) VALUES ($1,$2,$3)', event, order, amount);
  await assert.rejects(pay('evt', 24998), { code: '23503' });
  await pay('evt', 24999);
  await assert.rejects(pay('evt', 24999), { code: '23505' });
  await assert.rejects(pay('evt2', 24999), { code: '23505' });
  const create = () => query(`INSERT INTO creation_keys(customer_id,key,request_hash,order_id,response)
    VALUES ($1,'key','hash',$2,'{}')`, customer, order);
  await create();
  await assert.rejects(create(), { code: '23505' });
});

test('PostGIS radius search excludes distant riders', async () => {
  await query("INSERT INTO rider_locations(rider_id,position) VALUES ($1,'POINT(72.001 21)'),($2,'POINT(73 21)')", rider, other);
  const result = await query('SELECT rider_id FROM rider_locations, restaurants WHERE ST_DWithin(position,pickup,3000)');
  assert.deepEqual(result.rows, [{ rider_id: rider }]);
});

test('competing reservations cannot exceed one slot', async () => {
  const reserve = () => query('UPDATE riders SET reserved=reserved+1 WHERE id=$1 AND reserved+active<capacity', rider);
  const results = await Promise.all(Array.from({length: 10}, reserve));
  assert.equal(results.reduce((sum, r) => sum + r.rowCount, 0), 1);
  await assert.rejects(query('UPDATE riders SET active=1 WHERE id=$1', rider), { code: '23514' });
  await query('UPDATE riders SET reserved=0 WHERE id=$1', rider);
});

test('two riders race, acceptance at deadline fails and accepted offer excludes replacements', async () => {
  const offer = who => query(`INSERT INTO offers(order_id,rider_id,offered_at,expires_at,route_version)
    VALUES ($1,$2,now(),now()+interval '30 seconds',0)`, order, who);
  const results = await Promise.allSettled([offer(rider), offer(other)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.constraint, 'one_live_claim');
  await assert.rejects(query("UPDATE offers SET state='ACCEPTED',accepted_at=expires_at"), { code: '23514' });
  await query("UPDATE offers SET state='ACCEPTED',accepted_at=clock_timestamp()");
  await assert.rejects(offer(other), { constraint: 'one_live_claim' });
});

test('dispatch deduplication, lease pairing and append-only history', async () => {
  const enqueue = () => query("INSERT INTO dispatch_jobs(order_id,kind) VALUES ($1,'DISPATCH')", order);
  await enqueue();
  await assert.rejects(enqueue(), { constraint: 'one_dispatch' });
  await assert.rejects(query('UPDATE dispatch_jobs SET claim_token=gen_random_uuid()'), { code: '23514' });
  await query("INSERT INTO order_events(order_id,kind) VALUES ($1,'READY')", order);
  await assert.rejects(query('DELETE FROM order_events'), /append-only/);
});

test('a conflicting offer rolls back the provisional rider reservation', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE riders SET reserved=reserved+1 WHERE id=$1', [other]);
    await assert.rejects(client.query(`INSERT INTO offers(order_id,rider_id,offered_at,expires_at,route_version)
      VALUES ($1,$2,now(),now()+interval '30 seconds',0)`, [order, other]), { constraint: 'one_live_claim' });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.equal((await query('SELECT reserved FROM riders WHERE id=$1', other)).rows[0].reserved, 0);
});

test('database clock rejects a request that waits on a lock past expiry', { timeout: 10000 }, async () => {
  const second = await id(`INSERT INTO orders(customer_id,restaurant_id,total_paise,dropoff,status,ready_at)
    VALUES ($1,$2,100,'POINT(72 21)','READY',now()) RETURNING id`, customer, restaurant);
  const holder = await pool.connect();
  const waiter = await pool.connect();
  try {
    const offer = await id(`INSERT INTO offers(order_id,rider_id,offered_at,expires_at,route_version)
      VALUES ($1,$2,now()-interval '29 seconds',now()+interval '1 second',0) RETURNING id`, second, rider);
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM offers WHERE id=$1 FOR UPDATE', [offer]);
    await waiter.query('BEGIN');
    const waiting = waiter.query('SELECT id FROM offers WHERE id=$1 FOR UPDATE', [offer]);
    await holder.query('SELECT pg_sleep(1.1)');
    await holder.query('COMMIT');
    await waiting;
    const stale = await waiter.query('SELECT now() < expires_at AS valid FROM offers WHERE id=$1', [offer]);
    assert.equal(stale.rows[0].valid, true);
    const change = await waiter.query(`UPDATE offers SET state='ACCEPTED',accepted_at=clock_timestamp()
      WHERE id=$1 AND state='PENDING' AND expires_at>clock_timestamp()`, [offer]);
    assert.equal(change.rowCount, 0);
  } finally {
    await holder.query('ROLLBACK');
    await waiter.query('ROLLBACK');
    holder.release();
    waiter.release();
  }
});
