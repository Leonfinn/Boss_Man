-- BOS-4466: one count of work in hand. A ticket counts from its first start until it is merged or done, whatever its state.
-- first_started_at is set by the trigger below on every write path (never by the caller) and cleared when the ticket is done.
-- kept_mark_by / kept_mark_at say who marked it urgent, as fixing a live fault or the merge check ("owner", "ceo" or "system"); only those marks may take a kept place.
-- kept_place says the ticket took one of those places when it started.
ALTER TABLE "tickets" ADD COLUMN "first_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kept_mark_by" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kept_mark_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "kept_place" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "tickets_in_hand" ON "tickets" USING btree ("company_id","assignee_agent_id") WHERE "tickets"."first_started_at" is not null and "tickets"."merged_at" is null and "tickets"."system_state" <> 'done';--> statement-breakpoint
-- Marks made before this update, on open tickets: the owner's (urgent_by_owner), the CEO's (the last history line that set the mark, or the CEO made the ticket) and the urgent ticket Boss Man opened because main is failing (its own "main_ci_failure" history line, never its title). Any other stays an agent's. Runs before the trigger exists.
UPDATE "tickets" k SET "kept_mark_by" = m.mark_by, "kept_mark_at" = now()
FROM (
	SELECT c.id, CASE
		WHEN c.urgent AND c.urgent_by_owner THEN 'owner'
		WHEN COALESCE(l.role, maker.role) = 'ceo' THEN 'ceo'
		WHEN c.urgent AND l.role IS NULL AND EXISTS (SELECT 1 FROM "activity" o WHERE o.ticket_id = c.id AND o.kind = 'main_ci_failure' AND o.summary LIKE 'Opened for %') THEN 'system'
	END AS mark_by
	FROM "tickets" c
	LEFT JOIN "agents" maker ON maker.id = c.created_by_agent_id
	LEFT JOIN (
		SELECT DISTINCT ON (a.ticket_id) a.ticket_id, g.role FROM "activity" a JOIN "agents" g ON g.id = a.agent_id
		WHERE a.kind = 'reorganised' AND (a.summary LIKE '%(marked urgent)%' OR a.summary LIKE '%(fixes live: %' OR a.summary LIKE '% marked it as fixing a live problem: %' OR a.summary LIKE '%(marked as fixing the merge check%')
		ORDER BY a.ticket_id, a."at" DESC
	) l ON l.ticket_id = c.id
	WHERE c.system_state <> 'done' AND c.merged_at IS NULL AND (c.urgent OR btrim(coalesce(c.fixes_live, '')) <> '' OR c.fixes_merge_check)
) m
WHERE k.id = m.id AND m.mark_by IS NOT NULL;--> statement-breakpoint
CREATE FUNCTION "tickets_first_start"() RETURNS trigger AS $$
BEGIN
	IF NEW.system_state = 'done' THEN
		NEW.first_started_at = NULL;
		NEW.kept_place = false;
	ELSIF NEW.first_started_at IS NULL AND NEW.system_state IN ('in_progress', 'review') THEN
		NEW.first_started_at = now();
	END IF;
	-- A write that did not stamp kept_mark_at (an agent's, or a writer that forgot) and took away or changed what the kept mark may rest on loses it.
	-- Adding another mark does not: an agent's urgent or live-fix note never removes the owner's.
	IF TG_OP = 'UPDATE' THEN
		IF NEW.kept_mark_at IS NOT DISTINCT FROM OLD.kept_mark_at AND (
			(OLD.urgent AND NOT NEW.urgent)
			OR (OLD.fixes_merge_check AND NOT NEW.fixes_merge_check AND NOT (NEW.urgent AND NEW.urgent_by_owner))
			OR(NEW.fixes_live IS DISTINCT FROM OLD.fixes_live AND btrim(coalesce(OLD.fixes_live, '')) <> ''
				AND NOT (OLD.urgent AND NEW.urgent AND (NEW.urgent_by_owner OR btrim(coalesce(NEW.fixes_live, '')) <> '')))
		) THEN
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
-- Old data: the first start since any last finish, from the history (a move into or out of In progress or Review, or an overlap hold), one pass over it; a ticket now in progress or review with no such line starts when it last changed state.
UPDATE "tickets" t SET "first_started_at" = COALESCE(s.first_at, CASE WHEN t.system_state IN ('in_progress', 'review') THEN t.state_changed_at END)
FROM "tickets" t2 LEFT JOIN (
	SELECT ticket_id, min("at") AS first_at
	FROM (
		SELECT ticket_id, "at",
			(kind = 'state' AND (summary ~ '^[a-z_]+ -> (in_progress|review)($|[: (])' OR summary ~ '^(in_progress|review) -> ')) OR kind = 'overlap_hold' AS is_start,
			max("at") FILTER (WHERE kind = 'state' AND summary ~ '^[a-z_]+ -> done($|[: (])') OVER (PARTITION BY ticket_id) AS done_at
		FROM "activity"
		WHERE ticket_id IS NOT NULL AND kind IN ('state', 'overlap_hold')
	) x
	WHERE x.is_start AND (x.done_at IS NULL OR x."at" > x.done_at)
	GROUP BY ticket_id
) s ON s.ticket_id = t2.id
WHERE t.id = t2.id AND t.system_state <> 'done' AND t.merged_at IS NULL AND t.first_started_at IS NULL AND (s.first_at IS NOT NULL OR t.system_state IN ('in_progress', 'review'));
