-- BOS-3984: the card re-check is gone (BOS-3682 stopped starting one). A card still marked as being re-checked is an
-- ordinary open card again: only the marks go; its question, options, deadline and status stay. No other card is touched.
-- The columns stay for now, because the release before this one still reads them after a switch-back.
UPDATE "decisions"
SET "stale_at" = NULL, "stale_reason" = NULL, "recheck_stage" = NULL, "recheck_stage_at" = NULL
WHERE "recheck_stage" IS NOT NULL;
