CREATE TABLE "merge_restart_holds" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "merge_restart_holds" ADD CONSTRAINT "merge_restart_holds_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "merge_restart_holds_since_idx" ON "merge_restart_holds" USING btree ("since");