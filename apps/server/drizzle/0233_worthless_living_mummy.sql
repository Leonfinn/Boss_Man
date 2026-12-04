ALTER TABLE "ticket_dependencies" ADD COLUMN "until_reason" text;--> statement-breakpoint
ALTER TABLE "ticket_dependencies" ADD COLUMN "done_confirm_woken_at" timestamp with time zone;