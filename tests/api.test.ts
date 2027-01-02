// HTTP + PostgreSQL 集成测试。需要已启动的服务: HOME_CARE_URL=http://localhost:3999 npx vitest run
// 鉴权用例需要同时设置 HOME_CARE_API_TOKEN(与服务端一致), 否则跳过。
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

  it("events?after 非法参数返回 400", async () => {
    for (const bad of ["-1", "1.5", "abc", "1e3", "Infinity", "9007199254740993", "", "%20"]) {
      const r = await call("GET", `events?after=${encodeURIComponent(bad)}`);
      expect([bad, r.status]).toEqual([bad, 400]);
      expect(r.body).toMatchObject({ ok: false, code: "invalid" });
    }
    const ok = await call("GET", "events?after=0");
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.next).toEqual(expect.any(Number));
  });

  it("PATCH config 跨字段校验", async () => {
    await post("config/reset");
    // 紧急阈值必须比轻微阈值更严
    const stricter = await call("PATCH", "config", { mild: { hrHigh: 140, hrLow: 50, spo2Low: 93 }, urgent: { hrHigh: 130, hrLow: 40, spo2Low: 90 } });
    expect(stricter.status).toBe(400);
    expect(stricter.body).toMatchObject({ ok: false, code: "invalid" });
    // 服药升级时间必须晚于再提醒时间
    const med = await call("PATCH", "config", { medAckTimeoutS: 20, medRemindAgainS: 20 });
    expect(med.status).toBe(400);
    expect(med.body).toMatchObject({ ok: false, code: "invalid" });
    // 单字段越界由 zod 拒绝
    const range = await call("PATCH", "config", { ackTimeoutS: 1 });
    expect(range.status).toBe(400);
    expect(range.body).toMatchObject({ ok: false, code: "invalid" });
    const good = await call("PATCH", "config", { mild: { hrHigh: 120, hrLow: 50, spo2Low: 93 } });
    expect(good.status).toBe(200);
    expect(good.body.ok).toBe(true);
    expect((await get("config")).rules.mild.hrHigh).toBe(120);
    expect((await post("config/reset")).ok).toBe(true);
    expect((await get("config")).rules.mild.hrHigh).toBe(110);
  });

  it("bracelet/ingest: 外部数据 offline 标记离线且不当作发病", async () => {
    await reset();
    const ingest = (device_id: string) => call("POST", "bracelet/ingest", { device_id, hr: null, spo2: null, battery: 80, link_state: "offline", wearing: true });
    expect((await ingest("A01")).body.ok).toBe(true);
    const stateView = async () => (await get("state")).elders.find((e: Json) => e.elderId === "A01");
    expect((await stateView()).bracelet).toMatchObject({ online: false, source: "external" });
    expect((await get("state")).alerts).toEqual([]);
    // 连续 3 个离线样本(deviceDebounceSamples)后标记设备离线并通知, 仍不产生健康告警
    await ingest("A01");
    await ingest("A01");
    const after = await stateView();
    expect(after.health.deviceIssue).toBe("offline");
    expect((await get("state")).alerts).toEqual([]);
    const notes = (await get("notifications")).items;
    expect(notes.some((n: Json) => n.kind === "device_offline" && n.deviceId === "A01")).toBe(true);
    // 不在 ELDER_IDS 内的设备被 zod 拒绝
    expect((await call("POST", "bracelet/ingest", { device_id: "A09", hr: 70, spo2: 98, battery: 80 })).status).toBe(400);
  });

  it("robot/estop: 急停挂起任务, 解除后恢复调度", async () => {
    await reset();
    expect((await post("robot/estop", { engaged: true })).ok).toBe(true);
    let s = await get("state");
    expect(s.robot.estop).toBe(true);
    expect(s.robot.action).toBeNull();
    expect((await post("task", { action: "start_patrol" })).ok).toBe(true);
    await step(1);
    s = await get("state");
    expect(s.robot.estop).toBe(true);
    expect(s.activeTask).toBeNull();
    expect(s.queue.some((t: Json) => t.kind === "patrol" && t.status === "queued")).toBe(true);
    expect((await post("robot/estop", { engaged: false })).ok).toBe(true);
    s = await get("state");
    expect(s.robot.estop).toBe(false);
    expect(s.activeTask?.kind).toBe("patrol");
    await reset();
  });

  it("外部执行器: 导航成功必须带实测位姿 pose", async () => {
    await reset();
    await post("robot/mode", { mode: "external" });
    await post("task", { action: "start_patrol" });
    const a = (await get("robot/action")).action;
    expect(a).toMatchObject({ kind: "navigate" });
    const noPose = await call("POST", "robot/action-result", { action_id: a.actionId, success: true });
    expect(noPose.status).toBe(400);
    expect(noPose.body).toMatchObject({ ok: false, code: "invalid" });
    // 失败后动作仍在, 带实测位姿即可完成
    expect((await get("robot/action")).action).toMatchObject({ actionId: a.actionId, kind: "navigate" });
    expect((await post("robot/action-result", { action_id: a.actionId, success: true, pose: [2.2, 2.33, 90] })).ok).toBe(true);
    await reset();
  });

  it("请求体超过 10KB: chunked 与带 content-length 都返回 413", async () => {
    const payload = JSON.stringify({ text: "x".repeat(11_000) });
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        for (let i = 0; i < payload.length; i += 1024) c.enqueue(enc.encode(payload.slice(i, i + 1024)));
        c.close();
      },
    });
    const chunked = await fetch(`${BASE}/api/voice`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(TOKEN && { "x-api-key": TOKEN }) },
      body: stream,
      duplex: "half",
    } as unknown as RequestInit);
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toMatchObject({ ok: false, code: "invalid" });
    const sized = await call("POST", "voice", { text: "x".repeat(11_000) });
    expect(sized.status).toBe(413);
    // 未超限的请求不会被 413 拦截(内容由 zod 拒绝为 400)
    const small = await call("POST", "voice", { text: "x".repeat(5000) });
    expect(small.status).toBe(400);
  });

  it("F13 告警落库 values.emergencyCallId 与当前呼叫一致(需要/沉默超时/呼叫帮助/取消后重拨)", async () => {
    const assertDbEc = async (aid: string) => {
      const s = await get("state");
      const cur = s.alerts.find((a: Json) => a.alertId === aid)?.emergencyCallId;
      const d = await get(`alerts/${aid}`);
      expect(d.ok).toBe(true);
      expect(d.alert.state).toBeDefined();
      expect(d.alert.values.emergencyCallId).toBe(cur);
      return d.alert.values.emergencyCallId as string | null;
    };

    // 1) 老人回答"需要"升级
    await reset();
    await post("sim/band", { mode: "mild", device_id: "A01" });
    const s1 = await until((s) => s.alerts.length === 1, 20);
    const aid1 = s1.alerts[0].alertId as string;
    expect((await post("health/respond", { alert_id: aid1, answer: "need_help", source: "page" })).ok).toBe(true);
    const ec1 = await assertDbEc(aid1);
    expect(ec1).toBeTruthy();

    // 2) 取消呼叫后老人再次回答"需要" -> 产生新呼叫且 DB 快照同步更新为新 id
    expect((await post(`emergency/${ec1}/ack`, { action: "cancel", source: "family" })).ok).toBe(true);
    expect((await post("health/respond", { alert_id: aid1, answer: "need_help", source: "page" })).ok).toBe(true);
    const ec1b = await assertDbEc(aid1);
    expect(ec1b).toBeTruthy();
    expect(ec1b).not.toBe(ec1);

    // 3) 沉默超时(ackTimeoutS + helpCountdownS + 缓冲)自动升级拨号
    await reset();
    await post("sim/band", { mode: "mild", device_id: "A02" });
    const s3 = await until((s) => s.alerts.length === 1, 20);
    const aid3 = s3.alerts[0].alertId as string;
    await step(30);
    const ec3 = await assertDbEc(aid3);
    expect(ec3).toBeTruthy();

    // 4) 主动"呼叫帮助"(raiseHelp)立即拨号
    await reset();
    expect((await post("voice", { text: "呼叫帮助" })).ok).toBe(true);
    const s4 = await get("state");
    const aid4 = s4.alerts.find((a: Json) => a.type === "call_help")?.alertId as string;
    expect(aid4).toBeTruthy();
    const ec4 = await assertDbEc(aid4);
    expect(ec4).toBeTruthy();
  });

  it("SSE: 每连接独立游标, 慢连接不影响新连接, 断开后清理", async () => {
    await reset();
    await post("voice", { text: "呼叫帮助" }); // 产生 alert / notification / say 事件
    const next = (await get("events?limit=1000")).next as number;
    expect(next).toBeGreaterThan(0);
    const frameEvent = (frame: string): Json | null => {
      const line = frame.split("\n").find((l) => l.startsWith("data: "));
      if (!line) return null;
      try { return JSON.parse(line.slice(6)); } catch { return null; }
    };
    const ctlA = new AbortController();
    const ctlB = new AbortController();
    const ctlC = new AbortController();
    try {
      const slow = sseConnect(0, ctlA.signal); // 游标落后: 先补齐历史
      const fast = sseConnect(next, ctlB.signal); // 游标已在最新
      await slow.waitFor((fs) => fs.some((f) => f.startsWith(":")));
      await fast.waitFor((fs) => fs.some((f) => f.startsWith(":")));
      await slow.waitFor((fs) => fs.some((f) => { const e = frameEvent(f); return e != null && e.id <= next; }));
      expect(fast.frames.some((f) => { const e = frameEvent(f); return e != null && e.id <= next; })).toBe(false);

      await post("voice", { text: "帮我拿遥控器" });
      const latest = (await get("events?limit=1000")).next as number;
      expect(latest).toBeGreaterThan(next);
      await fast.waitFor((fs) => fs.some((f) => frameEvent(f)?.id === latest));
      await slow.waitFor((fs) => fs.some((f) => frameEvent(f)?.id === latest));
      // 快连接只收到了新事件, 没有被慢连接的历史/游标拖回去
      expect(fast.frames.some((f) => { const e = frameEvent(f); return e != null && e.id <= next; })).toBe(false);

      // 断开两个连接后, 新连接仍然正常工作
      ctlA.abort();
      ctlB.abort();
      await slow.done;
      await fast.done;
      const fresh = sseConnect(latest, ctlC.signal);
      await fresh.waitFor((fs) => fs.some((f) => f.startsWith(":")));
      await post("voice", { text: "随便再说一句" });
      const afterC = (await get("events?limit=1000")).next as number;
      expect(afterC).toBeGreaterThan(latest);
      await fresh.waitFor((fs) => fs.some((f) => frameEvent(f)?.id === afterC));
      expect(fresh.frames.some((f) => { const e = frameEvent(f); return e != null && e.id <= latest; })).toBe(false);
      ctlC.abort();
      await fresh.done;
    } finally {
      ctlA.abort();
      ctlB.abort();
      ctlC.abort();
    }
  });
});

