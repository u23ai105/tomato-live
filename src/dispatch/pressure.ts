import { sql } from 'drizzle-orm';
import type { Tx } from './routes';

export function searchPolicy(demand:number, slots:number, retry:boolean, maximum:number, enabled=true) {
  const surge = enabled && demand > slots;
  const reason = surge ? 'SURGE' : retry ? 'RETRY' : 'LOCAL';
  const radius = Math.min(maximum, reason==='LOCAL' ? 3000 : 5000);
  return { demand, slots, reason, radius };
}

export async function pressure(tx:Tx, order:string, retry:boolean, maximum:number, enabled:boolean) {
  const local = Math.min(3000,maximum);
  // Unfinished dispatch jobs represent READY orders without a live offer.
  // Count only this pickup's neighborhood and the same evaluation environment.
  const { rows:[counts] } = await tx.execute<{demand:number;slots:number}>(sql`
    SELECT (
      SELECT count(*)::int FROM dispatch_jobs j
      JOIN orders o ON o.id=j.order_id JOIN restaurants s ON s.id=o.restaurant_id
      JOIN actors a ON a.id=s.id
      WHERE j.finished_at IS NULL AND j.kind='DISPATCH' AND o.status='READY'
        AND a.evaluation=shop.evaluation AND ST_DWithin(s.pickup,origin.pickup,${local})
    ) demand, (
      SELECT coalesce(sum(least(r.capacity,2)-r.reserved-r.active),0)::int
      FROM rider_locations l JOIN riders r ON r.id=l.rider_id JOIN actors a ON a.id=r.id
      WHERE l.seen_at>statement_timestamp()-interval '60 seconds' AND a.evaluation=shop.evaluation
        AND ST_DWithin(l.position,origin.pickup,${local})
    ) slots
    FROM orders target JOIN restaurants origin ON origin.id=target.restaurant_id
    JOIN actors shop ON shop.id=origin.id WHERE target.id=${order}`);
  return searchPolicy(counts.demand,counts.slots,retry,maximum,enabled);
}
