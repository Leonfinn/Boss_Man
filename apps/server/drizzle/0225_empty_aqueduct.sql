ALTER TABLE "cost_events" ADD COLUMN "cost_micros_recorded" bigint;--> statement-breakpoint
ALTER TABLE "funding_window_summaries" ADD COLUMN "peak_utilization_recorded" real;--> statement-breakpoint
ALTER TABLE "quota_samples" ADD COLUMN "utilization_recorded" real;