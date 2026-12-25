CREATE TABLE "known_failures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"cause" text NOT NULL,
	"fix" text NOT NULL,
	"found_ticket_id" uuid,
	"recorded_by_agent_id" uuid,
	"last_matched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "known_failures" ADD CONSTRAINT "known_failures_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "known_failures" ADD CONSTRAINT "known_failures_found_ticket_id_tickets_id_fk" FOREIGN KEY ("found_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "known_failures" ADD CONSTRAINT "known_failures_recorded_by_agent_id_agents_id_fk" FOREIGN KEY ("recorded_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "known_failures_signature" ON "known_failures" USING btree ("company_id","signature");--> statement-breakpoint
CREATE INDEX "known_failures_last_matched" ON "known_failures" USING btree ("company_id","last_matched_at");