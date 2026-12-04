CREATE INDEX "check_jobs_requester_queued" ON "check_jobs" USING btree ("requested_by","queued_at");--> statement-breakpoint
CREATE INDEX "cost_events_run" ON "cost_events" USING btree ("run_id") WHERE "cost_events"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "owner_chat_run" ON "owner_chat_messages" USING btree ("run_id") WHERE "owner_chat_messages"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "review_requests_reviewer_decided" ON "review_requests" USING btree ("reviewer_agent_id","decided_at");--> statement-breakpoint
CREATE INDEX "ticket_artifacts_run" ON "ticket_artifacts" USING btree ("run_id") WHERE "ticket_artifacts"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "ticket_messages_run" ON "ticket_messages" USING btree ("run_id") WHERE "ticket_messages"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "watchdog_actions_run" ON "watchdog_actions" USING btree ("actor_run_id") WHERE "watchdog_actions"."actor_run_id" is not null;--> statement-breakpoint
CREATE INDEX "wiki_revisions_run" ON "wiki_revisions" USING btree ("run_id") WHERE "wiki_revisions"."run_id" is not null;