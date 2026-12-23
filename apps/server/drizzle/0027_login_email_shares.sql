CREATE TABLE "login_email_shares" (
	"share_hash" text PRIMARY KEY NOT NULL,
	"counted" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
