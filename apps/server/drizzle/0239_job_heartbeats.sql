CREATE TABLE "job_heartbeats" (
	"name" text PRIMARY KEY NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"ok_at" timestamp with time zone,
	"result" text DEFAULT '' NOT NULL,
	"interval_ms" integer NOT NULL,
	"due_ms" integer NOT NULL
);
