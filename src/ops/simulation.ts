import { ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { Database, evaluationEnabled } from '../db/database';

export const scenarios = ['city', 'surge', 'batch'] as const;
export type Scenario = (typeof scenarios)[number];
type Actor = { id: string; token: string };
type Point = { lat: number; lng: number };
type Stop = Point & { order_id: string; kind: 'PICKUP' | 'DROPOFF' };
type Riders = Actor & { position: Point; stops: Stop[] };
const center = { lat: 21.171, lng: 72.806 };
const point = (x: number, y: number) => ({ lat: center.lat + y / 111, lng: center.lng + x / 104 });
const kitchens = [
  point(-1.45, 0.68),
  point(0.03, 1.07),
  point(1.54, 0.45),
  point(0.85, -0.9),
  point(-0.85, -0.78),
];
const distance = (a: Point, b: Point) => Math.hypot((a.lat - b.lat) * 111, (a.lng - b.lng) * 104);

// Only enabled in an isolated evaluation installation. Requests never take an
// origin or payment amount from the browser. All order changes use public APIs.
@Injectable()
export class Simulation {
  private running = false;
  private draining = false;
  private scenario: Scenario = 'city';
  private failure = false;
  private total = 0;
  private completed = 0;
  private customers = new Map<string, Actor>();
  private base = '';
  constructor(private database: Database) {}

  state() {
    return {
      enabled:
        evaluationEnabled() &&
        process.env.ENABLE_OPS_SIMULATION === 'true' &&
        !!process.env.PAYMENT_WEBHOOK_SECRET,
      running: this.running,
      draining: this.draining,
      scenario: this.scenario,
      failed: this.failure,
      total: this.total,
      completed: this.completed,
      demo_orders: [...this.customers.keys()],
    };
  }

  start(scenario: Scenario, port: number) {
    if (!this.state().enabled) throw new NotFoundException();
    if (this.failure) throw new ConflictException('Restart the isolated demo after a failed simulation');
    if (this.running) throw new ConflictException('A simulation is running');
    this.base = 'http://127.0.0.1:' + port + '/api';
    this.running = true;
    this.failure = false;
    this.draining = false;
    this.scenario = scenario;
    this.customers.clear();
    this.completed = 0;
    this.total = scenario === 'batch' ? 2 : scenario === 'surge' ? 8 : 20;
    void this.drive(scenario)
      .catch(() => {
        this.failure = true;
      })
      .finally(() => {
        this.running = false;
        this.draining = false;
      });
    return this.state();
  }

  drain() {
    if (!this.state().enabled) throw new NotFoundException();
    if (!this.running) throw new ConflictException('No simulation running');
    this.draining = true;
    return this.state();
  }

  async ask(id: string, question: string) {
    const owner = this.customers.get(id);
    if (!owner || !this.state().enabled) throw new NotFoundException();
    return this.api('/support/ask', owner, { order_id: id, question });
  }

  private async api<T>(
    path: string,
    actor?: Actor,
    data?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const res = await fetch(this.base + path, {
      method: data ? 'POST' : 'GET',
      body: JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
        ...headers,
      },
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpException('Simulation API request failed', res.status);
    }
    return res.json() as Promise<T>;
  }

  private async drive(scenario: Scenario) {
    const size = scenario === 'city' ? 14 : this.total / 2;
    const { riders, customers } = await this.api<{ riders: Actor[]; customers: Actor[] }>(
      '/eval/actors',
      undefined,
      {
        riders: size,
        customers: this.total,
        restaurants: 0,
        rider_capacity: 2,
        near: center,
      },
    );
    const shops: Actor[] = [];
    const fleet: Riders[] = riders.map((r, i) => {
      const angle = i * 2.4,
        radius = scenario === 'surge' ? 3.85 : 0.52 + (i % 5) * 0.43;
      return {
        ...r,
        stops: [],
        position: point(Math.cos(angle) * radius, Math.sin(angle) * radius * 0.93),
      };
    });
    const move = (id: string, actor: Actor, status: string) =>
      this.api('/orders/' + id + '/status', actor, { status });
    const ping = (r: Riders) => this.api('/riders/' + r.id + '/location', r, r.position);
    try {
      const places = scenario === 'city' ? kitchens : [center];
      for (const near of places) {
        const actors = await this.api<{ restaurants: Actor[] }>('/eval/actors', undefined, {
          riders: 0,
          customers: 0,
          restaurants: 1,
          rider_capacity: 2,
          near,
        });
        shops.push(actors.restaurants[0]);
      }
      await Promise.all(fleet.map(ping));
      const create = async (i: number) => {
        const index = Math.floor(i / 2) % places.length;
        const origin = places[index],
          restaurant = shops[index],
          customer = customers[i];
        const angle = 1.85 + i - (i % 2);
        const offset = 0.65 + (i % 2) * 0.15;
        const dropoff = {
          lat: origin.lat + (Math.cos(angle) * offset) / 111,
          lng: origin.lng + (Math.sin(angle) * offset) / 104,
        };
        const { id, total } = await this.api<{ id: string; total: number }>(
          '/orders',
          customer,
          {
            restaurant_id: restaurant.id,
            dropoff,
            total: 120 + 7 * i,
          },
          { 'Idempotency-Key': randomUUID() },
        );
        this.customers.set(id, customer);
        const event = {
          id: randomUUID(),
          type: 'payment.succeeded',
          data: { order_id: id, amount: total },
        };
        const ts = Math.floor(Date.now() / 1000);
        const mac = createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET!)
          .update(ts + '.' + JSON.stringify(event))
          .digest('hex');
        await this.api('/payments/webhook', undefined, event, { 'X-Signature': 't=' + ts + ',v1=' + mac });
        await move(id, restaurant, 'ACCEPTED');
        return () => move(id, restaurant, 'READY');
      };
      const pending: (() => Promise<unknown>)[] = [];
      const start = Date.now();
      let created = 0,
        nextPing = start + 5000;
      while (this.completed < this.total) {
        if (Date.now() - start > 420000) throw new Error('Simulation timed out');
        if (this.draining) this.total = created;
        if (created < this.total) {
          const amount =
            scenario === 'city' ? Math.min(created ? 2 : 10, this.total - created) : this.total;
          pending.push(...(await Promise.all(Array.from({ length: amount }, () => create(created++)))));
        }
        const ready = this.draining || scenario !== 'city' ? pending.length : pending.length > 6 ? 6 : 2;
        await Promise.all(pending.splice(0, ready).map((action) => action()));
        const shouldMove = Date.now() >= nextPing || this.draining;
        if (shouldMove) nextPing = Date.now() + 5000;
        await Promise.all(
          fleet.map(async (r, i) => {
            const path = '/riders/' + r.id;
            const { offers } = await this.api<{ offers: { order_id: string; offer_id: string }[] }>(
              path + '/offers',
              r,
            );
            let changed = false;
            for (const f of offers) {
              if (!this.customers.has(f.order_id)) continue;
              try {
                await this.api(path + '/offers/' + f.offer_id + '/accept', r, {});
                changed = true;
              } catch (e) {
                if (!(e instanceof HttpException && e.getStatus() === 409)) throw e;
              }
            }
            if (changed) r.stops = (await this.api<{ stops: Stop[] }>(path + '/route', r)).stops;
            if (!shouldMove) return;
            const stop = r.stops[0];
            const target =
              stop ??
              point(Math.sin(i + Date.now() / 60000) * 1.9, Math.cos(i + Date.now() / 60000) * 1.15);
            const ratio = this.draining
              ? 1
              : Math.min(
                  1,
                  (scenario === 'surge' ? 0.42 : 0.14) / Math.max(0.001, distance(r.position, target)),
                );
            r.position = {
              lat: r.position.lat + (target.lat - r.position.lat) * ratio,
              lng: r.position.lng + (target.lng - r.position.lng) * ratio,
            };
            await ping(r);
            while (r.stops.length && distance(r.position, r.stops[0]) < 0.001) {
              const item = r.stops.shift()!;
              await move(item.order_id, r, item.kind === 'PICKUP' ? 'PICKED_UP' : 'DELIVERED');
              if (item.kind === 'DROPOFF') this.completed++;
            }
          }),
        );
        if (this.completed < this.total) await wait(this.draining ? 1100 : 1800);
      }
    } finally {
      // Only release positions created by this run, after a clean drain.
      if (this.completed === this.total)
        await this.database.db.execute(sql`
        DELETE FROM rider_locations WHERE rider_id=ANY(${sql.param(riders.map((r) => r.id))}::uuid[])`);
    }
  }
}
