CREATE TABLE "milestone_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"milestone_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ticket_id" uuid,
	"at" timestamp with time zone NOT NULL,
	"old_date" date,
	"new_date" date,
	"actor_kind" text DEFAULT 'system' NOT NULL,
	"agent_id" uuid,
	"reason" text,
	"last_finished_at" timestamp with time zone,
	"estimated" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "milestone_members" (
	"milestone_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	CONSTRAINT "milestone_members_milestone_id_ticket_id_pk" PRIMARY KEY("milestone_id","ticket_id")
);
--> statement-breakpoint
CREATE TABLE "milestone_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"milestone_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"tickets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ticket_count" integer NOT NULL,
	"total_points" integer NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "milestone_history" ADD CONSTRAINT "milestone_history_milestone_id_milestones_id_fk" FOREIGN KEY ("milestone_id") REFERENCES "public"."milestones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_history" ADD CONSTRAINT "milestone_history_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_history" ADD CONSTRAINT "milestone_history_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_members" ADD CONSTRAINT "milestone_members_milestone_id_milestones_id_fk" FOREIGN KEY ("milestone_id") REFERENCES "public"."milestones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_members" ADD CONSTRAINT "milestone_members_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_scopes" ADD CONSTRAINT "milestone_scopes_milestone_id_milestones_id_fk" FOREIGN KEY ("milestone_id") REFERENCES "public"."milestones"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "milestone_history_ms_at" ON "milestone_history" USING btree ("milestone_id","at");--> statement-breakpoint
CREATE INDEX "milestone_members_ticket" ON "milestone_members" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "milestone_scopes_ms_at" ON "milestone_scopes" USING btree ("milestone_id","at");