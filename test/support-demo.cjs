// A disposable walkthrough. Never connect to an existing app database.
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { createApp } = require('../dist/app');
const { Database } = require('../dist/db/database');
const { DispatchQueue } = require('../dist/dispatch/queue');
const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run demo:support');
const live = process.argv.includes('--groq');
process.env.ENABLE_GROQ = String(live);
if (!live) delete process.env.GROQ_API_KEY;
if (live && !process.env.GROQ_API_KEY) throw new Error('Set GROQ_API_KEY in the ignored .env file first');
process.env.DATABASE_URL=url;
process.env.JWT_SECRET=randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET=randomBytes(32).toString('hex');
process.env.ENABLE_EVAL='true';

async function run() {
  const app = await createApp();
  try {
    await app.listen(0,'127.0.0.1');
    const base = await app.getUrl()+'/api';
    async function post(path, actor, data, headers={}) {
      const res = await fetch(base+path,{
        method:'POST',body:JSON.stringify(data),
        headers:{'Content-Type':'application/json',...(actor?{Authorization:'Bearer '+actor.token}:{}),...headers},
      });
      assert.ok(res.ok,path+' HTTP '+res.status);
      return res.json();
    }
    const near={lat:21.17,lng:72.83};
    const {customers:[buyer],restaurants:[shop],riders:[rider]}=await post('/eval/actors',null,
      {customers:1,restaurants:1,riders:1,near,rider_capacity:2});
    const {id,total}=await post('/orders',buyer,
      {restaurant_id:shop.id,dropoff:{...near,lat:21.18},total:189.5},{'Idempotency-Key':randomUUID()});
    async function ask(question,expected,tool) {
      const result=await post('/support/ask',buyer,{order_id:id,question});
      console.log(JSON.stringify({question,answer:result.answer,status:result.status,
        eta_seconds:result.eta_seconds,reason:result.delay?.reason,trace:result.trace},null,2));
      assert.equal(result.status,expected);
      assert.equal(result.trace.tool,tool);
      assert.equal(result.trace.mode,live?'groq':'local','Unexpected routing mode. Inspect trace.reason above.');
      return result;
    }
    await ask('Where is my order?','PLACED','get_order_tracking');
    const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:total}};
    const t=Math.floor(Date.now()/1000);
    const mac=createHmac('sha256',process.env.PAYMENT_WEBHOOK_SECRET).update(t+'.'+JSON.stringify(event)).digest('hex');
    await post('/payments/webhook',null,event,{'X-Signature':'t='+t+',v1='+mac});
    for(const status of ['ACCEPTED','READY']) await post('/orders/'+id+'/status',shop,{status});
    const waiting=await ask('Why is it late?','READY','explain_order_delay');
    assert.equal(waiting.delay.reason,'NO_CONFIRMED_DELAY');
    await post('/riders/'+rider.id+'/location',rider,near);
    await new DispatchQueue(app.get(Database)).processNext();
    const path='/riders/'+rider.id+'/offers';
    const offers=await fetch(base+path,{headers:{Authorization:'Bearer '+rider.token}});
    const [offer]=(await offers.json()).offers;
    await post(path+'/'+offer.offer_id+'/accept',rider,{});
    await post('/orders/'+id+'/status',rider,{status:'PICKED_UP'});
    const current=await ask('Where is my order?','PICKED_UP','get_order_tracking');
    assert.ok(current.eta_seconds>0);
    assert.equal(current.rider_id,rider.id);
  } finally { await app.close(); }
}
void run();
