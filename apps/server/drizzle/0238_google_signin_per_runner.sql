ALTER TABLE "runners" ADD COLUMN "agy_signin_state" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "agy_signin_checked_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "funding_sources_one_google" ON "funding_sources" USING btree ("provider") WHERE "funding_sources"."provider" = 'google';