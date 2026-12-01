ALTER TABLE "tickets" ADD COLUMN "recur_schedule" jsonb;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "recur_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "recur_paused" boolean DEFAULT false NOT NULL;