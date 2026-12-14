CREATE TABLE "team_invite_mails" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recipient_hash" text NOT NULL,
	"team_id" uuid NOT NULL,
	"sent_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_key_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "team_invite_mails_recipient_idx" ON "team_invite_mails" USING btree ("recipient_hash","sent_at");--> statement-breakpoint
ALTER TABLE "team_invites" DROP COLUMN "mailed_at";