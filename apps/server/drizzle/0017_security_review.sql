CREATE TABLE "login_known_networks" (
	"pair_hash" text PRIMARY KEY NOT NULL,
	"last_ok_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_tokens" ADD COLUMN "pending" jsonb;