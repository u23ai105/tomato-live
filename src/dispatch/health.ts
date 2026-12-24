import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Database } from '../db/database';

// The dispatch loop calls this after successful work, including a successful
// empty poll. An independent timer could keep reporting a deadlocked worker.
export class WorkerPulse {
  private readonly id = randomUUID();
  private due = 0;
  private prune = true;

  constructor(private database: Database) {}

  async record() {
    if (performance.now() < this.due) return;
    const db = this.database.db;
    if (this.prune) {
      await db.execute(sql`DELETE FROM worker_heartbeats WHERE last_poll < now()-interval '1 day'`);
      this.prune = false;
    }
    await db.execute(sql`
      INSERT INTO worker_heartbeats(worker_id) VALUES (${this.id})
      ON CONFLICT (worker_id) DO UPDATE SET last_poll=clock_timestamp()`);
    this.due = performance.now()+5000;
  }

  async remove() {
    await this.database.db.execute(sql`DELETE FROM worker_heartbeats WHERE worker_id=${this.id}`);
  }
}

@Injectable()
export class DispatchHealth {
  private nextCheck = 0;
  private result?: Promise<boolean>;

  constructor(private database: Database) {}

  ready(): Promise<boolean> {
    // Coalesce probes even when PostgreSQL is slow or unavailable.
    if (this.result && performance.now() < this.nextCheck) return this.result;
    this.nextCheck = Infinity;
    this.result = this.probe().catch(() => false).finally(() => {
      this.nextCheck = performance.now()+1000;
    });
    return this.result;
  }

  private async probe() {
    return this.database.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout='1500ms'`);
      const {rows:[row]} = await tx.execute<{ready:boolean}>(sql`
        SELECT EXISTS (
          SELECT 1 FROM worker_heartbeats WHERE last_poll > now()-interval '20 seconds'
        ) AND NOT EXISTS (
          SELECT 1 FROM dispatch_jobs WHERE finished_at IS NULL
            AND due_at < now()-interval '90 seconds'
            AND (lease_until IS NULL OR lease_until <= now())
        ) AS ready`);
      return row.ready;
    }, {accessMode:'read only'});
  }
}
