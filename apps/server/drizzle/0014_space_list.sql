ALTER TABLE "users" ADD COLUMN "space_list_enc" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "space_list_revision" bigint DEFAULT 0 NOT NULL;