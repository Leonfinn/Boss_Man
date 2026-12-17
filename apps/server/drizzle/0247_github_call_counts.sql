CREATE TABLE "github_call_counts" (
	"company_id" uuid NOT NULL,
	"project_id" text DEFAULT '' NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"token_name" text NOT NULL,
	"kind" text NOT NULL,
	"result" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "github_call_counts_company_id_project_id_hour_token_name_kind_result_pk" PRIMARY KEY("company_id","project_id","hour","token_name","kind","result")
);
--> statement-breakpoint
ALTER TABLE "github_call_counts" ADD CONSTRAINT "github_call_counts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_call_counts_hour_idx" ON "github_call_counts" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "github_call_counts_company_hour_idx" ON "github_call_counts" USING btree ("company_id","hour");