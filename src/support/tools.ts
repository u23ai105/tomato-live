import { Injectable, NotFoundException } from '@nestjs/common';
import { SQL, sql } from 'drizzle-orm';
import { Database } from '../db/database';
import { snapshot } from '../tracking/snapshot';
import { delay, Tool } from './intent';

// Raw Drizzle SQL may return timestamps as ISO strings, whereas pg may use Date.
type Timestamp = string | Date;
const millis = (t: Timestamp) => {
  const ms = new Date(t).getTime();
  if (!Number.isFinite(ms)) throw new Error('Invalid order timestamp');
  return ms;
};
type Evidence = {
  order_id: string; status: string; observed_at: Timestamp; updated_at: Timestamp; promised_at: Timestamp | null;
  paid_at: Timestamp | null; assigned_at: Timestamp | null; seen_at: Timestamp | null;
  expired_offers: number; last_event_id: string | null;
};

// Read only timestamps and event references. Arbitrary cancellation reasons,
// payment IDs, route addresses and private operational notes cannot reach the answer.
function evidence(scope: SQL) {
  return sql`
    SELECT o.id AS order_id,o.status,
      CASE WHEN o.status='READY' THEN coalesce(o.ready_at,o.updated_at) ELSE o.updated_at END AS updated_at,
      o.promised_at,
      statement_timestamp() AS observed_at,p.received_at AS paid_at,
      f.accepted_at AS assigned_at,l.seen_at,
      (SELECT count(*)::int FROM offers WHERE order_id=o.id AND state='EXPIRED') AS expired_offers,
      (SELECT id FROM order_events WHERE order_id=o.id ORDER BY created_at DESC,id DESC LIMIT 1) AS last_event_id
    FROM orders o
    LEFT JOIN payments p ON p.order_id=o.id
    LEFT JOIN offers f ON f.order_id=o.id AND f.state='ACCEPTED'
    LEFT JOIN rider_locations l ON l.rider_id=f.rider_id
    WHERE ${scope}`;
}

const stages = {
  PAYMENT_PENDING: [null,'Your order was placed. Payment has not been confirmed.'],
  AWAITING_RESTAURANT: [180,'Payment is confirmed. The restaurant has not accepted the order yet.'],
  KITCHEN: [1200,'The restaurant accepted your order and has not marked it ready yet.'],
  WAITING_FOR_RIDER: [60,'Your order is ready and waiting for a rider to accept.'],
  AWAITING_PICKUP: [600,'A rider has accepted your order. Pickup is still pending.'],
  IN_TRANSIT: [1800,'The rider has picked up your order and delivery is pending.'],
  DELIVERED: [null,'Your order was delivered.'],
  CANCELLED: [null,'Your order was cancelled.'],
} as const;

function stageOf(e: Evidence): keyof typeof stages {
  switch (e.status) {
    case 'PLACED': return e.paid_at ? 'AWAITING_RESTAURANT' : 'PAYMENT_PENDING';
    case 'ACCEPTED': return 'KITCHEN';
    case 'READY': return e.assigned_at ? 'AWAITING_PICKUP' : 'WAITING_FOR_RIDER';
    case 'PICKED_UP': return 'IN_TRANSIT';
    case 'DELIVERED': return 'DELIVERED';
    case 'CANCELLED': return 'CANCELLED';
    default: throw new Error('Unknown order state');
  }
}

export function classifyDelay(e: Evidence) {
  const stage = stageOf(e);
  const threshold = stages[stage][0];
  const since = stage==='AWAITING_RESTAURANT' ? e.paid_at! :
    stage==='AWAITING_PICKUP' ? e.assigned_at! : e.updated_at;
  const now = millis(e.observed_at);
  const elapsed = Math.max(0, Math.floor((now - millis(since))/1000));
  const terminal = stage==='DELIVERED' || stage==='CANCELLED';
  const trackingGap = !!e.assigned_at && (!e.seen_at || now-millis(e.seen_at)>=60000);
  const overrun = threshold!==null && elapsed>=threshold;
  const missed = !terminal && !!e.promised_at && now>millis(e.promised_at);
  const reason = terminal ? 'CLOSED' : overrun ? stage : missed ? 'ESTIMATE_MISSED' :
    trackingGap ? 'TRACKING_GAP' : 'NO_CONFIRMED_DELAY';
  return {
    stage, reason, stage_seconds: terminal ? null : elapsed, threshold_seconds:threshold,
    threshold_exceeded:overrun, estimate_missed:missed, tracking_gap:trackingGap,
    expired_offers:e.expired_offers,
  };
}

