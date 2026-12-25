CREATE TABLE "space_list_history" (
	"user_id" uuid NOT NULL,
	"revision" bigint NOT NULL,
	"enc" text NOT NULL,
	"account_key_version" integer NOT NULL,
	"replaced_at" timestamp with time zone NOT NULL,
	CONSTRAINT "space_list_history_user_id_revision_pk" PRIMARY KEY("user_id","revision")
);
--> statement-breakpoint
ALTER TABLE "login_known_networks" ADD COLUMN "mail_again" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "network_hash" text;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "writes_held_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "writes_held_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "signed_in_before" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "totp_prompt_mailed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "signs_team_changes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "space_list_history" ADD CONSTRAINT "space_list_history_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Verified accounts from before this column: at most one mail too many, never one too few.
UPDATE "users" SET "signed_in_before" = true WHERE "email_verified_at" IS NOT NULL;
