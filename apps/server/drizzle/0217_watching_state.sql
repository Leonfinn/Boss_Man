-- BOS-3108 (DR-080): merged work waiting on its after-merge checks gets its own state. This only adds the value: the
-- migrator runs pending files in one transaction, so nothing here may use it (docs/10-migrations.md rule 5). The Watching
-- columns and the move of today's merged watches run after boot (services/watching-state.ts, rule 6).
ALTER TYPE "public"."system_state" ADD VALUE 'watching' BEFORE 'review';
