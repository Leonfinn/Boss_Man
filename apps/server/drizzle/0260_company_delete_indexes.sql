-- BOS-3869: a company delete cascades tickets into activity, runs and wakes; these indexes keep that cascade bounded on a large company.
CREATE INDEX "activity_ticket" ON "activity" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "runs_run_ticket" ON "runs" USING btree ("run_ticket_id");--> statement-breakpoint
CREATE INDEX "wakes_ticket" ON "wakes" USING btree ("ticket_id");