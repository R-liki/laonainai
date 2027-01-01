// M3 LLM 对话与意图: mock 单测(不联网, 不需要 API Key, 不需要数据库)。
// 覆盖: 结构化输出校验与回退 / 规则调和 / 陪伴对话护栏与播报安全 / 抓取策略回退预设 / 引擎侧防御 / 服务与客户端 / 关闭回归 / 20 条改写指令。
import { describe, expect, it } from "vitest";
import { applyChat, handleVoice, handleVoicePlan, initialState, setBand, setGraspStrategy, taskCommand, voiceEchoResult } from "../src/server/core/commands";
import { Engine } from "../src/server/core/engine";
import { raiseHelp } from "../src/server/core/health";
import { CANNED, applyChatGuardrails, buildChatMessages, parseChatAnalysis, type ChatAnalysis } from "../src/server/core/llm/chat";
import { buildGraspMessages, evaluateStrategy, feasiblePitches, graspContext, parseStrategy, presetStrategy, strategyMotion } from "../src/server/core/llm/grasp_planner";
import { buildIntentMessages, parseIntentProposal, reconcileIntent } from "../src/server/core/llm/intent_llm";
import { checkSpeakable, sanitizeForSpeech } from "../src/server/core/llm/speech_safety";
import { ORDINARY_INTENTS, isCriticalIntent, type GraspContext, type VoicePlan } from "../src/server/core/llm/types";
import { itemMotion } from "../src/server/core/kinematics";
import { ITEMS, waypoint } from "../src/server/core/layout";
import type { ChatOutcome } from "../src/server/core/llm/chat";
import type { Effect, GraspStrategy } from "../src/server/core/types";
import { INTENTS, parseIntent } from "../src/server/core/voice";
import { MockLlmClient, OpenAiCompatClient } from "../src/server/llm/client";
import { readLlmEnv } from "../src/server/llm/config";
import { LlmService } from "../src/server/llm/service";

const make = () => {
  const e = new Engine(initialState(1, "manual", 0));
  e.step();
  return e;
};
const fx = <T extends Effect["t"]>(e: Engine, t: T) => e.fx.filter((f): f is Extract<Effect, { t: T }> => f.t === t);
const events = (e: Engine, type: string) => fx(e, "event").filter((f) => f.type === type).map((f) => f.payload as Record<string, unknown>);
const said = (e: Engine) => events(e, "say").map((p) => p.text as string);
const mockSettings = () => ({ ...readLlmEnv({}), mode: "mock" as const });
const p1 = waypoint("P1").pose;
const ctxOf = (i = 0): GraspContext => graspContext(ITEMS[i], p1);
const analysis = (a: Partial<ChatAnalysis>): ChatAnalysis => ({ reply: "好嘞。", is_symptom: false, needs_human_help: false, mentions_dosage: false, gives_diagnosis: false, ...a });
const sym = analysis({ reply: "您先坐下歇一会儿, 我告诉家里人。", is_symptom: true });
const chatCtx = { openAlerts: 0, medPending: 0, task: null, estop: false };

describe("播报安全(speech_safety)", () => {
  it("固定文案都能播", () => {
    for (const t of Object.values(CANNED)) expect(checkSpeakable(t), t).toEqual({ ok: true, problems: [] });
  });

  it.each([
    ["需要的话告诉我", "需要"], ["您不用着急", "不用"], ["我帮您拿遥控器", "拿"], ["好的, 知道了", "好的"], ["已经取消呼叫了", "取消"],
    ["没事的", "没事"], ["我给您打 120", "120"], ["我吃了", "我吃了"],
  ])("“%s” 会被判为不可播", (text) => expect(checkSpeakable(text).ok).toBe(false));

  it("触发词单独作为片段也不是合法播报", () => {
    for (const w of ["需要", "不用", "取消", "急停", "呼叫", "120", "急救", "救护车", "没事", "不舒服", "难受", "我吃了", "巡检", "巡逻", "充电"]) expect(checkSpeakable(w).ok, w).toBe(false);
  });

  it("逐句清洗: 丢掉不安全的句子, 去掉 markdown, 单句不安全时按逗号拆分保留安全部分", () => {
    const out = sanitizeForSpeech("**今天**天气不错, 您可以到窗边坐一会儿。需要的话告诉我。记得多喝水。")!;
    expect(out).toBe("今天天气不错，记得多喝水。"); // "您可以到窗边坐一会儿"里的"可以"会被截成肯定回答, 整个分句不播
    expect(sanitizeForSpeech("我帮您拿遥控器")).toBeNull();
    expect(sanitizeForSpeech("您说慢一点。我帮您拿遥控器。")).toBe("您说慢一点。");
    expect(sanitizeForSpeech("我不太会讲, 需要的话再试试。")).toBe("我不太会讲。");
    expect(sanitizeForSpeech("https://example.com **加粗**")).toBe("加粗。");
    for (const t of ["", "https://example.com", "*#>", "需。要。"]) expect(sanitizeForSpeech(t)).toBeNull();
  });

  it("超长截断后仍要安全", () => {
    const long = "今天天气不错, 适合到阳台晒晒太阳。".repeat(10);
    const out = sanitizeForSpeech(long)!;
    expect(out.length).toBeLessThanOrEqual(81);
    expect(checkSpeakable(out).ok).toBe(true);
  });
});

