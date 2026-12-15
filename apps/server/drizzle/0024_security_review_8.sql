ALTER TABLE "audit_log" ADD COLUMN "actor_email" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "target_email" text;--> statement-breakpoint
CREATE INDEX "items_created_by_idx" ON "items" USING btree ("created_by");