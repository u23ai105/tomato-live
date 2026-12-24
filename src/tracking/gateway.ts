import {
  Controller, Get, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit,
  Param, ParseUUIDPipe, Res, UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProduces } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import type { Response } from 'express';
import { Client } from 'pg';
import { Actor, Principal, Roles } from '../auth';
import { Database } from '../db/database';
import { Limit, rejectLimit } from '../limits';
import { snapshot } from './snapshot';

type Feed = {
  id: string; customer: string; clients: Set<Response>; busy: boolean; dirty: boolean;
  deadline?: NodeJS.Timeout;
};

@Injectable()
export class Gateway implements OnModuleInit, OnModuleDestroy {
  private feeds = new Map<string, Feed>();
  private counts = new Map<string, number>();
  private listener?: Client;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private stopped = false;

  constructor(private database: Database) {}

  async onModuleInit() {
    if (!process.env.DATABASE_URL) return;
    await this.listen();
    this.heartbeat = setInterval(() => {
      for (const feed of this.feeds.values()) {
        for (const res of feed.clients) this.send(res, ': heartbeat\n\n');
        // Recover even from a silently stalled notification socket.
        this.refresh(feed);
      }
    }, 15000);
  }

  private async listen() {
    const client = new Client({ connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 3000, application_name: 'tomato-tracking' });
    this.listener = client;
    const reconnect = () => {
      if (this.stopped || this.listener !== client) return;
      this.listener = undefined;
      void client.end().catch(() => {});
      this.retry = setTimeout(() => void this.listen(), 1000);
    };
    client.on('error', reconnect).on('end', reconnect);
    client.on('notification', ({ payload }) => {
      const feed = payload && this.feeds.get(payload);
      if (feed) this.refresh(feed);
    });
    try {
      await client.connect();
      await client.query('LISTEN tomato_tracking');
      for (const feed of this.feeds.values()) this.refresh(feed);
    } catch { reconnect(); }
  }

  private send(res: Response, chunk: string) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 64 * 1024) res.destroy();
    else res.write(chunk);
  }

  private refresh(feed: Feed) {
    // A notification during the query schedules one more read. Reads never race each other.
    if (feed.busy) { feed.dirty = true; return; }
    feed.busy = true;
    void snapshot(this.database,feed.id,feed.customer).then(state => {
      if (this.feeds.get(feed.id) !== feed) return;
      clearTimeout(feed.deadline);
      if (state?.refreshMs) feed.deadline = setTimeout(() => this.refresh(feed), state.refreshMs + 1);
      for (const res of feed.clients) {
        if (state) this.send(res, 'data: ' + JSON.stringify(state.data) + '\n\n');
        if (!state || state.terminal) res.end();
      }
    }).catch(() => {
      // Never keep displaying an old ETA as a live update during a database failure.
      for (const res of feed.clients) res.end();
    }).finally(() => {
      feed.busy = false;
      if (feed.dirty && feed.clients.size) {
        feed.dirty = false;
        this.refresh(feed);
      }
    });
  }

  async subscribe(id: string, actor: Principal, res: Response) {
    const customer = actor.sub;
    const owned = await this.database.db.execute(sql`
      SELECT 1 FROM orders WHERE id=${id} AND customer_id=${customer}`);
    if (!owned.rowCount) throw new NotFoundException();
    if (res.destroyed) return;
    const remaining = actor.exp * 1000 - Date.now();
    if (remaining <= 0) throw new UnauthorizedException();
    const count = this.counts.get(customer) ?? 0;
    if (count >= 5 || this.feeds.size >= 5000) rejectLimit(res, 2);
    this.counts.set(customer, count+1);
    const feed: Feed = this.feeds.get(id) ?? { id, customer, clients: new Set(), busy: false, dirty: false };
    this.feeds.set(id,feed);
    feed.clients.add(res);
    const expiry = setTimeout(() => res.end(), remaining);
    res.once('close', () => {
      clearTimeout(expiry);
      feed.clients.delete(res);
      const left = (this.counts.get(customer) ?? 1) - 1;
      if (left) this.counts.set(customer, left);
      else this.counts.delete(customer);
      if (!feed.clients.size) {
        clearTimeout(feed.deadline);
        this.feeds.delete(id);
      }
    });
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    this.send(res, 'retry: 1500\n\n');
    this.refresh(feed);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    for (const feed of this.feeds.values()) {
      clearTimeout(feed.deadline);
      for (const res of feed.clients) res.end();
    }
    this.feeds.clear();
    await this.listener?.end();
  }
}

@ApiBearerAuth()
@Controller('orders')
export class TrackingController {
  constructor(private gateway: Gateway) {}

  @Get(':id/track') @Roles('customer') @ApiProduces('text/event-stream')
  @ApiOkResponse({ description: 'SSE snapshots with order_id, status, timestamp, rider_id, location, stale, stationary and eta_seconds.' })
  @Limit('track')
  track(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal, @Res() res: Response) {
    return this.gateway.subscribe(id.toLowerCase(), actor, res);
  }
}
