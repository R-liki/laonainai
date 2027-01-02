// 引擎状态与副作用类型。时间一律为毫秒时间戳(仿真时钟)。
export type Severity = "mild" | "urgent";
export type AlertType = "vital_abnormal" | "call_help";
// declined = 老人明确说"不需要": 不联系任何人, 机器人继续任务, 读数仍异常时隔一段时间再问(最多 helpMaxReasks 次)
export type AlertState = "pending_confirm" | "confirmed" | "declined" | "escalated" | "handled" | "recovered" | "closed";
export type DeviceIssue = "offline" | "not_worn" | "invalid_data";
export type BandMode =
  | "normal" | "mild" | "urgent" | "brady" | "low_spo2" | "critical_spo2"
  | "offline" | "off_wrist" | "low_battery" | "invalid";
export type AckSource = "voice" | "screen" | "page" | "family" | "caregiver";
export type ArmState = "safe" | "moving" | "holding_safe" | "extended";
export type TaskKind = "emergency" | "med_remind" | "fetch" | "return_home" | "patrol";
export type TaskStatus = "queued" | "running" | "suspended" | "done" | "failed" | "cancelled";
export type ActionKind = "navigate" | "detect" | "grasp" | "place_tray" | "safe_pose";

export interface Rules {
  consecutiveSamples: number;
  minDurationS: number;
  ackTimeoutS: number;
  renotifyAfterConfirmS: number;
  recoverySamples: number;
  deviceDebounceSamples: number;
  medRemindAgainS: number;
  medAckTimeoutS: number;
  medDeliveryDeadlineS: number;
  fetchConfirmTimeoutS: number;
  handoverTimeoutS: number;
  arrivalGateM: number;
  arrivalGateDeg: number;
  lowBatteryPct: number;
  hrValid: [number, number];
  spo2Valid: [number, number];
  mild: { hrHigh: number; hrLow: number; spo2Low: number };
  urgent: { hrHigh: number; hrLow: number; spo2Low: number };
  // 紧急联系"先问老人": 沉默满 ackTimeoutS 后先倒计时 helpCountdownS 再拨号; 老人说"不需要"后仍异常隔 helpReaskAfterDeclineS 再问, 最多 helpMaxReasks 次
  helpCountdownS: number;
  helpReaskAfterDeclineS: number;
  helpMaxReasks: number;
  call120OnSilence: boolean; // false = 沉默时只通知家属, 不拨 120
}

export interface Sample {
  ts: number;
  deviceId: string;
  hr: number | null;
  spo2: number | null;
  battery: number;
  link: "online" | "offline";
  wearing: boolean;
}

export interface Bracelet {
  deviceId: string;
  mode: BandMode;
  source: "sim" | "external";
  last: Sample | null;
  lastSampleAt: number;
}

export interface Monitor {
  deviceId: string;
  elderId: string;
  state: "normal" | "warn" | "alert" | "device";
  abnormalSince: number | null;
  abnormalCount: number;
  urgentSince: number | null;
  urgentCount: number;
  normalCount: number;
  issueCandidate: DeviceIssue | null;
  issueCount: number;
  deviceIssue: DeviceIssue | null;
  lowBattery: boolean;
  activeAlertId: string | null;
  peakHr: number | null;
  minSpo2: number | null;
}

export interface Alert {
  id: string;
  elderId: string | null;
  deviceId: string | null;
  type: AlertType;
  severity: Severity;
  state: AlertState;
  startedAt: number;
  promptedAt: number;
  ackedAt: number | null;
  ackSource: AckSource | null;
  escalatedAt: number | null;
  resolvedAt: number | null;
  renotified: boolean;
  nudged: boolean; // 超时过半时追问过
  signalLost: boolean;
  elderResponded: boolean;
  location: string;
  values: { items: string[]; hr: number | null; spo2: number | null; peakHr: number | null; minSpo2: number | null; durationS: number };
  // 紧急联系"先问老人": ask = 等待回答; countdown = 沉默超时后的拨号倒计时(说"不需要"仍可取消)
  helpPhase: "ask" | "countdown" | null;
  countdownEndsAt: number | null;
  declines: number; // 老人说"不需要"的次数
  reasks: number; // 说"不需要"之后再问的次数(上限 helpMaxReasks)
  emergencyCallId: string | null;
}