describe("结构化意图输出 + zod 校验", () => {
  it.each([
    ['{"intent":"fetch","item_id":"cup","confidence":0.9}', { intent: "fetch", itemId: "cup" }],
    ['```json\n{"intent":"go_home","item_id":null,"confidence":0.8}\n```', { intent: "go_home" }],
    ['好的, 结果是 {"intent":"taken","confidence":0.7,"reason":"东西取走"} 谢谢', { intent: "taken" }],
    ['{"intent":"fetch","item_id":"遥控","confidence":0.9}', { intent: "fetch", itemId: "remote" }], // 别名 → id
    ['{"intent":"fetch_unsupported","item_id":"tissue_box","confidence":0.9}', { intent: "fetch_unsupported", itemId: "tissue_box" }],
    ['{"intent":"unknown","item_id":null,"confidence":0.5}', { intent: "unknown" }],
  ])("合法输出 %s", (raw, want) => expect(parseIntentProposal(raw as string)).toMatchObject(want));

  it.each([
    "不是 JSON", '{"intent":"fly_away","confidence":1}', '{"intent":"fetch","confidence":0.9}', '{"intent":"fetch","item_id":"phone","confidence":1}',
    '{"intent":"fetch","item_id":"tissue_box","confidence":1}', '{"intent":"fetch","item_id":"cup","confidence":1.5}', '{"intent":"unwell"}', "[]", '{"intent":"unknown","confidence":"0.5"}', "{}",
  ])("不合法输出 → null(回退规则): %s", (raw) => expect(parseIntentProposal(raw)).toBeNull());

  it("提示词覆盖全部意图, 关键 / 普通划分互斥且覆盖全集", () => {
    const [system, user] = buildIntentMessages("帮我拿遥控器");
    expect(system.role).toBe("system");
    for (const i of INTENTS) expect(system.content).toContain(`- ${i}:`);
    expect(system.content).toContain('"id":"tissue_box"');
    expect(user.content).toBe("帮我拿遥控器");
    expect(INTENTS.length).toBe(19);
    expect([...INTENTS].filter((i) => isCriticalIntent(i)).length + ORDINARY_INTENTS.size).toBe(INTENTS.length);
    for (const i of ["need_help", "call_help", "unwell", "decline_help", "health_ok", "estop", "cancel", "med_ack", "med_refuse", "yes", "no"] as const) expect(isCriticalIntent(i), i).toBe(true);
  });
});

describe("规则调和(reconcileIntent)", () => {
  const rule = (t: string) => parseIntent(t);
  const prop = (intent: VoicePlan["intent"], confidence: number, itemId?: string) => ({ intent, confidence, itemId });

  it("LLM 不可用 → 规则, 带回退原因", () => {
    expect(reconcileIntent(rule("不需要"), null, { fallback: "llm_error: x" })).toMatchObject({ intent: "decline_help", source: "rule", fallback: "llm_error: x" });
  });

  it("一致 → 采用并记为 llm; 取物时 LLM 很有把握可以纠正具体物品", () => {
    expect(reconcileIntent(rule("帮我拿遥控器"), prop("fetch", 0.6, "remote"))).toMatchObject({ intent: "fetch", itemId: "remote", source: "llm", reason: "agree" });
    expect(reconcileIntent(rule("帮我拿遥控器"), prop("fetch", 0.95, "cup"))).toMatchObject({ intent: "fetch", itemId: "cup", source: "llm" });
    expect(reconcileIntent(rule("帮我拿遥控器"), prop("fetch", 0.6, "cup"))).toMatchObject({ intent: "fetch", itemId: "remote" });
  });

  it("规则认出的关键意图不能被 LLM 改判", () => {
    expect(reconcileIntent(rule("不需要"), prop("unknown", 0.99))).toMatchObject({ intent: "decline_help", source: "rule", reason: "rule_critical_kept" });
    expect(reconcileIntent(rule("我没事"), prop("fetch", 0.99, "remote"), { allowCritical: true })).toMatchObject({ intent: "health_ok", source: "rule" });
  });

  it("LLM 给出的关键意图默认不采纳", () => {
    expect(reconcileIntent(rule("今天天气不错"), prop("need_help", 0.99))).toMatchObject({ intent: "unknown", source: "rule", reason: "critical_from_llm_rejected" });
    expect(reconcileIntent(rule("今天天气不错"), prop("cancel", 0.99))).toMatchObject({ intent: "unknown", source: "rule" });
    expect(reconcileIntent(rule("帮我拿遥控器"), prop("need_help", 0.99))).toMatchObject({ intent: "fetch", itemId: "remote", source: "rule" });
  });

  it("显式开启 allowCritical 且置信度 ≥ 0.9 才采纳关键意图", () => {
    expect(reconcileIntent(rule("今天天气不错"), prop("estop", 0.92), { allowCritical: true })).toMatchObject({ intent: "estop", source: "llm_override", allowCritical: true });
    expect(reconcileIntent(rule("今天天气不错"), prop("estop", 0.89), { allowCritical: true })).toMatchObject({ intent: "unknown", source: "rule" });
  });

  it("普通意图: 规则没认出来 ≥0.7 可改判; 规则已有结论要 ≥0.85; LLM 说认不出则不改", () => {
    expect(reconcileIntent(rule("今天天气不错"), prop("start_patrol", 0.7))).toMatchObject({ intent: "start_patrol", source: "llm_override", reason: "override" });
    expect(reconcileIntent(rule("今天天气不错"), prop("start_patrol", 0.69))).toMatchObject({ intent: "unknown", source: "rule", reason: "low_confidence" });
    expect(reconcileIntent(rule("巡检"), prop("go_home", 0.84))).toMatchObject({ intent: "start_patrol", source: "rule", reason: "low_confidence" });
    expect(reconcileIntent(rule("巡检"), prop("go_home", 0.85))).toMatchObject({ intent: "go_home", source: "llm_override" });
    expect(reconcileIntent(rule("巡检"), prop("unknown", 0.3))).toMatchObject({ intent: "start_patrol", source: "rule", reason: "llm_unknown" });
  });
});

