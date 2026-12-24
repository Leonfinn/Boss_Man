CREATE TABLE "review_diff_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"reviewer_agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"base_commit" text NOT NULL,
	"head" text NOT NULL,
	"diff_hash" text NOT NULL,
	"stale_base" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "review_diff_pins" ADD CONSTRAINT "review_diff_pins_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_diff_pins" ADD CONSTRAINT "review_diff_pins_reviewer_agent_id_agents_id_fk" FOREIGN KEY ("reviewer_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "review_diff_pins_slot" ON "review_diff_pins" USING btree ("ticket_id","reviewer_agent_id");