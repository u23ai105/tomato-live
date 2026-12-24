CREATE TABLE "worker_heartbeats" (
	"worker_id" uuid PRIMARY KEY NOT NULL,
	"last_poll" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