describe("陪伴对话护栏", () => {
  it("症状 → unwell; 要人帮忙 → call_help; 含 120 只看原话", () => {
    expect(applyChatGuardrails("我胸口发闷", sym)).toMatchObject({ action: "unwell", call120: false, flags: { symptom: true, humanHelp: false }, replyBy: "llm" });
    expect(applyChatGuardrails("胸口闷, 快找人", sym)).toMatchObject({ action: "call_help", call120: false });
    expect(applyChatGuardrails("胸口闷, 快找人, 打 120", sym)).toMatchObject({ action: "call_help", call120: true });
    expect(applyChatGuardrails("我不行了, 快找人", analysis({ needs_human_help: false }))).toMatchObject({ action: "call_help", call120: false }); // 原话关键词兜底
    expect(applyChatGuardrails("你好呀", analysis({}))).toMatchObject({ action: "none", reply: "好嘞。", replyBy: "llm" });
  });

  it("剂量 / 服药方法 → 换固定文案(模型自报与关键词双重判定)", () => {
    for (const a of [analysis({ reply: "您可以吃 2 片。", mentions_dosage: false }), analysis({ reply: "这个药一天吃三次。", mentions_dosage: false }), analysis({ reply: "饭后吃两粒。", mentions_dosage: false }), analysis({ reply: "一次 5ml。", mentions_dosage: false }), analysis({ reply: "这个药一次一袋。", mentions_dosage: false }), analysis({ reply: "好嘞。", mentions_dosage: true })])
      expect(applyChatGuardrails("这个药怎么吃", a)).toMatchObject({ action: "none", reply: CANNED.dosage, replyBy: "canned", flags: { dosage: true } });
    // 与药无关的数字不算剂量
    expect(applyChatGuardrails("今天走了多远", analysis({ reply: "您今天走了 3000 步, 有 2 公里。" })).replyBy).toBe("llm");
    expect(applyChatGuardrails("买两袋面粉", analysis({ reply: "面粉准备两袋, 够吃一阵子了。", mentions_dosage: false })).replyBy).toBe("llm"); // 非药品语境
  });

  it("诊断性结论 → 换固定文案", () => {
    for (const reply of ["您这可能是低血糖。", "应该是感冒了。", "您这是心梗的前兆。", "确诊了高血压的话要按时吃药。"]) expect(applyChatGuardrails("我有点晕", analysis({ reply })).reply).toBe(CANNED.diagnosis);
    expect(applyChatGuardrails("我有点晕", analysis({ reply: "好嘞。", gives_diagnosis: true })).reply).toBe(CANNED.diagnosis);
    expect(applyChatGuardrails("我有点晕", analysis({ reply: "先坐下歇一会儿。" })).replyBy).toBe("llm"); // 关心建议不算诊断
  });

  it("模型单方标记不发起动作: is_symptom / needs_human_help 必须有原话关键词佐证(审查 R2 P1-1)", () => {
    const flags = { symptom: false, humanHelp: false, dosage: false, diagnosis: false };
    // 一句闲聊 + 模型乱标: 不建告警、不呼叫、不升级
    expect(applyChatGuardrails("今天天气怎么样", { ...analysis({ reply: "我在呢。" }), is_symptom: true, needs_human_help: true })).toMatchObject({ action: "none", call120: false, flags });
    expect(applyChatGuardrails("给我讲个笑话吧", { ...analysis({ reply: "好嘞。" }), needs_human_help: true })).toMatchObject({ action: "none", flags });
    // 原话有症状词 + 模型标记 → 才动作; 原话有求助词 → 不靠模型也动作
    expect(applyChatGuardrails("我胸口发闷", sym)).toMatchObject({ action: "unwell" });
    expect(applyChatGuardrails("今天天气怎么样", sym)).toMatchObject({ action: "none" }); // 模型说有症状, 原话没有 → 不动作
    // "找人聊聊天 / 找人修电视"不是求救
    for (const t of ["我想找个人聊聊天", "我找人修过电视"]) expect(applyChatGuardrails(t, analysis({ reply: "好嘞。", needs_human_help: true })).action, t).toBe("none");
    expect(applyChatGuardrails("麻烦找个人过来搭把手", analysis({ reply: "我在呢。" }))).toMatchObject({ action: "call_help", call120: false });
  });

  it("剂量 / 诊断的常见口语形式也要拦(审查 R2 P1-2)", () => {
    for (const reply of ["一次吃四分之一片就行。", "每次吃三分之一片。", "一次一勺。", "吃一格就行。", "吃一滴就够了。", "饭后吃一勺。"])
      expect(applyChatGuardrails("我有点晕", analysis({ reply })).reply, reply).toBe(CANNED.dosage);
    for (const reply of ["看起来像感冒。", "有点像中暑。", "八成是低血糖。", "估计是颈椎病。", "您这是耳石症。", "应该是血糖低。", "怀疑是肠胃炎。"])
      expect(applyChatGuardrails("我有点晕", analysis({ reply })).reply, reply).toBe(CANNED.diagnosis);
    // 老人原话提到药: 模型的任何服药建议都不采信
    expect(applyChatGuardrails("降压药怎么吃", analysis({ reply: "一天三次, 每次一片。" })).reply).toBe(CANNED.dosage);
    expect(applyChatGuardrails("这个药吃完了吗", analysis({ reply: "还有三天的量。" })).replyBy).toBe("llm"); // 不谈怎么吃 / 吃多少
  });

  it("回复里含指令词 → 清洗; 整句都不可播 → 兜底", () => {
    expect(applyChatGuardrails("讲个笑话", analysis({ reply: "从前有座山。需要的话我再讲一个。" }))).toMatchObject({ reply: "从前有座山。", replyBy: "sanitized" });
    expect(applyChatGuardrails("讲个笑话", analysis({ reply: "我帮您拿遥控器。" }))).toMatchObject({ reply: CANNED.fallback, replyBy: "fallback" });
  });

  it("模型不可用 / 输出不合法 → 兜底文案, 动作只看原话关键词", () => {
    expect(applyChatGuardrails("你好呀", null, "llm_error: llm_timeout")).toMatchObject({ reply: CANNED.fallback, replyBy: "fallback", source: "fallback", action: "none", fallback: "llm_error: llm_timeout" });
    expect(applyChatGuardrails("我不行了, 快找人", null)).toMatchObject({ action: "call_help", source: "fallback" });
    expect(parseChatAnalysis("不好意思我忘了")).toBeNull();
    expect(parseChatAnalysis('{"reply":"好嘞。","is_symptom":"yes"}')).toBeNull();
    expect(parseChatAnalysis('{"reply":"好嘞。","is_symptom":true,"needs_human_help":true}')).toEqual({ reply: "好嘞。", is_symptom: true, needs_human_help: true, mentions_dosage: false, gives_diagnosis: false }); // 缺省标记按 false
    expect(parseChatAnalysis('{"is_symptom":true}')).toBeNull(); // 没有 reply 即不合法
  });

  it("提示词: 不诊断 / 不给剂量 / 不说指令词 / 不问个人信息 / 只给状态标志", () => {
    const messages = buildChatMessages("有点闷", [{ role: "user", text: "你好" }, { role: "assistant", text: "您好" }], { ...chatCtx, openAlerts: 1 });
    const system = messages[0];
    const user = messages.at(-1)!;
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    for (const k of ["不做医疗诊断", "剂量", "绝对不要出现这些词", "个人信息", "只输出这个 JSON"]) expect(system.content).toContain(k);
    expect(user.content).toContain("老人说: 有点闷");
    expect(user.content).toContain('"openAlerts":1');
    expect(system.content).not.toMatch(/张奶奶|李爷爷/);
    expect(system.content).not.toContain("contact");
  });
});

