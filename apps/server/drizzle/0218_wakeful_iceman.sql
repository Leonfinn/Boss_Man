CREATE TABLE "event_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_key" text NOT NULL,
	"ticket_id" uuid NOT NULL,
	"watching_for" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_fired_at" timestamp with time zone,
	"last_detail" text
);
--> statement-breakpoint
ALTER TABLE "event_subscriptions" ADD CONSTRAINT "event_subscriptions_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_subscriptions_key_ticket" ON "event_subscriptions" USING btree ("event_key","ticket_id");--> statement-breakpoint
CREATE INDEX "event_subscriptions_ticket" ON "event_subscriptions" USING btree ("ticket_id");