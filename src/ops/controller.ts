import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Length, Matches } from 'class-validator';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import { Roles } from '../auth';
import { Database } from '../db/database';
import { Limit } from '../limits';
import { snapshot } from '../tracking/snapshot';
import { Scenario, scenarios, Simulation } from './simulation';

class Run {
  @ApiProperty({ enum: scenarios }) @IsIn(scenarios) scenario!: Scenario;
}
class Ask {
  @ApiProperty() @IsString() @Length(1, 500) @Matches(/\S/) question!: string;
}

@ApiBearerAuth()
@Controller('admin/ops')
export class OperationsController {
  constructor(
    private database: Database,
    private simulation: Simulation,
  ) {}

  @Get()
  @Roles('admin')
  async overview() {
    const data = await this.database.db.transaction(
      async (tx) => {
        const metrics = (
          await tx.execute(sql`
        SELECT now() observed_at,
          (SELECT count(*)::int FROM rider_locations WHERE seen_at>now()-interval '60 seconds') online,
          (SELECT count(*)::int FROM orders WHERE (status IN ('DELIVERED','CANCELLED'))=false) active,
          (SELECT count(*)::int FROM orders WHERE status='DELIVERED' AND updated_at>=date_trunc('day',now(),'Asia/Kolkata')) delivered,
          (SELECT count(*)::int FROM dispatch_jobs WHERE finished_at IS NULL AND kind='DISPATCH') queued,
          (SELECT count(*)::int FROM offers WHERE state='PENDING' AND expires_at>now()) pending,
          (SELECT count(*)::int FROM order_events WHERE kind='BATCH_PLANNED' AND created_at>=now()-interval '1 hour') batches,
          (SELECT count(*)::int FROM dispatch_jobs WHERE decision->>'reason'='SURGE' AND created_at>=now()-interval '1 hour') surge,
          (SELECT round((percentile_cont(.95) WITHIN GROUP (ORDER BY t.ms))::numeric)::int FROM (
            SELECT extract(epoch FROM min(f.offered_at)-o.ready_at)*1000 ms
            FROM orders o JOIN offers f ON f.order_id=o.id
            WHERE o.ready_at>=now()-interval '1 hour' GROUP BY o.id
          ) t) p95`)
        ).rows[0];
        const orders = (
          await tx.execute(sql`
        SELECT o.id,o.status,o.created_at,o.updated_at,o.restaurant_id,o.total_paise,
          f.rider_id,f.state offer_state,d.decision,
          ST_X(s.pickup::geometry) lng,ST_Y(s.pickup::geometry) lat
        FROM orders o JOIN restaurants s ON s.id=o.restaurant_id
        LEFT JOIN offers f ON f.order_id=o.id AND f.state IN ('PENDING','ACCEPTED')
        LEFT JOIN LATERAL (SELECT decision FROM dispatch_jobs j WHERE j.order_id=o.id AND kind='DISPATCH'
          ORDER BY created_at DESC LIMIT 1) d ON true
        ORDER BY (o.status IN ('DELIVERED','CANCELLED')),o.created_at DESC NULLS LAST LIMIT 300`)
        ).rows;
        const riders = (
          await tx.execute(sql`
        SELECT r.id,r.active,r.reserved,r.capacity,r.route_version,l.seen_at,
          ST_X(l.position::geometry) lng,ST_Y(l.position::geometry) lat
        FROM riders r JOIN rider_locations l ON l.rider_id=r.id
        WHERE l.seen_at>now()-interval '60 seconds' ORDER BY r.id LIMIT 500`)
        ).rows;
        const feed = (
          await tx.execute(sql`
        SELECT id,order_id,kind,current,created_at FROM order_events ORDER BY created_at DESC LIMIT 30`)
        ).rows;
        const queue = (
          await tx.execute(sql`
        SELECT o.id,o.ready_at,j.attempts,j.due_at,j.lease_until,j.decision,
          f.expires_at,f.rider_id
        FROM orders o
        LEFT JOIN dispatch_jobs j ON j.order_id=o.id AND j.kind='DISPATCH' AND j.finished_at IS NULL
        LEFT JOIN offers f ON f.order_id=o.id AND f.state='PENDING'
        WHERE o.status='READY' AND (j.id IS NOT NULL OR f.id IS NOT NULL)
        ORDER BY o.ready_at,o.id LIMIT 300`)
        ).rows;
        return { metrics, orders, riders, feed, queue };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    return { ...data, simulation: this.simulation.state() };
  }

  @Get('orders/:id')
  @Roles('admin')
  async detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.database.db.transaction(
      async (tx) => {
        const [order] = (
          await tx.execute<{ customer_id: string }>(sql`
        SELECT customer_id FROM orders WHERE id=${id}`)
        ).rows;
        if (!order) throw new NotFoundException();
        const [latest] = (
          await tx.execute(sql`
        SELECT decision,attempts FROM dispatch_jobs WHERE order_id=${id} AND kind='DISPATCH'
        ORDER BY created_at DESC LIMIT 1`)
        ).rows;
        const state = await snapshot({ db: tx }, id, order.customer_id);
        const history = (
          await tx.execute(sql`
        SELECT kind,current,created_at FROM order_events WHERE order_id=${id} ORDER BY created_at,id`)
        ).rows;
        const stops = (
          await tx.execute(sql`
        SELECT f.order_id,s.kind FROM route_stops s JOIN offers f ON f.id=s.offer_id
        WHERE s.rider_id=${state?.data.rider_id ?? null} AND s.completed_at IS NULL ORDER BY s.sequence`)
        ).rows;
        return {
          tracking: state?.data,
          history,
          stops,
          decision: latest?.decision,
          attempts: latest?.attempts,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  @Post('simulation')
  @HttpCode(202)
  @Roles('admin')
  start(@Body() body: Run, @Req() req: Request) {
    return this.simulation.start(body.scenario, req.socket.localPort!);
  }
  @Post('simulation/finish')
  @HttpCode(202)
  @Roles('admin')
  finish() {
    return this.simulation.drain();
  }

  @Post('orders/:id/ask')
  @HttpCode(200)
  @Roles('admin')
  @Limit('support')
  support(@Param('id', ParseUUIDPipe) id: string, @Body() body: Ask) {
    return this.simulation.ask(id, body.question);
  }
}
