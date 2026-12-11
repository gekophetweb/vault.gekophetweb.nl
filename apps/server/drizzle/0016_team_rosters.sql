CREATE TABLE "team_rosters" (
	"team_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"key_version" integer NOT NULL,
	"roster_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_rosters_team_id_seq_pk" PRIMARY KEY("team_id","seq")
);
--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN "confirming_admin_id" uuid;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "roster_seq" integer;--> statement-breakpoint
ALTER TABLE "team_rosters" ADD CONSTRAINT "team_rosters_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_confirming_admin_id_users_id_fk" FOREIGN KEY ("confirming_admin_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;