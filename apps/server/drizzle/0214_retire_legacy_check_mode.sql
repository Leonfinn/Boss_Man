-- BOS-1503: the "legacy" check mode is retired; every install runs its checks through the server-owned queue (DR-003).
-- The current code no longer reads this setting. It is set to "server" (not deleted) so that a previous release switched
-- back in by blue/green, which still reads it and treats a missing row as legacy, keeps running the queue.
INSERT INTO "settings" ("key", "value") VALUES ('check_queue_mode', '"server"'::jsonb)
ON CONFLICT ("key") DO UPDATE SET "value" = '"server"'::jsonb;
