CREATE TABLE "funding_shares" (
	"funding_source_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"percent" integer NOT NULL,
	CONSTRAINT "funding_shares_funding_source_id_company_id_pk" PRIMARY KEY("funding_source_id","company_id"),
	CONSTRAINT "funding_shares_percent" CHECK ("funding_shares"."percent" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "lend_shares" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "funding_shares" ADD CONSTRAINT "funding_shares_funding_source_id_funding_sources_id_fk" FOREIGN KEY ("funding_source_id") REFERENCES "public"."funding_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funding_shares" ADD CONSTRAINT "funding_shares_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "funding_shares_company_idx" ON "funding_shares" USING btree ("company_id");