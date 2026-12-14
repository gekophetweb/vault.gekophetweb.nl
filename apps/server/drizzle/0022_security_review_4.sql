ALTER TABLE "team_rosters" ADD COLUMN "appended_by" uuid;--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");