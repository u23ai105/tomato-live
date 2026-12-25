import 'reflect-metadata';
import { describeApi } from './openapi';
import { static as serveStatic } from 'express';
import { join } from 'node:path';
import { Simulation } from './ops/simulation';
import { OperationsController } from './ops/controller';
import { OrderDataUnavailable, SupportController } from './support/controller';
import { SupportRouter } from './support/router';
import { SupportTools } from './support/tools';
import { Gateway, TrackingController } from './tracking/gateway';
import { Buckets, RouteLimits } from './limits';
import type { Request, NextFunction } from 'express';
import { DispatchHealth } from './dispatch/health';
import { RidersController } from './dispatch/riders';
import { LifecycleController } from './lifecycle';
import { PaymentsController } from './payments';
import {
  ArgumentsHost, Catch, Controller, ExceptionFilter, Get, HttpException,
  HttpStatus, Module, ServiceUnavailableException, ValidationPipe,
} from '@nestjs/common';
import { AuthController, AuthGuard, Public, Tokens } from './auth';
import { EvaluationController } from './evaluation';
import { OrdersController } from './orders';
import { Database } from './db/database';
import { APP_INTERCEPTOR, APP_GUARD, NestFactory } from '@nestjs/core';
import { ApiOkResponse, ApiServiceUnavailableResponse, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Response } from 'express';

class DispatchUnavailable extends ServiceUnavailableException {
  constructor() { super({code:'NOT_READY', message:'Dispatch unavailable'}); }
}

@Controller('health')
class HealthController {
  constructor(private dispatch: DispatchHealth) {}

  @Public() @Get('ready')
  @ApiOkResponse({ description: 'Database reachable, recent worker progress and no stalled due work.' })
  @ApiServiceUnavailableResponse({ description: 'Dispatch unavailable. Retry after the next probe.' })
  async ready() {
    if (!await this.dispatch.ready()) {
      throw new DispatchUnavailable();
    }
    return {status:'ready'};
  }

  @Public() @Get()
  @ApiOkResponse({ description: 'API process is alive. Does not check the database or worker.' })
  check() {
    return { status: 'ok' };
  }
}

@Catch()
class ApiErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const http = error instanceof HttpException ? error : undefined;
    const status = http?.getStatus() ?? 500;
    const body = http?.getResponse();
    const message = typeof body === 'object' && 'message' in body ? body.message : body;
    host.switchToHttp().getResponse<Response>().status(status).json({
      error: {
        code: typeof body === 'object' && 'code' in body ? body.code : HttpStatus[status] ?? 'HTTP_ERROR',
        message: error instanceof OrderDataUnavailable || error instanceof DispatchUnavailable ? error.message :
          status >= 500 ? 'Internal server error' :
          Array.isArray(message) ? message.join(', ') : String(message),
      },
    });
  }
}

@Module({
  controllers: [
    HealthController, AuthController, EvaluationController, OrdersController, LifecycleController,
    PaymentsController, RidersController, TrackingController, SupportController, OperationsController,
  ],
  providers: [
    Database, DispatchHealth, Tokens, Gateway, SupportRouter, SupportTools, Simulation,
    { provide: APP_INTERCEPTOR, useClass: RouteLimits },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const express = app.getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  const proxy = process.env.TRUSTED_PROXY?.trim();
  // Express interprets a string as an address/subnet. The deployment has
  // exactly one private hop, and Nginx overwrites X-Forwarded-For.
  if (proxy) express.set('trust proxy', proxy === '1' ? 1 : proxy);
  const ips = new Buckets(10000);
  app.use('/api', (_req:Request,res:Response,next:NextFunction)=>{
    res.set('Cache-Control','private, no-store');
    next();
  });
  app.use((req: Request,res: Response,next: NextFunction) => {
    const delay = ips.consume(req.ip ?? 'unknown', 500, 1000);
    if (!delay) return next();
    res.setHeader('Retry-After', String(delay));
    res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded' } });
  });
  app.use('/ops', serveStatic(join(__dirname,'ops-ui'),{index:'index.html'}));
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ApiErrors());
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true, forbidNonWhitelisted: true, transform: true,
  }));
  const spec = new DocumentBuilder().setTitle('Tomato Live')
    .setDescription('Use POST /api/eval/actors to create test actors. Authorize with one actor token at a time. Use separate customers, restaurant and rider roles. An order needs a signed payment before restaurant acceptance. See the [API walkthrough](https://github.com/u23ai105/tomato-live#payment-and-order-walkthrough).')
    .setVersion('0.1.0').addBearerAuth().build();
  SwaggerModule.setup('docs', app, describeApi(SwaggerModule.createDocument(app, spec)));
  return app;
}
