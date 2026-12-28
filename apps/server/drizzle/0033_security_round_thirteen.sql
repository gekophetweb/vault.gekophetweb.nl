CREATE TABLE "purged_items" (
	"item_id" uuid NOT NULL,
	"user_id" uuid,
	"team_id" uuid,
	"purged_at" timestamp with time zone NOT NULL,
	CONSTRAINT "purged_items_space_check" CHECK (("purged_items"."user_id" IS NULL) <> ("purged_items"."team_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "reserved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "reserved_by" uuid;--> statement-breakpoint
ALTER TABLE "purged_items" ADD CONSTRAINT "purged_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purged_items" ADD CONSTRAINT "purged_items_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "purged_items_user_idx" ON "purged_items" USING btree ("user_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "purged_items_team_idx" ON "purged_items" USING btree ("team_id","item_id");--> statement-breakpoint
CREATE INDEX "purged_items_at_idx" ON "purged_items" USING btree ("purged_at");--> statement-breakpoint
UPDATE "items" SET "reserved_at" = "updated_at" WHERE "reserved_size" IS NOT NULL;