describe("抓取策略规划器", () => {
  it("预设策略与 kinematics 预设逐位一致(回退不会改变已验收的轨迹)", () => {
    for (const it of ITEMS.filter((i) => i.enabled)) {
      const m = itemMotion(it, p1)!;
      const again = strategyMotion(it, p1, presetStrategy(it, p1))!;
      expect(again.pitchDeg).toBe(m.pitchDeg);
      expect(again.eeZ).toBe(m.eeZ);
      for (const k of ["pre", "grasp", "lift"] as const) m[k].forEach((v, i) => expect(again[k][i]).toBeCloseTo(v, 9));
    }
  });

  it("可行俯角清单含预设俯角; 预设策略 evaluate 恒为'不替换'", () => {
    for (const it of ITEMS.slice(0, 3)) {
      const fp = feasiblePitches(it, p1);
      expect(fp.length).toBeGreaterThan(0);
      expect(fp).toContain(itemMotion(it, p1)!.pitchDeg);
      expect(evaluateStrategy(it, p1, presetStrategy(it, p1))).toEqual({ ok: false, motion: null, reason: "preset" });
      expect(evaluateStrategy(it, p1, undefined)).toEqual({ ok: false, motion: null, reason: "preset" });
    }
  });

  it("LLM 策略: 可行俯角 + 范围内 → 可用; 不可行 / 越界 / 非法 → null", () => {
    const ctx = ctxOf(1);
    const pitch = ctx.feasiblePitches.at(-1)!;
    const good = parseStrategy(JSON.stringify({ pitch_deg: pitch, approach_m: 0.04, lift_m: 0.1, grip: "gentle", speed: "slow", reason: "圆柱用陡一点" }), ctx)!;
    expect(good).toEqual({ pitchDeg: pitch, approachM: 0.04, liftM: 0.1, grip: "gentle", speed: "slow", source: "llm", reason: "圆柱用陡一点" });
    const ev = evaluateStrategy(ITEMS[1], p1, good);
    expect(ev.ok ? ev.motion?.pitchDeg === pitch : ev.reason === "tray_unreachable").toBe(true);
    expect(parseStrategy(JSON.stringify({ pitch_deg: 1, approach_m: 0.04, lift_m: 0.1, grip: "gentle", speed: "slow" }), ctx)).toBeNull();
    expect(parseStrategy(JSON.stringify({ pitch_deg: pitch, approach_m: 0.5, lift_m: 0.1, grip: "gentle", speed: "slow" }), ctx)).toBeNull();
    expect(parseStrategy(JSON.stringify({ pitch_deg: pitch, approach_m: 0.04, lift_m: 0.1, grip: "crush", speed: "slow" }), ctx)).toBeNull();
    expect(parseStrategy("拿不了", ctx)).toBeNull();
    expect(evaluateStrategy(ITEMS[1], p1, { ...good, pitchDeg: 1 })).toEqual({ ok: false, motion: null, reason: "ik_unreachable_or_collision" });
  });

  it("给模型的输入含预设与可行俯角, 识别位姿优先", () => {
    const [system, user] = buildGraspMessages(graspContext(ITEMS[2], p1, [2.3, 2.7, 0.635, 90]));
    for (const k of ["feasible_pitch_deg", "preset", "gentle", "只输出 JSON"]) expect(system.content).toContain(k);
    expect(JSON.parse(user.content)).toMatchObject({ itemId: "tissue_pack", sizeMm: [105, 55, 30], massKg: 0.03, round: false, detectedPose: [2.3, 2.7, 0.635, 90], preset: { source: "preset", approachM: 0.05 } });
    expect(JSON.parse(user.content).feasiblePitches).toEqual(feasiblePitches({ ...ITEMS[2], pose: [2.3, 2.7, 0.635], yaw_deg: 90 }, p1));
  });
});

