import { sql } from 'drizzle-orm';
import {
  boolean, check, customType, foreignKey, index, integer, jsonb, pgEnum, pgTable,
  primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid().primaryKey().defaultRandom();
const time = () => timestamp({ withTimezone: true });
const now = () => time().notNull().default(sql`clock_timestamp()`);
const point = customType<{ data: string }>({ dataType: () => 'geography(Point,4326)' });

export const role = pgEnum('actor_role', ['customer', 'restaurant', 'rider', 'admin']);
export const status = pgEnum('order_status', [
  'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED',
]);
export const actors = pgTable('actors', {
  id: id(), evaluation: boolean().notNull().default(false), role: role().notNull(), login: text().unique(), passwordHash: text('password_hash'),
  createdAt: now(),
}, t => [
  unique().on(t.id, t.role),
  check('credentials_pair', sql`(${t.login} IS NULL) = (${t.passwordHash} IS NULL)`),
]);

// Fixed role columns let composite foreign keys reject a rider used as a customer.
export const riders = pgTable('riders', {
  id: uuid().primaryKey(), role: role().notNull().default('rider'),
  capacity: integer().notNull(), reserved: integer().notNull().default(0),
  active: integer().notNull().default(0), routeVersion: integer().notNull().default(0),
}, t => [
  foreignKey({ columns: [t.id, t.role], foreignColumns: [actors.id, actors.role] }),
  check('rider_role', sql`${t.role} = 'rider'`),
  check('available_slots', sql`${t.capacity} > 0 AND ${t.active} >= 0 AND ${t.reserved} >= 0
    AND ${t.active} + ${t.reserved} <= ${t.capacity}`),
]);

export const restaurants = pgTable('restaurants', {
  id: uuid().primaryKey(), role: role().notNull().default('restaurant'), pickup: point().notNull(),
}, t => [
  foreignKey({ columns: [t.id, t.role], foreignColumns: [actors.id, actors.role] }),
  check('restaurant_role', sql`${t.role} = 'restaurant'`),
  index('restaurants_geo').using('gist', t.pickup),
]);

export const locations = pgTable('rider_locations', {
  riderId: uuid().primaryKey().references(() => riders.id), position: point().notNull(),
  seenAt: now(), sampledAt: time(), speedMps: integer(), stationarySince: time(),
}, t => [index('riders_geo').using('gist', t.position)]);

export const orders = pgTable('orders', {
  id: id(), customerId: uuid().notNull(), customerRole: role().notNull().default('customer'),
  restaurantId: uuid().notNull().references(() => restaurants.id),
  totalPaise: integer().notNull(), items: jsonb(), dropoff: point().notNull(),
  status: status().notNull().default('PLACED'), createdAt: now(), updatedAt: now(),
  readyAt: time(), promisedAt: time(),
}, t => [
  foreignKey({ columns: [t.customerId, t.customerRole], foreignColumns: [actors.id, actors.role] }),
  check('customer_role', sql`${t.customerRole} = 'customer'`),
  check('positive_total', sql`${t.totalPaise} > 0`),
  unique().on(t.id, t.totalPaise), unique().on(t.id, t.customerId),
  index('ops_recent').on(sql`(${t.status} IN ('DELIVERED','CANCELLED'))`, t.createdAt.desc()),
  index('ops_ready').on(t.readyAt),
  index('ops_delivered').on(t.updatedAt).where(sql`${t.status}='DELIVERED'`),
  index('customer_orders').on(t.customerId, t.createdAt),
  index('ready_orders').on(t.restaurantId, t.readyAt).where(sql`${t.status} = 'READY'`),
]);

export const creationKeys = pgTable('creation_keys', {
  customerId: uuid().notNull(), key: text().notNull(), requestHash: text().notNull(),
  orderId: uuid().notNull().unique(), response: jsonb().notNull(),
  httpStatus: integer().notNull().default(201),
}, t => [
  primaryKey({ columns: [t.customerId, t.key] }),
  foreignKey({ columns: [t.orderId, t.customerId], foreignColumns: [orders.id, orders.customerId] }),
  check('key_size', sql`length(${t.key}) BETWEEN 1 AND 255`),
]);

// Only verified successful payments enter this table.
export const payments = pgTable('payments', {
  eventId: text().primaryKey(), orderId: uuid().notNull().unique(),
  amountPaise: integer().notNull(), receivedAt: now(), refundReviewAt: time(),
}, t => [
  foreignKey({ columns: [t.orderId, t.amountPaise], foreignColumns: [orders.id, orders.totalPaise] }),
]);

export const events = pgTable('order_events', {
  id: id(), orderId: uuid().notNull().references(() => orders.id),
  actorId: uuid().references(() => actors.id), kind: text().notNull(),
  previous: status(), current: status(), reason: text(), createdAt: now(),
}, t => [index('ops_activity').on(t.createdAt), index('order_history').on(t.orderId, t.createdAt)]);

export const offerState = pgEnum('offer_state', ['PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED', 'COMPLETED']);
// An accepted offer IS the assignment. One index excludes both kinds of live claim.
export const offers = pgTable('offers', {
  id: id(), orderId: uuid().notNull().references(() => orders.id),
  riderId: uuid().notNull().references(() => riders.id), state: offerState().notNull().default('PENDING'),
  offeredAt: now(), expiresAt: time().notNull(), acceptedAt: time(), routeVersion: integer().notNull(),
}, t => [
  uniqueIndex('one_live_claim').on(t.orderId).where(sql`${t.state} IN ('PENDING','ACCEPTED')`),
  index('ops_first_offer').on(t.orderId,t.offeredAt),
  index('ops_pending').on(t.expiresAt).where(sql`${t.state}='PENDING'`),
  index('rider_offers').on(t.riderId, t.state, t.expiresAt),
  unique().on(t.id, t.orderId), unique().on(t.id, t.riderId),
  check('offer_window', sql`${t.expiresAt} = ${t.offeredAt} + interval '30 seconds'`),
  check('accepted_in_time', sql`(${t.acceptedAt} IS NULL OR
    (${t.acceptedAt} >= ${t.offeredAt} AND ${t.acceptedAt} < ${t.expiresAt}))
    AND (${t.state} = 'CANCELLED' OR
    (${t.acceptedAt} IS NOT NULL) = (${t.state} IN ('ACCEPTED','COMPLETED')))`),
]);

export const stops = pgTable('route_stops', {
  riderId: uuid().notNull(), offerId: uuid().notNull(), kind: text().notNull(),
  sequence: integer().notNull(), completedAt: time(),
}, t => [
  primaryKey({ columns: [t.offerId, t.kind] }),
  foreignKey({ columns: [t.offerId, t.riderId], foreignColumns: [offers.id, offers.riderId] }),
  uniqueIndex('open_stop').on(t.riderId, t.sequence).where(sql`${t.completedAt} IS NULL`),
  check('stop_kind', sql`${t.kind} IN ('PICKUP','DROPOFF')`),
]);

export const jobs = pgTable('dispatch_jobs', {
  id: id(), orderId: uuid().notNull().references(() => orders.id),
  offerId: uuid().unique(), kind: text().notNull(), dueAt: now(), createdAt: now(),
  leaseUntil: time(), claimToken: uuid(), attempts: integer().notNull().default(0),
  lastError: text(), finishedAt: time(), decision: jsonb(),
}, t => [
  foreignKey({ columns: [t.offerId, t.orderId], foreignColumns: [offers.id, offers.orderId] }),
  check('job_target', sql`(${t.kind} = 'DISPATCH' AND ${t.offerId} IS NULL)
    OR (${t.kind} = 'EXPIRE' AND ${t.offerId} IS NOT NULL)`),
  check('lease_pair', sql`(${t.claimToken} IS NULL) = (${t.leaseUntil} IS NULL)`),
  uniqueIndex('one_dispatch').on(t.orderId).where(sql`${t.kind} = 'DISPATCH' AND ${t.finishedAt} IS NULL`),
  index('ops_decisions').on(t.orderId,t.createdAt).where(sql`${t.kind}='DISPATCH'`),
  index('ops_surge').on(t.createdAt).where(sql`${t.decision}->>'reason'='SURGE'`),
  index('jobs_due').on(t.dueAt).where(sql`${t.finishedAt} IS NULL`),
]);

export const quotas = pgTable('quota_windows', {
  scope: text().notNull(), windowStart: time().notNull(), used: integer().notNull(),
}, t => [
  primaryKey({ columns: [t.scope, t.windowStart] }),
  check('quota_usage', sql`${t.used} >= 0`),
]);

export const menu = pgTable('menu_items', {
  id: id(), restaurantId: uuid().notNull().references(() => restaurants.id),
  name: text().notNull(), pricePaise: integer().notNull(),
}, t => [
  unique().on(t.restaurantId, t.name),
  check('positive_price', sql`${t.pricePaise} > 0`),
]);

// One row per running process. A successful queue poll advances this timestamp.
export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerId: uuid().primaryKey(),
  lastPoll: now(),
});
