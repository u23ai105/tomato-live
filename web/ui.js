import './ui.css';
import {
  LayoutDashboard,
  ClipboardList,
  Motorbike,
  MessagesSquare,
  BookOpen,
  ArrowUpRight,
  Play,
  Pause,
  ArrowRight,
  X,
  Package,
  CheckCheck,
  Timer,
  CheckCircle2,
  Store,
  Route,
  Radio,
  Clock3,
  Wallet,
  Send,
  MapPin,
  Activity,
  Utensils,
} from 'lucide';
import { createFleet } from './fleet';
import { $, icon, escape, short, clock, label, active, attributes, availability, tones } from './shared';

const tabs = [
  ['Overview', LayoutDashboard],
  ['Orders', ClipboardList],
  ['Riders', Motorbike],
  ['Queue', Radio],
  ['AI Support', MessagesSquare],
];
const statusColors = {
  PLACED: 'violet',
  ACCEPTED: 'blue',
  READY: 'orange',
  PICKED_UP: 'blue',
  DELIVERED: 'green',
  CANCELLED: 'coral',
};
const actions = {
  CREATED: ['Order placed', Package, 'violet'],
  PAYMENT_SUCCEEDED: ['Payment received', Wallet, 'green'],
  ACCEPTED: ['Restaurant accepted', Store, 'blue'],
  READY: ['Ready for pickup', Utensils, 'orange'],
  OFFERED: ['Offer sent', Send, 'violet'],
  RIDER_ASSIGNED: ['Rider assigned', Motorbike, 'blue'],
  PICKED_UP: ['Order picked up', Package, 'blue'],
  DELIVERED: ['Order delivered', CheckCircle2, 'green'],
  BATCH_PLANNED: ['Shared route planned', Route, 'violet'],
  OFFER_EXPIRED: ['Offer expired', Clock3, 'coral'],
};
document.querySelectorAll('.brand').forEach(
  (el) =>
    (el.innerHTML = `<svg viewBox="0 0 40 40" width="36" height="36" aria-hidden="true">
<path fill="#ec392c" d="M20 9C9 4 1 12 2 22c1 10 9 16 18 16s17-6 18-16C39 12 31 4 20 9Z"/>
<path fill="#198855" d="M18 8Q16 3 10 3q6-1 10 3Q23 0 30 1l-6 6q7-1 10 4-8-2-11 0l-3 6-3-6q-6-2-10 0 4-5 11-3"/>
<path d="M8 22q0-4 3-6" stroke="white" stroke-width="2.6" stroke-linecap="round" fill="none"/></svg>Tomato<span>Live</span>`),
);
$('tabs').innerHTML = tabs
  .map(([name, i], n) => `<button data-tab="${n}">${icon(i)}${name}</button>`)
  .join('');
$('docs').innerHTML = icon(BookOpen, 16) + 'API docs' + icon(ArrowUpRight, 14);
$('logout').textContent = 'AD';
$('all').innerHTML = 'View all ' + icon(ArrowRight, 15);
$('close').innerHTML = icon(X, 19);
$('close').onclick = () => $('modal').close();
$('modal').onclick = (e) => {
  if (e.target === $('modal')) $('modal').close();
};
const symbol = (i, c = '') => `<span class="symbol ${c}">${icon(i, 18)}</span>`;
const badge = (name, color) => `<span class="badge ${color}">${escape(name)}</span>`;
const status = (s) => badge(label(s), statusColors[s]);
const empty = (text) => `<div class="empty">${icon(Activity, 23)}${text}</div>`;
let token,
  tab = 0,
  data,
  fleet,
  paused = false,
  history = [],
  timer,
  detailId,
  notification;
