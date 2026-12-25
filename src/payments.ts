import { Limit } from './limits';
import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, ExecutionContext,
  HttpCode, Injectable, NotFoundException, Post, RawBodyRequest, ServiceUnavailableException,
  UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { Equals, IsNumber, IsObject, IsUUID, Matches, Max, Min, ValidateNested } from 'class-validator';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { eq, sql } from 'drizzle-orm';
import { Public } from './auth';
import { Database } from './db/database';
import { events, orders, payments } from './db/schema';
import { toPaise } from './money';

class PaymentData {
  @ApiProperty() @IsUUID() order_id!: string;
  @ApiProperty({ description: 'INR', example: 249.99 })
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(21474836.47) amount!: number;
}

class PaymentEvent {
  @ApiProperty() @Matches(/^\S{1,255}$/) id!: string;
  @ApiProperty({ example: 'payment.succeeded' }) @Equals('payment.succeeded') type!: string;
  @ApiProperty() @IsObject() @Type(() => PaymentData) @ValidateNested() data!: PaymentData;
}

@Injectable()
class SignatureGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<RawBodyRequest<Request>>();
    const secret = process.env.PAYMENT_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException();
    const header = req.get('X-Signature') ?? '';
    const match = /^t=(\d{1,12}),\s*v1=([a-fA-F0-9]{64})$/.exec(header);
    const raw = req.rawBody;
    if (!raw || !match || Math.abs(Math.floor(Date.now() / 1000) - Number(match[1])) > 300) {
      throw new UnauthorizedException('Invalid payment signature');
    }
    const expected = createHmac('sha256', secret).update(match[1] + '.').update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(match[2], 'hex'))) {
      throw new UnauthorizedException('Invalid payment signature');
    }
    // Reject extra fractional digits even when JSON number conversion rounds them away.
    JSON.parse(raw.toString('utf8'), (key: string, value: unknown, context?: { source?: string }) => {
      if (key === 'amount' && typeof value === 'number' && !/^\d+(\.\d{1,2})?$/.test(context?.source ?? '')) {
        throw new BadRequestException('Expected a decimal amount with at most two fractional digits');
      }
      return value;
    });
    return true;
  }
}

@Controller('payments')
export class PaymentsController {
  constructor(private database: Database) {}

  @Public() @Post('webhook') @HttpCode(200) @UseGuards(SignatureGuard)
  @ApiHeader({ name: 'X-Signature', required: true, description: 't=<unix seconds>,v1=<hex HMAC-SHA256 of timestamp, dot and exact raw body bytes>. Sign the original UTF-8 body and send within five minutes.' })
  @Limit('payment')
  async receive(@Body() body: PaymentEvent) {
    const amountPaise = toPaise(body.data.amount);
    const result = await this.database.db.transaction(async tx => {
      const [order] = await tx.select().from(orders).where(eq(orders.id, body.data.order_id)).for('update');
      if (!order) throw new NotFoundException();
      if (amountPaise !== order.totalPaise) throw new BadRequestException('Payment amount mismatch');
      const cancelled = order.status === 'CANCELLED';
      const [payment] = await tx.insert(payments).values({
        eventId: body.id, orderId: order.id, amountPaise,
        refundReviewAt: cancelled ? sql`clock_timestamp()` : null,
      }).onConflictDoNothing().returning({ id: payments.eventId });
      if (!payment) {
        const [prior] = await tx.select().from(payments).where(eq(payments.eventId, body.id));
        if (prior?.orderId !== order.id) {
          await tx.insert(events).values({ orderId: order.id, kind: 'PAYMENT_CONFLICT' });
        }
        return null;
      }
      await tx.insert(events).values({
        orderId: order.id, kind: 'PAYMENT_SUCCEEDED',
        reason: cancelled ? 'Late payment requires refund review' : null,
      });
      return { received: true, order_id: order.id };
    });
    if (!result) throw new ConflictException('Payment already processed or event ID reused');
    return result;
  }
}
