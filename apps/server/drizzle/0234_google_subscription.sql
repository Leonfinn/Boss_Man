ALTER TYPE "public"."provider" ADD VALUE 'google';--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "signin_state" text;--> statement-breakpoint
ALTER TABLE "funding_sources" ADD COLUMN "signin_checked_at" timestamp with time zone;