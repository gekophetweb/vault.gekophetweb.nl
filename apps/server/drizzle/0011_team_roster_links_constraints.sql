CREATE TABLE "team_key_links" (
	"team_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"link_enc" text NOT NULL,
	CONSTRAINT "team_key_links_team_id_key_version_pk" PRIMARY KEY("team_id","key_version")
);
--> statement-breakpoint
ALTER TABLE "team_invites" ADD COLUMN "mailed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "roster_enc" text;--> statement-breakpoint
ALTER TABLE "team_key_links" ADD CONSTRAINT "team_key_links_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The same-space foreign keys below reference these, so they come first.
CREATE UNIQUE INDEX "folders_id_team_idx" ON "folders" USING btree ("id","team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "folders_id_user_idx" ON "folders" USING btree ("id","user_id");--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_parent_team_fk" FOREIGN KEY ("parent_id","team_id") REFERENCES "public"."folders"("id","team_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_parent_user_fk" FOREIGN KEY ("parent_id","user_id") REFERENCES "public"."folders"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_folder_team_fk" FOREIGN KEY ("folder_id","team_id") REFERENCES "public"."folders"("id","team_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_folder_user_fk" FOREIGN KEY ("folder_id","user_id") REFERENCES "public"."folders"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_members_user_idx" ON "team_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_role_check" CHECK ("team_members"."role" in ('admin', 'member'));--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_status_check" CHECK ("team_members"."status" in ('accepted', 'confirmed'));