describe.skipIf(!BASE || !TOKEN)("HTTP 鉴权", () => {
  const raw = (path: string, init: RequestInit = {}) => fetch(`${BASE}/api/${path}`, init);
  const jsonPost = (path: string, body: unknown) => raw(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("无凭据 401; Bearer / 空 x-api-key 回退 / HttpOnly cookie", async () => {
    // 无凭据 / 错误凭据 → 401
    let r = await raw("state");
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ ok: false, code: "unauthorized" });
    r = await raw("state", { headers: { "x-api-key": "wrong" } });
    expect(r.status).toBe(401);
    // Bearer 前缀大小写不敏感、容忍空白、令牌两端去空白
    r = await raw("state", { headers: { authorization: `bEaReR   ${TOKEN}  ` } });
    expect(r.status).toBe(200);
    // x-api-key 为空白时回退到 Authorization
    r = await raw("state", { headers: { "x-api-key": "   ", authorization: `Bearer ${TOKEN}` } });
    expect(r.status).toBe(200);
    // 空 x-api-key 且无其他凭据 → 401
    r = await raw("state", { headers: { "x-api-key": "" } });
    expect(r.status).toBe(401);

    // POST /api/auth: 错误令牌 401; 正确令牌下发 HttpOnly cookie
    r = await jsonPost("auth", { token: "wrong" });
    expect(r.status).toBe(401);
    r = await jsonPost("auth", { token: TOKEN });
    expect(r.status).toBe(200);
    const setCookie = r.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/home_care_token=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    const cookie = setCookie.split(";")[0];
    // cookie 单独可用; 错误 cookie 401; 空 x-api-key 也能回退到 cookie
    r = await raw("state", { headers: { cookie } });
    expect(r.status).toBe(200);
    r = await raw("state", { headers: { "x-api-key": "", cookie } });
    expect(r.status).toBe(200);
    r = await raw("state", { headers: { cookie: "home_care_token=bad" } });
    expect(r.status).toBe(401);

    // cookie 直连 SSE(不带 x-api-key): 200 且能收到后续新事件; 坏 cookie 401
    const rBadSse = await raw("events/stream?after=0", { headers: { cookie: "home_care_token=bad" } });
    expect(rBadSse.status).toBe(401);
    const ctl = new AbortController();
    try {
      const sres = await raw("events/stream?after=0", { headers: { cookie, accept: "text/event-stream" }, signal: ctl.signal });
      expect(sres.status).toBe(200);
      expect(sres.headers.get("content-type") ?? "").toContain("text/event-stream");
      await sres.body?.cancel();
    } finally {
      ctl.abort();
    }
  });
});

function sseConnect(after: number, signal: AbortSignal) {
  const frames: string[] = [];
  let failure: unknown = null;
  const done = (async () => {
    try {
      const res = await fetch(`${BASE}/api/events/stream?after=${after}`, {
        headers: { accept: "text/event-stream", ...(TOKEN && { "x-api-key": TOKEN }) },
        signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          frames.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      }
    } catch (err) {
      if (!signal.aborted) failure = err;
    }
  })();
  const waitFor = async (pred: (f: string[]) => boolean, ms = 8000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      if (failure) throw failure;
      if (pred(frames)) return frames;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`SSE timeout; frames=${JSON.stringify(frames.slice(0, 5))}`);
  };
  return { frames, waitFor, done };
}
