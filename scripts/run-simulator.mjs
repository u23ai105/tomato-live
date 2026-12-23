import { simulate } from './simulate.mjs';
await simulate(process.env.SIMULATOR_URL ?? 'http://127.0.0.1:3000',process.env.PAYMENT_WEBHOOK_SECRET);
