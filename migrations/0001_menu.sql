CREATE TABLE "menu_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"price_paise" integer NOT NULL,
	CONSTRAINT "menu_items_restaurantId_name_unique" UNIQUE("restaurant_id","name"),
	CONSTRAINT "positive_price" CHECK ("menu_items"."price_paise" > 0)
);
--> statement-breakpoint
ALTER TABLE "actors" ADD COLUMN "evaluation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;