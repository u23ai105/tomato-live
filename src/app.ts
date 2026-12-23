import 'reflect-metadata';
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
import { APP_GUARD, NestFactory } from '@nestjs/core';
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
        message: status >= 500 ? 'Internal server error' :
          Array.isArray(message) ? message.join(', ') : String(message),
      },
    });
  }
}

@Module({
  controllers: [HealthController, AuthController, EvaluationController, OrdersController, LifecycleController, PaymentsController, RidersController],
  providers: [Database, Tokens, { provide: APP_GUARD, useClass: AuthGuard }],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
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
