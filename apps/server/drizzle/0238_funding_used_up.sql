ALTER TABLE "funding_sources" ADD COLUMN "used_up_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "used_up_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "used_up_reset_known" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "used_up_window" text;