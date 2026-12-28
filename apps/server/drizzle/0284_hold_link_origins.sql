ALTER TABLE "ticket_dependencies" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "ticket_dependencies" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "activity_hold_links" ON "activity" USING btree ("ticket_id","at") WHERE "activity"."kind" in ('overlap_hold', 'dependency');