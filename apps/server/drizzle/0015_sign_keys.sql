ALTER TABLE "user_keys" ADD COLUMN "sign_public_key" text;--> statement-breakpoint
ALTER TABLE "user_keys" ADD COLUMN "sign_private_key_enc" text;--> statement-breakpoint
ALTER TABLE "user_keys" ADD COLUMN "key_sig" text;