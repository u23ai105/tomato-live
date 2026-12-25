import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Max, Min } from 'class-validator';
import { sql } from 'drizzle-orm';

export class Coordinates {
  @ApiProperty({ minimum: -90, maximum: 90, example: 21.17 }) @IsNumber() @Min(-90) @Max(90) lat!: number;
  @ApiProperty({ minimum: -180, maximum: 180, example: 72.83 }) @IsNumber() @Min(-180) @Max(180) lng!: number;
}

export const geography = ({ lat, lng }: Coordinates) =>
  sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
