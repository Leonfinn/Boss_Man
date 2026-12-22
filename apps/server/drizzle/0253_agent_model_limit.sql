ALTER TABLE "agents" ADD COLUMN "model_limit_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_limit_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_limit_reset_known" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_limit_model" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_limit_reason" text;