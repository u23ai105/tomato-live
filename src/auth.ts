import { Limit } from './limits';
import {
  Body, CanActivate, Controller, createParamDecorator, ExecutionContext, ForbiddenException,
  HttpCode, Injectable, Post, ServiceUnavailableException, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, isUUID } from 'class-validator';
import { verify } from 'argon2';
import { eq } from 'drizzle-orm';
import { Database, evaluationEnabled } from './db/database';
import { actors, role } from './db/schema';

export type Role = typeof role.enumValues[number];
export type Principal = { sub: string; role: Role; evaluation: boolean; exp: number };
export const Public = () => SetMetadata('public', true);
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);
export const Actor = createParamDecorator((_, ctx: ExecutionContext): Principal =>
  ctx.switchToHttp().getRequest().actor);

const issuer = 'tomato-live';
const audience = 'tomato-api';

@Injectable()
export class Tokens {
  private readonly jwt = new JwtService();
  private get secret() {
    const key = process.env.JWT_SECRET;
    if (!key || Buffer.byteLength(key) < 32) throw new ServiceUnavailableException();
    return key;
  }

  issue(id: string, role: Role, evaluation = false) {
    return this.jwt.sign({ sub: id, role, evaluation }, {
      secret: this.secret, issuer, audience, algorithm: 'HS256',
      expiresIn: role === 'admin' ? 900 : 3600,
    });
  }

  read(header?: string): Principal {
    const token = /^Bearer ([^ ]+)$/i.exec(header ?? '')?.[1];
    if (!token) throw new UnauthorizedException();
    const secret = this.secret;
    try {
      const actor = this.jwt.verify<Principal>(token, { secret, issuer, audience, algorithms: ['HS256'] });
      if (!isUUID(actor.sub) || !role.enumValues.includes(actor.role) ||
          !Number.isInteger(actor.exp) || typeof actor.evaluation !== 'boolean' ||
          (actor.evaluation && (!evaluationEnabled() || actor.role === 'admin'))) {
        throw new UnauthorizedException();
      }
      return actor;
    } catch {
      throw new UnauthorizedException();
    }
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private tokens: Tokens, private reflector: Reflector) {}

  canActivate(ctx: ExecutionContext) {
    const handler = ctx.getHandler();
    if (this.reflector.get('public', handler)) return true;
    const request = ctx.switchToHttp().getRequest();
    const actor = this.tokens.read(request.headers.authorization);
    const allowed = this.reflector.get<Role[]>('roles', handler);
    if (!allowed?.includes(actor.role)) throw new ForbiddenException();
    request.actor = actor;
    return true;
  }
}

class Login {
  @ApiProperty() @IsString() @Length(1, 100) login!: string;
  @ApiProperty() @IsString() @Length(1, 256) password!: string;
}

@Controller('auth')
export class AuthController {
  constructor(private database: Database, private tokens: Tokens) {}

  @Public() @Post('login') @HttpCode(200)
  @Limit('login')
  async login(@Body() body: Login) {
    const [actor] = await this.database.db.select().from(actors).where(eq(actors.login, body.login));
    if (!actor?.passwordHash || actor.evaluation || !await verify(actor.passwordHash, body.password)) {
      throw new UnauthorizedException();
    }
    return { id: actor.id, role: actor.role, token: this.tokens.issue(actor.id, actor.role) };
  }
}
