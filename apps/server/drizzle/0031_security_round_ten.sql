ALTER TABLE "teams" ADD COLUMN "writes_held_session" uuid;--> statement-breakpoint
CREATE INDEX "folders_parent_idx" ON "folders" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "items_folder_idx" ON "items" USING btree ("folder_id");--> statement-breakpoint
CREATE INDEX "space_moves_user_revision_idx" ON "space_moves" USING btree ("user_id","revision");