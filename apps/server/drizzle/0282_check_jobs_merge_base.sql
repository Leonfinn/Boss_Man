ALTER TABLE "check_jobs" ADD COLUMN "merge_base" text;--> statement-breakpoint
ALTER TABLE "check_jobs" ADD COLUMN "merge_base_tree" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "main_state_tree" text;