import 'reflect-metadata';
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
import { RidersController } from './dispatch/riders';
import { LifecycleController } from './lifecycle';
import { PaymentsController } from './payments';
import {
  ArgumentsHost, Catch, Controller, ExceptionFilter, Get, HttpException,
  HttpStatus, Module, ValidationPipe,
} from '@nestjs/common';
import { AuthController, AuthGuard, Public, Tokens } from './auth';
import { EvaluationController } from './evaluation';
import { OrdersController } from './orders';
import { Database } from './db/database';
import { APP_INTERCEPTOR, APP_GUARD, NestFactory } from '@nestjs/core';
import { ApiOkResponse, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Response } from 'express';

@Controller('health')
class HealthController {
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
        message: error instanceof OrderDataUnavailable ? error.message :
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
    Database, Tokens, Gateway, SupportRouter, SupportTools, Simulation,
    { provide: APP_INTERCEPTOR, useClass: RouteLimits },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const express = app.getHttpAdapter().getInstance();
  if (process.env.TRUSTED_PROXY) express.set('trust proxy', process.env.TRUSTED_PROXY);
  const ips = new Buckets(10000);
  app.use((req: Request,res: Response,next: NextFunction) => {
    const delay = ips.consume(req.ip ?? 'unknown', 500, 1000);
    if (!delay) return next();
    res.setHeader('Retry-After', String(delay));
    res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded' } });
  });
  app.use('/ops', serveStatic(join(__dirname,'ops-ui'),{index:'index.html'}));
  app.use('/api/admin', (_req:Request,res:Response,next:NextFunction)=>{
    res.set('Cache-Control','private, no-store');
    next();
  });
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ApiErrors());
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true, forbidNonWhitelisted: true, transform: true,
  }));
  const spec = new DocumentBuilder().setTitle('Tomato Live')
    .setVersion('0.1.0').addBearerAuth().build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, spec));
  return app;
}
