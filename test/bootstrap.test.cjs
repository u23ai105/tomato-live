const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../dist/app');
const { runWorker } = require('../dist/dispatch/worker');

test('API exposes liveness, Swagger UI and the OpenAPI document', async t => {
  const app = await createApp();
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const get = path => fetch(url + path);
  assert.deepEqual(await (await get('/api/health')).json(), { status: 'ok' });
  assert.match(await (await get('/docs')).text(), /swagger-ui/);
  assert.ok((await (await get('/docs-json')).json()).paths['/api/health'].get);
  const missing = await get('/api/missing');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'NOT_FOUND');
});

test('shutdown finishes current work without claiming another job', async () => {
  const stop = new AbortController();
  let calls = 0;
  let finished = false;
  await runWorker(async () => {
    calls++;
    stop.abort();
    await Promise.resolve();
    finished = true;
    return true;
  }, stop.signal, assert.fail);
  assert.equal(calls, 1);
  assert.equal(finished, true);
});

test('a queue failure is reported and backoff can be interrupted', async () => {
  const stop = new AbortController();
  const failure = new Error('database unavailable');
  let reported;
  await runWorker(async () => { throw failure; }, stop.signal, error => {
    reported = error;
    stop.abort();
  });
  assert.equal(reported, failure);
});
