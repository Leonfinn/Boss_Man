ALTER TABLE "projects" ADD COLUMN "brief_auto" boolean DEFAULT true NOT NULL;--> statement-breakpoint
UPDATE "projects" SET "brief_auto" = false;
