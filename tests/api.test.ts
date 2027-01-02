// HTTP + PostgreSQL 集成测试。需要已启动的服务: HOME_CARE_URL=http://localhost:3999 npx vitest run
// 注意: 会清空业务数据。
import { beforeAll, describe, expect, it } from "vitest";

const BASE = process.env.HOME_CARE_URL;
const TOKEN = process.env.HOME_CARE_API_TOKEN;
type Json = Record<string, any>;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/api/${path}`, {
    method,
    headers: { ...(method !== "GET" && { "content-type": "application/json" }), ...(TOKEN && { "x-api-key": TOKEN }), ...headers },
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body ?? {}),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, body: (type.includes("application/json") ? await res.json() : await res.text()) as Json };
}
const get = async (p: string) => (await call("GET", p)).body;
const post = async (p: string, b?: unknown) => (await call("POST", p, b)).body;
const step = (seconds: number) => post("sim/step", { seconds });
const reset = () => post("reset", { clock: "manual" });
async function until(pred: (s: Json) => boolean, maxS = 200, every = 1) {
  for (let t = 0; t < maxS; t += every) {
    const s = await get("state");
    if (pred(s)) return s;
    await step(every);
  }
  throw new Error("timeout waiting for state");
}
const idle = (s: Json) => !s.activeTask && !s.queue.length;

describe.skipIf(!BASE)("HTTP API", () => {
  beforeAll(async () => {
    expect((await reset()).ok).toBe(true);
  });

  it("S4 非法命令返回 ok:false + 原因", async () => {
    for (const [path, body, status] of [
      ["sim/band", { mode: "explode" }, 400], ["voice", { text: "" }, 400], ["voice", { text: "x".repeat(200) }, 400],
      ["med/trigger", { elder_id: "A09" }, 400], ["task", { action: "fly" }, 400], ["health/ack", { alert_id: "nope", source: "voice" }, 404],
      ["med/ack", { source: "voice" }, 404], ["voice", { text: "唱首歌" }, 422], ["voice", { text: "帮我拿手机" }, 422],
      ["fetch/confirm", { answer: "yes" }, 409], ["robot/action-result", { action_id: "x", success: true }, 409], ["sim/step", { seconds: 99999 }, 400],
    ] as const) {
      const r = await call("POST", path, body);
      expect([path, r.status]).toEqual([path, status]);
      expect(r.body).toMatchObject({ ok: false });
      expect(r.body.message).toBeTruthy();
    }
    expect((await call("POST", "voice", "{bad")).status).toBe(400);
    expect((await call("POST", "reset", "{}", { "content-type": "text/plain" })).status).toBe(415);
    expect((await call("GET", "nothing")).status).toBe(404);
    expect((await call("GET", "voice")).status).toBe(405);
  });

  it("并发: 20 个同时取物请求只建 1 个任务", async () => {
    await reset();
    const results = await Promise.all(Array.from({ length: 20 }, () => post("voice", { text: "帮我拿遥控器" })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const tasks = (await get("tasks")).items.filter((t: Json) => t.kind === "fetch");
    expect(tasks).toHaveLength(1);
  });

  it("三幕 + 中途告警打断, 数据 100% 入库", async () => {
    await reset();
    // 第一幕
    expect((await post("task", { action: "start_fetch" })).ok).toBe(true);
    await until((s) => s.activeTask?.phase === "confirm");
    await post("voice", { text: "是的" });
    await until((s) => s.activeTask?.phase === "nav_p2" && s.robot.action?.kind === "navigate");
    // 打断
    await post("sim/band", { mode: "mild", device_id: "A01" });
    const alarmed = await until((s) => s.alerts.length === 1, 20);
    expect(alarmed.activeTask.kind).toBe("emergency");
    expect(alarmed.queue[0]).toMatchObject({ kind: "fetch", status: "suspended" });
    const alertId = alarmed.alerts[0].alertId;
    expect((await post("health/ack", { alert_id: alertId, source: "screen" })).ok).toBe(true);
    await post("sim/band", { mode: "recover", device_id: "A01" });
    await until((s) => s.activeTask?.phase === "handover", 60);
    await post("voice", { text: "拿到了" });
    await until(idle, 100);
    // 第二幕
    expect((await post("med/trigger", { elder_id: "A02" })).ok).toBe(true);
    await until((s) => s.medPending[0]?.phase === "waiting");
    await step(35);
    // 第三幕
    await post("sim/band", { mode: "urgent", device_id: "A02" });
    await step(36); // 告警后 15 s 询问 + 10 s 拨号倒计时才升级(见 docs/项目计划.md §4)
    const notes = (await get("notifications")).items;
    expect(notes.map((n: Json) => n.kind)).toContain("med_unconfirmed");
    expect(notes.filter((n: Json) => n.level === "emergency")).toHaveLength(1);
    const detail = await get(`alerts/${alertId}`);
    expect(detail.timeline.map((x: Json) => x.event)).toEqual(expect.arrayContaining(["created", "reminded", "confirmed", "recovered"]));
    const fetchTask = (await get("tasks")).items.find((t: Json) => t.kind === "fetch");
    expect(fetchTask).toMatchObject({ state: "done", result: "delivered" });
    const timeline = (await get(`tasks/${fetchTask.taskId}`)).timeline.map((x: Json) => x.event);
    expect(timeline).toEqual(expect.arrayContaining(["created", "started", "suspended", "resumed", "done"]));
    expect((await get("med/logs")).items[0]).toMatchObject({ state: "escalated", elderId: "A02" });
    expect((await get("events?type=say")).items.length).toBeGreaterThan(5);
    const m = await get("metrics");
    const summary = await get("summary");
    expect(summary.elders.find((x: Json) => x.elderId === "A02")).toMatchObject({ medReminders: 1, medNeedFollowUp: 1 });
    const card = (await get("notifications")).items.find((n: Json) => n.level === "emergency");
    expect(card.processingRecord.map((x: Json) => x.label)).toEqual(expect.arrayContaining(["已提醒", "已升级"]));
    expect(m.emergencyStopLatencyMsMax.value).toBeLessThanOrEqual(1000);
    expect(m.fetchDeliverRate).toMatchObject({ value: 1, n: 1 });
  });

  it("巡检日志字段与报告导出", async () => {
    await reset();
    await post("task", { action: "start_patrol" });
    await until(idle, 200, 5);
    const logs = (await get("patrol/logs")).items;
    expect(logs).toHaveLength(4);
    expect(Object.keys(logs[0])).toEqual(expect.arrayContaining(["ts", "waypoint_id", "reach_success", "arrival_error_m", "nav_duration_s", "bracelet_online", "bracelet_battery_pct", "hr_bpm", "spo2_pct", "event_code", "note"]));
    const [report] = (await get("patrol/reports")).items;
    expect(report).toMatchObject({ arrivals: 4, status: "done", source: "sim" });
    const md = await call("GET", `patrol/reports/${report.id}?format=md`);
    expect(md.body).toContain("# 巡检报告");
    expect(((await call("GET", "export/patrol.jsonl")).body as unknown as string).trim().split("\n")).toHaveLength(4);
  });

  it("隐私: 默认只显示编号, 拒收图像字段", async () => {
    await reset();
    await post("sim/band", { mode: "urgent" });
    await step(30);
    for (const path of ["state", "notifications", "alerts", "events", "tasks"]) expect(JSON.stringify(await get(path))).not.toMatch(/张奶奶|李爷爷/);
    expect(JSON.stringify(await get("state?show_names=1"))).toContain("张奶奶");
    expect(await post("person", { detected: true, image: "data:..." })).toMatchObject({ ok: false, code: "privacy" });
    expect((await post("person", { detected: true, distance_m: 1.4, pose: "sit" })).ok).toBe(true);
  });

  it("S3 reset 清干净; 无样本指标写待测", async () => {
    await reset();
    const s = await get("state");
    expect(s).toMatchObject({ alerts: [], queue: [], activeTask: null });
    for (const p of ["notifications", "tasks", "alerts", "med/logs", "patrol/logs"]) expect((await get(p)).items).toEqual([]);
    expect((await get("metrics")).fetchDeliverRate.value).toBe("待测");
  });

  it("服药计划落库; reset 后事件 id 仍单调递增", async () => {
    await reset();
    const before = (await get("events?limit=1000")).next;
    expect((await call("PUT", "med/schedules", { id: "t1", elder_id: "A01", time: "20:00", med_name: "晚间药(模拟)", slot: "3号槽", color: "白色", waypoint_id: "P2", enabled: true })).body.ok).toBe(true);
    expect((await get("config")).schedules.map((s: Json) => s.id)).toContain("t1");
    await reset();
    const after = (await get(`events?after=${before}`)).items;
    expect(after.length).toBeGreaterThan(0);
  });

  it("GET /api/events?latest=N: 最近 N 条(按 id 升序), 不必先拉上千条再取最后一个; next 游标与 limit 模式同一算法", async () => {
    await reset(); // 手动时钟: 引擎不随时间推进, 事件表只随下面的调用变化
    const texts = ["唱首歌", "讲个笑话", "背首诗"]; // 规则认不出(422): 不产生任务, 只记 voice_in
    for (const text of texts) await post("voice", { text });
    const mine = ((await get("events?type=voice_in&limit=1000")).items as Json[]).filter((e) => texts.includes(e.payload?.text)); // 本轮注入的语音事件, id 升序
    expect(mine.map((e) => e.payload.text)).toEqual(texts);
    // latest=2 = 第 2、3 条(升序); limit=2 取的是最早的 2 条
    const latest = await get("events?type=voice_in&latest=2");
    expect(latest.ok).toBe(true);
    expect(latest.items).toEqual(mine.slice(1));
    expect((await get("events?type=voice_in&limit=2")).items).toEqual(mine.slice(0, 2));
    // next 与 limit 模式是同一个算法: 本次返回的最后一条的 id(一条都没返回时 = after, 这里 after 缺省为 0)。
    // latest 模式下它就是本轮最新一条的 id, 可直接当作下一次的 ?after= 去增量拉取: 只拿比它更新的事件(现在没有 → 空, next 原样回传)
    expect(latest.next).toBe(mine.at(-1)!.id);
    expect(await get(`events?after=${latest.next}&type=voice_in`)).toEqual({ ok: true, items: [], next: latest.next });
    // 不带 type: 全部类型里最近的 2 条 = 全部事件的最后 2 条
    expect((await get("events?latest=2")).items).toEqual((await get("events?limit=1000")).items.slice(-2));
    // limit 与 latest 同给: 以 latest 为准
    expect((await get("events?type=voice_in&limit=1&latest=2")).items).toEqual(mine.slice(1));
    // after 与 latest 不共用
    expect(await call("GET", "events?after=1&latest=2")).toMatchObject({ status: 400, body: { ok: false, code: "invalid" } });
    // 空的 after= 当没给; 非整数条数先取整(2.7 原样交给 SQL 的 LIMIT 会 500)
    expect((await get("events?after=&latest=2")).items).toEqual(mine.slice(1));
    expect((await get("events?latest=2.7")).items).toEqual(mine.slice(1));
  });

  it("外部执行器模式: 下发动作 / 过期结果拒收", async () => {
    await reset();
    await post("robot/mode", { mode: "external" });
    await post("task", { action: "start_patrol" });
    const a1 = (await get("robot/action")).action;
    expect(a1).toMatchObject({ kind: "navigate", waypointId: "P1", goal: { x: 2.2, y: 2.33, yawDeg: 90 } });
    await post("voice", { text: "呼叫帮助" });
    expect(await post("robot/action-result", { action_id: a1.actionId, success: true })).toMatchObject({ ok: false, code: "stale" });
    await post("reset", {});
  });
  it("老人大屏固定回答 elder/reply: 「再说一遍」/「我还没吃」与说这句话同等效力(事件记录 + 播报), 只认枚举", async () => {
    await reset();
    await post("task", { action: "start_fetch", item: "remote" });
    await post("sim/step", { seconds: 1 }); // 手动时钟: 走一步机器人才会播报
    const saidBefore = (await get("events?latest=10")).items.filter((e: { type: string; payload: { text?: string } }) => e.type === "say").at(-1)!.payload.text;
    expect(saidBefore).toContain("遥控器");
    expect((await post("elder/reply", { reply: "repeat" })).ok).toBe(true);
    const mine = (await get("events?latest=3")).items;
    expect(mine.find((e: { type: string }) => e.type === "voice_in")!.payload).toMatchObject({ intent: "repeat" });
    expect(mine.find((e: { type: string }) => e.type === "say")!.payload).toMatchObject({ text: saidBefore, repeat: true }); // 复述了上一句
    expect((await post("elder/reply", { reply: "med_not_yet" })).ok).toBe(false); // 没有待确认的服药提醒: 与语音同样答复
    expect(await call("POST", "elder/reply", { reply: "帮我拿遥控器" })).toMatchObject({ status: 400, body: { ok: false, code: "invalid" } });
  });
});
