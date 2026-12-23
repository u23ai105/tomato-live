import { planPair, saveRoute } from './routes';
import { Limit } from '../limits';
import {
  Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, Matches, ValidateIf } from 'class-validator';
import { sql } from 'drizzle-orm';
import { Actor, Principal, Roles } from '../auth';
import { Coordinates, geography } from '../coordinates';
import { Database } from '../db/database';

class Ping extends Coordinates {
  @ApiPropertyOptional({ format: 'date-time', description: 'ISO sample time with timezone, for ordering only' })
  @ValidateIf((_, v) => v !== undefined) @IsISO8601({ strict: true }) @Matches(/(Z|[+-]\d\d:\d\d)$/)
  sampled_at?: string;
}

class Offer {
  @ApiProperty({ format: 'uuid' }) offer_id!: string;
  @ApiProperty({ format: 'uuid' }) order_id!: string;
}
class OfferList {
  @ApiProperty({ type: [Offer] }) offers!: Offer[];
}

function checkOwner(actor: Principal, id: string) {
  if (actor.sub !== id.toLowerCase()) throw new NotFoundException();
}

@ApiBearerAuth()
@Controller('riders/:id')
export class RidersController {
  constructor(private database: Database) {}

  @Post('location') @HttpCode(200) @Roles('rider')
  @Limit('location')
  async location(@Actor() actor: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() ping: Ping) {
    checkOwner(actor, id);
    // Reject stale samples without renewing presence. The server owns the online clock.
    const result = await this.database.db.execute(sql`
      INSERT INTO rider_locations (rider_id,position,seen_at,sampled_at)
      SELECT ${id},${geography(ping)},statement_timestamp(),sample
      FROM (SELECT coalesce(${ping.sampled_at ?? null}::timestamptz,statement_timestamp()) sample) t
      WHERE sample > statement_timestamp()-interval '60 seconds'
        AND sample <= statement_timestamp()+interval '5 seconds'
      ON CONFLICT (rider_id) DO UPDATE SET position=excluded.position,
        seen_at=excluded.seen_at,sampled_at=excluded.sampled_at
      WHERE excluded.seen_at >= rider_locations.seen_at
        AND (rider_locations.sampled_at IS NULL OR excluded.sampled_at > rider_locations.sampled_at)`);
    return { updated: result.rowCount === 1 };
  }

  @Get('offers') @Roles('rider') @ApiOkResponse({ type: OfferList })
  @Limit('poll')
  async offers(@Actor() actor: Principal, @Param('id', ParseUUIDPipe) id: string) {
    checkOwner(actor, id);
    const result = await this.database.db.execute(sql`
      SELECT id AS offer_id,order_id FROM offers
      WHERE rider_id=${id} AND state='PENDING' AND expires_at>clock_timestamp()
      ORDER BY expires_at,id`);
    return { offers: result.rows };
  }

  @Get('route') @Roles('rider')
  @ApiOkResponse({ description: 'Current route version and pending stops in recommended travel order.' })
  async route(@Actor() actor: Principal, @Param('id', ParseUUIDPipe) id: string) {
    checkOwner(actor,id);
    const result = await this.database.db.execute(sql`
      SELECT r.route_version,coalesce(json_agg(json_build_object(
        'order_id',f.order_id,'kind',rs.kind,'lat',ST_Y(dest.pt::geometry),'lng',ST_X(dest.pt::geometry)
      ) ORDER BY rs.sequence) FILTER (WHERE f.id IS NOT NULL),'[]') stops
      FROM riders r LEFT JOIN route_stops rs ON rs.rider_id=r.id AND rs.completed_at IS NULL
      LEFT JOIN offers f ON f.id=rs.offer_id AND f.state='ACCEPTED'
      LEFT JOIN orders o ON o.id=f.order_id LEFT JOIN restaurants s ON s.id=o.restaurant_id
      CROSS JOIN LATERAL (SELECT CASE WHEN rs.kind='PICKUP' THEN s.pickup ELSE o.dropoff END pt) dest
      WHERE r.id=${id} GROUP BY r.id`);
    return result.rows[0];
  }

