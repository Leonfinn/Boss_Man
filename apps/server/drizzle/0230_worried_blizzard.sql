CREATE TABLE "provider_usage_readings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"funding_source_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"used_micros" bigint NOT NULL,
	"limit_micros" bigint,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_usage_readings" ADD CONSTRAINT "provider_usage_readings_funding_source_id_funding_sources_id_fk" FOREIGN KEY ("funding_source_id") REFERENCES "public"."funding_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_usage_readings_source_time" ON "provider_usage_readings" USING btree ("funding_source_id","taken_at");