/** 紧急呼叫记录(仿真: 生成记录即视为"已拨出"; 真实线路走 EmergencyCallProvider, 见 docs/项目计划.md)。 */
export interface EmergencyCall {
  id: string;
  alertId: string | null;
  elderId: string | null;
  deviceId: string | null;
  trigger: "accepted" | "silent" | "caregiver"; // 老人同意 / 沉默超时 / 护理端代为拨打
  channels: ("family" | "120")[];
  status: "triggered" | "cancelled" | "handled";
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: AckSource | null;
  note: string;
}

export interface Task {
  id: string;
  kind: TaskKind;
  priority: number;
  status: TaskStatus;
  phase: string;
  phaseSince: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  result: string | null;
  retryCount: number;
  suspendCount: number;
  data: TaskData;
}

export interface PatrolRow {
  ts: number;
  lap: number;
  waypointId: string;
  reachSuccess: boolean;
  arrivalErrorM: number | null;
  navDurationS: number;
  braceletOnline: boolean;
  braceletBatteryPct: number | null;
  hrBpm: number | null;
  spo2Pct: number | null;
  eventCode: "NORMAL" | "WARN" | "ALERT" | "DEVICE_OFFLINE" | "NAV_FAIL";
  note: string;
}

export interface TaskData {
  alertId?: string;
  // 取物
  itemId?: string;
  navRetry?: number;
  redock?: number;
  detectRetry?: number;
  graspRetry?: number;
  reasked?: boolean;
  graspMs?: number;
  detected?: number[]; // 外部识别到的物体位姿 [x,y,z,yawDeg]
  // 吃药
  scheduleId?: string;
  elderId?: string;
  medName?: string;
  slot?: string;
  color?: string;
  waypointId?: string;
  windowStart?: number | null;
  remindedAgain?: boolean;
  delayNotified?: boolean;
  trigger?: string;
  // 巡检
  laps?: number;
  lap?: number;
  index?: number;
  legStartedAt?: number;
  lastArrivalErrorM?: number | null;
  lastNavDurationS?: number;
  rows?: PatrolRow[];
  retries?: number;
  interrupted?: number;
  resumed?: number;
  // 抓取策略(M3): LLM 给出的参数, 只在"可抓(在线 IK 无碰撞且能放上托盘)"时才写入; 没写就用 kinematics 预设
  graspStrategy?: GraspStrategy;
}

/** 抓取策略参数。数值最终都要经过 kinematics 的可抓性检查, 不通过就回退预设。 */
export interface GraspStrategy {
  pitchDeg: number; // 末端俯角(度), 90 = 水平伸出, 越小越陡
  approachM: number; // 预抓取点离抓取点的距离
  liftM: number; // 抓住后抬起高度
  grip: "gentle" | "firm";
  speed: "slow" | "normal";
  source: "llm" | "preset";
  reason: string;
}

export interface NavPlan {
  from: [number, number, number];
  to: [number, number, number];
  path: [number, number][];
  lengthM: number;
  rotStartS: number;
  driveS: number;
  rotEndS: number;
}

export interface RobotAction {
  id: string;
  kind: ActionKind;
  waypointId?: string;
  itemId?: string;
  taskId: string;
  startedAt: number;
  durationS: number;
  timeoutS: number;
  plan?: NavPlan;
}

export interface ActionResult {
  success: boolean;
  arrivalErrorM?: number;
  arrivalErrorDeg?: number;
  message?: string;
}

export interface Robot {
  x: number;
  y: number;
  yaw: number; // 度
  arm: ArmState;
  holding: string | null;
  tray: string | null;
  battery: number;
  estop: boolean;
  lowBatteryNotified: boolean;
  screen: { title: string; lines: string[]; alertId: string | null };
  light: "blue" | "green" | "amber" | "red";
  action: RobotAction | null;
  navMode: "sim" | "external";
}

export interface Faults {
  navFail: number;
  detectFail: number;
  graspFail: number;
  arrivalErrorM: number | null;
  arrivalErrorDeg: number | null;
  arrivalErrorTimes: number;
}

