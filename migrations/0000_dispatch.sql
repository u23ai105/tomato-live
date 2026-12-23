CREATE EXTENSION IF NOT EXISTS postgis;--> statement-breakpoint
CREATE TYPE "public"."offer_state" AS ENUM('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."actor_role" AS ENUM('customer', 'restaurant', 'rider', 'admin');--> statement-breakpoint
CREATE TYPE "public"."order_status" AS ENUM('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "actors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"role" "actor_role" NOT NULL,
	"login" text,
	"password_hash" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "actors_login_unique" UNIQUE("login"),
	CONSTRAINT "actors_id_role_unique" UNIQUE("id","role"),
	CONSTRAINT "credentials_pair" CHECK (("actors"."login" IS NULL) = ("actors"."password_hash" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "creation_keys" (
	"customer_id" uuid NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"order_id" uuid NOT NULL,
	"response" jsonb NOT NULL,
	"http_status" integer DEFAULT 201 NOT NULL,
	CONSTRAINT "creation_keys_customer_id_key_pk" PRIMARY KEY("customer_id","key"),
	CONSTRAINT "creation_keys_orderId_unique" UNIQUE("order_id"),
	CONSTRAINT "key_size" CHECK (length("creation_keys"."key") BETWEEN 1 AND 255)
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"actor_id" uuid,
	"kind" text NOT NULL,
	"previous" "order_status",
	"current" "order_status",
	"reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dispatch_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"offer_id" uuid,
	"kind" text NOT NULL,
	"due_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"finished_at" timestamp with time zone,
	CONSTRAINT "dispatch_jobs_offerId_unique" UNIQUE("offer_id"),
	CONSTRAINT "job_target" CHECK (("dispatch_jobs"."kind" = 'DISPATCH' AND "dispatch_jobs"."offer_id" IS NULL)
    OR ("dispatch_jobs"."kind" = 'EXPIRE' AND "dispatch_jobs"."offer_id" IS NOT NULL)),
	CONSTRAINT "lease_pair" CHECK (("dispatch_jobs"."claim_token" IS NULL) = ("dispatch_jobs"."lease_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "rider_locations" (
	"rider_id" uuid PRIMARY KEY NOT NULL,
	"position" geography(Point,4326) NOT NULL,
	"seen_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"sampled_at" timestamp with time zone,
	"speed_mps" integer
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"state" "offer_state" DEFAULT 'PENDING' NOT NULL,
	"offered_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"route_version" integer NOT NULL,
	CONSTRAINT "offers_id_orderId_unique" UNIQUE("id","order_id"),
	CONSTRAINT "offers_id_riderId_unique" UNIQUE("id","rider_id"),
	CONSTRAINT "offer_window" CHECK ("offers"."expires_at" = "offers"."offered_at" + interval '30 seconds'),
	CONSTRAINT "accepted_in_time" CHECK (("offers"."accepted_at" IS NULL OR
    ("offers"."accepted_at" >= "offers"."offered_at" AND "offers"."accepted_at" < "offers"."expires_at"))
    AND ("offers"."state" = 'CANCELLED' OR
    ("offers"."accepted_at" IS NOT NULL) = ("offers"."state" IN ('ACCEPTED','COMPLETED'))))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"customer_role" "actor_role" DEFAULT 'customer' NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"total_paise" integer NOT NULL,
	"items" jsonb,
	"dropoff" geography(Point,4326) NOT NULL,
	"status" "order_status" DEFAULT 'PLACED' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ready_at" timestamp with time zone,
	"promised_at" timestamp with time zone,
	CONSTRAINT "orders_id_totalPaise_unique" UNIQUE("id","total_paise"),
	CONSTRAINT "orders_id_customerId_unique" UNIQUE("id","customer_id"),
	CONSTRAINT "customer_role" CHECK ("orders"."customer_role" = 'customer'),
	CONSTRAINT "positive_total" CHECK ("orders"."total_paise" > 0)
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"event_id" text PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"refund_review_at" timestamp with time zone,
	CONSTRAINT "payments_orderId_unique" UNIQUE("order_id")
);
--> statement-breakpoint
CREATE TABLE "quota_windows" (
	"scope" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"used" integer NOT NULL,
	CONSTRAINT "quota_windows_scope_window_start_pk" PRIMARY KEY("scope","window_start"),
	CONSTRAINT "quota_usage" CHECK ("quota_windows"."used" >= 0)
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"role" "actor_role" DEFAULT 'restaurant' NOT NULL,
	"pickup" geography(Point,4326) NOT NULL,
	CONSTRAINT "restaurant_role" CHECK ("restaurants"."role" = 'restaurant')
);
--> statement-breakpoint
CREATE TABLE "riders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"role" "actor_role" DEFAULT 'rider' NOT NULL,
	"capacity" integer NOT NULL,
	"reserved" integer DEFAULT 0 NOT NULL,
	"active" integer DEFAULT 0 NOT NULL,
	"route_version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rider_role" CHECK ("riders"."role" = 'rider'),
	CONSTRAINT "available_slots" CHECK ("riders"."capacity" > 0 AND "riders"."active" >= 0 AND "riders"."reserved" >= 0
    AND "riders"."active" + "riders"."reserved" <= "riders"."capacity")
);
--> statement-breakpoint
CREATE TABLE "route_stops" (
	"rider_id" uuid NOT NULL,
	"offer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"sequence" integer NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "route_stops_offer_id_kind_pk" PRIMARY KEY("offer_id","kind"),
	CONSTRAINT "stop_kind" CHECK ("route_stops"."kind" IN ('PICKUP','DROPOFF'))
);
--> statement-breakpoint
ALTER TABLE "creation_keys" ADD CONSTRAINT "creation_keys_order_id_customer_id_orders_id_customer_id_fk" FOREIGN KEY ("order_id","customer_id") REFERENCES "public"."orders"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_actor_id_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch_jobs" ADD CONSTRAINT "dispatch_jobs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatch_jobs" ADD CONSTRAINT "dispatch_jobs_offer_id_order_id_offers_id_order_id_fk" FOREIGN KEY ("offer_id","order_id") REFERENCES "public"."offers"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rider_locations" ADD CONSTRAINT "rider_locations_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customer_role_actors_id_role_fk" FOREIGN KEY ("customer_id","customer_role") REFERENCES "public"."actors"("id","role") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_amount_paise_orders_id_total_paise_fk" FOREIGN KEY ("order_id","amount_paise") REFERENCES "public"."orders"("id","total_paise") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_id_role_actors_id_role_fk" FOREIGN KEY ("id","role") REFERENCES "public"."actors"("id","role") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "riders" ADD CONSTRAINT "riders_id_role_actors_id_role_fk" FOREIGN KEY ("id","role") REFERENCES "public"."actors"("id","role") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_stops" ADD CONSTRAINT "route_stops_offer_id_rider_id_offers_id_rider_id_fk" FOREIGN KEY ("offer_id","rider_id") REFERENCES "public"."offers"("id","rider_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_history" ON "order_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_dispatch" ON "dispatch_jobs" USING btree ("order_id") WHERE "dispatch_jobs"."kind" = 'DISPATCH' AND "dispatch_jobs"."finished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "jobs_due" ON "dispatch_jobs" USING btree ("due_at") WHERE "dispatch_jobs"."finished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "riders_geo" ON "rider_locations" USING gist ("position");--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_claim" ON "offers" USING btree ("order_id") WHERE "offers"."state" IN ('PENDING','ACCEPTED');--> statement-breakpoint
CREATE INDEX "rider_offers" ON "offers" USING btree ("rider_id","state","expires_at");--> statement-breakpoint
CREATE INDEX "customer_orders" ON "orders" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "ready_orders" ON "orders" USING btree ("restaurant_id","ready_at") WHERE "orders"."status" = 'READY';--> statement-breakpoint
CREATE INDEX "restaurants_geo" ON "restaurants" USING gist ("pickup");--> statement-breakpoint
CREATE UNIQUE INDEX "open_stop" ON "route_stops" USING btree ("rider_id","sequence") WHERE "route_stops"."completed_at" IS NULL;
--> statement-breakpoint
CREATE FUNCTION reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Order history is append-only';
END
$$;
--> statement-breakpoint
CREATE TRIGGER preserve_history BEFORE UPDATE OR DELETE ON order_events
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
