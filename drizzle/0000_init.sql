CREATE SCHEMA "identity";
--> statement-breakpoint
CREATE TABLE "alert_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"alert_id" text NOT NULL,
	"run" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"event" text NOT NULL,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"alert_id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"elder_id" text,
	"device_id" text,
	"type" text NOT NULL,
	"level" text NOT NULL,
	"state" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"acked_at" timestamp with time zone,
	"ack_source" text,
	"escalated_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"values_json" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity"."elder_identity" (
	"elder_id" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"family_contact" text
);
--> statement-breakpoint
CREATE TABLE "elders" (
	"elder_id" text PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"room" text NOT NULL,
	CONSTRAINT "elders_device_id_unique" UNIQUE("device_id")
);
--> statement-breakpoint
CREATE TABLE "engine_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"state" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "med_logs" (
	"task_id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"elder_id" text NOT NULL,
	"schedule_id" text,
	"state" text NOT NULL,
	"reminded_at" timestamp with time zone,
	"re_reminded_at" timestamp with time zone,
	"acked_at" timestamp with time zone,
	"ack_source" text,
	"escalated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "med_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"elder_id" text NOT NULL,
	"time" text NOT NULL,
	"med_name" text NOT NULL,
	"slot" text NOT NULL,
	"color" text NOT NULL,
	"waypoint_id" text NOT NULL,
	"enabled" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"audience" text NOT NULL,
	"level" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"elder_id" text,
	"device_id" text,
	"related_id" text,
	"status" text NOT NULL,
	"fields" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "patrol_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"task_id" text NOT NULL,
	"lap" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"waypoint_id" text NOT NULL,
	"reach_success" boolean NOT NULL,
	"arrival_error_m" real,
	"nav_duration_s" real NOT NULL,
	"bracelet_online" boolean NOT NULL,
	"bracelet_battery_pct" integer,
	"hr_bpm" real,
	"spo2_pct" real,
	"event_code" text NOT NULL,
	"note" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "patrol_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"report" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"run" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"event" text NOT NULL,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"task_id" text PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"kind" text NOT NULL,
	"priority" integer NOT NULL,
	"state" text NOT NULL,
	"phase" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" text,
	"retry_count" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vitals" (
	"id" serial PRIMARY KEY NOT NULL,
	"run" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"device_id" text NOT NULL,
	"hr" real,
	"spo2" real,
	"battery" real,
	"link_state" text NOT NULL,
	"wearing" boolean NOT NULL,
	"level" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "alert_events_alert_idx" ON "alert_events" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "events_run_type_idx" ON "events" USING btree ("run","type");--> statement-breakpoint
CREATE INDEX "task_events_task_idx" ON "task_events" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "vitals_device_ts_idx" ON "vitals" USING btree ("device_id","ts");