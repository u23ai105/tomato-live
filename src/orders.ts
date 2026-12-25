import { Limit } from './limits';
import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get,
  Headers, NotFoundException, Param, ParseUUIDPipe, Post,
} from '@nestjs/common';
import { ApiSchema, ApiBody, ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiHeader, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsNumber, IsObject, IsUUID,
  Max, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Actor, Principal, Roles } from './auth';
import { Coordinates, geography } from './coordinates';
import { Database, evaluationEnabled } from './db/database';
import { actors, creationKeys, events, menu, offers, orders, restaurants, status as orderStatus } from './db/schema';
import { toPaise, toRupees } from './money';

export class OrderResponse {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) restaurant_id!: string;
  @ApiProperty({ example: 249.99, description: 'INR' }) total!: number;
  @ApiProperty({ enum: orderStatus.enumValues, example: 'PLACED' }) status!: string;
}

class Line {
  @ApiProperty() @IsUUID() menu_item_id!: string;
  @ApiProperty({ example: 1 }) @IsInt() @Min(1) @Max(100) quantity!: number;
}

@ApiSchema({description:'Use either menu items or a test total. Replace sample UUIDs with values returned by the API.'})
class CreateOrder {
  @ApiProperty() @IsUUID() restaurant_id!: string;
  @ApiProperty() @IsObject() @Type(() => Coordinates) @ValidateNested() dropoff!: Coordinates;

  @ApiPropertyOptional({ type: [Line], description: 'Provide items or an evaluation total, never both.' })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray() @IsObject({ each: true }) @ArrayMinSize(1) @ArrayMaxSize(50) @Type(() => Line) @ValidateNested({ each: true })
  items?: Line[];

  @ApiPropertyOptional({ example: 249.99, description: 'INR, evaluation actors only' })
  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(21474836.47)
  total?: number;
}

export function view(row: typeof orders.$inferSelect) {
  return { id: row.id, restaurant_id: row.restaurantId, total: toRupees(row.totalPaise), status: row.status };
}

@ApiBearerAuth()
@Controller()
export class OrdersController {
  constructor(private database: Database) {}

  @Get('restaurants/:id/menu') @Roles('customer', 'restaurant', 'admin')
  async list(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal) {
    const rows = await this.database.db.select({ id: menu.id, name: menu.name, price: menu.pricePaise })
      .from(menu).innerJoin(actors, eq(actors.id, menu.restaurantId))
      .where(and(eq(menu.restaurantId, id), eq(actors.evaluation, actor.evaluation))).orderBy(menu.name);
    if (!rows.length) throw new NotFoundException();
    return { items: rows.map(row => ({ ...row, price: toRupees(row.price) })) };
  }

  @Get('admin/dispatch/:id') @Roles('admin')
  @ApiOkResponse({ description: 'Latest search policy and outcome for an order.' })
  async decision(@Param('id', ParseUUIDPipe) id: string) {
    const result = await this.database.db.execute(sql`
      SELECT order_id,attempts,decision FROM dispatch_jobs WHERE order_id=${id}
        AND kind='DISPATCH' AND decision IS NOT NULL ORDER BY created_at DESC LIMIT 1`);
    if (!result.rowCount) throw new NotFoundException();
    return result.rows[0];
  }

  @Get('orders/:id') @Roles('customer', 'restaurant', 'rider', 'admin')
  @ApiOkResponse({ type: OrderResponse })
  async read(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal) {
    const scope = {
      customer: eq(orders.customerId, actor.sub),
      restaurant: eq(orders.restaurantId, actor.sub),
      admin: undefined,
      rider: sql`EXISTS (SELECT 1 FROM ${offers} WHERE ${offers.orderId} = ${orders.id}
        AND ${offers.riderId} = ${actor.sub} AND ${offers.state} = 'ACCEPTED')`,
    }[actor.role];
    const [row] = await this.database.db.select().from(orders).where(and(eq(orders.id, id), scope));
    if (!row) throw new NotFoundException();
    return view(row);
  }

