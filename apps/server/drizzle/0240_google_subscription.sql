ALTER TYPE "public"."provider" ADD VALUE 'google';--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "signin_state" text;--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "signin_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "agy_signin_state" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "agy_signin_checked_at" timestamp with time zone;