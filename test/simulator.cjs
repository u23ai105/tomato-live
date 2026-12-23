const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const assert = require('node:assert/strict');
const { createApp } = require('../dist/app');

const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run simulate');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';

async function run() {
  const { simulate } = await import('../scripts/simulate.mjs');
  const app = await createApp();
  // Delay one HTTP request in the disposable harness only. With a fleet-wide
  // barrier, no other rider could send its second GPS ping during this wait.
  const slow=process.env.TEST_SLOW_RIDER==='true';
  let held=false, delayed=false;
  const moved=new Set();
  if(slow) app.use((req,_res,next)=>{
    if(!delayed && req.method==='GET' && req.path.endsWith('/offers')){
      delayed=held=true;
      setTimeout(()=>{ held=false; next(); },8500);
      return;
    }
    if(held && req.method==='POST' && req.path.endsWith('/location')) moved.add(req.path);
    next();
  });
  await app.listen(0, '127.0.0.1');
  const workers = [1,2].map(()=>{
    const child=spawn(process.execPath,['dist/dispatch/main.js'],{stdio:'inherit'});
    return {child,exit:once(child,'exit')};
  });
  const db = new Pool({ connectionString:url });
  try {
    await simulate(await app.getUrl(),process.env.PAYMENT_WEBHOOK_SECRET);
    if(slow){
      assert.equal(delayed,true);
      assert.ok(moved.size>0,'One stalled offer poll blocked all other GPS pings');
      console.log(moved.size,'other riders pinged during the slow offer request');
    }
    for (const sql of [
      "SELECT id FROM orders WHERE status<>'DELIVERED'",
      'SELECT order_id FROM offers GROUP BY order_id HAVING count(*)<>1',
      'SELECT id FROM riders WHERE active+reserved<>0',
      'SELECT id FROM dispatch_jobs WHERE finished_at IS NULL',
      'SELECT offer_id FROM route_stops WHERE completed_at IS NULL',
    ]) assert.equal((await db.query(sql)).rowCount,0,sql);
    console.log('Database checks passed');
  } finally {
    for (const w of workers) w.child.kill('SIGTERM');
    await Promise.all(workers.map(w=>w.exit));
    await db.end();
    await app.close();
  }
}
void run();
