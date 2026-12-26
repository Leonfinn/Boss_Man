ALTER TABLE "runners" ADD COLUMN "chatgpt_signin" jsonb;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "chatgpt_funding_source_id" uuid;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_chatgpt_funding_source_id_funding_sources_id_fk" FOREIGN KEY ("chatgpt_funding_source_id") REFERENCES "public"."funding_sources"("id") ON DELETE set null ON UPDATE no action;