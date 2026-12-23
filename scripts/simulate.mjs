import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { track } from './track.mjs';

async function parallel(items, limit, action) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit,items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      await action(items[i],i);
    }
  }));
}

// Uses only the public HTTP contract. The local harness separately checks the DB.
export async function simulate(base, secret, args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    orders: {type:'string',default:'200'}, seconds:{type:'string',default:'0'},
    riders:{type:'string',default:'100'}, streams:{type:'string'},
  }});
  const count = Number(values.orders), fleet = Number(values.riders);
  const seconds = Number(values.seconds), streams = Number(values.streams ?? count);
  assert.ok([count,fleet,seconds,streams].every(Number.isInteger) && count>0 && count<=500 &&
    fleet>0 && fleet<=500 && count+fleet<1000 && seconds>=0 && seconds<=600 && streams>=0 && streams<=count);
  assert.ok(secret,'Set PAYMENT_WEBHOOK_SECRET');
  const url = new URL(base);
  assert.ok(url.protocol==='https:' || ['127.0.0.1','localhost'].includes(url.hostname),'Use HTTPS or loopback');
  const cancel = new AbortController();
  let requests = 0, messages = 0, movements = 0, peak = 0, finished = 0, failure;
  const states = new Map(), assignments = new Map(), listeners = [];
  const routes = new Map(), pings = Array(fleet).fill(0);
  let batches = 0;
  const api = async (path, actor, data, headers={}) => {
    requests++;
    const res = await fetch(new URL('/api'+path,url), {
      method: data ? 'POST':'GET', body:JSON.stringify(data), redirect:'error',
      signal:AbortSignal.any([cancel.signal,AbortSignal.timeout(15000)]),
      headers:{ 'Content-Type':'application/json',...headers,...(actor?{ Authorization:'Bearer '+actor.token }:{}) },
    });
    if (!res.ok) throw new Error(path+' returned HTTP '+res.status);
    return res.json();
  };
  const near = { lat:21.17, lng:72.83 };
  const dropoff = { lat:21.17025,lng:72.83 };
  const { riders, restaurants:[shop], customers } = await api('/eval/actors',null,{
    customers:count, restaurants:1, riders:fleet, rider_capacity:2, near,
  });
  const change = (id,actor,status) => api('/orders/'+id+'/status',actor,{status});
  const observe = (id,buyer) => {
    let previous;
    const task = track(new URL('/api/orders/'+id+'/track',url),buyer.token,data => {
      assert.equal(data.order_id,id);
      messages++;
      if (data.location) {
        assert.ok(Number.isFinite(data.eta_seconds));
        if (previous && (previous.lat!==data.location.lat || previous.lng!==data.location.lng)) movements++;
        previous = data.location;
      }
      if (data.status==='DELIVERED') {
        assert.equal(data.location,null);
        assert.equal(data.eta_seconds,0);
        finished++;
      }
    },cancel.signal).catch(err => { failure=err; });
    listeners.push(task);
  };
  const ping = async (r,i) => {
    const next = routes.get(r.id)?.[0];
    const position = next ? {lat:next.lat,lng:next.lng} :
      {lat:near.lat-0.00001*(1+i%10),lng:near.lng+0.00001*(1+Math.floor(i/10)+pings[i]%4)};
    await api('/riders/'+r.id+'/location',r,position);
    pings[i]++;
  };
  // Bound client concurrency without forcing every rider to wait for a whole
  // fleet's stops, GPS updates and offer receipts before polling again.
  const waiting=[];
  let slots=20;
  async function turn(fn) {
    if (slots>0) slots--;
    else await new Promise(resolve=>waiting.push(resolve));
    try { if (!cancel.signal.aborted) await fn(); }
    finally { if (waiting.length) waiting.shift()(); else slots++; }
  }
  const drivers=[];
  try {
    await parallel(riders,20,ping);
    const start = performance.now();
    const deadline = start+1000*(seconds+Math.ceil(count/fleet)*45+45);
    const healthy = () => {
      if (failure) throw failure;
      assert.ok(performance.now()<deadline,'Simulator timed out before delivery and final SSE snapshots');
    };
    const produce = parallel(customers,12,async (buyer,i) => {
      const due = start+seconds*1000*i/count;
      if (performance.now()<due) await wait(due-performance.now(),undefined,{signal:cancel.signal});
      const order = await api('/orders',buyer,{ restaurant_id:shop.id,dropoff,total:149.50 },
        { 'Idempotency-Key': randomUUID() });
      const id = order.id;
      states.set(id,'PLACED');
      if (i<streams) observe(id,buyer);
      const event = {id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:order.total}};
      const time = Math.floor(Date.now()/1000);
      const sig = createHmac('sha256',secret).update(time+'.'+JSON.stringify(event)).digest('hex');
      await api('/payments/webhook',null,event,{'X-Signature':'t='+time+',v1='+sig});
      await change(id,shop,'ACCEPTED');
      await change(id,shop,'READY');
    }).catch(err=>{ failure=err; });

    let delivered = 0;
    async function drive(rider,i) {
      const load=[];
      let nextPing=start+5000;
      await wait(Math.floor(i*1000/fleet));
      while (delivered<count && !cancel.signal.aborted) {
        healthy();
        const tick = performance.now();
        await turn(async()=>{
          if (performance.now()>=nextPing) {
            await ping(rider,i);
            nextPing=Math.max(nextPing+5000,performance.now()+1000);
            // Service consecutive stops at this point in the planner's order.
            const stops = routes.get(rider.id) ?? [];
            const point = stops[0];
            while (stops.length && stops[0].lat===point.lat && stops[0].lng===point.lng) {
              const stop = stops.shift();
              const item = load.find(o=>o.id===stop.order_id);
              const dropping = stop.kind==='DROPOFF';
              assert.ok(item && item.picked===dropping,'Invalid pickup/dropoff sequence');
              const status = dropping?'DELIVERED':'PICKED_UP';
              const result = await change(item.id,rider,status);
              assert.equal(result.status,status);
              states.set(item.id,status);
              if (dropping) { delivered++; load.splice(load.indexOf(item),1); }
              else item.picked=true;
            }
          }
          const path = '/riders/'+rider.id+'/offers';
          const { offers } = await api(path,rider);
          for (const {offer_id,order_id} of offers) {
            assert.ok(states.has(order_id),'Unexpected order from outside this run. Use an isolated evaluation environment.');
            const receipt = await api(path+'/'+offer_id+'/accept',rider,{});
            assert.equal(receipt.order_id,order_id);
            assert.ok(!assignments.has(order_id),'Duplicate assignment');
            assignments.set(order_id,rider.id);
            load.push({id:order_id,picked:false});
            peak=Math.max(peak,load.length);
            assert.ok(load.length<=rider.capacity,'Capacity exceeded');
          }
          if (offers.length) {
            const {stops} = await api('/riders/'+rider.id+'/route',rider);
            routes.set(rider.id,stops);
            for (const item of load) {
              const kinds=stops.filter(s=>s.order_id===item.id).map(s=>s.kind);
              assert.deepEqual(kinds,item.picked?['DROPOFF']:['PICKUP','DROPOFF']);
            }
            if (load.length===2) {
              assert.deepEqual(stops.slice(-2).map(s=>s.kind),['DROPOFF','DROPOFF']);
              batches++;
            }
          }
        });
        if (delivered<count) await wait(Math.max(0,1000-(performance.now()-tick)));
      }
    }
    drivers.push(...riders.map(drive));
    await Promise.all(drivers);
    await produce;
    while (finished<streams) { healthy(); await wait(100); }
    healthy();
    assert.equal(assignments.size,count);
    assert.equal([...states.values()].filter(s=>s==='DELIVERED').length,count);
    if (streams) assert.ok(movements>0,'No live movement observed');
    console.log(JSON.stringify({orders:count,riders:fleet,delivered,peak,batches,ping_rounds:Math.min(...pings),max_pings:Math.max(...pings),
      streams_finished:finished,messages,movements,requests,elapsed_s:+((performance.now()-start)/1000).toFixed(2)}));
  } finally {
    cancel.abort();
    await Promise.allSettled([...drivers,...listeners]);
  }
}