  @Post('offers/:offerId/accept') @Roles('rider') @HttpCode(200) @ApiOkResponse({ type: Offer })
  @Limit('accept')
  async accept(@Actor() actor: Principal, @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string) {
    checkOwner(actor, id);
    const result = await this.database.db.transaction(async tx => {
      // Lock both orders in the same order even when two offers are accepted concurrently.
      const affected = await tx.execute<{order_id:string; status:string}>(sql`
        SELECT o.id order_id,o.status FROM orders o
        WHERE o.id IN (SELECT order_id FROM offers WHERE rider_id=${id}
          AND (id=${offerId} OR state IN ('PENDING','ACCEPTED')))
        ORDER BY o.id FOR UPDATE OF o`);
      const offer = (await tx.execute<{state:string;order_id:string}>(sql`
        SELECT state,order_id FROM offers WHERE id=${offerId} AND rider_id=${id} FOR UPDATE`)).rows[0];
      const target = affected.rows.find(o => o.order_id===offer?.order_id);
      if (!target) throw new NotFoundException();
      const receipt = { offer_id: offerId, order_id: target.order_id };
      if (offer.state === 'ACCEPTED' || offer.state === 'COMPLETED') return receipt;
      if (target.status !== 'READY' || offer.state !== 'PENDING') {
        throw new ConflictException('Offer no longer available');
      }
      const rider = (await tx.execute<{active:number}>(sql`
        SELECT active FROM riders WHERE id=${id} FOR UPDATE`)).rows[0];
      // Recompute on every acceptance, even with the same version, since GPS can move.
      const pair = rider.active ? await planPair(tx,id,target.order_id,false) : null;
      if (rider.active && !pair) {
        const cancelled = await tx.execute(sql`UPDATE offers SET state='CANCELLED'
          WHERE id=${offerId} AND state='PENDING' AND expires_at>clock_timestamp()`);
        if (!cancelled.rowCount) throw new ConflictException('Offer expired');
        await tx.execute(sql`UPDATE riders SET reserved=reserved-1 WHERE id=${id}`);
        await tx.execute(sql`UPDATE dispatch_jobs SET finished_at=clock_timestamp(),
          lease_until=NULL,claim_token=NULL WHERE offer_id=${offerId} AND finished_at IS NULL`);
        await tx.execute(sql`INSERT INTO dispatch_jobs(kind,order_id) VALUES ('DISPATCH',${target.order_id})`);
        await tx.execute(sql`INSERT INTO order_events(order_id,actor_id,kind)
          VALUES (${target.order_id},${id},'ROUTE_REJECTED')`);
        return null; // Commit the release and retry before sending HTTP 409.
      }
      const accepted = await tx.execute(sql`
        WITH instant AS (SELECT clock_timestamp() AS t)
        UPDATE offers f SET state='ACCEPTED',accepted_at=t
        FROM instant,rider_locations l WHERE f.id=${offerId}
          AND f.state='PENDING' AND f.expires_at>t AND l.rider_id=f.rider_id
          AND l.seen_at>t-interval '60 seconds'`);
      if (!accepted.rowCount) throw new ConflictException('Offer expired or rider offline');
      const slot = await tx.execute(sql`
        UPDATE riders SET reserved=reserved-1,active=active+1,route_version=route_version+1
        WHERE id=${id} AND reserved>0 AND active<capacity`);
      if (!slot.rowCount) throw new ConflictException('No reserved slot');
      await saveRoute(tx,id,pair?.stops ?? [
        {order:target.order_id,kind:'PICKUP'}, {order:target.order_id,kind:'DROPOFF'},
      ]);
      if (pair) await tx.execute(sql`
        INSERT INTO order_events(order_id,actor_id,kind,reason)
        VALUES (${target.order_id},${id},'BATCH_PLANNED',${'Max extra seconds '+pair.extra})`);
      await tx.execute(sql`UPDATE dispatch_jobs SET finished_at=clock_timestamp(),
        lease_until=NULL,claim_token=NULL WHERE offer_id=${offerId} AND finished_at IS NULL`);
      await tx.execute(sql`INSERT INTO order_events(order_id,actor_id,kind)
        VALUES (${target.order_id},${id},'RIDER_ASSIGNED')`);
      return receipt;
    });
    if (!result) throw new ConflictException('Route changed. Order requeued.');
    return result;
  }
}
