import {
  Body, Controller, Get, HttpCode, Post, Query, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { Actor, Principal, Roles } from '../auth';
import { Limit } from '../limits';
import { SupportRouter } from './router';
import { SupportTools } from './tools';

export class OrderDataUnavailable extends ServiceUnavailableException {
  constructor() { super('Order data unavailable'); }
}

class Question {
  @ApiProperty({format:'uuid'}) @IsUUID() order_id!: string;
  @ApiProperty({example:'Why is it late?'})
  @IsString() @Length(1,500) @Matches(/\S/) question!: string;
}

class DelayPage {
  @ApiPropertyOptional({format:'uuid'}) @IsOptional() @IsUUID() cursor?: string;
}

@ApiBearerAuth()
@Controller()
export class SupportController {
  constructor(private router: SupportRouter, private tools: SupportTools) {}

  @Post('support/ask') @HttpCode(200) @Roles('customer') @Limit('support')
  @ApiOkResponse({
    description:'Customer-scoped tool result or clarification request',
    schema:{ type:'object', required:['answer','trace'], properties:{
      answer:{type:'string'}, needs_clarification:{type:'boolean'}, order_id:{type:'string',format:'uuid'},
      status:{type:'string'}, timestamp:{type:'string',format:'date-time'}, rider_id:{type:'string',nullable:true},
      location:{type:'object',nullable:true}, stale:{type:'boolean'}, stationary:{type:'boolean'},
      eta_seconds:{type:'integer',nullable:true}, delay:{type:'object'}, evidence:{type:'object'},
      trace:{type:'object',properties:{
        tool:{type:'string',nullable:true,enum:['get_order_tracking','explain_order_delay']},
        mode:{type:'string',enum:['local','groq']}, reason:{type:'string',nullable:true},latency_ms:{type:'integer'},
      }},
    }},
  })
  async ask(@Actor() actor: Principal,@Body() body: Question) {
    const started = performance.now();
    const id = body.order_id.toLowerCase();
    try {
      await this.tools.authorize(id,actor.sub);
      const route = await this.router.choose(body.question);
      const result = route.tool ? await this.tools.execute(route.tool,id,actor.sub) : {
        answer:'Would you like the current location and ETA, or a check for delivery delays?',
        needs_clarification:true,
      };
      return { ...result, trace:{ ...route, latency_ms:Math.round(performance.now()-started) } };
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throw new OrderDataUnavailable();
    }
  }

  @Get('admin/delays') @Roles('admin')
  @ApiOkResponse({description:'Active orders classified by stage, delay evidence and GPS freshness. Up to 100 per page.'})
  operations(@Query() query: DelayPage) {
    return this.tools.operations(query.cursor);
  }
}
