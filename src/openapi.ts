import type { OpenAPIObject, SchemaObject, ResponseObject } from '@nestjs/swagger';

// Controllers own request validation and typed responses. Fill in the remaining
// HTTP wire formats (including frames written directly to Express) in one place.
const text: SchemaObject = { type: 'string' };
const flag: SchemaObject = { type: 'boolean' };
const integer: SchemaObject = { type: 'integer' };
const numeric: SchemaObject = { type: 'number' };
const uuid = { ...text, format: 'uuid' };
const time = { ...text, format: 'date-time' };
function record(properties: Record<string, SchemaObject>): SchemaObject {
  return { type: 'object', properties, required: Object.keys(properties) };
}
const array = (items: SchemaObject): SchemaObject => ({ type: 'array', items });
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const actor = { id: uuid, token: text };
const location = record({ lat: numeric, lng: numeric, seen_at: time });
const tracking = record({
  order_id: uuid,
  status: text,
  timestamp: time,
  rider_id: nullable(uuid),
  location: nullable(location),
  stale: flag,
  stationary: flag,
  eta_seconds: nullable(integer),
});
const delay = record({
  order_id: uuid,
  status: text,
  observed_at: time,
  stage: text,
  reason: text,
  stage_seconds: nullable(integer),
  threshold_seconds: nullable(integer),
  threshold_exceeded: flag,
  estimate_missed: flag,
  tracking_gap: flag,
  expired_offers: integer,
});
const contracts: Record<string, SchemaObject> = {
  '/api/health': record({ status: { ...text, enum: ['ok'] } }),
  '/api/health/ready': record({ status: { ...text, enum: ['ready'] } }),
  '/api/auth/login': record({ ...actor, role: text }),
  '/api/eval/actors': record({
    customers: array(record(actor)),
    restaurants: array(record(actor)),
    riders: array(record({ ...actor, capacity: integer })),
  }),
  '/api/restaurants/{id}/menu': record({ items: array(record({ id: uuid, name: text, price: numeric })) }),
  '/api/payments/webhook': record({ received: flag, order_id: uuid }),
  '/api/riders/{id}/location': record({ updated: flag }),
  '/api/riders/{id}/route': record({
    route_version: integer,
    stops: array(
      record({
        order_id: uuid,
        kind: { ...text, enum: ['PICKUP', 'DROPOFF'] },
        lat: numeric,
        lng: numeric,
      }),
    ),
  }),
  '/api/admin/dispatch/{id}': record({
    order_id: uuid,
    attempts: integer,
    decision: record({
      demand: integer,
      slots: integer,
      reason: text,
      radius: integer,
      outcome: text,
      pickup_metres: nullable(integer),
      skipped: integer,
    }),
  }),
  '/api/admin/delays': record({ orders: array(delay), next_cursor: nullable(uuid) }),
};

export function describeApi(doc: OpenAPIObject) {
  const components = (doc.components ??= {});
  const schemas = (components.schemas ??= {});
  schemas.ApiError = record({ error: record({ code: text, message: text }) });
  schemas.TrackingSnapshot = tracking;
  const error = (description: string): ResponseObject => ({
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
  });
  for (const [path, entry] of Object.entries(doc.paths)) {
    for (const op of [entry.get, entry.post]) {
      if (!op) continue;
      const responses = op.responses;
      const success = responses[200] ?? responses[201];
      if (success && !('$ref' in success) && contracts[path]) {
        success.content = { 'application/json': { schema: contracts[path] } };
      }
      if (path === '/api/orders/{id}/track') {
        responses[200] = {
          description:
            'Bearer-authenticated SSE. Each data line contains one TrackingSnapshot as JSON. Reconnect for the latest snapshot. Delivery or cancellation ends the stream.',
          content: {
            'text/event-stream': {
              schema: { type: 'string' },
              example:
                'data: ' +
                JSON.stringify({
                  order_id: 'b911592d-9601-443c-9dad-16a57e388531',
                  status: 'PLACED',
                  timestamp: '2026-12-25T10:00:00Z',
                  rider_id: null,
                  location: null,
                  eta_seconds: null,
                  stale: false,
                  stationary: false,
                }) +
                '\n\n',
            },
          },
        };
      }
      if (op.requestBody || op.parameters?.length) responses[400] = error('Invalid request');
      if (op.security?.length) {
        responses[401] = error('Missing or invalid bearer token');
        responses[403] = error('Role not permitted');
      }
      if (path.includes('{') || path === '/api/support/ask' || path === '/api/orders')
        responses[404] = error('Resource unavailable to this actor');
      if (path === '/api/auth/login') responses[401] = error('Invalid login');
      if (path === '/api/payments/webhook') {
        responses[401] = error('Invalid signature or timestamp outside the five-minute window');
        responses[404] = error('Order unavailable');
        responses[409] = error('Duplicate payment or event ID');
      }
      if (path === '/api/orders')
        responses[409] = error('Idempotency-Key already used for another payload');
      if (path.endsWith('/status')) responses[409] = error('Illegal transition or payment missing');
      if (path.endsWith('/accept'))
        responses[409] = error('Offer unavailable, rider offline or route no longer feasible');
      if (op.requestBody) responses[413] = error('Body exceeds 100 KiB');
      responses[429] = {
        ...error('Rate limit exceeded'),
        headers: { 'Retry-After': { description: 'Seconds before retry', schema: integer } },
      };
      responses[503] = error(
        path.endsWith('/ready') ? 'Dispatch unavailable' : 'Service temporarily unavailable',
      );
      responses.default = error('Unexpected error');
    }
  }
  return doc;
}