describe("引擎侧防御与事件落库", () => {
  const plan = (intent: VoicePlan["intent"], extra: Partial<VoicePlan> = {}): VoicePlan => ({ intent, source: "llm_override", ...extra });

  it("LLM 改判普通意图 → 建任务, voice_in 带 via", () => {
    const e = make();
    const r = handleVoicePlan(e, "帮我看看家里有没有什么情况", plan("start_patrol", { llm: { intent: "start_patrol", confidence: 0.9 }, reason: "override" }));
    expect(r).toMatchObject({ ok: true, intent: "start_patrol" });
    expect(e.openTasks("patrol")).toHaveLength(1);
    expect(events(e, "voice_in")[0]).toMatchObject({ text: "帮我看看家里有没有什么情况", intent: "start_patrol", via: "llm_override", llmConfidence: 0.9, reconcile: "override" });
    expect(events(e, "llm_plan_rejected")).toHaveLength(0);
  });

  it("聊天回复里含有会被截成指令的片段(如「可以」) → 换兜底文案, 不交给 say() 被拦成静默", () => {
    const e = make();
    const out = { reply: "您可以到窗边坐一会儿。", action: "none" as const, call120: false, replyBy: "llm" as const, flags: { symptom: false, humanHelp: false, dosage: false, diagnosis: false }, source: "llm" as const };
    const r = applyChat(e, "今天天气怎么样", out);
    expect(r.message).toBe(CANNED.fallback);
    expect(events(e, "say")[0]).toMatchObject({ text: CANNED.fallback });
    expect(events(e, "say_blocked")).toHaveLength(0);
    expect(events(e, "llm_chat")[0]).toMatchObject({ replyBy: "llm", engineReplaced: true }); // 原话不播, 事件里记 engineReplaced
  });

  it("伪造的'一致'或带关键意图的改判 → 引擎退回规则并记一笔", () => {
    const e = make();
    expect(handleVoicePlan(e, "今天天气不错", plan("need_help"))).toMatchObject({ ok: false, code: "unknown_intent" });
    expect(Object.values(e.s.alerts)).toHaveLength(0);
    expect(events(e, "llm_plan_rejected")).toHaveLength(1);
    expect(events(e, "voice_in")[0]).toMatchObject({ intent: "unknown" });
    const f = make();
    expect(handleVoicePlan(f, "今天天气不错", plan("cancel", { source: "llm" }))).toMatchObject({ ok: false, code: "unknown_intent" });
    expect(events(f, "llm_plan_rejected")).toHaveLength(1);
    const g = make();
    expect(handleVoicePlan(g, "巡检", plan("health_ok", { llm: { intent: "health_ok", confidence: 1 } }))).toMatchObject({ ok: true, intent: "start_patrol" }); // 规则已有结论
    expect(g.openTasks("patrol")).toHaveLength(1);
    expect(events(g, "voice_in")[0]).toMatchObject({ intent: "start_patrol", via: "rule", llmIntent: "health_ok", llmConfidence: 1, reconcile: "llm_plan_rejected" }); // 规则胜出也记下 LLM 的意见
  });

  it("allowCritical 的关键改判会被执行, 并记为 llm_override", () => {
    const e = make();
    expect(handleVoicePlan(e, "今天天气不错", plan("estop", { allowCritical: true, reason: "critical_override" }))).toMatchObject({ ok: true, intent: "estop" });
    expect(e.s.robot.estop).toBe(true);
    expect(events(e, "voice_in")[0]).toMatchObject({ intent: "estop", via: "llm_override", reconcile: "critical_override" });
  });

  it("取物必须是可拿物品; 回声防线对 LLM 路径同样生效", () => {
    const e = make();
    expect(handleVoicePlan(e, "随便拿个东西", plan("fetch", { itemId: "phone" }))).toMatchObject({ ok: false, code: "unsupported" });
    expect(events(e, "llm_plan_rejected")).toHaveLength(1);
    expect(handleVoicePlan(e, "随便拿个东西", plan("fetch", { itemId: "cup" }))).toMatchObject({ ok: true, intent: "fetch" });
    expect(e.openTasks("fetch")[0].data.itemId).toBe("cup");
    const f = make();
    handleVoice(f, "帮我拿遥控器");
    const last = said(f).at(-1)!;
    expect(handleVoicePlan(f, last, plan("start_patrol"))).toMatchObject({ ok: false, code: "echo" });
    expect(events(f, "voice_echo_ignored")).toHaveLength(1);
    expect(voiceEchoResult(f, last)).toMatchObject({ ok: false, code: "echo" });
    expect(voiceEchoResult(f, "今天天气不错")).toBeNull();
  });

  it("LLM 关闭: handleVoice 与带空计划的 handleVoicePlan 完全等价(含事件)", () => {
    for (const t of ["帮我拿遥控器", "不需要", "我没事", "取消", "呼叫帮助", "我吃了", "今天天气怎么样", "拿到了", "巡检", "先别去拿水杯了"]) {
      const a = make();
      const b = make();
      const ra = handleVoice(a, t);
      const rb = handleVoicePlan(b, t, null);
      expect([rb.ok, rb.code, rb.intent]).toEqual([ra.ok, ra.code, ra.intent]);
      expect(events(b, "voice_in")).toEqual(events(a, "voice_in"));
      expect(JSON.stringify(b.s.tasks)).toBe(JSON.stringify(a.s.tasks));
      expect(JSON.stringify(b.s.alerts)).toBe(JSON.stringify(a.s.alerts));
    }
  });

  it("applyChat: 症状 → 与语音'不舒服'同一路径(无告警时呼叫帮助, 仅通知家属); 决策写 events", () => {
    const e = make();
    const out = applyChatGuardrails("我有点胸闷", sym);
    expect(out.reply).toBe("您先坐下歇一会儿, 我告诉家里人。");
    expect(applyChat(e, "我有点胸闷", out)).toMatchObject({ ok: true, message: out.reply, intent: "unknown" });
    expect(Object.values(e.s.alerts)[0]).toMatchObject({ type: "call_help", elderId: null });
    expect(Object.values(e.s.emergencyCalls)[0].channels).toEqual(["family"]); // 不拨 120
    expect(said(e).at(-1)).toBe("您先坐下歇一会儿, 我告诉家里人。");
    expect(events(e, "llm_chat")[0]).toMatchObject({ text: "我有点胸闷", reply: out.reply, action: "unwell", call120: false, replyBy: "llm", source: "llm" });
    // 有待确认的健康告警: 立即升级(与语音"不舒服"相同), 不拨 120
    const h = make();
    setBand(h, "mild", "A01");
    h.advance(h.now + 7000);
    const a = Object.values(h.s.alerts)[0];
    expect(a.state).toBe("pending_confirm");
    applyChat(h, "更难受了", applyChatGuardrails("更难受了", sym));
    expect(Object.values(h.s.alerts)[0]).toMatchObject({ id: a.id, state: "escalated" });
    expect(fx(h, "emergencyCall")).toHaveLength(0);
    expect(fx(h, "notification").filter((f) => f.n.level === "emergency")).toHaveLength(1);
    // 已有未回应的呼叫帮助: 不重复通知(去重)
    const k = make();
    raiseHelp(k, null, "语音: 表示不舒服");
    const n0 = fx(k, "notification").length;
    applyChat(k, "更难受了", applyChatGuardrails("更难受了", sym));
    expect(Object.values(k.s.alerts)).toHaveLength(1);
    expect(fx(k, "notification").length).toBe(n0);
    expect(said(k).some((t) => t.includes("已经通知过家属"))).toBe(true);
  });

  it("applyChat: 要人帮忙且原话含 120 → 记含 120 的呼叫; 闲聊只回话; 引擎拒播不安全的回复", () => {
    const e = make();
    applyChat(e, "快找人, 打 120", applyChatGuardrails("快找人, 打 120", sym));
    expect(Object.values(e.s.alerts)[0]).toMatchObject({ type: "call_help" });
    expect(Object.values(e.s.emergencyCalls)[0].channels).toEqual(["family", "120"]);
    const f = make();
    expect(applyChat(f, "你好", applyChatGuardrails("你好", analysis({})))).toMatchObject({ ok: true, chat: { symptom: false, humanHelp: false, dosage: false, diagnosis: false } });
    expect(Object.values(f.s.alerts)).toHaveLength(0);
    expect(said(f).at(-1)).toBe("好嘞。");
    const g = make();
    const bad: ChatOutcome = { reply: "我帮您拿遥控器", action: "none", call120: false, replyBy: "llm", flags: { symptom: false, humanHelp: false, dosage: false, diagnosis: false }, source: "llm" };
    const r = applyChat(g, "讲个笑话", bad);
    expect(said(g).at(-1)).toBe(CANNED.fallback);
    expect(r.message).toBe(CANNED.fallback);
    expect(events(g, "llm_chat")[0]).toMatchObject({ engineReplaced: true, reply: CANNED.fallback });
  });

  it("setGraspStrategy: 可行才写入任务; 不可行 / 超时不覆盖已有策略; 决策写 events", () => {
    const e = make();
    [e.s.robot.x, e.s.robot.y, e.s.robot.yaw] = p1;
    expect(taskCommand(e, { action: "start_fetch", item: "cup" }).ok).toBe(true);
    const t = e.openTasks("fetch")[0];
    t.phase = "confirm";
    const s: GraspStrategy = { ...presetStrategy(ITEMS[1], p1), pitchDeg: feasiblePitches(ITEMS[1], p1).at(-1)!, source: "llm", reason: "陡一点" };
    setGraspStrategy(e, t.id, s);
    const usable = evaluateStrategy(ITEMS[1], p1, s).ok;
    expect(events(e, "grasp_plan")[0]).toMatchObject({ taskId: t.id, itemId: "cup", used: usable, source: usable ? "llm" : "preset", preset: { source: "preset", pitchDeg: itemMotion(ITEMS[1], p1)!.pitchDeg } });
    expect(t.data.graspStrategy).toBe(usable ? s : undefined);
    setGraspStrategy(e, t.id, { ...s, pitchDeg: 1 });
    expect(t.data.graspStrategy).toBe(usable ? s : undefined);
    expect(events(e, "grasp_plan")[1]).toMatchObject({ used: false, reason: "ik_unreachable_or_collision" });
    setGraspStrategy(e, t.id, null, "llm_timeout");
    expect(events(e, "grasp_plan")[2]).toMatchObject({ used: false, reason: "llm_timeout", strategy: null });
    setGraspStrategy(e, "nope", s);
    expect(events(e, "grasp_plan")).toHaveLength(3);
  });
});

