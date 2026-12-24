-- BOS-3869: a deleted company's cost rows are kept with no company, so money already spent still counts against shared funding limits.
-- Undo: delete the rows whose company_id is null first, then set NOT NULL and ON DELETE cascade again.
-- contract-ok: only the foreign key is swapped (cascade to set null); the column and its values stay, and old code writing a company still works.
ALTER TABLE "cost_events" DROP CONSTRAINT "cost_events_company_id_companies_id_fk";
--> statement-breakpoint
ALTER TABLE "cost_events" ALTER COLUMN "company_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- BOS-3869: a company delete cascades tickets into activity, runs and wakes; these indexes keep that cascade bounded on a large company.
CREATE INDEX "activity_ticket" ON "activity" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "runs_run_ticket" ON "runs" USING btree ("run_ticket_id");--> statement-breakpoint
CREATE INDEX "wakes_ticket" ON "wakes" USING btree ("ticket_id");
