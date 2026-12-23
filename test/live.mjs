// Explicit opt-in against the operator's isolated public evaluation origin.
import {createHmac,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {track} from '../scripts/track.mjs';
const base=new URL(process.env.SIMULATOR_URL);
assert.equal(base.protocol,'https:');
assert.ok(process.env.PAYMENT_WEBHOOK_SECRET);
const url=path=>new URL('/api'+path,base);
async function call(path,actor,body,expected=200,headers={}){
  const response=await fetch(url(path),{
    method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{'Content-Type':'application/json',...(actor?{Authorization:'Bearer '+actor.token}:{}),...headers},
    body:body?JSON.stringify(body):undefined,
  });
  assert.equal(response.status,expected,path+' HTTP '+response.status);
  const data=await response.json();
  if(expected>=400) assert.ok(data.error?.code);
  return data;
}
async function until(test){
  for(let i=0;i<50;i++){
    const value=await test();
    if(value) return value;
    await delay(300);
  }
  throw new Error('Timed out awaiting '+test);
}
await call('/health');
await call('/admin/ops',null,null,401);
const near={lat:21.11,lng:72.73};
const {customers:[owner,other],restaurants:[shop],riders:[first,second]}=await call('/eval/actors',null,
  {customers:2,restaurants:1,riders:2,near,rider_capacity:2},201);
const item={restaurant_id:shop.id,dropoff:{...near,lat:21.12},total:189.5};
const key={'Idempotency-Key':randomUUID()};
const {id,total}=await call('/orders',owner,item,201,key);
const path='/orders/'+id;
assert.equal((await call('/orders',owner,item,201,key)).id,id);
await call(path,other,null,404);
await call('/admin/ops',owner,null,403);
const change=(actor,status,code)=>call(path+'/status',actor,{status},code);
await change(shop,'ACCEPTED',409);
const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:total}};
const ts=Math.floor(Date.now()/1000);
const hash=createHmac('sha256',process.env.PAYMENT_WEBHOOK_SECRET).update(ts+'.'+JSON.stringify(event)).digest('hex');
const pay=(mac,expected)=>call('/payments/webhook',null,event,expected,{'X-Signature':'t='+ts+',v1='+mac});
await pay('0'.repeat(64),401);
await pay(hash,200);
await pay(hash,409);
console.log('Role isolation, idempotency, payment gate, signature and replay checks passed');
await change(shop,'ACCEPTED');
const ping=(r,lat)=>call('/riders/'+r.id+'/location',r,{...near,lat});
await ping(second,21.116);
await ping(first,21.111);
const events=[];
const abort=new AbortController();
let failure;
const stream=track(url(path+'/track'),owner.token,d=>events.push(d),abort.signal).catch(e=>{failure=e;});
try{
  await until(()=>events.length);
  await change(shop,'READY');
  const offers='/riders/'+first.id+'/offers';
  const offer=await until(async()=>(await call(offers,first)).offers.find(o=>o.order_id===id));
  await call(offers+'/'+offer.offer_id+'/accept',first,{});
  await until(()=>events.some(e=>e.rider_id===first.id&&e.eta_seconds>0));
  await change(first,'PICKED_UP');
  await ping(first,21.114);
  await until(()=>events.some(e=>e.status==='PICKED_UP'&&e.location?.lat===21.114));
  for(const [question,tool] of [['Where is my order?','get_order_tracking'],['Why is it late?','explain_order_delay']]){
    const result=await call('/support/ask',owner,{order_id:id,question});
    assert.equal(result.status,'PICKED_UP');
    assert.equal(result.trace.tool,tool);
    console.log(tool,result.trace.mode,result.trace.reason??'ok',result.trace.latency_ms+' ms');
  }
  await change(first,'DELIVERED');
  await until(()=>events.at(-1)?.status==='DELIVERED');
  assert.equal((await call(path,owner)).status,'DELIVERED');
  console.log('Nearest rider, acceptance, movement, ETA and terminal status passed.',events.length,'SSE updates');
}finally{
  abort.abort();
  await stream;
  if(failure) throw failure;
}
