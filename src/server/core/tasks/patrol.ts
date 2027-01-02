// 定点巡检 P0→P1→P2→P3→P0: 到点停 3 s, 读手环, 写日志; 单点失败重试 1 次后继续。
import { ELDER_IDS } from "../config";
import type { Engine } from "../engine";
import { LAYOUT, waypoint } from "../layout";
import type { CommandResult, PatrolReport, PatrolRow, Task } from "../types";
import { near, type TaskHandler } from "./common";

const ROUTE = LAYOUT.patrolRoute;
const DWELL_MS = 3000;
const ELDER_BY_ROOM: Record<string, string> = Object.fromEntries(LAYOUT.elders.map((e) => [e.room, e.id]));
const targetOf = (t: Task) => (t.data.index! < 0 ? "P0" : ROUTE[t.data.index!]);

export function createPatrolTask(e: Engine, laps = 1): CommandResult {
  const dup = e.openTasks("patrol")[0];
  if (dup) return { ok: false, code: "conflict", message: "已有巡检任务", taskId: dup.id };
  const t = e.createTask("patrol", { laps, lap: 1, index: 0, rows: [], retries: 0, interrupted: 0, resumed: 0, navRetry: 0 });
  return { ok: true, message: `巡检已排入任务(${laps} 圈)`, taskId: t.id };
}

function leg(e: Engine, t: Task) {
  e.setPhase(t, "nav", { target: targetOf(t), lap: t.data.lap });
  t.data.legStartedAt = e.now;
  e.screen("定点巡检", [`第 ${t.data.lap}/${t.data.laps} 圈 → ${targetOf(t)}`]);
  e.startAction(t.id, "navigate", { waypointId: targetOf(t) });
}

function record(e: Engine, t: Task, reached: boolean) {
  const wp = waypoint(targetOf(t));
  const deviceId = ELDER_BY_ROOM[wp.room] ?? ELDER_IDS[0];
  const m = e.s.monitors[deviceId];
  const s = e.s.bracelets[deviceId].last;
  const online = !!s && s.link === "online" && m.deviceIssue !== "offline";
  const eventCode: PatrolRow["eventCode"] = !reached ? "NAV_FAIL" : !online ? "DEVICE_OFFLINE" : m.activeAlertId ? "ALERT" : m.abnormalSince != null ? "WARN" : "NORMAL";
  const row: PatrolRow = {
    ts: e.now, lap: t.data.lap!, waypointId: wp.id, reachSuccess: reached,
    arrivalErrorM: reached ? (t.data.lastArrivalErrorM ?? null) : null,
    navDurationS: t.data.lastNavDurationS ?? Number(((e.now - t.data.legStartedAt!) / 1000).toFixed(1)),
    braceletOnline: online, braceletBatteryPct: online ? Math.round(s!.battery) : null,
    hrBpm: online ? s!.hr : null, spo2Pct: online ? s!.spo2 : null, eventCode,
    note: m.deviceIssue ? `设备: ${m.deviceIssue}` : reached ? "" : "导航重试 1 次后仍失败",
  };
  t.data.rows!.push(row);
  e.fx.push({ t: "patrolLog", taskId: t.id, row });
  e.event("patrol_checkpoint", { taskId: t.id, waypointId: wp.id, eventCode });
}

/** 已完成圈数: 以已记录的检查点为准(某圈 4 个路点都有记录才算完成, 且必须从第 1 圈连续完成)。 */
function completedLaps(t: Task): number {
  const byLap = new Map<number, Set<string>>();
  for (const r of t.data.rows ?? []) {
    const set = byLap.get(r.lap) ?? new Set<string>();
    set.add(r.waypointId);
    byLap.set(r.lap, set);
  }
  let done = 0;
  for (let lap = 1; lap <= t.data.laps!; lap++) {
    const set = byLap.get(lap);
    if (!set || ROUTE.some((w) => !set.has(w))) break;
    done = lap;
  }
  return done;
}

export function buildReport(e: Engine, t: Task, status: PatrolReport["status"]): PatrolReport {
  const rows = t.data.rows!;
  const ok = rows.filter((r) => r.reachSuccess);
  const errs = ok.map((r) => r.arrivalErrorM).filter((v): v is number => v != null);
  const startedAt = t.startedAt ?? t.createdAt;
  return {
    id: `${t.id}-RPT`, taskId: t.id, status, source: e.s.robot.navMode, startedAt, endedAt: e.now,
    durationS: Number(((e.now - startedAt) / 1000).toFixed(1)),
    lapsRequested: t.data.laps!, lapsCompleted: completedLaps(t),
    targets: t.data.laps! * ROUTE.length, arrivals: ok.length,
    avgArrivalErrorM: errs.length ? Number((errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(4)) : null,
    failedPoints: rows.filter((r) => !r.reachSuccess).map((r) => `第${r.lap}圈 ${r.waypointId}`),
    retries: t.data.retries!,
    braceletOnlineRate: rows.length ? Number((rows.filter((r) => r.braceletOnline).length / rows.length).toFixed(3)) : null,
    abnormalEvents: rows.filter((r) => r.eventCode !== "NORMAL").map((r) => ({ ts: r.ts, waypointId: r.waypointId, eventCode: r.eventCode })),
    interrupted: t.data.interrupted!, resumed: t.data.resumed!,
  };
}

function next(e: Engine, t: Task) {
  t.data.index!++;
  t.data.navRetry = 0;
  if (t.data.index! >= ROUTE.length) {
    t.data.index = 0;
    t.data.lap!++;
    if (t.data.lap! > t.data.laps!) {
      t.data.lap = t.data.laps;
      e.fx.push({ t: "patrolReport", report: buildReport(e, t, "done") });
      e.say("巡检完成。");
      return e.finish(t, "done", "巡检完成");
    }
  }
  leg(e, t);
}

export const patrol: TaskHandler = {
  start(e, t) {
    t.data.index = near(e, "P0", 0.3) ? 0 : -1; // 不在起点时先回 P0(不计入到点记录)
    leg(e, t);
  },
  resume(e, t) {
    t.data.resumed!++;
    if (t.phase === "dwell") e.setPhase(t, "dwell");
    else leg(e, t);
  },
  suspend(_e, t) {
    t.data.interrupted!++;
  },
  onAction(e, t, a, r) {
    if (a.kind !== "navigate") return;
    if (!r.success) {
      if (t.data.navRetry! < 1) {
        t.data.navRetry!++;
        t.data.retries!++;
        t.retryCount++;
        return e.startAction(t.id, "navigate", { waypointId: targetOf(t) });
      }
      if (t.data.index! < 0) {
        t.data.index = 0;
        return leg(e, t);
      }
      t.data.lastNavDurationS = undefined;
      record(e, t, false);
      return next(e, t);
    }
    t.data.lastArrivalErrorM = r.arrivalErrorM ?? null;
    t.data.lastNavDurationS = Number(((e.now - t.data.legStartedAt!) / 1000).toFixed(1));
    if (t.data.index! < 0) {
      t.data.index = 0;
      return leg(e, t);
    }
    e.setPhase(t, "dwell", { waypointId: targetOf(t) });
  },
  tick(e, t) {
    if (t.phase === "dwell" && e.now - t.phaseSince >= DWELL_MS) {
      record(e, t, true);
      next(e, t);
    }
  },
  cancel(e, t) {
    e.fx.push({ t: "patrolReport", report: buildReport(e, t, "cancelled") });
  },
};
