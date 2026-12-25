import { Limit } from './limits';
import {
  BadRequestException, Body, Controller, HttpException, Ip, NotFoundException, Post, Res,
} from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsObject, Max, Min, ValidateNested } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Response } from 'express';
import { Public, Role, Tokens } from './auth';
import { Coordinates, geography } from './coordinates';
import { Database, evaluationEnabled } from './db/database';
import { actors, menu, restaurants, riders } from './db/schema';

class CreateActors {
  @ApiProperty({ type:'integer', minimum:0, maximum:500, example:2 }) @IsInt() @Min(0) @Max(500) riders!: number;
  @ApiProperty({ type:'integer', minimum:0, maximum:500, example:1 }) @IsInt() @Min(0) @Max(500) restaurants!: number;
  @ApiProperty({ type:'integer', minimum:0, maximum:500, example:1 }) @IsInt() @Min(0) @Max(500) customers!: number;
  @ApiProperty() @IsObject() @Type(() => Coordinates) @ValidateNested() near!: Coordinates;
  @ApiProperty({ type:'integer', minimum:1, maximum:100, example:2 }) @IsInt() @Min(1) @Max(100) rider_capacity!: number;
}

@Controller('eval')
export class EvaluationController {
  constructor(private database: Database, private tokens: Tokens) {}

  @Public() @Post('actors')
  @Limit('eval')
  async create(@Body() body: CreateActors, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    if (!evaluationEnabled()) throw new NotFoundException();
    const count = body.customers + body.restaurants + body.riders;
    if (count < 1 || count > 1000) throw new BadRequestException('Request 1 to 1000 actors');
    return this.database.db.transaction(async tx => {
      // One statement per quota. A rejected request rolls both counters back.
      for (const [group, cost, limit] of [['calls', 1, 60], ['actors', count, 3000]] as const) {
        const result = await tx.execute(sql`
          INSERT INTO quota_windows(scope, window_start, used)
          VALUES (${'eval:' + ip + ':' + group}, date_trunc('minute', now()), ${cost})
          ON CONFLICT (scope, window_start) DO UPDATE SET used = quota_windows.used + excluded.used
          WHERE quota_windows.used + excluded.used <= ${limit}
          RETURNING used`);
        if (!result.rowCount) {
          res.setHeader('Retry-After', '60');
          throw new HttpException('Evaluation quota reached', 429);
        }
      }
      const make = (role: Exclude<Role, 'admin'>, n: number) =>
        Array.from({ length: n }, () => ({ id: randomUUID(), role, evaluation: true }));
      const rs = make('rider', body.riders);
      const shops = make('restaurant', body.restaurants);
      const buyers = make('customer', body.customers);
      await tx.insert(actors).values([...rs, ...shops, ...buyers]);
      if (rs.length) {
        await tx.insert(riders).values(rs.map(({ id }) => ({ id, capacity: body.rider_capacity })));
      }
      if (shops.length) {
        await tx.insert(restaurants).values(shops.map(({ id }) => ({ id, pickup: geography(body.near) })));
        await tx.insert(menu).values(shops.flatMap(({ id: restaurantId }) => [
          { restaurantId, name: 'Masala dosa', pricePaise: 12000 },
          { restaurantId, name: 'Lassi', pricePaise: 4950 },
        ]));
      }
      const sign = ({ id, role }: { id: string; role: Role }) =>
        ({ id, token: this.tokens.issue(id, role, true) });
      return {
        riders: rs.map(r => ({ ...sign(r), capacity: body.rider_capacity })),
        restaurants: shops.map(sign), customers: buyers.map(sign),
      };
    });
  }
}
