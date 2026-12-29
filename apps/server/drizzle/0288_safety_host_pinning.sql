ALTER TABLE "companies" ADD COLUMN "fence_off_while_working" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "fence_off_host_id" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "guard_off_host_id" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "fence_ask_reason" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "guard_ask_reason" text;--> statement-breakpoint
-- BOS-5083: only an unpinned Off chosen while the runner's fence is proven working stays unpinned.
UPDATE "companies" SET "fence_off_while_working" = true
WHERE "fence_mode" = 'off'
  AND "fence_mode_chosen_at" IS NOT NULL
  AND "fence_off_fingerprint" IS NULL
  AND EXISTS (
    SELECT 1 FROM "runners" r
    WHERE r."company_id" = "companies"."id"
      AND r."sandbox"->>'level' IN ('full', 'partial')
  );
