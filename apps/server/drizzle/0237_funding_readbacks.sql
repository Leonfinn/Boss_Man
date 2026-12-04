CREATE TABLE "funding_readbacks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"funding_source_id" uuid NOT NULL,
	"day" text NOT NULL,
	"verdict" text NOT NULL,
	"words" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "funding_readbacks" ADD CONSTRAINT "funding_readbacks_funding_source_id_funding_sources_id_fk" FOREIGN KEY ("funding_source_id") REFERENCES "public"."funding_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "funding_readbacks_source_day" ON "funding_readbacks" USING btree ("funding_source_id","day");