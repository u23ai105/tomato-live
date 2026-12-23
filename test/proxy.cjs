const assert = require('node:assert/strict');
const { PROXY_URL, TEST_TOKEN, TEST_ORDER } = process.env;
const url = PROXY_URL + '/api/orders/' + TEST_ORDER;
const headers = { Authorization: 'Bearer ' + TEST_TOKEN };
async function check() {
  const res = await fetch(url+'/track',{headers,signal:AbortSignal.timeout(5000)});
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-type'),/text\/event-stream/);
  const reader = res.body.getReader();
  let content = '';
  while (!content.includes('PLACED')) {
    const part = await reader.read();
    assert.ok(!part.done);
    content += Buffer.from(part.value).toString();
  }
  await reader.cancel();
  const replies = await Promise.all(Array.from({length:12},(_,i)=>
    fetch(PROXY_URL+'/api/health',{headers:{'X-Forwarded-For':'192.0.2.'+i}})));
  const denied = replies.find(r=>r.status===429);
  assert.ok(denied);
  assert.equal(denied.headers.get('Retry-After'),'1');
  assert.equal((await denied.json()).error.code,'TOO_MANY_REQUESTS');
  console.log('TLS proxy delivered live SSE and rejected a burst with JSON 429 and Retry-After');
}
void check();
