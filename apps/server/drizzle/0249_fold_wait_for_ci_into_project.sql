-- BOS-4370: the company-wide switch "Wait for GitHub CI before merging" (settings row `wait_for_ci`) is folded into each
-- project's GitHub CI setting. Expand only: the column stays, the `wait_for_ci` row is left in place (never deleted), and
-- nothing reads it after this release. Safe to roll back to the BOS-4243 release: it still reads `wait_for_ci`, and reads
-- `review_only` as an unknown value.
--
-- 1. New projects start on "off" (nobody has chosen GitHub for them). Existing rows keep what they hold.
ALTER TABLE "projects" ALTER COLUMN "github_ci" SET DEFAULT 'off';--> statement-breakpoint
-- 2. Data step, once, in this migration's own transaction (a handful of project rows, so no large backfill at startup,
--    docs/10-migrations.md rule 6). Before this release a GitHub project on "every_merge" gated its merges on GitHub only
--    when the switch was on, and got GitHub's run before review (CI or image changes) only in the oldest company (the one
--    serverIsGoLive() names). Switch on: nothing changes. Switch off or no row: the project did not wait on GitHub at a
--    merge, so it becomes "review_only" in the oldest company (keeps the run before review) and "off" in any other company
--    (never had a run before review). Projects on "before_release" or "off", and projects whose host is not GitHub, are
--    never touched.
-- 3. One activity row per converted project, so the owner can read what happened and why.
WITH "converted" AS (
	UPDATE "projects" SET "github_ci" = CASE
		WHEN "company_id" = (SELECT "id" FROM "companies" ORDER BY "created_at" ASC LIMIT 1) THEN 'review_only'
		ELSE 'off'
	END
	WHERE "git_host" = 'github'
		AND "github_ci" = 'every_merge'
		AND NOT EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'wait_for_ci' AND "value" = 'true'::jsonb)
	RETURNING "company_id", "name", "github_ci"
)
INSERT INTO "activity" ("company_id", "kind", "summary")
SELECT "company_id", 'settings',
	'GitHub CI for project ' || "name" || ' was set to "' ||
	CASE "github_ci" WHEN 'review_only' THEN 'Only before review of CI and image changes' ELSE 'Off' END ||
	'" to keep what it did before the switch "Wait for GitHub CI before merging" was folded into this setting.'
FROM "converted";
