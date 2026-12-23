// Sends only to the local mock API. Keep provider credentials out of the browser.
const { randomUUID, createHmac } = require('node:crypto');
const { toPaise, toRupees } = require('../dist/money');
const [order_id, total, eventId = randomUUID()] = process.argv.slice(2);
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!secret || !order_id || !total) throw new Error('Set PAYMENT_WEBHOOK_SECRET and pass order ID and INR total');
const body = JSON.stringify({ id: eventId, type: 'payment.succeeded',
  data: { order_id, amount: toRupees(toPaise(total)) } });
const t = Math.floor(Date.now() / 1000);
const digest = createHmac('sha256', secret).update(t + '.' + body).digest('hex');
fetch('http://127.0.0.1:' + Number(process.env.PORT ?? 3000) + '/api/payments/webhook', {
  method: 'POST', redirect: 'error', body,
  headers: { 'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + digest },
}).then(async res => {
  console.log(res.status, eventId, await res.json());
  if (!res.ok) process.exitCode = 1;
});
