const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const { createApp } = require('../dist/app');
const { Tokens } = require('../dist/auth');
const { Simulation } = require('../dist/ops/simulation');
const testing = process.argv[2] === 'test';
const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run dashboard');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';
process.env.ENABLE_OPS_SIMULATION = 'true';
process.env.ENABLE_GROQ = String(!testing && process.argv.includes('--groq'));
if (process.env.ENABLE_GROQ !== 'true') delete process.env.GROQ_API_KEY;

async function start() {
  const app = await createApp();
  const pool = new Pool({ connectionString: url });
  const password = randomBytes(24).toString('hex');
  const hash = await require('argon2').hash(password);
  const { id } = (
    await pool.query(
      "INSERT INTO actors(role,login,password_hash) VALUES ('admin','operator',$1) RETURNING id",
      [hash],
    )
  ).rows[0];
  await pool.end();
  // Exists only in this disposable test process, never in the production entrypoint.
  let first = true;
  app.use('/ops/local-session', (req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    if (
      req.method !== 'POST' ||
      req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== host ||
      req.headers.origin !== 'http://' + host ||
      req.headers['x-tomato-demo'] !== '1'
    )
      return res.sendStatus(403);
    if (first) app.get(Simulation).start('city', req.socket.localPort);
    first = false;
    res.set('Cache-Control', 'no-store').json({ token: app.get(Tokens).issue(id, 'admin') });
  });
  await app.listen(testing ? 0 : Number(process.env.DASHBOARD_PORT || 3100), '127.0.0.1');
  const { GROQ_API_KEY, JWT_SECRET, PAYMENT_WEBHOOK_SECRET, ...workerEnv } = process.env;
  const workers = [1, 2].map(() => {
    const child = spawn(process.execPath, ['dist/dispatch/main.js'], { stdio: 'inherit', env: workerEnv });
    return { child, exit: once(child, 'exit') };
  });
  try {
    const page = (await app.getUrl()) + '/ops/';
    console.log('Open ' + page);
    if (testing) await require('./dashboard-browser.cjs')(page, password);
    else await Promise.race(['SIGINT', 'SIGTERM'].map((s) => once(process, s)));
  } finally {
    for (const w of workers) w.child.kill('SIGTERM');
    await Promise.all(workers.map((w) => w.exit));
    await app.close();
  }
}
void start();
