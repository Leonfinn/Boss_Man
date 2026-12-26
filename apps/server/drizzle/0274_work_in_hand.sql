-- BOS-4466: one count of work in hand. A ticket counts from its first start until it is merged or done, whatever its state.
-- first_started_at is set by the trigger below on every write path (never by the caller) and cleared when the ticket is done.
-- kept_mark_by / kept_mark_at say who marked it urgent, as fixing a live fault or the merge check ("owner", "ceo" or "system"); only those marks may take a kept place.
ALTER TABLE "tickets" ADD COLUMN "first_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kept_mark_by" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kept_mark_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "tickets_in_hand" ON "tickets" USING btree ("company_id","assignee_agent_id") WHERE "tickets"."first_started_at" is not null and "tickets"."merged_at" is null and "tickets"."system_state" <> 'done';--> statement-breakpoint
CREATE FUNCTION "tickets_first_start"() RETURNS trigger AS $$
BEGIN
	IF NEW.system_state = 'done' THEN
		NEW.first_started_at = NULL;
	ELSIF NEW.first_started_at IS NULL AND NEW.system_state IN ('in_progress', 'review') THEN
		NEW.first_started_at = now();
	END IF;
	-- A change of the urgent or fixes-live mark that did not stamp kept_mark_at (an agent's write, or a writer that forgot) loses the kept mark.
	IF TG_OP = 'UPDATE' THEN
		IF (NEW.urgent, NEW.fixes_live) IS DISTINCT FROM (OLD.urgent, OLD.fixes_live) AND NEW.kept_mark_at IS NOT DISTINCT FROM OLD.kept_mark_at THEN
			NEW.kept_mark_by = NULL;
			NEW.kept_mark_at = NULL;
		END IF;
	END IF;
	-- With no mark left there is nothing for a kept place to rest on.
	IF NEW.kept_mark_by IS NOT NULL AND NOT (NEW.urgent OR btrim(coalesce(NEW.fixes_live, '')) <> '' OR NEW.fixes_merge_check) THEN
		NEW.kept_mark_by = NULL;
		NEW.kept_mark_at = NULL;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tickets_first_start" BEFORE INSERT OR UPDATE ON "tickets" FOR EACH ROW EXECUTE FUNCTION "tickets_first_start"();--> statement-breakpoint
-- Old data: the first move into In progress from the history, one pass over it; a ticket now in progress or review with no such line starts when it last changed state.
UPDATE "tickets" t SET "first_started_at" = COALESCE(s.first_at, CASE WHEN t.system_state IN ('in_progress', 'review') THEN t.state_changed_at END)
FROM "tickets" t2 LEFT JOIN (SELECT ticket_id, min("at") AS first_at FROM "activity" WHERE kind = 'state' AND summary LIKE '% -> in_progress%' GROUP BY ticket_id) s ON s.ticket_id = t2.id
WHERE t.id = t2.id AND t.system_state <> 'done' AND t.merged_at IS NULL AND t.first_started_at IS NULL AND (s.first_at IS NOT NULL OR t.system_state IN ('in_progress', 'review'));
