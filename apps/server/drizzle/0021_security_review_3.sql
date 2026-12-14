CREATE TABLE "signup_mails" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recipient_hash" text NOT NULL,
	"net_hash" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "team_invite_mails" ADD COLUMN "sent_by" uuid;--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "signup_mails_recipient_idx" ON "signup_mails" USING btree ("recipient_hash","sent_at");--> statement-breakpoint
CREATE INDEX "audit_log_team_idx" ON "audit_log" USING btree ("team_id","created_at","id");--> statement-breakpoint
CREATE INDEX "audit_log_user_idx" ON "audit_log" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_user_id");--> statement-breakpoint
CREATE INDEX "email_tokens_user_idx" ON "email_tokens" USING btree ("user_id");--> statement-breakpoint
-- A folder that was made its own parent (an id sent in capitals got past the check) moves to the root, at a new
-- revision so that every device hears of it.
UPDATE "users" SET "revision" = "revision" + 1 WHERE "id" IN (SELECT "user_id" FROM "folders" WHERE "parent_id" = "id");--> statement-breakpoint
UPDATE "teams" SET "revision" = "revision" + 1 WHERE "id" IN (SELECT "team_id" FROM "folders" WHERE "parent_id" = "id");--> statement-breakpoint
UPDATE "folders" f SET "parent_id" = NULL, "revision" = coalesce((SELECT u."revision" FROM "users" u WHERE u."id" = f."user_id"), (SELECT t."revision" FROM "teams" t WHERE t."id" = f."team_id")) WHERE f."parent_id" = f."id";--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_not_own_parent_check" CHECK ("folders"."parent_id" <> "folders"."id");