describe("服务层(默认关闭 / mock / 出错回退)", () => {
  it("默认关闭: 没有任何配置 → 规则, 不发请求, 状态里没有密钥", async () => {
    const s = new LlmService(readLlmEnv({}));
    expect(s.status()).toMatchObject({ ok: true, enabled: false, mode: "off", configured: false, model: null, provider: null, allowCritical: false, chat: true });
    expect(await s.intent("帮我拿遥控器")).toEqual({ intent: "fetch", itemId: "remote", source: "rule" });
    expect(await s.chat("你好", chatCtx)).toMatchObject({ replyBy: "fallback", fallback: "llm_disabled", action: "none" });
    expect(s.request("T1", ctxOf())).toBe(false);
    expect(s.take("none")).toEqual({ resolved: false });
    expect(JSON.stringify(s.status())).not.toMatch(/apiKey|api_key/);
  });

  it("配置齐全才启用; env 模式下可以整体关掉; 状态不回显密钥", () => {
    expect(new LlmService(readLlmEnv({ HOME_CARE_LLM_API_KEY: "k", HOME_CARE_LLM_MODEL: "m" })).enabled).toBe(false);
    expect(readLlmEnv({ HOME_CARE_LLM_API_KEY: "k", HOME_CARE_LLM_MODEL: "m" }).mode).toBe("off");
    const full = readLlmEnv({ HOME_CARE_LLM_BASE_URL: "https://api.example.com/v1", HOME_CARE_LLM_API_KEY: "secret-key-1234567890", HOME_CARE_LLM_MODEL: "m", HOME_CARE_LLM_TIMEOUT_MS: "999", HOME_CARE_LLM_ALLOW_CRITICAL: "1", HOME_CARE_LLM_CHAT: "0" });
    expect(full).toMatchObject({ mode: "env", timeoutMs: 999, allowCritical: true, chat: false });
    const svc = new LlmService(full);
    expect(svc.enabled).toBe(true);
    expect(svc.status()).toMatchObject({ mode: "env", configured: true, model: "m", baseUrl: "api.example.com", provider: "openai-compat:m" });
    expect(JSON.stringify(svc.status())).not.toContain("secret");
    expect(new LlmService({ ...full, mode: "off" }).enabled).toBe(false);
    expect(new LlmService({ ...full, mode: "env", apiKey: "" }).enabled).toBe(false);
    expect(readLlmEnv({ HOME_CARE_LLM_TIMEOUT_MS: "abc" }).timeoutMs).toBe(4000);
    expect(readLlmEnv({ HOME_CARE_LLM_BASE_URL: "not a url", HOME_CARE_LLM_API_KEY: "k", HOME_CARE_LLM_MODEL: "m" }).mode).toBe("env");
    expect(new LlmService(readLlmEnv({ HOME_CARE_LLM_BASE_URL: "not a url", HOME_CARE_LLM_API_KEY: "k", HOME_CARE_LLM_MODEL: "m" })).status().baseUrl).toBe("invalid-url");
  });

  it("mock: 默认应答(认不出) → 规则; 脚本 → 改判; 不合法输出 → 规则", async () => {
    const s = new LlmService(mockSettings());
    expect(s.status()).toMatchObject({ enabled: true, mode: "mock", provider: "mock", mockQueued: 0 });
    // 样板句 parseIntent → unknown(规则认不出)
    expect(await s.intent("帮我看看家里有没有什么情况")).toMatchObject({ intent: "unknown", source: "llm", reason: "agree", llm: { intent: "unknown", confidence: 0.1 } }); // 都认不出 = 一致
    expect(await s.intent("巡检")).toMatchObject({ intent: "start_patrol", source: "rule", reason: "llm_unknown" }); // LLM 认不出, 规则认得出
    s.scriptMock({ kind: "intent", response: '{"intent":"start_patrol","confidence":0.93}' });
    expect(s.status().mockQueued).toBe(1);
    expect(await s.intent("帮我看看家里有没有什么情况")).toMatchObject({ intent: "start_patrol", source: "llm_override", llm: { intent: "start_patrol", confidence: 0.93 } });
    s.scriptMock({ response: "我乱写的", times: 2 });
    expect(await s.intent("巡检")).toMatchObject({ intent: "start_patrol", source: "rule", fallback: "llm_invalid_output" });
    s.setMode("off");
    expect(s.enabled).toBe(false);
    expect(await s.intent("巡检")).toEqual({ intent: "start_patrol", source: "rule" });
    s.setMode("mock");
    expect(s.status().mockQueued).toBe(1); // 剩下的一次脚本还在
    expect(await s.intent("巡检")).toMatchObject({ intent: "start_patrol", source: "rule", fallback: "llm_invalid_output" });
    s.configure({ allowCritical: true });
    expect(s.status().allowCritical).toBe(true);
  });

  it("客户端出错 → 回退规则, 原因里长串打码", async () => {
    const s = new LlmService(mockSettings());
    s.attach({ name: "boom", complete: async () => { throw new Error("llm_http_500 abcdefghijklmnopqrstuvwxyz0123456789"); } });
    expect(await s.intent("帮我拿遥控器")).toMatchObject({ intent: "fetch", itemId: "remote", source: "rule", fallback: "llm_error: llm_http_500 <redacted>" });
    const out = await s.chat("你好", chatCtx);
    expect(out).toMatchObject({ reply: CANNED.fallback, source: "fallback" });
    expect(out.fallback).toContain("llm_error");
  });

  it("陪伴对话: 护栏在服务层同样生效; 不合法输出 → 兜底; 可整体关闭", async () => {
    const s = new LlmService(mockSettings());
    s.scriptMock({ kind: "chat", response: JSON.stringify({ reply: "您可以吃一片。", is_symptom: true, needs_human_help: false, mentions_dosage: false, gives_diagnosis: false }) });
    expect(await s.chat("有点闷, 药怎么吃", chatCtx)).toMatchObject({ action: "unwell", reply: CANNED.dosage, replyBy: "canned" });
    s.scriptMock({ kind: "chat", response: "不是 JSON" });
    expect(await s.chat("你好", chatCtx)).toMatchObject({ replyBy: "fallback", fallback: "llm_invalid_output" });
    expect(await s.chat("你好", chatCtx)).toMatchObject({ reply: "我在呢。", replyBy: "llm" }); // 默认应答
    s.configure({ chat: false });
    expect(await s.chat("你好", chatCtx)).toMatchObject({ replyBy: "fallback", fallback: "llm_disabled" });
    expect(s.clearMock().mockQueued).toBe(0);
  });

  it("抓取策略: 后台规划 → settle → take; 不合法策略为 null; 一直不算完则 settle 超时返回、take 未就绪", async () => {
    const ctx = ctxOf();
    const s = new LlmService(mockSettings());
    s.scriptMock({ kind: "grasp", response: JSON.stringify({ pitch_deg: ctx.feasiblePitches.at(-1), approach_m: 0.04, lift_m: 0.1, grip: "firm", speed: "normal" }) });
    expect(s.request("T1", ctx)).toBe(true);
    expect(s.request("T1", ctx)).toBe(false); // 同一任务只规划一次
    expect(s.status().pendingGrasp).toBe(1);
    await s.settle(2000);
    expect(s.take("T1")).toEqual({ resolved: true, strategy: { pitchDeg: ctx.feasiblePitches.at(-1), approachM: 0.04, liftM: 0.1, grip: "firm", speed: "normal", source: "llm", reason: "" } });
    expect(s.take("T1")).toEqual({ resolved: false }); // 取过就清
    s.request("T2", ctx);
    await s.settle(2000);
    expect(s.take("T2")).toEqual({ resolved: true, strategy: null, reason: "llm_invalid_output" }); // 默认应答为空 → 不合法(与"没算完"区分开)
    s.request("T3", { ...ctx, feasiblePitches: [] });
    expect(s.status().pendingGrasp).toBe(0); // 没有可行俯角就不规划
    const slow = new LlmService(mockSettings());
    slow.attach({ name: "never", complete: () => new Promise<string>(() => {}) });
    slow.request("T3", ctx);
    const t0 = Date.now();
    await slow.settle(60);
    expect(Date.now() - t0).toBeLessThan(400);
    expect(slow.take("T3")).toEqual({ resolved: false });
    expect(slow.status().pendingGrasp).toBe(0);
  });

  it("MockLlmClient: 按 kind 匹配、times 递减、用完出队", async () => {
    const m = new MockLlmClient();
    m.script({ kind: "grasp", response: "g", times: 2 });
    m.script({ response: "any" });
    expect(m.size).toBe(3);
    const r = { kind: "grasp" as const, messages: [], maxTokens: 1, temperature: 0 };
    expect(await m.complete(r)).toBe("g");
    expect(await m.complete(r)).toBe("g");
    expect(await m.complete(r)).toBe("any");
    expect(await m.complete(r)).toBe("");
    expect(m.calls).toHaveLength(4);
    expect(m.size).toBe(0);
  });
});

