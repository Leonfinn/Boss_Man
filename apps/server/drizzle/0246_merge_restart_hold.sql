CREATE TABLE "merge_restart_holds" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "merge_restart_holds_since_idx" ON "merge_restart_holds" USING btree ("since");
