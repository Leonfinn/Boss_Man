ALTER TABLE "companies" ADD COLUMN "fence_kept_stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "guard_kept_stopped_at" timestamp with time zone;--> statement-breakpoint
-- BOS-5076: an owner who already answered "Keep agents stopped" (on the card, or in Settings while it was open) is not asked again.
UPDATE "companies" SET "fence_kept_stopped_at" = coalesce(d."answered_at", d."created_at") FROM "decisions" d
WHERE d."dedupe_key" = 'fence-unavailable:' || "companies"."id"::text
  AND ((d."status" = 'answered' AND d."answer" = 'Keep agents stopped') OR (d."status" = 'open' AND (
    SELECT a."summary" FROM "activity" a
    WHERE a."company_id" = "companies"."id" AND a."kind" = 'settings' AND a."at" >= d."created_at"
      AND (a."summary" IN ('Owner chose to keep agents stopped until the fence works', 'Owner chose to run agents without the fence: this company''s runner can''t fence agents') OR a."summary" LIKE 'Owner set the agent fence to %')
    ORDER BY a."at" DESC, a."id" DESC LIMIT 1
  ) = 'Owner chose to keep agents stopped until the fence works'));--> statement-breakpoint
UPDATE "companies" SET "guard_kept_stopped_at" = coalesce(d."answered_at", d."created_at") FROM "decisions" d
WHERE d."dedupe_key" = 'guard-unavailable:' || "companies"."id"::text
  AND ((d."status" = 'answered' AND d."answer" = 'Keep agents stopped') OR (d."status" = 'open' AND (
    SELECT a."summary" FROM "activity" a
    WHERE a."company_id" = "companies"."id" AND a."kind" = 'settings' AND a."at" >= d."created_at"
      AND a."summary" IN ('Owner chose to keep agents stopped until the network guard is proven', 'Owner chose to run agents without the network guard on this runner')
    ORDER BY a."at" DESC, a."id" DESC LIMIT 1
  ) = 'Owner chose to keep agents stopped until the network guard is proven'));
