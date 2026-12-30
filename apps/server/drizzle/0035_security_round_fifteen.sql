ALTER TABLE "items" ADD COLUMN "content_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- The latest it can have been. A key change or the trash may have set this later than the last save, never earlier.
UPDATE "items" SET "content_at" = "updated_at";
