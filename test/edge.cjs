const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { createApp } = require('../dist/app');
const url = process.env.TOMATO_TEST_DATABASE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('Use npm run test:proxy');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ENABLE_EVAL = 'true';

async function run() {
  const app = await createApp();
  await app.listen(0,'127.0.0.1');
  const base = await app.getUrl();
  async function post(path,body,token) {
    const r = await fetch(base+'/api/'+path,{method:'POST',headers:{
      'Content-Type':'application/json',Authorization:'Bearer '+token,'Idempotency-Key':'checkout',
    },body:JSON.stringify(body)});
    if(!r.ok) throw new Error('Setup HTTP '+r.status);
    return r.json();
  }
  try {
    const near={lat:21,lng:72};
    const {customers:[buyer],restaurants:[shop]} = await post('eval/actors',{
      customers:1,restaurants:1,riders:0,rider_capacity:2,near,
    });
    const order=await post('orders',{restaurant_id:shop.id,dropoff:near,total:1},buyer.token);
    const result=await promisify(execFile)('bash',['test/proxy.sh',new URL(base).port],{
      env:{...process.env,TEST_TOKEN:buyer.token,TEST_ORDER:order.id},
    });
    console.log(result.stdout);
  } finally { await app.close(); }
}
void run();
