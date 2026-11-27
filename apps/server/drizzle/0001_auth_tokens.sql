ALTER TABLE "sessions" ADD COLUMN "prev_refresh_token_hash" text;--> statement-breakpoint
CREATE INDEX "email_tokens_token_hash_idx" ON "email_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_refresh_token_hash_idx" ON "sessions" USING btree ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "sessions_prev_refresh_token_hash_idx" ON "sessions" USING btree ("prev_refresh_token_hash");