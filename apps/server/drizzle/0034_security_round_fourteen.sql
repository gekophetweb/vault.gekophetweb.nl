ALTER TABLE "items" ADD COLUMN "next_size" integer;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "others_size" integer;--> statement-breakpoint
-- Room somebody made and freed themselves goes when they leave, as before: down to what the item holds now.
UPDATE "items" SET "others_size" = octet_length("payload_enc") + octet_length("wrapped_item_key") WHERE "reserved_size" IS NOT NULL AND "created_by" = "reserved_by";--> statement-breakpoint
ALTER TABLE "items" DROP COLUMN "reserved_by";