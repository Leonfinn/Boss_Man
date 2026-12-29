ALTER TABLE "provider_quota_readings" ADD COLUMN "secret_id" uuid;--> statement-breakpoint
-- BOS-4715: a reading kept so far was taken with the source's own key when it has one. For a source with none the key isn't
-- known (it may have been another company's), so those rows stay empty and are never shown. At most 30 days of readings.
UPDATE "provider_quota_readings" r SET "secret_id" = s."secret_id" FROM "funding_sources" s WHERE s."id" = r."funding_source_id" AND s."secret_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_quota_readings" ADD CONSTRAINT "provider_quota_readings_secret_id_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secrets"("id") ON DELETE set null ON UPDATE no action;
