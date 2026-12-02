ALTER TABLE "companies" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "import_wishes" jsonb;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "import_checklist_dismissed_at" timestamp with time zone;