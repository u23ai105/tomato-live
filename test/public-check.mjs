// Read-only checks for the walkthrough. No AWS access, authentication or synthetic orders.
import assert from 'node:assert/strict';
const origin = new URL('https://15.252.207.79');
async function check(path, expected=200) {
  const res = await fetch(new URL(path,origin),{
    redirect:'error',signal:AbortSignal.timeout(10000),credentials:'omit',
  });
  assert.equal(res.status,expected,path+' returned HTTP '+res.status);
  console.log(res.status,path);
  if(path.startsWith('/api/')){
    assert.match(res.headers.get('cache-control')??'',/no-store/);
    assert.equal(res.headers.has('x-powered-by'),false);
  }
  return res;
}
assert.match(await (await check('/docs')).text(),/swagger-ui/i);
const {paths} = await (await check('/docs-json')).json();
const required = {
  post: ['/orders','/orders/{id}/status','/riders/{id}/location','/riders/{id}/offers/{offerId}/accept',
    '/eval/actors','/payments/webhook','/support/ask'],
  get: ['/orders/{id}','/orders/{id}/track','/riders/{id}/offers','/health','/health/ready'],
};
for (const [method,routes] of Object.entries(required)) {
  for (const route of routes) {
    const op=paths['/api'+route]?.[method];
    assert.ok(op,method+' '+route+' missing');
    const content=(op.responses[200]??op.responses[201])?.content;
    const type=route.endsWith('/track')?'text/event-stream':'application/json';
    assert.ok(content?.[type]?.schema,route+' response schema missing');
    assert.ok(op.responses[429]?.headers?.['Retry-After'],route+' retry information missing');
  }
}
assert.equal((await (await check('/api/health')).json()).status,'ok');
assert.equal((await (await check('/api/health/ready')).json()).status,'ready');
assert.ok((await (await check('/api/admin/ops',401)).json()).error.code);
await (await check('/ops/')).text();
console.log('Public contract, dispatch readiness and operator access check passed');