describe("OpenAI 兼容客户端", () => {
  const req = { kind: "intent" as const, messages: [{ role: "system" as const, content: "s" }], maxTokens: 10, temperature: 0 };
  it("请求格式: POST {base}/chat/completions + Bearer; 取 choices[0].message.content", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 });
    }) as typeof fetch;
    const c = new OpenAiCompatClient({ baseUrl: "https://api.example.com/v1/", apiKey: "secret", model: "m", timeoutMs: 1000, fetchImpl });
    expect(await c.complete(req)).toBe("hi");
    expect(c.name).toBe("openai-compat:m");
    expect(calls[0].url).toBe("https://api.example.com/v1/chat/completions");
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({ model: "m", max_tokens: 10, stream: false, temperature: 0, messages: req.messages });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer secret");
  });

  it("非 2xx / 响应异常 / 超时 → 报错码, 不回显响应体与密钥", async () => {
    const bad = new OpenAiCompatClient({ baseUrl: "https://x/v1", apiKey: "secret", model: "m", timeoutMs: 1000, fetchImpl: (async () => new Response("echo secret-key body", { status: 500 })) as typeof fetch });
    await expect(bad.complete(req)).rejects.toThrow(/^llm_http_500$/);
    const empty = new OpenAiCompatClient({ baseUrl: "https://x/v1", apiKey: "secret", model: "m", timeoutMs: 1000, fetchImpl: (async () => new Response("{}")) as typeof fetch });
    await expect(empty.complete(req)).rejects.toThrow("llm_bad_response");
    const hanging = new OpenAiCompatClient({
      baseUrl: "https://x/v1", apiKey: "secret", model: "m", timeoutMs: 300,
      fetchImpl: ((_u: string, init: RequestInit = {}) => new Promise<Response>((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as typeof fetch,
    });
    await expect(hanging.complete(req)).rejects.toThrow("llm_timeout");
  });
});

describe("20 条改写指令: 规则基线 vs 带 LLM(mock 脚本)", () => {
  // [改写说法, 期望意图, 期望物品]
  // 其中 4 条是留给 LLM 的"规则认不出 / 认错"样板(npx tsx 实测 parseIntent):
  //   "帮我看看家里有没有什么情况" → unknown; "你回你自己待的地方去吧" → unknown; "刚才那句没听明白" → unknown;
  //   "东西我已经拿在手上了" → fetch_unsupported(认错: 命中动词"拿"被当成取物请求)。
  // 原先的样板"去把家里检查一遍""你回到起点那里待命""能再说一次吗""东西我已经从托盘上取走了"现在规则自己认得出, 见 tests/engine.test.ts。
  const CASES: [string, VoicePlan["intent"], string?][] = [
    ["麻烦把遥控器拿过来", "fetch", "remote"], ["那个黑色的遥控器帮我拿一下", "fetch", "remote"], ["帮我把水杯递给我", "fetch", "cup"],
    ["我想用纸巾, 帮我拿一下", "fetch", "tissue_pack"], ["遥控器在那边, 帮我取过来", "fetch", "remote"], ["水杯太远了, 给我递一下", "fetch", "cup"],
    ["开始巡逻一圈", "start_patrol"], ["你出去转一圈看看", "start_patrol"], ["帮我看看家里有没有什么情况", "start_patrol"],
    ["回到充电的地方去", "go_home"], ["你先回去吧", "go_home"], ["你回你自己待的地方去吧", "go_home"],
    ["刚才你说什么", "repeat"], ["刚才那句没听明白", "repeat"], ["东西我已经拿在手上了", "taken"], ["等会儿再吃药, 现在还不饿", "med_not_yet"],
    ["没事啦, 我挺好的", "health_ok"], ["我不吃这个药", "med_refuse"], ["先别去拿水杯了", "cancel"], ["我有点头晕, 想躺一会儿", "unwell"],
  ];
  const hit = (text: string, intent: VoicePlan["intent"], item: string | undefined, p: { intent: string; itemId?: string }) => p.intent === intent && (intent !== "fetch" || p.itemId === item);
  const ruleMisses = () => CASES.filter(([t, i, item]) => !hit(t, i, item, parseIntent(t)));

  it("规则基线: 认不出的正是 LLM 要补的那几句(16/20)", () => {
    expect(CASES.length).toBe(20);
    expect(ruleMisses().map((c) => c[0])).toEqual(["帮我看看家里有没有什么情况", "你回你自己待的地方去吧", "刚才那句没听明白", "东西我已经拿在手上了"]);
  });

  it("LLM 给出正确结构化输出 → 20/20(改判的都是普通意图)", async () => {
    const s = new LlmService(mockSettings());
    for (const [, intent, item] of CASES) s.scriptMock({ kind: "intent", response: JSON.stringify({ intent, item_id: item ?? null, confidence: 0.95, reason: "mock" }) });
    let pass = 0;
    for (const [text, intent, item] of CASES) {
      const p = await s.intent(text);
      if (hit(text, intent, item, p)) pass++;
      else expect.fail(`${text} → ${p.intent}/${p.itemId ?? "-"}(${p.source})`);
    }
    expect(pass).toBe(20);
    expect(s.status().mockQueued).toBe(0);
  });

  it("LLM 把普通句子判成关键意图 → 一律不采纳", async () => {
    const s = new LlmService(mockSettings());
    for (const critical of ["need_help", "call_help", "cancel", "estop", "med_ack", "health_ok", "yes"] as const) {
      s.scriptMock({ kind: "intent", response: JSON.stringify({ intent: critical, confidence: 1 }) });
      expect(await s.intent("今天天气怎么样"), critical).toMatchObject({ intent: "unknown", source: "rule" });
    }
  });
});
