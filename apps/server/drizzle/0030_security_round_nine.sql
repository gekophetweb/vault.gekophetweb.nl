ALTER TABLE "login_known_networks" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "space_list_history" ADD COLUMN "written_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "space_list_by" uuid;--> statement-breakpoint
ALTER TABLE "login_known_networks" ADD CONSTRAINT "login_known_networks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "login_known_networks_user_idx" ON "login_known_networks" USING btree ("user_id");--> statement-breakpoint
-- Whose the networks are, for those a session still tells of.
UPDATE "login_known_networks" n SET "user_id" = s."user_id" FROM "sessions" s WHERE s."network_hash" = n."pair_hash";--> statement-breakpoint
-- The rest: at most one mail too many, never one too few.
UPDATE "login_known_networks" SET "mail_again" = true WHERE "user_id" IS NULL;
