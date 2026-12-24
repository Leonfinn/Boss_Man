ALTER TABLE "notifications" ADD COLUMN "reminded_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "push_attempted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "notifications_surfaced_time" ON "notifications" USING btree (coalesce("reminded_at","created_at"));