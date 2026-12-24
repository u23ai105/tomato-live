// Generate once. Overwriting the original DB credentials would strand a persistent volume.
const {mkdirSync, writeFileSync, existsSync} = require('node:fs');
const {randomBytes} = require('node:crypto');
const {homedir} = require('node:os');
const {join} = require('node:path');
const root=join(homedir(),'.config','tomato-live');
const secret=()=>randomBytes(32).toString('hex');
const payment=process.env.PAYMENT_WEBHOOK_SECRET;
const groq=process.argv.includes('--groq') ? (process.env.GROQ_API_KEY||'') : '';
if (!payment || !/^[A-Za-z0-9_-]+$/.test(payment) || !/^[A-Za-z0-9_-]*$/.test(groq)) {
  throw new Error('Set the mock webhook secret privately and check the optional provider key.');
}
mkdirSync(root,{recursive:true,mode:0o700});
const save=(name,entries)=>writeFileSync(join(root,name),Object.entries(entries)
  .map(([key,value])=>key+'='+value+'\n').join(''),{flag:'wx',mode:0o600});
if(existsSync(join(root,'admin.env'))||existsSync(join(root,'runtime.env'))) {
  throw new Error('Deployment credentials already exist. Preserve them for the existing database.');
}
save('runtime.env',{DB_PASSWORD:secret(),RUNTIME_PASSWORD:secret(),JWT_SECRET:secret(),
  PAYMENT_WEBHOOK_SECRET:payment,ENABLE_GROQ:String(!!groq),GROQ_API_KEY:groq});
save('admin.env',{ADMIN_LOGIN:'operator',ADMIN_PASSWORD:secret()});
