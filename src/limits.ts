import {
  CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor, SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { Principal } from './auth';

// [tokens replenished per second, maximum burst]
const limits = {
  login: [0.5, 8], location: [1, 5], poll: [5, 10], accept: [10, 20],
  track: [2, 12], create: [20, 150], status: [300, 600], payment: [200, 400],
  read: [30, 100], eval: [2, 10], support: [0.2, 5],
} as const;
type Group = keyof typeof limits;
export const Limit = (group: Group) => SetMetadata('limit', group);

type Bucket = { updated: number; balance: number };
export class Buckets {
  private entries = new Map<string, Bucket>();
  constructor(private max = 50000) {}

  consume(key: string, rate: number, burst: number, now = performance.now()) {
    const entry = this.entries.get(key);
    if (!entry && this.entries.size >= this.max) {
      // Map insertion order tracks last use. Never evict an active key to admit new traffic.
      for (const [id, old] of this.entries) {
        if (now-old.updated < 120000) break;
        this.entries.delete(id);
      }
      if (this.entries.size >= this.max) return 1;
    }
    const available = entry ? Math.min(burst,entry.balance + (now-entry.updated)*rate/1000) : burst;
    this.entries.delete(key);
    this.entries.set(key, { updated: now, balance: available >= 1 ? available-1 : available });
    return available >= 1 ? 0 : Math.ceil((1-available)/rate);
  }
}

export function rejectLimit(response: Response, seconds: number): never {
  response.setHeader('Retry-After', String(seconds));
  throw new HttpException('Rate limit exceeded',429);
}

@Injectable()
export class RouteLimits implements NestInterceptor {
  private buckets = new Buckets();
  constructor(private reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler) {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request & { actor?: Principal }>();
    const group = this.reflector.get<Group>('limit',ctx.getHandler()) ?? 'read';
    const [rate,burst] = limits[group];
    // Nest guards (including signature verification) run before this interceptor.
    const subject = req.actor ? req.actor.role + '/' + req.actor.sub : 'ip/' + req.ip;
    const delay = this.buckets.consume(group + '/' + subject, rate, burst);
    if (delay) rejectLimit(http.getResponse(), delay);
    return next.handle();
  }
}
