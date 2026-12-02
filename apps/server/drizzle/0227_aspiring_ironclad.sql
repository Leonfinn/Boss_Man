CREATE TABLE "stuck_counts" (
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"day" date NOT NULL,
	"value" integer NOT NULL,
	CONSTRAINT "stuck_counts_company_id_kind_day_pk" PRIMARY KEY("company_id","kind","day")
);
--> statement-breakpoint
ALTER TABLE "stuck_counts" ADD CONSTRAINT "stuck_counts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;