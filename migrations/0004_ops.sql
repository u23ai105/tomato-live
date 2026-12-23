CREATE INDEX "ops_activity" ON "order_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ops_decisions" ON "dispatch_jobs" USING btree ("order_id","created_at") WHERE "dispatch_jobs"."kind"='DISPATCH';--> statement-breakpoint
CREATE INDEX "ops_surge" ON "dispatch_jobs" USING btree ("created_at") WHERE "dispatch_jobs"."decision"->>'reason'='SURGE';--> statement-breakpoint
CREATE INDEX "ops_pending" ON "offers" USING btree ("expires_at") WHERE "offers"."state"='PENDING';--> statement-breakpoint
CREATE INDEX "ops_recent" ON "orders" USING btree (("status" IN ('DELIVERED','CANCELLED')),"created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ops_ready" ON "orders" USING btree ("ready_at");--> statement-breakpoint
CREATE INDEX "ops_delivered" ON "orders" USING btree ("updated_at") WHERE "orders"."status"='DELIVERED';