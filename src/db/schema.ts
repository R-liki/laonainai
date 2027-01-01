// 业务表只存编号; 编号↔姓名/家属映射单独放在 identity schema(文档 §4.6)。
import { bigserial, boolean, index, integer, jsonb, pgSchema, pgTable, real, serial, text, timestamp } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const identitySchema = pgSchema("identity");
export const elderIdentity = identitySchema.table("elder_identity", {
  elderId: text("elder_id").primaryKey(),
  displayName: text("display_name").notNull(),
  familyContact: text("family_contact"),
});

export const elders = pgTable("elders", {
  elderId: text("elder_id").primaryKey(),
  deviceId: text("device_id").notNull().unique(),
  room: text("room").notNull(),
});

export const engineState = pgTable("engine_state", {
  id: integer("id").primaryKey(),
  state: jsonb("state").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const events = pgTable("events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  run: integer("run").notNull(),
  ts: ts("ts").notNull(),
  type: text("type").notNull(),
  payload: jsonb("payload").notNull(),
}, (t) => [index("events_run_type_idx").on(t.run, t.type)]);

export const vitals = pgTable("vitals", {
  id: serial("id").primaryKey(),
  run: integer("run").notNull(),
  ts: ts("ts").notNull(),
  deviceId: text("device_id").notNull(),
  hr: real("hr"),
  spo2: real("spo2"),
  battery: real("battery"),
  linkState: text("link_state").notNull(),
  wearing: boolean("wearing").notNull(),
  level: text("level").notNull(),
}, (t) => [index("vitals_device_ts_idx").on(t.deviceId, t.ts)]);

export const alerts = pgTable("alerts", {
  alertId: text("alert_id").primaryKey(),
  run: integer("run").notNull(),
  elderId: text("elder_id"),
  deviceId: text("device_id"),
  type: text("type").notNull(),
  level: text("level").notNull(),
  state: text("state").notNull(),
  startedAt: ts("started_at").notNull(),
  ackedAt: ts("acked_at"),
  ackSource: text("ack_source"),
  escalatedAt: ts("escalated_at"),
  resolvedAt: ts("resolved_at"),
  values: jsonb("values_json").notNull(),
});

export const alertEvents = pgTable("alert_events", {
  id: serial("id").primaryKey(),
  alertId: text("alert_id").notNull(),
  run: integer("run").notNull(),
  ts: ts("ts").notNull(),
  event: text("event").notNull(),
  detail: jsonb("detail").notNull(),
}, (t) => [index("alert_events_alert_idx").on(t.alertId)]);

export const medSchedules = pgTable("med_schedules", {
  id: text("id").primaryKey(),
  elderId: text("elder_id").notNull(),
  time: text("time").notNull(),
  medName: text("med_name").notNull(),
  slot: text("slot").notNull(),
  color: text("color").notNull(),
  waypointId: text("waypoint_id").notNull(),
  enabled: boolean("enabled").notNull(),
});

export const medLogs = pgTable("med_logs", {
  taskId: text("task_id").primaryKey(),
  run: integer("run").notNull(),
  elderId: text("elder_id").notNull(),
  scheduleId: text("schedule_id"),
  state: text("state").notNull(),
  remindedAt: ts("reminded_at"),
  reRemindedAt: ts("re_reminded_at"),
  ackedAt: ts("acked_at"),
  ackSource: text("ack_source"),
  escalatedAt: ts("escalated_at"),
});

export const tasks = pgTable("tasks", {
  taskId: text("task_id").primaryKey(),
  run: integer("run").notNull(),
  kind: text("kind").notNull(),
  priority: integer("priority").notNull(),
  state: text("state").notNull(),
  phase: text("phase").notNull(),
  createdAt: ts("created_at").notNull(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  result: text("result"),
  retryCount: integer("retry_count").notNull(),
});

export const taskEvents = pgTable("task_events", {
  id: serial("id").primaryKey(),
  taskId: text("task_id").notNull(),
  run: integer("run").notNull(),
  ts: ts("ts").notNull(),
  event: text("event").notNull(),
  detail: jsonb("detail").notNull(),
}, (t) => [index("task_events_task_idx").on(t.taskId)]);

export const notifications = pgTable("notifications", {
  id: text("id").primaryKey(),
  run: integer("run").notNull(),
  ts: ts("ts").notNull(),
  audience: text("audience").notNull(),
  level: text("level").notNull(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  elderId: text("elder_id"),
  deviceId: text("device_id"),
  relatedId: text("related_id"),
  status: text("status").notNull(),
  fields: jsonb("fields").notNull(),
});

export const patrolLogs = pgTable("patrol_logs", {
  id: serial("id").primaryKey(),
  run: integer("run").notNull(),
  taskId: text("task_id").notNull(),
  lap: integer("lap").notNull(),
  ts: ts("ts").notNull(),
  waypointId: text("waypoint_id").notNull(),
  reachSuccess: boolean("reach_success").notNull(),
  arrivalErrorM: real("arrival_error_m"),
  navDurationS: real("nav_duration_s").notNull(),
  braceletOnline: boolean("bracelet_online").notNull(),
  braceletBatteryPct: integer("bracelet_battery_pct"),
  hrBpm: real("hr_bpm"),
  spo2Pct: real("spo2_pct"),
  eventCode: text("event_code").notNull(),
  note: text("note").notNull(),
});

export const patrolReports = pgTable("patrol_reports", {
  id: text("id").primaryKey(),
  run: integer("run").notNull(),
  taskId: text("task_id").notNull(),
  createdAt: ts("created_at").notNull(),
  report: jsonb("report").notNull(),
});

// 紧急呼叫记录(docs/项目计划.md §4): 第一版为仿真, 生成记录即视为"已拨出"
export const emergencyCalls = pgTable("emergency_calls", {
  callId: text("call_id").primaryKey(),
  run: integer("run").notNull(),
  alertId: text("alert_id"),
  elderId: text("elder_id"),
  deviceId: text("device_id"),
  trigger: text("trigger").notNull(), // accepted 老人同意 / silent 沉默超时 / caregiver 护理端代为拨打
  channels: jsonb("channels").$type<("family" | "120")[]>().notNull(),
  status: text("status").notNull(), // triggered / cancelled / handled
  createdAt: ts("created_at").notNull(),
  resolvedAt: ts("resolved_at"),
  resolvedBy: text("resolved_by"),
  note: text("note").notNull().default(""),
}, (t) => [index("emergency_calls_alert_idx").on(t.alertId)]);
