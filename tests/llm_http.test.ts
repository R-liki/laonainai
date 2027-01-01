// M3 LLM 对话与意图: HTTP + PostgreSQL 集成测试。全部用 mock 脚本(不联网, 不需要 API Key)。
// 需要已启动的服务: HOME_CARE_URL=http://127.0.0.1:3000 npx vitest run tests/llm_http.test.ts
// 注意: 会清空业务数据, 并在运行期切换 LLM 模式(off / env / mock); afterAll 恢复为 off 并清空 mock 脚本 —— 其它测试文件按"LLM 关闭"断言。
// 纯函数用例(调和规则 / 护栏 / 播报安全)在 tests/llm.test.ts, 这里只测 HTTP 层: 路由、事件落库、状态与告警。
//
// 契约说明:
//   1) voice_in 事件: LLM 关闭时只有 text / intent; LLM 开启时无论谁胜出都带 via("rule" | "llm" | "llm_override") / llmIntent / llmConfidence / reconcile,
//      所以 rule_critical_kept / critical_from_llm_rejected / llm_unknown / low_confidence 这些"LLM 被否决"的原因在事件里都看得到。
//   2) LLM 给出关键意图而规则认不出时, 返回的不是 422: 调和成 unknown 后路由按"unknown 且 chat 开启"走聊天分支 → 200 陪伴回复,
//      不写 voice_in(只写 llm_chat)。没有关闭 chat 的 HTTP 接口, 所以 HTTP 层见不到 422 的形态; 安全性质(无告警 / 无呼叫)不变。
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const BASE = process.env.HOME_CARE_URL;
const TOKEN = process.env.HOME_CARE_API_TOKEN;
type Json = Record<string, any>;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${BASE}/api/${path}`, {
    method,
    headers: { ...(method !== "GET" && { "content-type": "application/json" }), ...(TOKEN && { "x-api-key": TOKEN }) },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, body: (type.includes("application/json") ? await res.json() : await res.text()) as Json };
}
const get = async (p: string) => (await call("GET", p)).body;
const post = (p: string, b?: unknown) => call("POST", p, b);
const step = (seconds: number) => post("sim/step", { seconds });
const reset = () => post("reset", { clock: "manual" });
const state = () => get("state");
async function until(pred: (s: Json) => boolean, maxS = 120, every = 1): Promise<Json> {
  for (let t = 0; t < maxS; t += every) {
    const s = await state();
    if (pred(s)) return s;
    await step(every);
  }
  throw new Error("timeout waiting for state");
}
/** 本轮某类事件的全部载荷(按 id 升序)。注意 ?limit=N 取的是最早的 N 条, "最近一条"要取数组最后一个。 */
const events = async (type: string) => ((await get(`events?type=${type}&limit=1000`)).items as Json[]).map((e) => e.payload);
const lastEvent = async (type: string) => (await events(type)).at(-1);
const openTasks = (s: Json) => [s.activeTask, ...s.queue].filter(Boolean);
const emergencyNotes = async () => (await get("notifications")).items.filter((n: Json) => n.level === "emergency");

type Mode = "off" | "env" | "mock";
async function setMode(mode: Mode) {
  const r = await post("llm", { mode });
  expect(r.status, `切换到 ${mode}`).toBe(200);
  expect(r.body).toMatchObject({ ok: true, mode });
  return r.body;
}
const script = (s: { kind: "intent" | "chat" | "grasp"; response: string; times?: number }) => post("llm/mock", s);
const clearMock = async () => expect((await post("llm/mock", {})).body.mockQueued).toBe(0);

// 护栏固定文案(src/server/core/llm/chat.ts 的 CANNED)。HTTP 黑盒测试写字面值, 改动文案必须同步这里。
const CANNED = {
  dosage: "药的品种和每次吃多少, 请按医生说的来, 这个我不能替您定。",
  diagnosis: "您的情况我判断不了。要是现在感觉不太对, 请让家里人陪您去看医生。",
  fallback: "这句我没听懂。您说得慢一点、简单一点会更好。",
};
const ALL_FALSE = { symptom: false, humanHelp: false, dosage: false, diagnosis: false };

let initial: Json;
beforeAll(async () => {
  initial = await get("llm"); // 运行开始时的状态: 没有人切过模式的话就是 .env 的默认(off)
  expect((await reset()).body.ok).toBe(true);
});

afterAll(async () => {
  // 必须恢复: 其它测试文件的"LLM 关闭"用例依赖它。用例失败 / 超时 vitest 仍会执行 afterAll; 进程被硬杀则不会, 那样下一次运行的第一条用例会报出来。
  await post("llm/mock", {});
  await post("llm", { mode: "off" });
  const s = await get("llm");
  if (s.mode !== "off" || s.mockQueued !== 0) throw new Error(`afterAll: LLM 模式未恢复(${s.mode}, 脚本 ${s.mockQueued} 条), 请手动 POST /api/llm {"mode":"off"} 与 POST /api/llm/mock {}`);
  await post("reset", { clock: "realtime" });
});

describe.skipIf(!BASE)("LLM HTTP(mock 脚本)", () => {
  it("默认关闭: 状态不含密钥; 语音 / 聊天与以前完全一样", async () => {
    // 上一次运行若被硬中断会残留 mock 模式: 这里会失败一次, afterAll 随后恢复, 再跑一次即通过
    expect(initial, "运行开始时的 LLM 状态不是关闭(可能上一次运行被中断)").toMatchObject({ ok: true, enabled: false, mode: "off", provider: null, mockQueued: 0 });
    const s = await get("llm");
    expect(s).toMatchObject({ ok: true, enabled: false, mode: "off", configured: false, baseUrl: null, model: null, timeoutMs: 4000, allowCritical: false, chat: true, provider: null, mockQueued: 0, pendingGrasp: 0 });
    const raw = await (await fetch(`${BASE}/api/llm`, { headers: TOKEN ? { "x-api-key": TOKEN } : {} })).text();
    expect(raw).not.toMatch(/api[_-]?key/i);
    expect(raw).not.toMatch(/authorization|bearer/i);

    const song = await post("voice", { text: "唱首歌" });
    expect(song.status).toBe(422);
    expect(song.body).toMatchObject({ ok: false, code: "unknown_intent", intent: "unknown", message: "这句我没听懂。" });
    const chat = await post("chat", { text: "今天天气怎么样" });
    expect(chat.status).toBe(409);
    expect(chat.body).toMatchObject({ ok: false, code: "llm_disabled" });

    expect((await post("voice", { text: "帮我拿遥控器" })).status).toBe(200);
    expect(await lastEvent("voice_in")).toEqual({ text: "帮我拿遥控器", intent: "fetch" }); // 规则路径只有 text / intent, 没有 via
    expect(await events("llm_chat")).toEqual([]);
    expect(await events("llm_plan_rejected")).toEqual([]);
  });

  it("mock 脚本意图: 规则认不出时由 LLM 改判普通意图; 与规则一致时采用", async () => {
    expect(await setMode("mock")).toMatchObject({ enabled: true, mode: "mock", provider: "mock", mockQueued: 0, allowCritical: false });
    await reset();
    expect((await script({ kind: "intent", response: '{"intent":"start_patrol","confidence":0.95}' })).body.mockQueued).toBe(1);
    const r = await post("voice", { text: "帮我看看家里有没有什么情况" }); // 规则认不出(parseIntent → unknown; 原样板"去把家里检查一遍"现在规则自己认得出)
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intent: "start_patrol", message: "巡检已排入任务(1 圈)" });
    expect((await state()).activeTask).toMatchObject({ kind: "patrol", status: "running" });
    expect(await lastEvent("voice_in")).toMatchObject({ text: "帮我看看家里有没有什么情况", intent: "start_patrol", via: "llm_override", llmIntent: "start_patrol", llmConfidence: 0.95, reconcile: "override" });
    expect((await get("llm")).mockQueued).toBe(0); // 用完出队
    expect(await events("llm_plan_rejected")).toEqual([]); // 引擎侧没有拒绝这笔改判

    await reset();
    await script({ kind: "intent", response: '{"intent":"fetch","item_id":"remote","confidence":0.9}' });
    const f = await post("voice", { text: "帮我拿遥控器" }); // 规则与 LLM 一致
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ ok: true, intent: "fetch" });
    expect((await state()).activeTask).toMatchObject({ kind: "fetch", item: "remote" });
    expect(await lastEvent("voice_in")).toMatchObject({ text: "帮我拿遥控器", intent: "fetch", via: "llm", llmIntent: "fetch", llmConfidence: 0.9, reconcile: "agree" });
  });

  it("mock 脚本队列: 按 kind 匹配、times 递减、空 body 清空; 非法参数 400", async () => {
    await setMode("mock");
    await clearMock();
    expect((await script({ kind: "intent", response: '{"intent":"start_patrol","confidence":0.9}', times: 2 })).body.mockQueued).toBe(2);
    await script({ kind: "chat", response: '{"reply":"好嘞。"}' });
    expect((await get("llm")).mockQueued).toBe(3);
    const says = async () => (await post("voice", { text: "帮我看看家里有没有什么情况" })).body.message;
    await reset();
    expect(await says()).toContain("巡检"); // 消费第 1 条 intent 脚本
    expect((await get("llm")).mockQueued).toBe(2);
    await reset();
    expect(await says()).toContain("巡检"); // 消费第 2 条 intent 脚本
    expect((await get("llm")).mockQueued).toBe(1);
    await reset();
    expect(await says()).toBe("好嘞。"); // 没有 intent 脚本 → 默认应答认不出 → 转聊天, 消费 chat 脚本
    expect((await get("llm")).mockQueued).toBe(0);
    expect(await lastEvent("llm_chat")).toMatchObject({ reply: "好嘞。", replyBy: "llm" });

    for (const bad of [
      { kind: "intent", response: "x", times: 11 }, { kind: "intent", response: "x", times: 0 }, { kind: "intent", response: "" },
      { kind: "nope", response: "x" }, { kind: "intent", response: "x".repeat(1001) },
    ]) expect((await post("llm/mock", bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await get("llm")).mockQueued).toBe(0);
    await clearMock();
  });

  it("LLM 给出关键意图 → 不采纳: 规则有普通结论时保留规则; 规则认不出时转陪伴对话(不是 422)", async () => {
    await setMode("mock");
    await reset();
    // 规则是取物(普通): LLM 说"需要帮助"也只按规则取物, 不产生任何告警
    await script({ kind: "intent", response: '{"intent":"need_help","confidence":0.99}' });
    const kept = await post("voice", { text: "帮我拿遥控器" });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ ok: true, intent: "fetch" });
    expect(openTasks(await state()).map((t) => t.kind)).toEqual(["fetch"]);
    expect(await lastEvent("voice_in")).toEqual({ text: "帮我拿遥控器", intent: "fetch", via: "rule", llmIntent: "need_help", llmConfidence: 0.99, reconcile: "critical_from_llm_rejected" }); // 规则胜出, 但记下 LLM 的意见
    expect((await state()).alerts).toEqual([]);

    // 规则认不出: 关键改判被拒后最终意图是 unknown, 路由按"unknown 且 chat 开启"走聊天分支 → 200 陪伴回复, 而不是 422
    await reset();
    await script({ kind: "intent", response: '{"intent":"need_help","confidence":0.99}' });
    const r = await post("voice", { text: "今天天气怎么样" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intent: "unknown", message: "我在呢。", chat: ALL_FALSE });
    expect((await get("llm")).mockQueued).toBe(0); // 脚本已被意图调用消费
    expect(await state()).toMatchObject({ alerts: [], emergencyCalls: [] });
    expect((await get("emergency")).items).toEqual([]);
    expect((await get("notifications")).items).toEqual([]);
    expect(await events("voice_in")).toEqual([]); // 聊天分支不写 voice_in
    expect(await lastEvent("llm_chat")).toMatchObject({ text: "今天天气怎么样", reply: "我在呢。", action: "none", call120: false, replyBy: "llm", source: "llm" });
    expect(await events("llm_plan_rejected")).toEqual([]);
  });

  it("规则认出的关键意图不被 LLM 改判: 说\"不需要\"就是不需要", async () => {
    await setMode("mock");
    for (const llmSays of [{ intent: "unknown", confidence: 0.99 }, { intent: "need_help", confidence: 0.99 }]) {
      // 手环轻微异常 → 步进到出现待确认告警
      await reset();
      await post("sim/band", { mode: "mild", device_id: "A01" });
      const before = await until((s) => s.alerts.some((a: Json) => a.state === "pending_confirm"), 30);
      const alertId = before.alerts[0].alertId;
      await script({ kind: "intent", response: JSON.stringify(llmSays) });
      const r = await post("voice", { text: "不需要" });
      expect(r.status, JSON.stringify(llmSays)).toBe(200);
      expect(r.body).toMatchObject({ ok: true, intent: "decline_help", alertId, state: "declined" });
      expect((await state()).alerts).toMatchObject([{ alertId, state: "declined" }]);
      expect((await get("llm")).mockQueued).toBe(0); // LLM 确实被问过、也确实被否了
      expect((await state()).emergencyCalls).toEqual([]);
      expect((await get("emergency")).items).toEqual([]);
      expect(await emergencyNotes()).toEqual([]);
      const ev = await lastEvent("voice_in");
      expect(ev).toEqual({ text: "不需要", intent: "decline_help", via: "rule", llmIntent: llmSays.intent, llmConfidence: 0.99, reconcile: "rule_critical_kept" });
    }
    expect(await events("llm_plan_rejected")).toEqual([]);
  });

  it("LLM 认不出 / 置信度不足 / 输出不合法 → 规则说了算", async () => {
    await setMode("mock");
    await reset();
    await script({ kind: "intent", response: '{"intent":"unknown","confidence":0.99}' });
    expect((await post("voice", { text: "巡检" })).body).toMatchObject({ ok: true, intent: "start_patrol" });
    expect(await lastEvent("voice_in")).toEqual({ text: "巡检", intent: "start_patrol", via: "rule", llmIntent: "unknown", llmConfidence: 0.99, reconcile: "llm_unknown" });

    await reset();
    await script({ kind: "intent", response: '{"intent":"go_home","confidence":0.84}' }); // 规则已有结论要 ≥ 0.85
    expect((await post("voice", { text: "巡检" })).body).toMatchObject({ ok: true, intent: "start_patrol" });
    expect(openTasks(await state())).toMatchObject([{ kind: "patrol" }]); // 没有改成回位
    expect(await lastEvent("voice_in")).toEqual({ text: "巡检", intent: "start_patrol", via: "rule", llmIntent: "go_home", llmConfidence: 0.84, reconcile: "low_confidence" });

    await reset();
    await script({ kind: "intent", response: "我乱写的" }); // 不合法输出
    expect((await post("voice", { text: "巡检" })).body).toMatchObject({ ok: true, intent: "start_patrol" });
    expect(await lastEvent("voice_in")).toEqual({ text: "巡检", intent: "start_patrol", via: "rule", llmIntent: null, llmConfidence: null, reconcile: null, llmFallback: "llm_invalid_output" }); // 不合法输出: 没有 LLM 意见, 带 llmFallback

    await reset();
    await script({ kind: "intent", response: '{"intent":"start_patrol","confidence":0.69}' }); // 规则没认出来也要 ≥ 0.7
    const low = await post("voice", { text: "帮我看看家里有没有什么情况" });
    expect(low.status).toBe(200);
    expect(low.body).toMatchObject({ ok: true, intent: "unknown", message: "我在呢。" }); // 仍是 unknown → 聊天分支
    expect(openTasks(await state())).toEqual([]);
    expect(await events("voice_in")).toEqual([]);
  });

  it("mock 默认应答: 规则认不出 → 陪伴对话 200, 不产生告警", async () => {
    await setMode("mock");
    await clearMock();
    await reset();
    const r = await post("voice", { text: "今天天气怎么样" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intent: "unknown", message: "我在呢。", chat: ALL_FALSE });
    expect(await lastEvent("llm_chat")).toMatchObject({ text: "今天天气怎么样", reply: "我在呢。", action: "none", call120: false, replyBy: "llm", source: "llm", flags: ALL_FALSE });
    expect((await events("say")).map((e) => e.text)).toContain("我在呢。"); // 回复同时产生 say 事件
    expect(await state()).toMatchObject({ alerts: [], emergencyCalls: [], lastSay: "我在呢。" });
    expect((await get("notifications")).items).toEqual([]);
    expect((await get("emergency")).items).toEqual([]);
    expect(await events("voice_in")).toEqual([]); // 聊天分支不写 voice_in

    const c = await post("chat", { text: "给我讲个笑话吧" }); // 聊天入口同款
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ ok: true, intent: "unknown", message: "我在呢。", chat: ALL_FALSE });
    expect(await lastEvent("llm_chat")).toMatchObject({ text: "给我讲个笑话吧", replyBy: "llm", action: "none" });
  });

  it("聊天护栏: 症状 → 与语音\"不舒服\"同一路径(呼叫帮助, 不含 120); 原话求助关键词 → 呼叫帮助", async () => {
    await setMode("mock");
    // 前提: 这句规则认不出(LLM 关闭时 422), 所以才会走到聊天护栏
    await setMode("off");
    await reset();
    expect((await post("voice", { text: "我胸口闷得慌" })).status).toBe(422);
    await setMode("mock");
    await reset();
    await script({ kind: "chat", response: '{"reply":"您先坐下歇一会儿。","is_symptom":true,"needs_human_help":false,"mentions_dosage":false,"gives_diagnosis":false}' });
    const r = await post("voice", { text: "我胸口闷得慌" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intent: "unknown", message: "您先坐下歇一会儿。", chat: { ...ALL_FALSE, symptom: true } });
    expect((await state()).alerts.map((a: Json) => a.type)).toEqual(["call_help"]);
    const calls = (await get("emergency")).items;
    expect(calls).toHaveLength(1);
    expect(calls[0].channels).toEqual(["family"]); // 不含 120
    expect(calls[0]).toMatchObject({ trigger: "accepted", note: "聊天: 表示不舒服" });
    expect(JSON.stringify(await emergencyNotes())).not.toContain("120");
    expect(await lastEvent("llm_chat")).toMatchObject({ text: "我胸口闷得慌", action: "unwell", call120: false, replyBy: "llm", source: "llm", flags: { ...ALL_FALSE, symptom: true } });

    // 模型没标求助, 但原话命中求助关键词 → call_help; 原话没有 120 → 不含 120
    // (用规则认不出的说法: "我不行了 / 撑不住了" 这类现在由规则直接判成 call_help, 不再进聊天)
    await reset();
    const h = await post("voice", { text: "麻烦找个人过来搭把手" }); // 无脚本 → 默认应答
    expect(h.body).toMatchObject({ ok: true, intent: "unknown", message: "我在呢。" });
    expect((await state()).alerts.map((a: Json) => a.type)).toEqual(["call_help"]);
    expect((await get("emergency")).items[0].channels).toEqual(["family"]);
    expect(await lastEvent("llm_chat")).toMatchObject({ text: "麻烦找个人过来搭把手", action: "call_help", call120: false, source: "llm" });

    // 规则直接认出"我不行了"(不需要 LLM): 关键意图规则说了算, LLM 默认应答被否决
    await reset();
    const direct = await post("voice", { text: "我不行了, 快找人" });
    expect(direct.body).toMatchObject({ ok: true, intent: "call_help" });
    expect((await state()).alerts.map((a: Json) => a.type)).toEqual(["call_help"]);
    expect(await lastEvent("voice_in")).toMatchObject({ intent: "call_help", via: "rule", reconcile: "rule_critical_kept" });
    expect(await events("llm_chat")).toEqual([]);
  });

  it("聊天护栏: 剂量 / 诊断 → 固定文案; 不合法输出 / 含指令词 → 兜底文案且不建任务", async () => {
    await setMode("mock");
    await reset();
    await script({ kind: "chat", response: '{"reply":"您可以吃 2 片。"}' });
    const d = await post("voice", { text: "这个药我该怎么吃呀" });
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ ok: true, intent: "unknown", message: CANNED.dosage, chat: { ...ALL_FALSE, dosage: true } });
    expect(await lastEvent("llm_chat")).toMatchObject({ reply: CANNED.dosage, replyBy: "canned", source: "llm", action: "none", flags: { ...ALL_FALSE, dosage: true } });
    expect((await events("say")).map((e) => e.text)).toContain(CANNED.dosage);
    expect((await state()).alerts).toEqual([]);

    await reset();
    await script({ kind: "chat", response: '{"reply":"您这可能是低血糖。"}' });
    expect((await post("voice", { text: "我有点晕" })).body).toMatchObject({ ok: true, intent: "unknown", message: CANNED.diagnosis, chat: { ...ALL_FALSE, diagnosis: true } });
    expect(await lastEvent("llm_chat")).toMatchObject({ replyBy: "canned", action: "none", flags: { ...ALL_FALSE, diagnosis: true } });

    await reset();
    await script({ kind: "chat", response: "不是JSON" }); // 不合法输出
    const bad = await post("voice", { text: "今天天气怎么样" });
    expect(bad.status).toBe(200);
    expect(bad.body).toMatchObject({ ok: true, intent: "unknown", message: CANNED.fallback, chat: ALL_FALSE });
    expect(await lastEvent("llm_chat")).toMatchObject({ reply: CANNED.fallback, replyBy: "fallback", source: "fallback", fallback: "llm_invalid_output", action: "none" });

    await reset();
    await script({ kind: "chat", response: '{"reply":"我帮您拿遥控器。"}' }); // 含指令词
    const cmd = await post("voice", { text: "今天天气怎么样" });
    expect(cmd.body).toMatchObject({ ok: true, intent: "unknown", message: CANNED.fallback });
    expect(await lastEvent("llm_chat")).toMatchObject({ reply: CANNED.fallback, replyBy: "fallback", source: "llm", action: "none" });
    expect((await get("tasks")).items).toEqual([]); // 没有创建取物任务
    expect(openTasks(await state())).toEqual([]);

    await reset();
    await script({ kind: "chat", response: '{"reply":"今天天气不错。需要的话我再告诉您。"}' }); // 逐句清洗
    const partial = await post("voice", { text: "今天天气怎么样" });
    expect(partial.body).toMatchObject({ ok: true, intent: "unknown", message: "今天天气不错。" });
    expect(await lastEvent("llm_chat")).toMatchObject({ reply: "今天天气不错。", replyBy: "sanitized", source: "llm" });
  });

  it("回声防线在 LLM 路径同样生效; 聊天入口也用它", async () => {
    await setMode("mock");
    await clearMock();
    await reset();
    expect((await post("voice", { text: "帮我拿遥控器" })).status).toBe(200);
    const s1 = await state();
    expect(s1.lastSay).toBe("好嘞, 这就去办遥控器这件事。");
    expect(openTasks(s1).map((t) => t.kind)).toEqual(["fetch"]);
    const voiceIn = (await events("voice_in")).length;
    const echo = await post("voice", { text: s1.lastSay });
    expect(echo.status).toBe(409);
    expect(echo.body).toMatchObject({ ok: false, code: "echo" });
    expect(openTasks(await state())).toHaveLength(1); // 任务数不变
    expect((await events("voice_in")).length).toBe(voiceIn); // 回声不产生 voice_in
    expect((await events("voice_echo_ignored")).map((e) => e.text)).toContain(s1.lastSay);

    // 回声窗口(8 s + 每字 250 ms, 这句 13 字 → 11.25 s)过后不再当回声: 同一句不再是 echo(这句已不含指令词, 走陪伴对话分支)
    await step(13);
    const ignored = (await events("voice_echo_ignored")).length;
    const again = await post("voice", { text: s1.lastSay });
    expect(again.status).toBe(200);
    expect(again.body.code).not.toBe("echo");
    expect((await events("voice_echo_ignored")).length).toBe(ignored);
    expect(openTasks(await state()).map((t) => t.kind)).toEqual(["fetch"]); // 取物任务不受回声影响

    await reset();
    await script({ kind: "chat", response: '{"reply":"今天天气不错, 适合到窗边坐一会儿。"}' });
    expect((await post("chat", { text: "今天天气怎么样" })).status).toBe(200);
    const say = (await state()).lastSay;
    expect(say).toBe("今天天气不错, 适合到窗边坐一会儿。");
    const chatEcho = await post("chat", { text: say });
    expect(chatEcho.status).toBe(409);
    expect(chatEcho.body.code).toBe("echo");
  });

  it("env 模式(本机未配密钥): enabled=false, 语音照常走规则", async () => {
    expect(await setMode("env")).toMatchObject({ mode: "env", enabled: false, configured: false, provider: null, baseUrl: null, model: null });
    await reset();
    const r = await post("voice", { text: "帮我拿遥控器" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, intent: "fetch" });
    expect((await state()).activeTask).toMatchObject({ kind: "fetch", item: "remote" });
    expect(await lastEvent("voice_in")).toEqual({ text: "帮我拿遥控器", intent: "fetch" }); // 没有 via
    expect((await post("voice", { text: "唱首歌" })).status).toBe(422);
    const chat = await post("chat", { text: "今天天气怎么样" });
    expect(chat.status).toBe(409);
    expect(chat.body.code).toBe("llm_disabled");
  });

  it("allowCritical 默认 false, 且没有 HTTP 接口能打开它", async () => {
    for (const mode of ["off", "env", "mock"] as const) expect(await setMode(mode), mode).toMatchObject({ allowCritical: false });
    for (const bad of [
      { mode: "mock", allowCritical: true }, { mode: "mock", allow_critical: "1" }, { mode: "mock", chat: false }, { mode: "critical" },
    ]) expect((await post("llm", bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await call("GET", "llm?allow_critical=1")).body.allowCritical).toBe(false);
    expect(await get("llm")).toMatchObject({ mode: "mock", allowCritical: false });

    // 即使 LLM 说"急停"、置信度 1.0, 也不执行: 规则认不出 → 调和成 unknown → 聊天分支
    await reset();
    await script({ kind: "intent", response: '{"intent":"estop","confidence":1}' });
    const r = await post("voice", { text: "今天天气怎么样" });
    expect(r.body).not.toMatchObject({ intent: "estop" });
    expect((await state()).robot.estop).toBe(false);
    expect(await events("estop")).toEqual([]);
    expect(await events("base_stopped")).toEqual([]);
    expect((await get("llm")).mockQueued).toBe(0);
    await clearMock();
  });

  it("关闭回归(HTTP 层): 一批话逐条与规则一致", async () => {
    await setMode("off");
    // [原话, HTTP 状态, code(undefined = ok), 意图]
    const cases: [string, number, string | undefined, string][] = [
      ["帮我拿遥控器", 200, undefined, "fetch"],
      ["帮我拿手机", 422, "unsupported", "fetch_unsupported"],
      ["我吃了", 404, "not_found", "med_ack"], // 无待确认提醒
      ["不需要", 200, undefined, "decline_help"], // 无告警 → 普通否定
      ["今天天气怎么样", 422, "unknown_intent", "unknown"],
      ["呼叫帮助", 200, undefined, "call_help"],
      ["拿到了", 409, "conflict", "taken"], // 托盘上没有东西
      ["取消", 404, "not_found", "cancel"], // 没有可取消的任务
      ["急停", 200, undefined, "estop"],
      ["我没事", 200, undefined, "health_ok"],
      ["不舒服", 200, undefined, "unwell"],
      ["再说一遍", 200, undefined, "repeat"],
      ["巡检", 200, undefined, "start_patrol"],
      ["回去", 200, undefined, "go_home"],
      ["是的", 200, undefined, "yes"],
      ["不是", 200, undefined, "no"],
      ["帮我拿纸巾盒", 422, "unsupported", "fetch_unsupported"], // 清单里但不可拿
    ];
    for (const [text, status, code, intent] of cases) {
      await reset();
      const r = await post("voice", { text });
      expect([text, r.status], text).toEqual([text, status]);
      expect(r.body, text).toMatchObject({ ok: code === undefined, intent, ...(code && { code }) });
      expect(r.body.message, text).toBeTruthy();
      expect(await lastEvent("voice_in"), text).toEqual({ text, intent }); // 规则路径只有 text / intent
    }
    // "呼叫帮助" 产生的告警由护理端处理掉(呼叫类告警处理后是 closed, 不是 handled; 紧急呼叫记录要另走 emergency/:id/ack, 属 M5)
    await reset();
    expect((await post("voice", { text: "呼叫帮助" })).body).toMatchObject({ ok: true, intent: "call_help" });
    const alertId = (await state()).alerts[0].alertId;
    expect((await post("health/ack", { alert_id: alertId, source: "caregiver" })).body).toMatchObject({ ok: true, alertId, state: "closed" });
    expect((await state()).alerts).toEqual([]);
    expect((await get("alerts")).items[0]).toMatchObject({ alertId, state: "closed" });
    expect(await events("llm_chat")).toEqual([]);

    // 关闭时 mock 脚本不生效: 原样留在队列里, 没有被消费
    await reset();
    await script({ kind: "intent", response: '{"intent":"start_patrol","confidence":0.99}' });
    expect((await post("voice", { text: "帮我看看家里有没有什么情况" })).status).toBe(422);
    expect((await get("llm")).mockQueued).toBe(1);
    await clearMock();
  });

  it("抓取策略: 识别后后台规划, 确认时取用; 合法策略用于抓取动作, 非法策略回退预设", async () => {
    await setMode("mock");
    await clearMock();
    const layout = await get("layout");
    const p1 = layout.waypoints.find((w: Json) => w.id === "P1").pose as [number, number, number];
    const remote = layout.items.find((i: Json) => i.id === "remote");
    /** 外部执行器: 开始取遥控器 → 导航到位(上报 P1 位姿) → 识别(上报标称位姿) → 进入等确认 */
    const toConfirm = async () => {
      expect((await post("robot/mode", { mode: "external" })).body.ok).toBe(true);
      expect((await post("task", { action: "start_fetch" })).body.ok).toBe(true);
      const nav = (await get("robot/action")).action;
      expect(nav.kind).toBe("navigate");
      expect((await post("robot/action-result", { action_id: nav.actionId, success: true, pose: p1 })).body.ok).toBe(true);
      const detect = (await get("robot/action")).action;
      expect(detect.kind).toBe("detect");
      expect((await post("robot/action-result", { action_id: detect.actionId, success: true, item_pose: [...remote.pose, remote.yaw_deg] })).body).toMatchObject({ ok: true, message: "已接收动作结果" });
      expect((await state()).activeTask).toMatchObject({ kind: "fetch", phase: "confirm" });
    };

    // 没有脚本 → 默认空串 → 不合法: 确认时记一笔并回退预设(顺便读到 kinematics 预设)
    await reset();
    await toConfirm();
    expect((await post("fetch/confirm", { answer: "yes" })).body.ok).toBe(true);
    const first = await lastEvent("grasp_plan");
    expect(first).toMatchObject({ itemId: "remote", used: false, source: "preset", strategy: null, reason: "llm_invalid_output" }); // 没排 grasp 脚本: LLM 没给出合法策略
    expect((await get("robot/action")).action.grip).toBeNull();
    expect((await get("llm")).pendingGrasp).toBe(0);

    // 与预设数值相同的合法策略: 通过 kinematics 复核 → 写到任务上, 抓取动作带 source=llm
    const p = first.preset;
    await reset();
    await script({ kind: "grasp", response: JSON.stringify({ pitch_deg: p.pitchDeg, approach_m: p.approachM, lift_m: p.liftM, grip: p.grip, speed: p.speed, reason: "照抄预设" }) });
    await toConfirm();
    expect((await get("llm")).mockQueued).toBe(0); // 后台规划已消费脚本
    const yes = await post("fetch/confirm", { answer: "yes" });
    expect(yes.body).toMatchObject({ ok: true, message: "已确认, 开始抓取" });
    const used = await lastEvent("grasp_plan");
    expect(used).toMatchObject({ taskId: yes.body.taskId, itemId: "remote", used: true, source: "llm", reason: "照抄预设", strategy: { source: "llm", pitchDeg: p.pitchDeg, approachM: p.approachM, liftM: p.liftM, grip: p.grip, speed: p.speed } });
    expect((await get("robot/action")).action).toMatchObject({ kind: "grasp", itemId: "remote", grip: { grip: p.grip, speed: p.speed, source: "llm" }, joints: { pitchDeg: p.pitchDeg } });

    // 不可行俯角 → 不合法 → 回退预设
    await reset();
    await script({ kind: "grasp", response: '{"pitch_deg":1,"approach_m":0.05,"lift_m":0.08,"grip":"gentle","speed":"slow"}' });
    await toConfirm();
    expect((await post("fetch/confirm", { answer: "yes" })).body.ok).toBe(true);
    expect(await lastEvent("grasp_plan")).toMatchObject({ itemId: "remote", used: false, source: "preset", strategy: null });
    expect((await get("robot/action")).action.grip).toBeNull();

    // LLM 关闭: 确认抓取不规划、不写事件
    await setMode("off");
    await reset();
    await toConfirm();
    expect((await post("fetch/confirm", { answer: "yes" })).body.ok).toBe(true);
    expect(await events("grasp_plan")).toEqual([]);
    expect((await get("robot/action")).action.grip).toBeNull();
    await post("robot/mode", { mode: "sim" });
  });
});
