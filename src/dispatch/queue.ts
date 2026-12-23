import { sql } from 'drizzle-orm';
import { Database } from '../db/database';

type Tx = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
type Claim = { id: string; order_id: string; claim_token: string };

function radiusMeters() {
  const radius = Number(process.env.DISPATCH_RADIUS_METERS ?? 3000);
  if (!Number.isInteger(radius) || radius <= 0 || radius > 100000) throw new Error('Invalid dispatch radius');
  return radius;
}

export class DispatchQueue {
  private readonly radius = radiusMeters();
  constructor(private database: Database) {}

  async claim(): Promise<Claim | undefined> {
    // A crash after this statement leaves a reclaimable job. No locks span statements here.
    const result = await this.database.db.execute<Claim>(sql`
      WITH due AS (
        SELECT j.id FROM dispatch_jobs j JOIN orders o ON o.id=j.order_id
        WHERE j.finished_at IS NULL AND j.due_at <= statement_timestamp()
          AND (j.lease_until IS NULL OR j.lease_until <= statement_timestamp())
        ORDER BY (j.kind='EXPIRE') DESC, o.ready_at, j.due_at, j.id
        LIMIT 1 FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE dispatch_jobs j SET claim_token=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '10 seconds', attempts=attempts+1
      FROM due WHERE j.id=due.id RETURNING j.id,j.order_id,j.claim_token`);
    return result.rows[0];
  }

  async processNext() {
    const job = await this.claim();
    if (!job) return false;
    try {
      await this.process(job);
    } catch (error) {
      // Record a safe diagnostic without persisting SQL, credentials or raw parameters.
      await this.database.db.execute(sql`
        UPDATE dispatch_jobs SET claim_token=NULL, lease_until=NULL, last_error='Dispatch attempt failed',
          due_at=clock_timestamp()+least(attempts,10)*interval '1 second'
        WHERE id=${job.id} AND claim_token=${job.claim_token} AND finished_at IS NULL`);
      throw error;
    }
    return true;
  }

  async process(job: Claim) {
    await this.database.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout='3s'`);
      const order = (await tx.execute<{status: string}>(sql`
        SELECT status FROM orders WHERE id=${job.order_id} FOR UPDATE`)).rows[0];
      // Cancellation takes the order first too. Fence a resumed worker after a lease takeover.
      const current = (await tx.execute<{kind: string; offer_id: string | null}>(sql`
        SELECT kind,offer_id FROM dispatch_jobs WHERE id=${job.id} AND order_id=${job.order_id}
          AND claim_token=${job.claim_token} AND lease_until>clock_timestamp()
          AND finished_at IS NULL FOR UPDATE`)).rows[0];
      if (!current) return;

      if (current.kind === 'EXPIRE' && current.offer_id) {
        await this.expire(tx, current.offer_id, job.order_id, order.status === 'READY');
      } else if (order.status === 'READY') {
        const live = await tx.execute(sql`SELECT id FROM offers WHERE order_id=${job.order_id}
          AND state IN ('PENDING','ACCEPTED')`);
        if (!live.rowCount && !await this.reserve(tx, job.order_id)) {
          await tx.execute(sql`UPDATE dispatch_jobs SET due_at=clock_timestamp()+interval '2 seconds',
            claim_token=NULL, lease_until=NULL, last_error=NULL WHERE id=${job.id}`);
          return;
        }
      }
      await tx.execute(sql`UPDATE dispatch_jobs SET finished_at=clock_timestamp(),
        claim_token=NULL,lease_until=NULL,last_error=NULL WHERE id=${job.id}`);
    });
  }

  private async reserve(tx: Tx, orderId: string) {
    // Prefer untried riders. With everyone tried, rotate starting with the oldest timeout.
    const candidate = await tx.execute<{id: string}>(sql`
      SELECT r.id FROM orders o
      JOIN restaurants s ON s.id=o.restaurant_id
      JOIN actors shop ON shop.id=s.id
      JOIN rider_locations l ON ST_DWithin(l.position,s.pickup,${this.radius})
      JOIN riders r ON r.id=l.rider_id
      JOIN actors a ON a.id=r.id AND a.evaluation=shop.evaluation
      LEFT JOIN (
        SELECT rider_id, max(expires_at) AS last_timeout FROM offers
        WHERE order_id=${orderId} AND state='EXPIRED' GROUP BY rider_id
      ) history ON history.rider_id=r.id
      WHERE o.id=${orderId} AND l.seen_at>statement_timestamp()-interval '60 seconds'
        AND r.active+r.reserved < least(r.capacity,2)
      ORDER BY history.last_timeout NULLS FIRST, ST_Distance(l.position,s.pickup), r.id
      LIMIT 1 FOR UPDATE OF r`);
    const rider = candidate.rows[0];
    if (!rider) return false;

    // Reread location after any lock wait. The slot and offer commit or roll back together.
    const slot = await tx.execute(sql`
      UPDATE riders r SET reserved=reserved+1
      FROM rider_locations l, orders o, restaurants s
      WHERE r.id=${rider.id} AND l.rider_id=r.id AND o.id=${orderId} AND s.id=o.restaurant_id
        AND r.active+r.reserved < least(r.capacity,2)
        AND l.seen_at>clock_timestamp()-interval '60 seconds'
        AND ST_DWithin(l.position,s.pickup,${this.radius})`);
    if (!slot.rowCount) return false;
    await tx.execute(sql`
      WITH instant AS (SELECT clock_timestamp() AS t), offered AS (
        INSERT INTO offers (order_id,rider_id,route_version,offered_at,expires_at)
        SELECT ${orderId},r.id,r.route_version,t,t+interval '30 seconds'
        FROM riders r CROSS JOIN instant WHERE r.id=${rider.id}
        RETURNING order_id,id,expires_at
      )
      INSERT INTO dispatch_jobs (kind,order_id,offer_id,due_at)
      SELECT 'EXPIRE',order_id,id,expires_at FROM offered`);
    await tx.execute(sql`INSERT INTO order_events(order_id,kind) VALUES (${orderId},'OFFERED')`);
    return true;
  }

  private async expire(tx: Tx, offerId: string, orderId: string, ready: boolean) {
    const expired = await tx.execute<{rider_id: string}>(sql`
      UPDATE offers SET state='EXPIRED' WHERE id=${offerId} AND order_id=${orderId}
        AND state='PENDING' AND expires_at<=clock_timestamp() RETURNING rider_id`);
    if (!expired.rowCount) return;
    await tx.execute(sql`UPDATE riders SET reserved=reserved-1 WHERE id=${expired.rows[0].rider_id}`);
    await tx.execute(sql`INSERT INTO order_events(order_id,kind) VALUES (${orderId},'OFFER_EXPIRED')`);
    if (ready) {
      await tx.execute(sql`INSERT INTO dispatch_jobs(kind,order_id) VALUES ('DISPATCH',${orderId})`);
    }
  }
}
