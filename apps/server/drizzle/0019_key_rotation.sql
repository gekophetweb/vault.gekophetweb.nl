CREATE TABLE "key_rotation_rows" (
	"rotation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"row_id" uuid NOT NULL,
	"wrapped_item_key" text,
	"enc" text NOT NULL,
	CONSTRAINT "key_rotation_rows_rotation_id_kind_row_id_pk" PRIMARY KEY("rotation_id","kind","row_id")
);
--> statement-breakpoint
CREATE TABLE "key_rotations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_rotations_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
ALTER TABLE "key_rotation_rows" ADD CONSTRAINT "key_rotation_rows_rotation_id_key_rotations_id_fk" FOREIGN KEY ("rotation_id") REFERENCES "public"."key_rotations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_rotations" ADD CONSTRAINT "key_rotations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;