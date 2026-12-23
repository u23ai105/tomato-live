import { Limit } from './limits';
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, HttpCode,
  NotFoundException, Param, ParseUUIDPipe, Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsString, MaxLength, ValidateIf } from 'class-validator';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Actor, Principal, Role, Roles } from './auth';
import { Database } from './db/database';
import { events, jobs, offers, orders, payments, riders, stops } from './db/schema';
import { OrderResponse, view } from './orders';

type Status = typeof orders.$inferSelect.status;
const nextStates = ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
type Target = typeof nextStates[number];
const rules: Record<Target, { roles: Role[]; from: Status[] }> = {
  ACCEPTED: { roles: ['restaurant'], from: ['PLACED'] },
  READY: { roles: ['restaurant'], from: ['ACCEPTED'] },
  PICKED_UP: { roles: ['rider'], from: ['READY'] },
  DELIVERED: { roles: ['rider'], from: ['PICKED_UP'] },
  CANCELLED: { roles: ['customer', 'restaurant', 'admin'], from: ['PLACED', 'ACCEPTED', 'READY'] },
};

class ChangeStatus {
  @ApiProperty({ enum: nextStates }) @IsIn(nextStates) status!: Target;
  @ApiPropertyOptional({ description: 'Required for restaurant or admin cancellation' })
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(500) reason?: string;
}

@ApiBearerAuth()
@Controller('orders')
export class LifecycleController {
  constructor(private database: Database) {}

  @Post(':id/status') @HttpCode(200) @Roles('customer', 'restaurant', 'rider', 'admin')
  @ApiOkResponse({ type: OrderResponse })
  @Limit('status')
  async change(@Param('id', ParseUUIDPipe) id: string, @Body() body: ChangeStatus, @Actor() actor: Principal) {
    const target = body.status;
    const rule = rules[target];
    if (!rule.roles.includes(actor.role)) throw new ForbiddenException();
    const reason = body.reason?.trim();
    if (target === 'CANCELLED' && actor.role !== 'customer' && !reason) {
      throw new BadRequestException('Cancellation reason required');
    }
    return this.database.db.transaction(async tx => {
      // All writers take the order lock before touching offers or rider capacity.
      const [order] = await tx.select().from(orders).where(eq(orders.id, id)).for('update');
      if (!order || (actor.role === 'customer' && order.customerId !== actor.sub)
          || (actor.role === 'restaurant' && order.restaurantId !== actor.sub)) {
        throw new NotFoundException();
      }
      const [claim] = await tx.select().from(offers).where(and(
        eq(offers.orderId, id), inArray(offers.state, ['PENDING', 'ACCEPTED']),
      )).for('update');
      if (actor.role === 'rider' && (claim?.state !== 'ACCEPTED' || claim.riderId !== actor.sub)) {
        // A former assignee may retry a completed delivery after losing the response.
        // Distinguish that conflict without disclosing the order to any other rider.
        if (order.status === 'DELIVERED') {
          const [completed] = await tx.select({ id: offers.id }).from(offers).where(and(
            eq(offers.orderId, id), eq(offers.riderId, actor.sub), eq(offers.state, 'COMPLETED'),
          ));
          if (completed) throw new ConflictException('Order already delivered');
        }
        throw new NotFoundException();
      }
      if (!rule.from.includes(order.status) || (actor.role === 'customer' && order.status !== 'PLACED')) {
        throw new ConflictException('Illegal order transition');
      }
      if (target === 'ACCEPTED') {
        const [paid] = await tx.select({ id: payments.eventId }).from(payments).where(eq(payments.orderId, id));
        if (!paid) throw new ConflictException('Payment required before acceptance');
      }

      if (claim && (target === 'CANCELLED' || target === 'DELIVERED' || target === 'PICKED_UP')) {
        const closing = target !== 'PICKED_UP';
        const reserved = claim.state === 'PENDING';
        await tx.update(riders).set({
          routeVersion: sql`${riders.routeVersion} + 1`,
          reserved: closing && reserved ? sql`${riders.reserved} - 1` : undefined,
          active: closing && !reserved ? sql`${riders.active} - 1` : undefined,
        }).where(eq(riders.id, claim.riderId));
        if (closing) {
          await tx.update(offers).set({ state: target === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED' })
            .where(eq(offers.id, claim.id));
        }
        if (target === 'CANCELLED') {
          await tx.delete(stops).where(and(eq(stops.offerId, claim.id), isNull(stops.completedAt)));
        } else {
          await tx.update(stops).set({ completedAt: sql`clock_timestamp()` }).where(and(
            eq(stops.offerId, claim.id), eq(stops.kind, closing ? 'DROPOFF' : 'PICKUP'), isNull(stops.completedAt),
          ));
        }
      }
      if (target === 'CANCELLED') {
        await tx.update(payments).set({ refundReviewAt: sql`clock_timestamp()` }).where(eq(payments.orderId, id));
        await tx.update(jobs).set({ finishedAt: sql`clock_timestamp()`, claimToken: null, leaseUntil: null })
          .where(and(eq(jobs.orderId, id), isNull(jobs.finishedAt)));
      }
      const [updated] = await tx.update(orders).set({
        status: target, updatedAt: sql`clock_timestamp()`,
        readyAt: target === 'READY' ? sql`clock_timestamp()` : undefined,
      }).where(eq(orders.id, id)).returning();
      if (target === 'READY') {
        await tx.insert(jobs).values({ kind: 'DISPATCH', orderId: id });
      }
      await tx.insert(events).values({
        orderId: id, kind: 'STATUS_CHANGED', actorId: actor.sub,
        previous: order.status, current: target, reason: reason || null,
      });
      return view(updated);
    });
  }
}
