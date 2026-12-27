ALTER TABLE "tickets" ADD COLUMN "needs_main_merged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "needs_main_merged_why" text;
