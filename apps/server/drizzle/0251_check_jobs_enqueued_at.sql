ALTER TABLE "check_jobs" ADD COLUMN "enqueued_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
UPDATE "check_jobs" SET "enqueued_at" = "queued_at";