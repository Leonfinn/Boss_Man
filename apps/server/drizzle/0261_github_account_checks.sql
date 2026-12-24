CREATE TABLE "github_account_checks" (
	"company_id" uuid NOT NULL,
	"day" date NOT NULL,
	"login" text NOT NULL,
	"answer" text NOT NULL,
	"status" integer,
	"checked_at" timestamp with time zone NOT NULL,
	"alerted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "github_account_checks_company_id_day_pk" PRIMARY KEY("company_id","day")
);
--> statement-breakpoint
ALTER TABLE "github_account_checks" ADD CONSTRAINT "github_account_checks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;