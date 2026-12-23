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

  @Post('offers/:offerId/accept') @Roles('rider') @HttpCode(200) @ApiOkResponse({ type: Offer })
  @Limit('accept')
  async accept(@Actor() actor: Principal, @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string) {
    checkOwner(actor, id);
    return this.database.db.transaction(async tx => {
      // First look up the immutable owner and order. Lock in the same order as cancellation.
      const target = (await tx.execute<{order_id: string; status: string}>(sql`
        SELECT o.id AS order_id,o.status FROM orders o JOIN offers f ON f.order_id=o.id
        WHERE f.id=${offerId} AND f.rider_id=${id} FOR UPDATE OF o`)).rows[0];
      if (!target) throw new NotFoundException();
      const offer = (await tx.execute<{state: string}>(sql`
        SELECT state FROM offers WHERE id=${offerId} AND rider_id=${id} FOR UPDATE`)).rows[0];
      const receipt = { offer_id: offerId, order_id: target.order_id };
      if (offer.state === 'ACCEPTED' || offer.state === 'COMPLETED') return receipt;
      if (target.status !== 'READY' || offer.state !== 'PENDING') {
        throw new ConflictException('Offer no longer available');
      }
      await tx.execute(sql`SELECT id FROM riders WHERE id=${id} FOR UPDATE`);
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
      // Append to the currently locked route. Shared-route optimization is a separate policy.
      await tx.execute(sql`
        WITH tail AS (
          SELECT coalesce(max(sequence),0) AS last FROM route_stops
          WHERE rider_id=${id} AND completed_at IS NULL
        )
        INSERT INTO route_stops (rider_id,offer_id,kind,sequence)
        SELECT ${id},${offerId},kind,last+offset_num FROM tail CROSS JOIN
          (VALUES ('PICKUP',1),('DROPOFF',2)) AS additions(kind,offset_num)`);
      await tx.execute(sql`UPDATE dispatch_jobs SET finished_at=clock_timestamp(),
        lease_until=NULL,claim_token=NULL WHERE offer_id=${offerId} AND finished_at IS NULL`);
      await tx.execute(sql`INSERT INTO order_events(order_id,actor_id,kind)
        VALUES (${target.order_id},${id},'RIDER_ASSIGNED')`);
      return receipt;
    });
  }
}
