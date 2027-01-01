CREATE TABLE "model_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"input_per_m" double precision,
	"output_per_m" double precision,
	"cache_read_per_m" double precision,
	"cache_write_per_m" double precision,
	"source_url" text,
	"source_kind" text,
	"fetched_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"held_input_per_m" double precision,
	"held_output_per_m" double precision,
	"held_cache_read_per_m" double precision,
	"held_cache_write_per_m" double precision,
	"held_source_url" text,
	"held_at" timestamp with time zone,
	"held_proposal_id" uuid,
	"held_told_at" timestamp with time zone,
	"rejected_input_per_m" double precision,
	"rejected_output_per_m" double precision,
	"rejected_cache_read_per_m" double precision,
	"rejected_cache_write_per_m" double precision,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone,
	"failure_told_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "model_prices_provider_model" ON "model_prices" USING btree ("provider","model");--> statement-breakpoint
CREATE INDEX "model_prices_status_next_try" ON "model_prices" USING btree ("status","next_try_at");
