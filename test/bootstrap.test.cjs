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

test('readiness fails closed without a DB and never returns internals', async t=>{
  const prior=process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  t.after(()=>{if(prior!==undefined) process.env.DATABASE_URL=prior;});
  const app=await createApp();
  t.after(()=>app.close());
  await app.listen(0,'127.0.0.1');
  const res=await fetch(await app.getUrl()+'/api/health/ready');
  assert.equal(res.status,503);
  assert.deepEqual(await res.json(),{error:{code:'NOT_READY',message:'Dispatch unavailable'}});
  assert.match(res.headers.get('cache-control'),/no-store/);
  assert.equal(res.headers.get('x-powered-by'),null);
});

test('default ignores forwarded headers and one trusted hop reads only the nearest address', async t=>{
  const prior=process.env.TRUSTED_PROXY;
  t.after(()=>{if(prior===undefined) delete process.env.TRUSTED_PROXY; else process.env.TRUSTED_PROXY=prior;});
  for(const [config,expected] of [['','127.0.0.1'],['1','192.0.2.30']]){
    process.env.TRUSTED_PROXY=config;
    const app=await createApp();
    t.after(()=>app.close());
    app.use('/test-ip',(req,res)=>res.json({ip:req.ip}));
    await app.listen(0,'127.0.0.1');
    const res=await fetch(await app.getUrl()+'/test-ip',{headers:{'X-Forwarded-For':'192.0.2.10, 192.0.2.30'}});
    assert.equal((await res.json()).ip,expected);
  }
});

test('Swagger documents checkout alternatives, evaluator responses, retry errors and SSE', async t=>{
  const app=await createApp();
  t.after(()=>app.close());
  await app.listen(0,'127.0.0.1');
  const {paths,components}=await (await fetch(await app.getUrl()+'/docs-json')).json();
  const examples=paths['/api/orders'].post.requestBody.content['application/json'].examples;
  assert.ok(examples.evaluation.value.total && !examples.evaluation.value.items);
  assert.ok(examples.menu.value.items && !examples.menu.value.total);
  for(const path of ['/api/eval/actors','/api/payments/webhook','/api/riders/{id}/location','/api/auth/login']){
    const {responses}=paths[path].post;
    assert.ok((responses[200]??responses[201]).content['application/json'].schema);
    assert.ok(responses[429].headers['Retry-After']);
  }
  const pay=paths['/api/payments/webhook'].post;
  assert.equal(pay.responses[409].content['application/json'].schema.$ref,'#/components/schemas/ApiError');
  const track=paths['/api/orders/{id}/track'].get;
  const frame=track.responses[200].content['text/event-stream'].example;
  const sample=JSON.parse(frame.slice('data: '.length));
  for(const field of components.schemas.TrackingSnapshot.required) assert.ok(field in sample);
});
