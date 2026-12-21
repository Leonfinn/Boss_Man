ALTER TABLE "owner_chat_messages" ADD COLUMN "push_handled_at" timestamp with time zone;--> statement-breakpoint
-- BOS-3866: chat pushes start now. Mark every message already in the chat as handled, so the first sweep
-- after this ships doesn't buzz the owner's phone about old history.
UPDATE "owner_chat_messages" SET "push_handled_at" = "created_at" WHERE "push_handled_at" is null;
