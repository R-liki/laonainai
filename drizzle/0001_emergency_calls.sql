CREATE TABLE "emergency_calls" (
	"call_id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"alert_id" text,
	"elder_id" text,
	"device_id" text,
	"trigger" text NOT NULL,
	"channels" jsonb NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"note" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE INDEX "emergency_calls_alert_idx" ON "emergency_calls" USING btree ("alert_id");