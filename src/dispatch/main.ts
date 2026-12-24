import 'reflect-metadata';
import { Database } from '../db/database';
import { DispatchQueue } from './queue';
import { WorkerPulse } from './health';
import { runWorker } from './worker';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const db = new Database();
  const queue = new DispatchQueue(db);
  const pulse = new WorkerPulse(db);
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort());
  try {
    await runWorker(async () => {
      const processed = await queue.processNext();
      await pulse.record();
      return processed;
    }, stop.signal, () => {
      console.error('Dispatch attempt failed. Check database connectivity and dispatch_jobs.last_error.');
    });
  } finally {
    // If PostgreSQL is unavailable the row ages out without a clean shutdown.
    await pulse.remove().catch(() => {});
    await db.onApplicationShutdown();
  }
}

void main();
