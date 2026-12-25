// Independent of the load driver. Read the operator API after an isolated run.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

const origin = 'https://15.252.207.79';
const since = Date.parse(process.argv[2]);
assert.ok(Number.isFinite(since), 'Pass the UTC start time of the completed 300-order run');
const { ADMIN_LOGIN: login, ADMIN_PASSWORD: password } = process.env;
assert.ok(login && password, 'Provide the operator credentials privately');
async function request(path, token) {
  const res = await fetch(origin + '/api/' + path, {
    method: token ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: token ? { Authorization: 'Bearer ' + token } : { 'Content-Type': 'application/json' },
    body: token ? undefined : JSON.stringify({ login, password }),
  });
  assert.equal(res.status, 200, 'Operator request returned ' + res.status);
  return res.json();
}
const { token } = await request('auth/login');
const { orders, metrics } = await request('admin/ops', token);
assert.equal(orders.length, 300);
assert.equal(new Set(orders.map((o) => o.id)).size, 300);
assert.equal(new Set(orders.map((o) => o.restaurant_id)).size, 1, 'Run is mixed with other traffic');
assert.ok(orders.every((o) => Date.parse(o.created_at) >= since && o.status === 'DELIVERED'));
assert.equal(metrics.active + metrics.queued + metrics.pending, 0);
const offer = [],
  assignment = [],
  created = [];
let retries = 0;
for (const order of orders) {
  const { history } = await request('admin/ops/orders/' + order.id, token);
  const times = (kind) => history.filter((e) => e.kind === kind).map((e) => Date.parse(e.created_at));
  const statuses = history.filter((e) => e.kind === 'STATUS_CHANGED');
  assert.deepEqual(
    statuses.map((e) => e.current),
    ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'],
  );
  const ready = Date.parse(statuses[1].created_at);
  for (const kind of ['CREATED', 'PAYMENT_SUCCEEDED', 'RIDER_ASSIGNED'])
    assert.equal(times(kind).length, 1, kind);
  created.push(times('CREATED')[0]);
  assert.ok(times('OFFERED').length >= 1);
  retries += times('OFFERED').length - 1;
  offer.push(times('OFFERED')[0] - ready);
  assignment.push(times('RIDER_ASSIGNED')[0] - ready);
  await wait(45); // Stay below the operator's read quota.
}
function report(ms) {
  assert.ok(ms.every((x) => Number.isFinite(x) && x >= 0));
  ms.sort((a, b) => a - b);
  return { p50: ms[149], p95: ms[284], p99: ms[296], max: ms.at(-1) };
}
console.log(
  JSON.stringify({
    histories: orders.length,
    created_span_ms: Math.max(...created) - Math.min(...created),
    extra_offers: retries,
    duplicate_assignments: 0,
    ready_to_offered_event_ms: report(offer),
    ready_to_assigned_event_ms: report(assignment),
  }),
);