const root = '/api/admin/ops';
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(notification);
  notification = setTimeout(() => ($('toast').hidden = true), 4000);
}
function logout(message = '') {
  token = null;
  clearTimeout(timer);
  $('modal').close();
  $('panel').replaceChildren();
  if (document.querySelector('.mapBox.large')) $('expand').click();
  $('console').hidden = true;
  $('login').hidden = false;
  $('access').reset();
  $('authError').textContent = message;
  history = [];
  data = null;
  paused = false;
  $('feed').replaceChildren();
  $('support').replaceChildren();
}
async function request(path, body) {
  const current = token;
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    headers: {
      'Content-Type': 'application/json',
      ...(current ? { Authorization: 'Bearer ' + current } : {}),
    },
  });
  if (current !== token) throw new Error('Session changed');
  if (res.status === 401 && current && path === root)
    logout('Session expired. Sign in again or reload the local demo.');
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || 'Request failed');
  return json;
}
$('logout').onclick = () => logout();
$('access').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const auth = await request('/api/auth/login', Object.fromEntries(new FormData(e.target)));
    if (auth.role !== 'admin') throw new Error('An administrator account is required.');
    enter(auth.token);
  } catch (err) {
    logout(err.message);
  }
};
function enter(jwt) {
  token = jwt;
  $('access').reset();
  $('login').hidden = true;
  $('console').hidden = false;
  $('run').hidden = true;
  select(0);
  refresh();
}
async function boot() {
  if (location.hostname === '127.0.0.1') {
    try {
      const res = await fetch('/ops/local-session', { method: 'POST', headers: { 'X-Tomato-Demo': '1' } });
      if (res.ok) return enter((await res.json()).token);
    } catch {}
  }
  logout();
}
function select(index) {
  tab = index;
  [...$('tabs').children].forEach((b, n) => b.classList.toggle('active', n === index));
  $('title').textContent = ['Dispatch overview', 'Orders', 'Rider fleet', 'Dispatch queue', 'AI support'][
    tab
  ];
  $('overview').hidden = tab !== 0;
  $('listing').hidden = tab === 4;
  $('support').hidden = tab !== 4;
  $('find').value = '';
  $('find').hidden = $('filter').hidden = tab === 0;
  $('all').hidden = tab !== 0;
  $('filter').hidden = tab === 0 || tab === 3;
  $('filter').innerHTML =
    '<option value="">All statuses</option>' +
    (tab === 2 ? ['On delivery', 'Idle', 'Reserved'] : Object.keys(statusColors))
      .map((s) => `<option value="${s}">${label(s)}</option>`)
      .join('');
  $('tableTitle').textContent = [
    'Recent orders',
    'Order activity',
    'Online riders',
    'Waiting for assignment',
    '',
  ][tab];
  if (tab === 4) support();
  if (data) render();
  window.scrollTo(0, 0);
}
$('all').onclick = () => select(1);
$('find').oninput = $('filter').onchange = () => data && table();
$('pause').onclick = () => {
  paused = !paused;
  feed();
};
function eventRow(e) {
  const key = e.kind === 'STATUS_CHANGED' ? e.current : e.kind;
  const [title, i, c] = actions[key] || [label(key), Activity, 'coral'];
  return `<button class="event" data-order="${e.order_id}">${symbol(i, c)}<span>${title}<small>Order ${short(e.order_id)}</small></span><time>${clock(e.created_at)}</time></button>`;
}
function feed() {
  $('pause').innerHTML = icon(paused ? Play : Pause, 16);
  $('pause').title = paused ? 'Resume feed' : 'Pause feed';
  $('pause').setAttribute('aria-label', $('pause').title);
  if (!paused && data)
    $('feed').innerHTML = data.feed.map(eventRow).join('') || empty('Waiting for order activity');
}
function spark(key) {
  const values = history.map((m) => m[key]).filter((n) => n != null);
  if (values.length < 2) return '';
  const min = Math.min(...values),
    max = Math.max(...values);
  const pts = values
    .map((n, i) =>
      [(i * 100) / (values.length - 1), max === min ? 21 : 34 - ((n - min) * 29) / (max - min)].join(','),
    )
    .join(' ');
  return `<svg class="spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-label="Last ${values.length} samples">
  <defs><linearGradient id="${key}" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".18"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
  <polygon points="0,40 ${pts} 100,40" fill="url(#${key})"/><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`;
}
function metrics() {
  const m = data.metrics;
  const card = (
    key,
    i,
    c,
    name,
    value,
    description,
  ) => `<article class="box metric ${c}"><div class="line">${symbol(i)}${name}</div>
    <strong>${value}</strong><small>${description}</small>${spark(key)}</article>`;
  $('metrics').innerHTML =
    card(
      'active',
      Package,
      'coral',
      'Active orders',
      m.active,
      m.queued + ' queued · ' + m.pending + ' offers',
    ) +
    card(
      'online',
      Motorbike,
      'green',
      'Riders online',
      m.online,
      data.riders.filter((r) => r.active).length + ' on delivery' + (m.online > 500 ? ' in view' : ''),
    ) +
    card(
      'p95',
      Timer,
      'blue',
      'Dispatch p95',
      m.p95 === null ? '—' : m.p95 < 1000 ? m.p95 + ' ms' : (m.p95 / 1000).toFixed(1) + ' s',
      'First offer · 1h',
    ) +
    card('delivered', CheckCheck, 'violet', 'Delivered', m.delivered, 'Today · IST');
  $('stats').textContent = `Last hour · ${m.batches} shared routes · ${m.surge} surge decisions`;
}
function table() {
  const riders = tab === 2,
    q = $('find').value.toLowerCase().replace('#', '').trim(),
    f = $('filter').value;
  if (tab === 1)
    $('tableTitle').textContent =
      data.orders.length === 300 ? 'Order activity · first 300' : 'Order activity';
  if (tab === 2)
    $('tableTitle').textContent = data.metrics.online > 500 ? 'Online riders · first 500' : 'Online riders';
  if (tab === 3) {
    $('tableTitle').textContent =
      data.queue.length === 300 ? 'Waiting for assignment · first 300' : 'Waiting for assignment';
    return queue(q);
  }
  const headers = riders
    ? ['Rider', 'Status', 'Active', 'Reserved', 'Capacity', 'Route version', 'Last ping']
    : ['Order', 'Status', 'Restaurant', 'Rider', 'Dispatch', 'Total', 'Created'];
  $('columns').innerHTML = '<tr>' + headers.map((h) => '<th>' + h + '</th>').join('') + '</tr>';
  const rows = (riders ? data.riders : data.orders)
    .filter(
      (x) =>
        (!f || (riders ? availability(x) : x.status) === f) &&
        [x.id, x.rider_id, x.restaurant_id].some((v) => v?.includes(q)),
    )
    .slice(0, tab === 0 ? 6 : 500);
  $('rows').innerHTML =
    rows
      .map((x) => {
        const cells = riders
          ? [
              badge(availability(x), tones[availability(x)]),
              x.active,
              x.reserved,
              x.capacity,
              x.route_version,
              clock(x.seen_at),
            ]
          : [
              status(x.status),
              short(x.restaurant_id),
              short(x.rider_id) + (x.offer_state === 'PENDING' ? ' · offered' : ''),
              label(x.decision?.reason),
              '₹' + (x.total_paise / 100).toFixed(2),
              clock(x.created_at),
            ];
        return `<tr data-${riders ? 'rider' : 'order'}="${x.id}"><td><button>${short(x.id)}</button></td>${cells.map((c) => '<td>' + c + '</td>').join('')}</tr>`;
      })
      .join('') ||
    `<tr><td colspan="7">${empty('No matching ' + (riders ? 'riders' : 'orders'))}</td></tr>`;
}
function queue(query) {
  const now = Date.parse(data.metrics.observed_at);
  const rows = data.queue.filter((x) => x.id.includes(query) || x.rider_id?.includes(query));
  $('columns').innerHTML =
    '<tr><th>Order</th><th>Stage</th><th>Ready for</th><th>Rider</th><th>Offer expires</th><th>Attempts</th><th>Next search</th></tr>';
  $('rows').innerHTML =
    rows
      .map((x) => {
        const seconds = (at) => Math.max(0, Math.ceil((Date.parse(at) - now) / 1000));
        const stage = x.expires_at
          ? seconds(x.expires_at)
            ? badge('Offer pending', 'blue')
            : badge('Awaiting expiry worker', 'coral')
          : seconds(x.lease_until) > 0
            ? badge('Searching', 'green')
            : badge('Queued', 'orange');
        return `<tr data-order="${x.id}"><td><button>${short(x.id)}</button></td><td>${stage}</td>
      <td>${Math.floor((now - Date.parse(x.ready_at)) / 1000)}s</td><td>${short(x.rider_id)}</td>
      <td>${x.expires_at ? seconds(x.expires_at) + 's' : '—'}</td><td>${x.attempts ?? '—'}</td><td>${x.due_at ? (seconds(x.due_at) ? 'In ' + seconds(x.due_at) + 's' : 'Due') : '—'}</td></tr>`;
      })
      .join('') ||
    `<tr><td colspan="7">${empty(query ? 'No matching jobs' : 'No orders waiting for assignment')}</td></tr>`;
}
function dialog(title, content) {
  detailId = null;
  $('modalTitle').textContent = title;
  $('panel').innerHTML = content;
  if (!$('modal').open) $('modal').showModal();
  $('modal').scrollTop = 0;
}
function rider(id) {
  const r = data.riders.find((x) => x.id === id);
  if (!r) return toast('Rider is offline');
  const tasks = data.orders.filter((x) => x.rider_id === id && active(x));
  dialog(
    'Rider ' + short(id),
    badge(availability(r), tones[availability(r)]) +
      attributes([
        ['Active orders', r.active],
        ['Reserved slots', r.reserved],
        ['Capacity', r.capacity],
        ['Last ping', clock(r.seen_at) + ' IST'],
        ['Route version', r.route_version],
      ]) +
      '<h3>Workload at ' +
      clock(data.metrics.observed_at) +
      '</h3>' +
      (tasks
        .map(
          (x) =>
            `<button data-order="${x.id}" class="option">${short(x.id)} ${status(x.status)} ${label(x.offer_state)}</button>`,
        )
        .join('') || '<p>No active orders in view.</p>'),
  );
}
async function order(id) {
  dialog('Order ' + short(id), '<p>Loading order…</p>');
  detailId = id;
  await updateDetail(id);
}
async function updateDetail(id) {
  try {
    const {
      tracking: t,
      history: events,
      stops,
      decision: d,
      attempts,
    } = await request(root + '/orders/' + id);
    if (id !== detailId || !$('modal').open) return;
    const eta = t.stale
      ? 'Location stale'
      : t.eta_seconds === null
        ? '—'
        : t.eta_seconds === 0
          ? 'Delivered'
          : Math.ceil(t.eta_seconds / 60) + ' min';
    $('panel').innerHTML =
      `<div class="line">${status(t.status)} ${data.simulation.demo_orders.includes(id) ? '<button class="soft" data-ask="' + id + '">Ask AI support</button>' : ''}</div>` +
      attributes([
        ['Rider', short(t.rider_id)],
        ['ETA', eta],
        ['Last ping', t.location ? clock(t.location.seen_at) : '—'],
      ]) +
      (d
        ? '<h3>Dispatch decision</h3>' +
          attributes([
            ['Policy', label(d.reason)],
            ['Outcome', label(d.outcome)],
            ['Search attempts', attempts],
            ['Search radius', d.radius + ' m'],
            ['Local demand', d.demand],
            ['Free slots nearby', d.slots],
            ['Pickup distance', d.pickup_metres == null ? '—' : Math.round(d.pickup_metres) + ' m'],
            ['Skipped riders', d.skipped],
          ])
        : '') +
      (stops.length
        ? '<h3>Remaining route</h3>' +
          attributes(stops.map((x, i) => [i + 1 + '. ' + label(x.kind), short(x.order_id)]))
        : '') +
      '<div class="rule"></div><h3>Order timeline · IST</h3>' +
      attributes(
        events.map((e) => [clock(e.created_at), label(e.kind === 'STATUS_CHANGED' ? e.current : e.kind)]),
      );
  } catch (err) {
    if (id === detailId) $('panel').textContent = err.message;
  }
}
function support() {
  $('support').innerHTML = `<section class="box pad"><h2>Ask about a demo order</h2>
    <p>Questions run as the simulated customer. The order service supplies the answer.</p>
    <label>Order<select id="sample"></select></label>
    <div class="line"><button class="soft" data-question>Where is my order?</button><button class="soft" data-question>Why is it late?</button></div>
    <form id="ask" class="line"><input required maxlength="500" aria-label="Question" placeholder="Ask a question…" id="question">
      <button class="red">${icon(Send, 15)} Ask</button></form><div id="answer" hidden role="status"></div></section>
    <section class="box pad"><h2>Delay analysis</h2><p>Active orders · up to 100 results</p><div id="delays"></div></section>`;
  $('sample').onchange = () => ($('answer').hidden = true);
  $('ask').onsubmit = async (e) => {
    e.preventDefault();
    const id = $('sample').value,
      box = $('answer');
    if (!id) return;
    box.hidden = false;
    box.textContent = 'Checking the order…';
    const buttons = $('support').querySelectorAll('button:not([data-order])');
    buttons.forEach((b) => (b.disabled = true));
    try {
      const result = await request(root + '/orders/' + id + '/ask', { question: $('question').value });
      const t = result.trace;
      box.innerHTML =
        escape(result.answer) +
        '<div class="rule"></div><h3>Tool trace</h3>' +
        attributes([
          ['Order', short(id)],
          ['Tool', t.tool ?? 'Clarification'],
          ['Router', t.mode === 'groq' ? 'Groq' : 'Local'],
          ['Latency', t.latency_ms + ' ms'],
          ...(t.reason ? [['Routing note', t.reason]] : []),
          ...(result.status
            ? [
                ['Observed', clock(result.timestamp) + ' IST'],
                ['Status', label(result.status)],
              ]
            : []),
          ...(result.delay ? [['Delay reason', label(result.delay.reason)]] : []),
        ]);
    } catch (err) {
      box.textContent = err.message;
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  };
  $('support')
    .querySelectorAll('[data-question]')
    .forEach(
      (b) =>
        (b.onclick = () => {
          $('question').value = b.textContent;
          $('ask').requestSubmit();
        }),
    );
}
async function updateSupport() {
  const sample = $('sample'),
    delays = $('delays');
  const ids = data.simulation.demo_orders;
  if ([...sample.options].map((o) => o.value).join() !== ids.join() || !sample.length) {
    const selected = sample.value;
    sample.innerHTML =
      ids.map((id) => `<option value="${id}">Order ${short(id)}</option>`).join('') ||
      '<option value="">Run a simulation to ask questions</option>';
    if (ids.includes(selected)) sample.value = selected;
    else $('answer').hidden = true;
  }
  if (!ids.length || sample.disabled)
    $('support')
      .querySelectorAll('input,select,button:not([data-order])')
      .forEach((b) => (b.disabled = !ids.length));
  try {
    const { orders } = await request('/api/admin/delays');
    delays.innerHTML =
      orders
        .sort(
          (a, b) => Number(a.reason === 'NO_CONFIRMED_DELAY') - Number(b.reason === 'NO_CONFIRMED_DELAY'),
        )
        .map(
          (o) =>
            `<button class="event" data-order="${o.order_id}">${symbol(Clock3, o.reason === 'NO_CONFIRMED_DELAY' ? 'green' : 'orange')}<span>${short(o.order_id)} · ${label(o.reason)}<small>${label(o.stage)} · ${o.stage_seconds}s</small></span></button>`,
        )
        .join('') || empty('No active orders');
  } catch (err) {
    delays.textContent = err.message;
  }
}
const scenarios = [
  ['city', 'City deliveries', '20 orders · 14 riders · 5 restaurants', MapPin],
  ['batch', 'Shared route', '2 nearby deliveries · 1 rider', Route],
  ['surge', 'Demand surge', '8 orders · 4 riders outside 3 km', Radio],
];
$('run').onclick = () => {
  const s = data.simulation;
  if (s.running) {
    dialog(
      scenarios.find((x) => x[0] === s.scenario)[1],
      `<h3>${s.completed} of ${s.total} delivered</h3>
      <p>Finish early to stop creating orders and accelerate remaining trips. Existing orders will still go through dispatch and delivery.</p>
      <button class="red" data-scenario="finish" ${s.draining ? 'disabled' : ''}>${s.draining ? 'Finishing…' : 'Finish early'}</button>`,
    );
  } else {
    dialog(
      'Run simulation',
      '<p>Choose a scenario. Each one creates orders and moves riders through the live API.</p>' +
        scenarios
          .map(
            ([name, title, description, i]) =>
              `<button data-scenario="${name}" class="option">${symbol(i, 'coral')}<span>${title}<small>${description}</small></span></button>`,
          )
          .join(''),
    );
  }
};
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-tab],[data-order],[data-rider],[data-scenario],[data-ask]');
  if (!el) return;
  const { tab, order: id, rider: rid, scenario, ask } = el.dataset;
  if (tab != null) select(Number(tab));
  if (id) order(id);
  if (rid) rider(rid);
  if (ask) {
    $('modal').close();
    select(4);
    $('sample').value = ask;
  }
  if (scenario) {
    $('modal').close();
    try {
      data.simulation = await request(
        root + '/simulation' + (scenario === 'finish' ? '/finish' : ''),
        scenario === 'finish' ? {} : { scenario },
      );
      render();
    } catch (err) {
      toast(err.message);
    }
  }
});
function render() {
  const s = data.simulation;
  $('run').hidden = !s.enabled || s.failed;
  $('run').innerHTML = s.running
    ? icon(Activity) + `${s.draining ? 'Finishing' : 'Running'} · ${s.completed}/${s.total}`
    : icon(Play, 15) + 'Run simulation';
  $('notice').hidden = !s.failed;
  $('notice').textContent = s.failed
    ? 'Simulation stopped unexpectedly. Check the workers and restart the disposable database.'
    : '';
  if (tab === 0) {
    metrics();
    feed();
    fleet ??= createFleet();
    fleet(data);
  }
  if (tab === 4) return updateSupport();
  table();
}
async function refresh() {
  const session = token;
  try {
    const next = await request(root);
    if (data?.simulation.running && !next.simulation.running && !next.simulation.failed)
      toast(next.simulation.completed + ' orders delivered');
    data = next;
    history.push(data.metrics);
    if (history.length > 45) history.shift();
    $('live').className = '';
    $('live').textContent = 'Live';
    $('time').textContent = clock(data.metrics.observed_at) + ' IST';
    await render();
    if (detailId && $('modal').open) await updateDetail(detailId);
  } catch (err) {
    $('live').className = 'off';
    $('live').textContent = 'Reconnecting';
    $('notice').hidden = false;
    $('notice').textContent = err.message + ' · Retrying in 2 seconds';
  } finally {
    if (session === token) timer = setTimeout(refresh, 2000);
  }
}
boot();
