ALTER TABLE "ticket_dependencies" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "ticket_dependencies" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
-- BOS-4383 backfill: a link that Boss Man's own hold wrote is named by an overlap_hold activity row on the blocked
-- ticket. remerge=true rows are clash-remerge yields; the rest are same-files holds. A later hand-made dependency row
-- for the same pair takes the link over, so leave that pair with no maker recorded (kept, never removed by a hold cleanup).
UPDATE "ticket_dependencies" AS d
SET "origin" = CASE
  WHEN EXISTS (
    SELECT 1 FROM "activity" AS a
    WHERE a."ticket_id" = d."blocked_ticket_id"
      AND a."kind" = 'overlap_hold'
      AND a."detail"->'blockerIds' @> jsonb_build_array(d."blocker_ticket_id"::text)
      AND a."detail"->>'remerge' = 'true'
  ) THEN 'remerge_hold'
  ELSE 'overlap_hold'
END
WHERE d."origin" IS NULL
  AND d."blocker_ticket_id" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "activity" AS a
    WHERE a."ticket_id" = d."blocked_ticket_id"
      AND a."kind" = 'overlap_hold'
      AND a."detail"->'blockerIds' @> jsonb_build_array(d."blocker_ticket_id"::text)
      AND NOT EXISTS (
        SELECT 1 FROM "activity" AS h
        WHERE h."ticket_id" = d."blocked_ticket_id"
          AND h."kind" = 'dependency'
          AND h."at" > a."at"
          AND (h."summary" LIKE 'Now waits on ticket ' || d."blocker_ticket_id"::text || ' %'
               OR h."summary" LIKE 'Waits on ticket ' || d."blocker_ticket_id"::text || ' %')
      )
  );