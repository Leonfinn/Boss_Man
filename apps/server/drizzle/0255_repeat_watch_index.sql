CREATE INDEX "activity_repeat_watch" ON "activity" USING btree ("company_id",("detail"->>'runId')) WHERE "activity"."kind" = 'run_repeat_watch';
