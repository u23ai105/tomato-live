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
assert.equal((await call('/health/ready')).status,'ready');
await call('/admin/ops',null,null,401);
const expiry = process.argv.includes('--expiry');
// Isolate this pair from riders still online after a normal smoke run.
const near={lat:21.11,lng:expiry?72.95:72.73};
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
  const driver=expiry?second:first;
  const acceptPath=offers+'/'+offer.offer_id+'/accept';
  if(expiry){
    const began=performance.now();
    const nextPath='/riders/'+second.id+'/offers';
    // Keep GPS fresh while the nearest rider ignores the offer.
    for(let i=0;i<6;i++){
      await delay(5000);
      await Promise.all([ping(first,21.111),ping(second,21.116)]);
    }
    const next=await until(async()=>(await call(nextPath,second)).offers.find(o=>o.order_id===id));
    const elapsed=(performance.now()-began)/1000;
    assert.notEqual(next.offer_id,offer.offer_id);
    await call(acceptPath,first,{},409);
    const receipts=await Promise.all(Array.from({length:5},()=>
      call(nextPath+'/'+next.offer_id+'/accept',second,{})));
    for(const receipt of receipts) assert.deepEqual(receipt,{offer_id:next.offer_id,order_id:id});
    assert.equal((await call(offers,first)).offers.some(o=>o.order_id===id),false);
    await change(first,'PICKED_UP',404);
    console.log('Replacement observed after',elapsed.toFixed(2),'s of client polling. Old accept 409, five matching receipts.');
  }else{
    await call(acceptPath,first,{});
  }
  await until(()=>events.some(e=>e.rider_id===driver.id&&e.eta_seconds>0));
  await change(driver,'PICKED_UP');
  await ping(driver,21.114);
  await until(()=>events.some(e=>e.status==='PICKED_UP'&&e.location?.lat===21.114));
  for(const [question,tool] of [['Where is my order?','get_order_tracking'],['Why is it late?','explain_order_delay']]){
    const result=await call('/support/ask',owner,{order_id:id,question});
    assert.equal(result.status,'PICKED_UP');
    assert.equal(result.trace.tool,tool);
    assert.equal(result.trace.mode,'local');
    assert.equal(result.trace.reason,'disabled');
    console.log(tool,result.trace.mode,result.trace.reason??'ok',result.trace.latency_ms+' ms');
  }
  await change(driver,'DELIVERED');
  await until(()=>events.at(-1)?.status==='DELIVERED');
  assert.equal((await call(path,owner)).status,'DELIVERED');
  console.log('Nearest rider, acceptance, movement, ETA and terminal status passed.',events.length,'SSE updates');
}finally{
  abort.abort();
  await stream;
  if(failure) throw failure;
}
