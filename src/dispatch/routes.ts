import { sql } from 'drizzle-orm';
import { Database } from '../db/database';
import { travelSeconds } from '../tracking/snapshot';

export type Tx = Parameters<Parameters<Database['db']['transaction']>[0]>[0];
export type Stop = { order: string; kind: 'PICKUP' | 'DROPOFF'; deadline?: number | null };
type Plan = { stops: Stop[]; seconds: number; extra: number; key: string };

const maxExtra = Number(process.env.BATCH_MAX_EXTRA_SECONDS ?? 300);
if (!Number.isInteger(maxExtra) || maxExtra < 0) throw new Error('Invalid batch detour limit');

// Matrix row/column zero is the current GPS position, followed by the input stops.
// With at most two orders, all shared routes have every remaining pickup first.
export function bestRoute(stops: Stop[], distances: number[][], speed: number | null,
  limit = maxExtra, pickupSeconds = 120, dropSeconds = 60): Plan | null {
  const indexed = stops.map((stop,i) => ({...stop, index:i+1}));
  const pickups = indexed.filter(s => s.kind === 'PICKUP');
  const drops = indexed.filter(s => s.kind === 'DROPOFF');
  if (drops.length !== 2 || pickups.length > 2) return null;
  const variants = <T>(items:T[]) => items.length===2 ? [items, [...items].reverse()] : [items];
  const solo = new Map<string,number>();
  for (const d of drops) {
    const p = pickups.find(p => p.order === d.order);
    const metres = p ? distances[0][p.index]+distances[p.index][d.index] : distances[0][d.index];
    solo.set(d.order,travelSeconds(metres,speed,p ? pickupSeconds : 0));
  }

  const candidates: Plan[] = [];
  for (const first of variants(pickups)) for (const last of variants(drops)) {
    const path = [...first,...last];
    let from = 0, metres = 0, service = 0, seconds = 0, extra = 0;
    let feasible = true;
    for (const stop of path) {
      metres += distances[from][stop.index];
      from = stop.index;
      seconds = travelSeconds(metres,speed,service);
      if (stop.kind === 'DROPOFF') {
        extra = Math.max(extra,seconds-solo.get(stop.order)!);
        if (extra>limit || (stop.deadline!=null && seconds>stop.deadline)) {
          feasible = false;
          break;
        }
        service += dropSeconds;
      } else service += pickupSeconds;
    }
    if (feasible) candidates.push({ stops:path, seconds, extra,
      key:path.map(s => s.order+'/'+s.kind).join(',') });
  }
  return candidates.sort((a,b) => a.seconds-b.seconds || a.extra-b.extra || a.key.localeCompare(b.key))[0] ?? null;
}

// Caller holds the rider row. At offer time include an existing reservation.
// At acceptance only committed work belongs on the rider's visible route.
export async function planPair(tx: Tx, rider: string, order: string, includePending: boolean) {
  const result = await tx.execute<{
    other_id:string; picked:boolean; speed_mps:number|null;
    first_due:number|null; second_due:number|null; matrix:number[][];
  }>(sql`
    SELECT a.id other_id, a.status='PICKED_UP' picked, l.speed_mps,
      floor(extract(epoch FROM a.promised_at-statement_timestamp()))::int first_due,
      floor(extract(epoch FROM b.promised_at-statement_timestamp()))::int second_due,
      legs.matrix
    FROM offers f
    JOIN orders a ON a.id=f.order_id JOIN restaurants ra ON ra.id=a.restaurant_id
    JOIN orders b ON b.id=${order} JOIN restaurants rb ON rb.id=b.restaurant_id
    JOIN rider_locations l ON l.rider_id=f.rider_id
    CROSS JOIN LATERAL (
      WITH points AS (
        SELECT * FROM (VALUES (0,l.position),(1,ra.pickup),(2,a.dropoff),(3,rb.pickup),(4,b.dropoff)) p(i,pt)
        WHERE i<>1 OR a.status<>'PICKED_UP'
      )
      SELECT json_agg(distances ORDER BY i) matrix FROM (
        SELECT x.i,json_agg(ST_Distance(x.pt,y.pt) ORDER BY y.i) distances
        FROM points x CROSS JOIN points y GROUP BY x.i
      ) costs
    ) legs
    WHERE f.rider_id=${rider} AND f.order_id<>${order}
      AND (f.state='ACCEPTED' OR (${includePending} AND f.state='PENDING'))`);
  const row = result.rows[0];
  if (!row || result.rows.length!==1) return null;
  const stops: Stop[] = [];
  if (!row.picked) stops.push({order:row.other_id,kind:'PICKUP'});
  stops.push({order:row.other_id,kind:'DROPOFF',deadline:row.first_due},
    {order,kind:'PICKUP'}, {order,kind:'DROPOFF',deadline:row.second_due});
  return bestRoute(stops,row.matrix,row.speed_mps);
}

export async function saveRoute(tx:Tx,rider:string,route:Stop[]) {
  // A partial unique index protects open sequence numbers. Rebuild only open
  // stops so simultaneous swaps cannot conflict and completed pickups survive.
  await tx.execute(sql`DELETE FROM route_stops WHERE rider_id=${rider} AND completed_at IS NULL`);
  const values = route.map((stop,index)=>sql`(${stop.order}::uuid,${stop.kind}::text,${index+1}::int)`);
  const inserted = await tx.execute(sql`
    INSERT INTO route_stops (rider_id,offer_id,kind,sequence)
    SELECT f.rider_id,f.id,s.kind,s.sequence FROM (VALUES ${sql.join(values,sql`,`)}) s(order_id,kind,sequence)
    JOIN offers f ON f.order_id=s.order_id AND f.rider_id=${rider} AND f.state='ACCEPTED'`);
  if (inserted.rowCount!==route.length) throw new Error('Route changed during acceptance');
}
