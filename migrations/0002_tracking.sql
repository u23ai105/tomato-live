ALTER TABLE "rider_locations" ADD COLUMN "stationary_since" timestamp with time zone;
--> statement-breakpoint
CREATE FUNCTION estimate_speed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  elapsed double precision := extract(epoch FROM new.seen_at - old.seen_at);
  metres double precision := ST_Distance(new.position, old.position);
BEGIN
  IF elapsed >= 60 THEN
    new.speed_mps := NULL;
    new.stationary_since := NULL;
  ELSIF elapsed >= 1 THEN
    IF metres < 3 THEN
      new.stationary_since := coalesce(old.stationary_since,old.seen_at);
    ELSE
      new.stationary_since := NULL;
      IF metres/elapsed BETWEEN 1 AND 20 THEN
        new.speed_mps := round(0.65 * coalesce(old.speed_mps,5) + 0.35 * metres/elapsed);
      END IF;
    END IF;
  END IF;
  RETURN new;
END $$;
--> statement-breakpoint
CREATE TRIGGER smooth_location BEFORE UPDATE OF position ON rider_locations
FOR EACH ROW EXECUTE FUNCTION estimate_speed();
--> statement-breakpoint
CREATE FUNCTION tracking_hint() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rider uuid;
  target uuid;
BEGIN
  IF TG_TABLE_NAME='order_events' THEN
    PERFORM pg_notify('tomato_tracking',new.order_id::text);
    RETURN new;
  ELSIF TG_TABLE_NAME='riders' THEN
    rider := new.id;
  ELSE
    rider := new.rider_id;
  END IF;
  FOR target IN SELECT order_id FROM offers WHERE rider_id=rider AND state='ACCEPTED' LOOP
    PERFORM pg_notify('tomato_tracking',target::text);
  END LOOP;
  RETURN new;
END $$;
--> statement-breakpoint
CREATE TRIGGER track_events AFTER INSERT ON order_events FOR EACH ROW EXECUTE FUNCTION tracking_hint();
--> statement-breakpoint
CREATE TRIGGER track_gps AFTER INSERT OR UPDATE ON rider_locations FOR EACH ROW EXECUTE FUNCTION tracking_hint();
--> statement-breakpoint
CREATE TRIGGER track_route AFTER UPDATE OF route_version ON riders FOR EACH ROW EXECUTE FUNCTION tracking_hint();
