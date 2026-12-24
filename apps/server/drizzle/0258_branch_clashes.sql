CREATE TABLE "branch_clashes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"other_ticket_id" uuid NOT NULL,
	"files" text[] NOT NULL,
	"found_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "branch_clashes" ADD CONSTRAINT "branch_clashes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_clashes" ADD CONSTRAINT "branch_clashes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_clashes" ADD CONSTRAINT "branch_clashes_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_clashes" ADD CONSTRAINT "branch_clashes_other_ticket_id_tickets_id_fk" FOREIGN KEY ("other_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "branch_clashes_ticket" ON "branch_clashes" USING btree ("ticket_id","cleared_at");--> statement-breakpoint
CREATE INDEX "branch_clashes_other" ON "branch_clashes" USING btree ("other_ticket_id","cleared_at");--> statement-breakpoint
CREATE INDEX "branch_clashes_cleared" ON "branch_clashes" USING btree ("cleared_at");