  @Post('orders') @Roles('customer')
  @ApiBody({type:CreateOrder, examples:{
    evaluation:{summary:'Test actors only',value:{restaurant_id:'47c7a7fe-70d0-4f4d-8b75-e8de32762795',dropoff:{lat:21.18,lng:72.84},total:249.99}},
    menu:{summary:'Menu checkout',value:{restaurant_id:'47c7a7fe-70d0-4f4d-8b75-e8de32762795',dropoff:{lat:21.18,lng:72.84},
      items:[{menu_item_id:'590c476e-c52a-47d2-a6ce-7474a6cbf36a',quantity:1}]}},
  }})
  @ApiHeader({ name:'Idempotency-Key', required:true, description:'Use a new key per customer order. Repeat the same body and key to return the original response.' })
  @ApiCreatedResponse({ type: OrderResponse })
  @Limit('create')
  async create(@Actor() actor: Principal, @Headers('idempotency-key') key: string, @Body() body: CreateOrder) {
    if (!key?.trim() || key.length > 255) throw new BadRequestException('Idempotency-Key required (1–255 characters)');
    if (!!body.items === (body.total !== undefined)) throw new BadRequestException('Supply exactly one of items or total');
    if (!body.items && !(evaluationEnabled() && actor.evaluation)) throw new ForbiddenException('Menu items required');

    const restaurantId = body.restaurant_id.toLowerCase();
    const lines = body.items?.map(item => ({ id: item.menu_item_id.toLowerCase(), quantity: item.quantity }))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (lines && new Set(lines.map(l => l.id)).size !== lines.length) {
      throw new BadRequestException('Duplicate menu item');
    }
    const { lat, lng } = body.dropoff;
    const digest = createHash('sha256').update(JSON.stringify([restaurantId, lat, lng, lines, body.total])).digest('hex');

    return this.database.db.transaction(async tx => {
      // Serialize just this customer's key, even when the creation row does not yet exist.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.sub + ':' + key}, 0))`);
      const [saved] = await tx.select().from(creationKeys)
        .where(and(eq(creationKeys.customerId, actor.sub), eq(creationKeys.key, key)));
      if (saved) {
        if (saved.requestHash !== digest) {
          throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'Key already used for a different order' });
        }
        return saved.response;
      }

      const [shop] = await tx.select({ id: restaurants.id }).from(restaurants)
        .innerJoin(actors, eq(actors.id, restaurants.id))
        .where(and(eq(restaurants.id, restaurantId), eq(actors.evaluation, actor.evaluation)));
      if (!shop) throw new NotFoundException('Restaurant unavailable');

      let items;
      let totalPaise: number;
      if (lines) {
        const prices = await tx.select().from(menu).where(and(eq(menu.restaurantId, restaurantId),
          inArray(menu.id, lines.map(line => line.id))));
        const lookup = new Map(prices.map(p => [p.id, p]));
        items = lines.map(line => {
          const item = lookup.get(line.id);
          if (!item) throw new BadRequestException('Menu item unavailable at this restaurant');
          return { ...line, name: item.name, unitPaise: item.pricePaise };
        });
        totalPaise = items.reduce((sum, item) => sum + item.unitPaise * item.quantity, 0);
        if (totalPaise > 2147483647) throw new BadRequestException('Order total too large');
      } else {
        totalPaise = toPaise(body.total!);
      }

      const [order] = await tx.insert(orders).values({
        restaurantId, customerId: actor.sub, totalPaise, items, dropoff: geography(body.dropoff),
      }).returning();
      const response = view(order);
      await tx.insert(events).values({ orderId: order.id, actorId: actor.sub, kind: 'CREATED', current: 'PLACED' });
      await tx.insert(creationKeys).values({ customerId: actor.sub, key, requestHash: digest, orderId: order.id, response });
      return response;
    });
  }
}