export interface MedSchedule {
  id: string;
  elderId: string;
  time: string; // HH:MM (Asia/Shanghai)
  medName: string;
  slot: string;
  color: string;
  waypointId: string;
  enabled: boolean;
}

export interface PersonState {
  detected: boolean;
  bbox: [number, number, number, number] | null;
  distanceM: number | null;
  bearingDeg: number | null;
  pose: "sit" | "stand" | "unknown";
  gesture: "none" | "wave";
  tempTrackId: number | null;
  ts: number;
}

export const STATE_VERSION = 3;

export interface EngineState {
  schema: number;
  run: number;
  clock: { mode: "realtime" | "manual"; now: number; wall: number };
  rng: number;
  seq: { task: number; alert: number; notif: number; action: number; call: number };
  rules: Rules;
  robot: Robot;
  bracelets: Record<string, Bracelet>;
  monitors: Record<string, Monitor>;
  alerts: Record<string, Alert>; // 仅未结束的告警
  emergencyCalls: Record<string, EmergencyCall>; // 本轮的紧急呼叫记录(含已取消/已处理)
  tasks: Record<string, Task>; // 仅未结束的任务
  activeTaskId: string | null;
  faults: Faults;
  schedules: MedSchedule[];
  firedSchedules: string[];
  deferredSchedules: { key: string; since: number; elderId: string | null }[]; // 到点时同一老人还有未完成的服药提醒: 排队等它结束后补发(elderId 供计划被删后仍能通知到人)
  escalatedMeds: { taskId: string; elderId: string; scheduleId: string | null; at: number }[];
  person: PersonState | null;
  recentNotify: Record<string, number>;
  recentSays: { text: string; at: number }[]; // 用于回声过滤
  vitalSavedAt: Record<string, number>;
  waveGreetedAt: number;
}

export interface Notification {
  id: string;
  ts: number;
  audience: "caregiver" | "family" | "both";
  level: "info" | "warning" | "emergency";
  kind: string;
  title: string;
  body: string;
  elderId: string | null;
  deviceId: string | null;
  relatedId: string | null;
  fields: Record<string, unknown>;
}

export interface MedLog {
  taskId: string;
  elderId: string;
  scheduleId: string | null;
  state: "queued" | "waiting" | "confirmed" | "escalated" | "refused" | "not_delivered" | "cancelled";
  remindedAt?: number;
  reRemindedAt?: number;
  ackedAt?: number;
  ackSource?: AckSource;
  escalatedAt?: number;
}

export interface PatrolReport {
  id: string;
  taskId: string;
  status: "done" | "cancelled" | "failed";
  source: "sim" | "external";
  startedAt: number;
  endedAt: number;
  durationS: number;
  lapsRequested: number;
  lapsCompleted: number;
  targets: number;
  arrivals: number;
  avgArrivalErrorM: number | null;
  failedPoints: string[];
  retries: number;
  braceletOnlineRate: number | null;
  abnormalEvents: { ts: number; waypointId: string; eventCode: string }[];
  interrupted: number;
  resumed: number;
}

export type Effect =
  | { t: "event"; ts: number; type: string; payload: Record<string, unknown> }
  | { t: "task"; task: Task }
  | { t: "taskEvent"; ts: number; taskId: string; event: string; detail: Record<string, unknown> }
  | { t: "alert"; alert: Alert }
  | { t: "alertEvent"; ts: number; alertId: string; event: string; detail: Record<string, unknown> }
  | { t: "emergencyCall"; call: EmergencyCall }
  | { t: "vital"; sample: Sample; level: string }
  | { t: "notification"; n: Notification }
  | { t: "notificationStatus"; relatedId: string; status: "handled" }
  | { t: "medLog"; log: MedLog }
  | { t: "patrolLog"; taskId: string; row: PatrolRow }
  | { t: "patrolReport"; report: PatrolReport }
  | { t: "schedule"; schedule: MedSchedule };

export interface CommandResult {
  ok: boolean;
  message: string;
  code?: string;
  [key: string]: unknown;
}
