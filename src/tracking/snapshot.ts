import { sql } from 'drizzle-orm';
import { Database } from '../db/database';

const factor = Number(process.env.ETA_DETOUR_FACTOR ?? 1.25);
if (!Number.isFinite(factor) || factor < 1 || factor > 5) throw new Error('Invalid ETA_DETOUR_FACTOR');

export function travelSeconds(metres: number, speed: number | null, service: number) {
  const mps = speed && speed >= 1 && speed <= 20 ? speed : 5;
  return Math.ceil(metres * factor / mps + service);
}

type Row = {
  status: string; rider_id: string | null; lat: number; lng: number; seen_at: Date | null;
  speed_mps: number | null; freshness_ms: number; stationary: boolean;
  metres: number | null; service: number; observed_at: Date;
};

// One statement gives a consistent view of assignment, latest ping and remaining stops.
// Only aggregate route costs cross the SQL boundary. No other destination is returned.
export async function snapshot(database: { db: Pick<Database['db'], 'execute'> }, id: string, customer: string) {
  const result = await database.db.execute<Row>(sql`
    SELECT o.status,f.rider_id,ST_Y(l.position::geometry) lat,ST_X(l.position::geometry) lng,
      l.seen_at,l.speed_mps,statement_timestamp() observed_at,
      -- Clamp before casting. Negative milliseconds overflow int after ~25 days.
      greatest(0,ceil(extract(epoch FROM l.seen_at + interval '60 seconds' - statement_timestamp())*1000))::int freshness_ms,
      coalesce(l.stationary_since <= statement_timestamp()-interval '90 seconds',false) stationary,
      route.metres,route.service
    FROM orders o
    LEFT JOIN offers f ON f.order_id=o.id AND f.state='ACCEPTED'
    LEFT JOIN rider_locations l ON l.rider_id=f.rider_id
    LEFT JOIN LATERAL (
      SELECT sum(ST_Distance(prev,point)) metres,
        sum(CASE WHEN kind='PICKUP' THEN 120 WHEN offer_id=f.id THEN 0 ELSE 60 END)::int service
      FROM (
        SELECT *,lag(point,1,l.position) OVER (ORDER BY sequence) prev FROM (
          SELECT rs.sequence,rs.kind,rs.offer_id,
            CASE WHEN rs.kind='PICKUP' THEN s.pickup ELSE dest.dropoff END point
          FROM route_stops rs JOIN offers a ON a.id=rs.offer_id
          JOIN orders dest ON dest.id=a.order_id JOIN restaurants s ON s.id=dest.restaurant_id
          WHERE rs.rider_id=f.rider_id AND rs.completed_at IS NULL AND rs.sequence <=
            (SELECT sequence FROM route_stops WHERE offer_id=f.id AND kind='DROPOFF')
        ) points
      ) legs
    ) route ON true
    WHERE o.id=${id} AND o.customer_id=${customer}`);
  const row = result.rows[0];
  if (!row) return null;
  const terminal = ['DELIVERED','CANCELLED'].includes(row.status);
  const assigned = !terminal && row.rider_id !== null;
  const fresh = assigned && row.freshness_ms > 0;
  const eta = fresh && row.metres !== null ? travelSeconds(row.metres,row.speed_mps,row.service) : null;
  return {
    terminal, refreshMs: fresh ? row.freshness_ms : null,
    data: {
      order_id: id, status: row.status, timestamp: new Date(row.observed_at).toISOString(),
      rider_id: assigned ? row.rider_id : null,
      location: fresh ? { lat: row.lat, lng: row.lng, seen_at: new Date(row.seen_at!).toISOString() } : null,
      stale: assigned && !fresh, stationary: fresh && row.stationary,
      eta_seconds: row.status === 'DELIVERED' ? 0 : eta,
    },
  };
}