function explain(report: ReturnType<typeof classifyDelay>) {
  const parts: string[] = [];
  if (report.reason==='CLOSED') return parts;
  if (report.estimate_missed) parts.push('The recorded delivery estimate has passed.');
  if (report.threshold_exceeded) {
    parts.push('This stage has taken '+Math.floor(report.stage_seconds!/60)+
      ' min. Our review threshold is '+report.threshold_seconds!/60+' min.');
  }
  if (report.stage==='WAITING_FOR_RIDER' && report.expired_offers) {
    parts.push(report.expired_offers===1 ? 'One rider offer expired without acceptance.' :
      report.expired_offers+' rider offers expired without acceptance.');
  }
  if (!report.estimate_missed && !report.threshold_exceeded) {
    parts.push('The order records do not confirm a delay yet.');
  } else {
    parts.push('The underlying cause is unconfirmed.');
  }
  return parts;
}

@Injectable()
export class SupportTools {
  constructor(private database: Database) {}

  async authorize(id: string, customer: string) {
    const result = await this.database.db.execute(sql`
      SELECT 1 FROM orders WHERE id=${id} AND customer_id=${customer}`);
    if (!result.rowCount) throw new NotFoundException();
  }

  async execute(tool: Tool, id: string, customer: string) {
    // No model call holds a connection. Recheck ownership in both reads in the
    // same repeatable-read snapshot, even if the order changed during routing.
    return this.database.db.transaction(async tx => {
      const record = (await tx.execute<Evidence>(evidence(sql`o.id=${id} AND o.customer_id=${customer}`))).rows[0];
      if (!record) throw new NotFoundException();
      const current = await snapshot({ db:tx },id,customer);
      if (!current) throw new NotFoundException();
      const data = current.data;
      const report = classifyDelay(record);
      const parts: string[] = [stages[report.stage][1]];
      if (tool===delay) parts.push(...explain(report));
      if (data.stale) parts.push('Live rider location and ETA are unavailable because GPS is stale.');
      else if (data.location) {
        parts.push('Latest rider position ('+data.location.lat.toFixed(5)+', '+data.location.lng.toFixed(5)+').');
        if (data.eta_seconds!==null) parts.push(data.eta_seconds<60 ? 'Estimated arrival in under a minute.' :
          'Estimated arrival in about '+Math.ceil(data.eta_seconds/60)+' min.');
      }
      return {
        answer:parts.join(' '), ...data, delay:tool===delay ? report : undefined,
        evidence:{ last_event_id:record.last_event_id, status_since:record.updated_at,
          paid_at:record.paid_at, assigned_at:record.assigned_at, promised_at:record.promised_at },
      };
    },{ isolationLevel:'repeatable read', accessMode:'read only' });
  }

  async operations(cursor?: string) {
    const after = cursor ? sql`AND o.id > ${cursor}` : sql``;
    const rows = (await this.database.db.execute<Evidence>(sql`
      ${evidence(sql`o.status NOT IN ('DELIVERED','CANCELLED') ${after}`)}
      ORDER BY o.id LIMIT 101`)).rows;
    return {
      orders: rows.slice(0,100).map(e => ({
        order_id:e.order_id, status:e.status, observed_at:new Date(e.observed_at).toISOString(), ...classifyDelay(e),
      })),
      next_cursor:rows.length>100 ? rows[99].order_id : null,
    };
  }
}
