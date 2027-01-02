// HTTP 路由表(文档 §5.4 的契约 + 扩展)。所有响应都带 ok; 失败带 message 与 code。
import { z } from "zod";
import presets from "../config/arm_presets.json";
import * as C from "../core/commands";
import { BAND_MODES } from "../core/bracelet";
import { PRIVACY_NOTICE } from "../core/config";
import { ackAlert } from "../core/health";
import { resolveEmergencyCall } from "../core/emergency";
import { graspable, itemMotion, solvePlace } from "../core/kinematics";
import { detectedItem, item, LAYOUT } from "../core/layout";
import { findPath } from "../core/nav";
import { ackMed } from "../core/tasks/medication";
import { confirmFetch, itemTaken } from "../core/tasks/fetch";
import type { ChatContext } from "../core/llm/chat";
import { evaluateStrategy, graspContext } from "../core/llm/grasp_planner";
import type { BandMode, CommandResult, EngineState } from "../core/types";
import { getLlm } from "../llm/service";
import { speechRisk } from "../core/voice";
import type { Engine } from "../core/engine";
import { IdentityKeyError } from "../core/identity-crypto";
import { deleteIdentity, ensureIdentityEncrypted, identityItems, identityKeySource, identityMap, privacyStatus, putIdentity } from "../identity";
import { patrolJson, resetAll, withEngine } from "../store";
import * as Q from "./queries";
import { atLeast, capabilitiesOf, forbiddenMessage, LEVEL, tokensConfigured, type Access, type Role } from "./roles";

// role: 该接口的最低角色(省略 = family, 强制模式下匿名 401; "public" = 不看令牌)。dispatch 统一校验。
export interface Ctx {
  params: string[];
  query: URLSearchParams;
  body: unknown;
  role: Role;
  /** 调用方标识: 令牌指纹(SHA-256 前 16 位, 没带令牌 = anonymous)。LLM 陪伴对话的上下文按 角色|调用方 隔离, 不同令牌的原话不会进对方的对话历史。 */
  session: string;
}
export interface Route { method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; path: string; help: string; role?: Access; run: (c: Ctx) => Promise<Response> }

const STATUS: Record<string, number> = { echo: 409, invalid: 400, privacy: 400, not_found: 404, conflict: 409, stale: 409, ambiguous: 409, unsupported: 422, unknown_intent: 422, llm_disabled: 409 };
export const send = (r: CommandResult) => Response.json(r, { status: r.ok ? 200 : (STATUS[r.code ?? ""] ?? 400) });
export const fail = (status: number, code: string, message: string) => Response.json({ ok: false, code, message }, { status });
const ndjson = (rows: unknown[]) => new Response(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });

const command = async (fn: Parameters<typeof withEngine<CommandResult>>[0]) => send((await withEngine(fn)).result);
const current = async (): Promise<EngineState> => (await withEngine(() => null)).state;
const runOf = async (q: URLSearchParams) => (q.get("run") === "all" ? null : (await current()).run);
/** 列表条数: 缺省 / 非法 → fallback, 夹在 1..1000(events 的 limit 与 latest、vitals 的 limit 共用)。先取整: 2.7 原样交给 SQL 的 LIMIT 会报错 → 500。 */
const count = (raw: string | null, fallback: number) => Math.min(Math.max(Math.trunc(Number(raw) || fallback), 1), 1000);
/** 游标(events / events/stream 的 after): 事件 id 是整数, 先取整 —— 2.7 / -1.5 / Infinity 原样交给 SQL 的 bigint 比较会报错(events 接口 500, stream 里被 catch 吞掉 = 连着却永远不推); 非数值 / 非有限 → 0(从头拉)。 */
const cursor = (raw: string | null): number => {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? n : 0;
};

/** 陪伴对话的会话键: 角色 + 调用方(令牌指纹)。进程里不再只有一份共享历史: 家属端注入的原话不会出现在管理员(机器人)的下一次请求里。 */
const chatSession = (c: Ctx) => `${c.role}|${c.session}`;

/** M3: 给 LLM 的对话上下文 —— 只有状态标志, 不含称呼 / 联系方式(docs/privacy.md)。 */
const chatContextOf = (s: EngineState): ChatContext => ({
  openAlerts: Object.keys(s.alerts).length,
  medPending: Object.values(s.tasks).filter((t) => t.kind === "med_remind").length,
  task: s.activeTaskId ? (s.tasks[s.activeTaskId]?.kind ?? null) : null,
  estop: s.robot.estop,
});
/** 老人确认抓取时: 把后台算好的 LLM 抓取策略交给引擎(没算完就记一笔超时, 用预设)。只在 LLM 开启时调用。 */
const applyGraspPlan = (e: Engine) => {
  const t = e.activeTask();
  if (t?.kind !== "fetch" || t.phase !== "confirm") return;
  const r = getLlm().take(t.id);
  C.setGraspStrategy(e, t.id, r.resolved ? r.strategy : null, r.resolved ? r.reason : "llm_timeout"); // llm_invalid_output / llm_error(请求失败) / llm_timeout(没算完)
};

/** zod 校验后再执行; 字段错误返回 ok:false + 原因。 */
function body<S extends z.ZodType>(schema: S, fn: (v: z.output<S>, c: Ctx) => Promise<Response>) {
  return (c: Ctx) => {
    const parsed = schema.safeParse(c.body);
    if (!parsed.success) return Promise.resolve(fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")));
    return fn(parsed.data, c);
  };
}
/** 身份映射接口: 密钥不可用(环境变量格式不对 / 密钥文件损坏)时把原因回给管理员; 其它错误照常交给 dispatch。 */
const keyErrors = async (fn: () => Promise<Response>): Promise<Response> => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof IdentityKeyError) return fail(500, "identity_key_unavailable", err.message);
    throw err;
  }
};

const elderId = z.enum(["A01", "A02"]);
const source = z.enum(["voice", "screen", "page", "family", "caregiver"]);
const MODES: (BandMode | "recover")[] = [...BAND_MODES, "recover"];
const band = z.strictObject({ mode: z.enum(MODES as [BandMode | "recover"]), device_id: elderId.optional(), elder_id: elderId.optional() });
const thresholds = z.strictObject({ hrHigh: z.number().min(60).max(220), hrLow: z.number().min(25).max(100), spo2Low: z.number().min(70).max(100) });
const rulesPatch = z.strictObject({
  consecutiveSamples: z.number().int().min(1).max(20), minDurationS: z.number().min(0).max(60), ackTimeoutS: z.number().min(5).max(120),
  renotifyAfterConfirmS: z.number().min(10).max(600), recoverySamples: z.number().int().min(1).max(10), medRemindAgainS: z.number().min(5).max(300),
  medAckTimeoutS: z.number().min(10).max(900), fetchConfirmTimeoutS: z.number().min(10).max(120), handoverTimeoutS: z.number().min(5).max(120),
  arrivalGateM: z.number().min(0.01).max(0.1), arrivalGateDeg: z.number().min(1).max(10), mild: thresholds, urgent: thresholds,
  // 紧急联系"先问老人"的时长(秒)
  helpCountdownS: z.number().min(0).max(120), helpReaskAfterDeclineS: z.number().min(10).max(1800), helpMaxReasks: z.number().int().min(0).max(10), call120OnSilence: z.boolean(),
}).partial();

export const routes: Route[] = [
  { method: "GET", path: "privacy", role: "public", help: "首次使用隐私说明", run: async () => Response.json({ ok: true, notice: PRIVACY_NOTICE, ...(await privacyStatus()), roles_enforced: tokensConfigured() }) },
  { method: "GET", path: "whoami", role: "public", help: "当前请求的角色与能力(演示模式: 匿名即 admin)", run: async (c) => Response.json({ ok: true, enforced: tokensConfigured(), role: c.role, level: LEVEL[c.role], capabilities: capabilitiesOf(c.role) }) },
  { method: "GET", path: "state", help: "机器人/老人/任务/告警总览 (?show_names=1)", run: async (c) => Response.json(Q.stateView(await current(), c.query.get("show_names") === "1" && atLeast(c.role, "family") ? await identityMap() : null)) },
  { method: "GET", path: "layout", help: "户型、航点、物品、巡检路径预览", run: async () => Response.json({ ok: true, ...LAYOUT, routePreview: ["P0", ...LAYOUT.patrolRoute].slice(0, -1).map((from, i) => { const p = (id: string) => LAYOUT.waypoints.find((w) => w.id === id)!.pose as unknown as [number, number]; return { from, to: LAYOUT.patrolRoute[i], path: findPath([p(from)[0], p(from)[1]], [p(LAYOUT.patrolRoute[i])[0], p(LAYOUT.patrolRoute[i])[1]]) }; }) }) },
  { method: "GET", path: "config", help: "演示参数与服药计划", run: async () => { const s = await current(); return Response.json({ ok: true, rules: s.rules, schedules: s.schedules }); } },
  { method: "PATCH", path: "config", role: "admin", help: "修改演示参数(部分字段)", run: body(rulesPatch, (v) => command((e) => C.setRules(e, v))) },
  { method: "POST", path: "config/reset", role: "admin", help: "恢复默认参数", run: () => command((e) => C.resetRules(e)) },

  { method: "POST", path: "elder/reply", help: "{reply: repeat|med_not_yet} 老人大屏按钮的固定回答(与说「再说一遍」/「我还没吃」同等效力, 走同一套引擎与回声防线); 老人 / 家属可用", run: body(z.strictObject({ reply: z.enum(["repeat", "med_not_yet"]) }), async (v) => send((await withEngine((e) => C.handleVoice(e, v.reply === "repeat" ? "再说一遍" : "我还没吃"))).result)) },
  { method: "POST", path: "voice", role: "caregiver", help: "{text} 模拟 ASR 文本注入(LLM 开启时先做 LLM 意图, 失败回退规则; 规则认不出且开启陪伴对话时转聊天)。护理及以上: 文本注入等同老人开口, 能触发呼叫 / 取消等关键动作, 家属令牌不可用", run: body(z.strictObject({ text: z.string().trim().min(1).max(100) }), async (v, c) => {
    const llm = getLlm();
    // LLM 关闭(默认): 与以前完全一样, 规则意图
    if (!llm.enabled) return send((await withEngine((e) => C.handleVoice(e, v.text))).result);
    // 回声检查先于 LLM 调用: 机器人自己的播报不值得花一次模型请求, 也不该进陪伴对话
    const echo = await withEngine((e) => C.voiceEchoResult(e, v.text));
    if (echo.result) return send(echo.result);
    const plan = await llm.intent(v.text);
    if (plan.intent === "yes") await llm.settle(800); // 回答"是" = 开始抓取: 后台的抓取策略最多等一小会儿
    if (plan.intent === "unknown" && llm.settings.chat) {
      // 规则与 LLM 都认不出: 先过回声检查, 再交给陪伴对话(护栏在 core/llm/chat.ts)
      const chk = await withEngine((e) => C.voiceEchoResult(e, v.text));
      if (chk.result) return send(chk.result);
      const out = await llm.chat(v.text, chatContextOf(chk.state), chatSession(c));
      return send((await withEngine((e) => C.applyChat(e, v.text, out))).result);
    }
    return send((await withEngine((e) => { if (plan.intent === "yes") applyGraspPlan(e); return C.handleVoicePlan(e, v.text, plan); })).result);
  }) },
  { method: "POST", path: "chat", role: "caregiver", help: "{text} 陪伴对话(带护栏: 不诊断 / 不给剂量; 症状 → unwell, 要人帮忙 → 呼叫帮助); 护理及以上", run: body(z.strictObject({ text: z.string().trim().min(1).max(120) }), async (v, c) => {
    const llm = getLlm();
    if (!llm.enabled || !llm.settings.chat) return fail(409, "llm_disabled", "LLM 陪伴对话未开启: 在 .env 配置 HOME_CARE_LLM_BASE_URL / HOME_CARE_LLM_API_KEY / HOME_CARE_LLM_MODEL, 或 POST /api/llm {\"mode\":\"mock\"}");
    const chk = await withEngine((e) => C.voiceEchoResult(e, v.text));
    if (chk.result) return send(chk.result);
    const out = await llm.chat(v.text, chatContextOf(chk.state), chatSession(c));
    return send((await withEngine((e) => C.applyChat(e, v.text, out))).result);
  }) },
  { method: "GET", path: "llm", help: "LLM 状态: 是否启用 / 模式 / 模型(不含密钥)", run: async () => Response.json(getLlm().status()) },
  { method: "POST", path: "llm", role: "admin", help: "{mode: off|env|mock} 运行期切换(重启后恢复为 .env 的设置)", run: body(z.strictObject({ mode: z.enum(["off", "env", "mock"]) }), async (v) => Response.json(getLlm().setMode(v.mode))) },
  { method: "POST", path: "llm/mock", role: "admin", help: "给 mock 客户端排脚本 {kind?: intent|chat|grasp, response, times?}; 空 body = 清空", run: body(z.strictObject({ kind: z.enum(["intent", "chat", "grasp"]).optional(), response: z.string().min(1).max(1000).optional(), times: z.number().int().min(1).max(10).optional() }), async (v) =>
    Response.json(v.response === undefined ? getLlm().clearMock() : getLlm().scriptMock({ kind: v.kind, response: v.response, times: v.times }))) },
  { method: "POST", path: "task", help: "{action: start_patrol|start_fetch|return_home|cancel|reset(管理员)}", run: body(z.strictObject({ action: z.enum(["start_patrol", "start_fetch", "return_home", "cancel", "reset"]), item: z.string().max(30).optional(), laps: z.number().int().min(1).max(10).optional(), task_id: z.string().max(40).optional() }), async (v, c) => {
    if (v.action === "reset") {
      // 与 POST /api/reset 等价(清空全部业务数据): 强制模式下同样只允许管理员
      if (tokensConfigured() && !atLeast(c.role, "admin")) return fail(403, "forbidden", forbiddenMessage({ role: "admin" }, c.role));
      const s = await resetAll({ keepHistory: false, clock: "realtime" });
      return send({ ok: true, message: "已重置", run: s.run });
    }
    const action = v.action;
    return command((e) => C.taskCommand(e, { action, item: v.item, laps: v.laps, taskId: v.task_id }));
  }) },
  { method: "POST", path: "fetch/confirm", help: "{answer: yes|no} 页面确认抓取(LLM 开启时先取后台算好的抓取策略)", run: body(z.strictObject({ answer: z.enum(["yes", "no"]) }), async (v) => {
    const llm = getLlm();
    if (v.answer === "yes" && llm.enabled) await llm.settle(800);
    return send((await withEngine((e) => { if (v.answer === "yes" && llm.enabled) applyGraspPlan(e); return confirmFetch(e, v.answer === "yes"); })).result);
  }) },
  { method: "POST", path: "fetch/taken", help: "托盘物品已取走", run: () => command((e) => itemTaken(e)) },

  { method: "POST", path: "med/trigger", help: "{elder_id} 手动触发服药提醒", run: body(z.strictObject({ elder_id: elderId, schedule_id: z.string().max(40).optional() }), (v) => command((e) => C.triggerMed(e, v.elder_id, v.schedule_id))) },
  { method: "POST", path: "med/ack", help: "{task_id?, source, response?: taken|refused}", run: body(z.strictObject({ task_id: z.string().max(40).optional(), source, response: z.enum(["taken", "refused"]).default("taken") }), (v) => command((e) => ackMed(e, v.task_id ?? null, v.response, v.source))) },
  { method: "PUT", path: "med/schedules", role: "caregiver", help: "新增/修改服药计划", run: body(z.strictObject({ id: z.string().regex(/^[\w-]{1,40}$/), elder_id: elderId, time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), med_name: z.string().min(1).max(30), slot: z.string().max(10), color: z.string().max(10), waypoint_id: z.enum(["P2", "P3"]), enabled: z.boolean() }), async (v) => {
    // 药名 / 颜色 / 药盒格会被机器人播报("A01 您好, 该吃<药名>了, 药盒<颜色><格>"): 不能含会被麦克风截成指令的片段, 否则播报会被回声防线拦成静默
    const risky = [...new Set([...speechRisk(v.med_name), ...speechRisk(`${v.color}${v.slot}`)])];
    if (risky.length) return fail(400, "invalid", `药名 / 颜色 / 药盒格里不能含指令词(${risky.join("、")}), 否则播报会被回声防线拦截`);
    const sch = { id: v.id, elderId: v.elder_id, time: v.time, medName: v.med_name, slot: v.slot, color: v.color, waypointId: v.waypoint_id, enabled: v.enabled };
    return command((e) => {
      if (!e.s.schedules.some((s) => s.id === sch.id) && e.s.schedules.length >= 20) return { ok: false, code: "conflict", message: "服药计划最多 20 条" };
      e.s.schedules = [...e.s.schedules.filter((s) => s.id !== sch.id), sch];
      e.fx.push({ t: "schedule", schedule: sch });
      e.event("schedule_saved", { id: sch.id });
      return { ok: true, message: "已保存", schedule: sch };
    });
  }) },
  { method: "GET", path: "med/logs", help: "服药记录", run: async (c) => Response.json({ ok: true, items: await Q.listMedLogs(await runOf(c.query)) }) },

  { method: "POST", path: "health/ack", help: "{alert_id, source, then?: resume|cancel}", run: body(z.strictObject({ alert_id: z.string().max(40), source, then: z.enum(["resume", "cancel"]).default("resume") }), (v) => command((e) => ackAlert(e, v.alert_id, v.source, v.then))) },
  { method: "POST", path: "health/respond", help: "{alert_id, answer: need_help|decline_help|ok, source?} 老人对'要不要通知家里人/打 120'的回答(屏幕/页面按钮, 与语音同等效力)", run: body(z.strictObject({ alert_id: z.string().max(40), answer: z.enum(["need_help", "decline_help", "ok"]), source: z.enum(["voice", "screen", "page"]).default("screen") }), (v) => command((e) => C.respondHealth(e, v.alert_id, v.answer, v.source))) },
  { method: "GET", path: "emergency", help: "紧急呼叫记录(当前轮)", run: async (c) => Response.json({ ok: true, items: await Q.listEmergencyCalls(await runOf(c.query)) }) },
  { method: "POST", path: "emergency/:id/ack", help: "{action: cancel|handled, source: family|caregiver} 家属/护理端停止呼叫或标记已处理", run: async (c) => {
    const parsed = z.strictObject({ action: z.enum(["cancel", "handled"]), source: z.enum(["family", "caregiver"]) }).safeParse(c.body);
    if (!parsed.success) return fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    return command((e) => resolveEmergencyCall(e, c.params[0], parsed.data.action, parsed.data.source));
  } },
  { method: "GET", path: "alerts", help: "告警列表", run: async (c) => Response.json({ ok: true, items: await Q.listAlerts(await runOf(c.query)) }) },
  { method: "GET", path: "alerts/:id", help: "告警详情与处理时间线", run: async (c) => { await current(); const d = await Q.alertDetail(c.params[0]); return d ? Response.json({ ok: true, ...d }) : fail(404, "not_found", "告警不存在"); } },
  { method: "GET", path: "notifications", help: "通知卡片 (?show_names=1)", run: async (c) => {
    const items = await Q.withProcessingRecord(await Q.listNotifications(await runOf(c.query)));
    const names = c.query.get("show_names") === "1" && atLeast(c.role, "family") ? await identityMap() : null;
    return Response.json({ ok: true, items: names ? items.map((n) => ({ ...n, elderName: n.elderId ? names[n.elderId] : null })) : items });
  } },
  { method: "POST", path: "notifications/:id/read", help: "标记已读", run: async (c) => ((await Q.markRead(c.params[0])) ? send({ ok: true, message: "已读" }) : fail(404, "not_found", "通知不存在或已处理")) },
  { method: "GET", path: "tasks", help: "任务历史", run: async (c) => Response.json({ ok: true, items: await Q.listTasks(await runOf(c.query)) }) },
  { method: "GET", path: "tasks/:id", help: "任务时间线", run: async (c) => { await current(); const d = await Q.taskDetail(c.params[0]); return d ? Response.json({ ok: true, ...d }) : fail(404, "not_found", "任务不存在"); } },
  { method: "GET", path: "patrol/logs", help: "巡检到点记录(§4.1 字段)", run: async (c) => Response.json({ ok: true, items: (await Q.listPatrolLogs(await runOf(c.query))).map(patrolJson) }) },
  { method: "GET", path: "patrol/reports", help: "巡检报告列表", run: async (c) => Response.json({ ok: true, items: (await Q.listReports(await runOf(c.query))).map((r) => r.report) }) },
  { method: "GET", path: "patrol/reports/:id", help: "单份报告 (?format=md|json)", run: async (c) => {
    const r = await Q.reportById(c.params[0]);
    if (!r) return fail(404, "not_found", "报告不存在");
    return c.query.get("format") === "md" ? new Response(Q.reportMarkdown(r), { headers: { "content-type": "text/markdown; charset=utf-8" } }) : Response.json({ ok: true, report: r });
  } },
  { method: "GET", path: "vitals", role: "caregiver", help: "手环读数 (?device_id&limit)", run: async (c) => Response.json({ ok: true, items: await Q.listVitals((await current()).run, c.query.get("device_id"), count(c.query.get("limit"), 100)) }) },
  { method: "GET", path: "events", role: "caregiver", help: "事件流。?after=<id>&limit=<n>&type=say: 从 after 之后按 id 升序(增量轮询用, 默认 200 条); 或 ?latest=<n>: 只取最近 n 条(同样按 id 升序返回, 要最近一条用 latest=1)。limit 与 latest 同给以 latest 为准; after 与 latest 不能同用(400)", run: async (c) => {
    const after = cursor(c.query.get("after"));
    const latest = c.query.has("latest");
    if (latest && (c.query.get("after") ?? "").trim() !== "") return fail(400, "invalid", "after 与 latest 不能同时使用: 从某条之后继续拉用 after, 只取最近几条用 latest"); // 空的 after= 当没给
    const n = count(latest ? c.query.get("latest") : c.query.get("limit"), 200); // latest 的默认值与上限(1000)沿用 limit 的
    const type = c.query.get("type") ?? undefined;
    const items = await (latest ? Q.latestEvents((await current()).run, n, type) : Q.listEvents((await current()).run, after, n, type));
    // next = 本次返回的最后一条的 id(一条都没返回时 = after), 增量方直接当作下一次的 ?after=; latest 模式下就是本轮最新一条的 id, 之后可从它继续增量拉取
    return Response.json({ ok: true, items, next: items.at(-1)?.id ?? after });
  } },
  { method: "GET", path: "events/stream", help: "SSE 实时推送: alert / emergency_call / notification / say / task 事件 (?after=<id>)", run: async (c) => {
    const encoder = new TextEncoder();
    const types = new Set(["alert", "emergency_call", "notification", "say", "task"]);
    let after = cursor(c.query.get("after"));
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const push = (s: string) => { try { controller.enqueue(encoder.encode(s)); } catch { /* 客户端已断开 */ } };
        push(": connected\n\n");
        // 轮询事件表(所有改动都先落库), 比进程内广播简单, 也和"引擎在行锁里推进"的架构一致
        timer = setInterval(async () => {
          try {
            const { state } = await withEngine(() => null);
            const items = await Q.listEvents(state.run, after, 300);
            for (const ev of items) {
              if (types.has(ev.type)) push(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify({ id: ev.id, ts: ev.ts, type: ev.type, payload: ev.payload })}\n\n`);
            }
            if (items.length) after = items.at(-1)!.id;
          } catch { /* 下一轮重试 */ }
        }, 800);
      },
      cancel() { if (timer) clearInterval(timer); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
  } },
  { method: "GET", path: "export/notifications.jsonl", role: "caregiver", help: "通知导出", run: async (c) => ndjson((await Q.listNotifications(await runOf(c.query))).reverse()) },
  { method: "GET", path: "export/patrol.jsonl", role: "caregiver", help: "巡检导出", run: async (c) => ndjson((await Q.listPatrolLogs(await runOf(c.query), 5000)).map(patrolJson)) },
  { method: "GET", path: "summary", help: "子女端当日摘要(本轮记录)", run: async () => Response.json(await Q.familySummary((await current()).run)) },
  { method: "GET", path: "metrics", help: "实测指标(仿真), 无样本写待测", run: async (c) => Response.json(await Q.metrics(await runOf(c.query))) },

  { method: "POST", path: "reset", role: "admin", help: "{keep_history?, clock?: realtime|manual}", run: body(z.strictObject({ keep_history: z.boolean().default(false), clock: z.enum(["realtime", "manual"]).default("realtime") }), async (v) => { const s = await resetAll({ keepHistory: v.keep_history, clock: v.clock }); return send({ ok: true, message: "已重置", run: s.run, clock: s.clock.mode }); }) },
  { method: "POST", path: "sim/band", role: "admin", help: "{mode, device_id?} 模拟手环", run: body(band, (v) => command((e) => C.setBand(e, v.mode, v.device_id ?? v.elder_id ?? "A01"))) },
  { method: "POST", path: "sim/fault", role: "admin", help: "注入 nav/detect/grasp 失败与到位误差", run: body(z.strictObject({ nav_fail: z.number().int().min(0).max(10).optional(), detect_fail: z.number().int().min(0).max(10).optional(), grasp_fail: z.number().int().min(0).max(10).optional(), arrival_error_m: z.number().min(0).max(0.3).optional(), arrival_error_deg: z.number().min(-15).max(15).optional(), arrival_error_times: z.number().int().min(1).max(10).optional() }), (v) => command((e) => C.setFaults(e, {
    ...(v.nav_fail != null && { navFail: v.nav_fail }), ...(v.detect_fail != null && { detectFail: v.detect_fail }), ...(v.grasp_fail != null && { graspFail: v.grasp_fail }),
    ...(v.arrival_error_m != null && { arrivalErrorM: v.arrival_error_m }), ...(v.arrival_error_deg != null && { arrivalErrorDeg: v.arrival_error_deg }), ...(v.arrival_error_times != null && { arrivalErrorTimes: v.arrival_error_times }),
  }))) },
  { method: "POST", path: "sim/step", role: "admin", help: "{seconds} 手动时钟推进(需 reset clock=manual)", run: body(z.strictObject({ seconds: z.number().min(0.5).max(600) }), (v) => command((e) => {
    if (e.s.clock.mode !== "manual") return { ok: false, code: "conflict", message: "仅手动时钟模式可步进, 先 POST /api/reset {\"clock\":\"manual\"}" };
    e.advance(e.now + v.seconds * 1000);
    return { ok: true, message: "已推进", now: new Date(e.now).toISOString() };
  })) },
  { method: "POST", path: "bracelet/ingest", role: "admin", help: "外部手环数据(BLE 适配器预留); 仅设备 / 机器人桥(管理员令牌), 伪造读数能触发健康告警", run: body(z.strictObject({ device_id: elderId, hr: z.number().min(0).max(300).nullable(), spo2: z.number().min(0).max(100).nullable(), battery: z.number().min(0).max(100), link_state: z.enum(["online", "offline"]).default("online"), wearing: z.boolean().default(true) }), (v) => command((e) => C.ingestSample(e, { deviceId: v.device_id, hr: v.hr, spo2: v.spo2, battery: v.battery, link: v.link_state, wearing: v.wearing }))) },
  { method: "POST", path: "person", role: "admin", help: "匿名人体检测结构化结果(拒收图像/身份字段); 仅设备 / 机器人桥", run: async (c) => {
    const schema = z.strictObject({ detected: z.boolean(), bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().default(null), distance_m: z.number().min(0).max(20).nullable().default(null), bearing_deg: z.number().min(-180).max(180).nullable().default(null), pose: z.enum(["sit", "stand", "unknown"]).default("unknown"), gesture: z.enum(["none", "wave"]).default("none"), temp_track_id: z.number().int().nullable().default(null) });
    const parsed = schema.safeParse(c.body);
    if (!parsed.success) return fail(400, parsed.error.issues.some((i) => i.code === "unrecognized_keys") ? "privacy" : "invalid", "只接收匿名结构化字段: detected, bbox, distance_m, bearing_deg, pose, gesture, temp_track_id");
    const v = parsed.data;
    return command((e) => C.setPerson(e, { detected: v.detected, bbox: v.bbox, distanceM: v.distance_m, bearingDeg: v.bearing_deg, pose: v.pose, gesture: v.gesture, tempTrackId: v.temp_track_id }));
  } },

  { method: "POST", path: "robot/estop", help: "{engaged} 软件急停", run: body(z.strictObject({ engaged: z.boolean() }), (v) => command((e) => C.setEstop(e, v.engaged))) },
  { method: "POST", path: "robot/mode", role: "admin", help: "{mode: sim|external} 切换执行器", run: body(z.strictObject({ mode: z.enum(["sim", "external"]) }), (v) => command((e) => C.setNavMode(e, v.mode))) },
  { method: "GET", path: "robot/action", help: "ROS 桥轮询当前动作", run: async () => {
    const s = await current();
    const a = s.robot.action;
    const w = a?.waypointId ? LAYOUT.waypoints.find((p) => p.id === a.waypointId) : null;
    // 抓取/放置时下发按"实测到位位姿 + 识别位姿"在线解出的关节角(固定轨迹容差只有 ±1.25 cm)
    const t = a ? s.tasks[a.taskId] : null;
    const here = [s.robot.x, s.robot.y, s.robot.yaw];
    const it = a?.itemId ? detectedItem(a.itemId, t?.data.itemId === a.itemId ? t?.data.detected : undefined) : null;
    // M3: LLM 抓取策略只有通过 kinematics 复核才会写在任务上; 抓取与放托盘沿用同一俯角(doc_issues E); 卸载别的物品时仍用预设
    const planned = it && t && t.kind === "fetch" && a?.itemId === t.data.itemId && t.data.graspStrategy ? evaluateStrategy(it, here, t.data.graspStrategy) : null;
    // 俯角只取决于抓取时的几何; 换了位置才需要放下(卸载)时, 退回标称 P1 位姿解出的关节角
    const grasp = it && (planned?.ok ? planned.motion : (graspable(it, here).motion ?? itemMotion(it, LAYOUT.waypoints.find((w) => w.id === "P1")!.pose)));
    const joints =
      a?.kind === "grasp" ? grasp
      : a?.kind === "place_tray" ? (it && grasp && solvePlace(it, grasp, here))
      : a?.kind === "safe_pose" ? { safe: presets.safe_pose }
      : null;
    return Response.json({ ok: true, navMode: s.robot.navMode, estop: s.robot.estop, action: a && {
      joints, grip: planned?.ok && t?.data.graspStrategy ? { grip: t.data.graspStrategy.grip, speed: t.data.graspStrategy.speed, source: "llm" } : null,
      width: it ? Math.min(it.size[0], it.size[1]) : null, actionId: a.id, kind: a.kind, waypointId: a.waypointId ?? null, goal: a.kind === "navigate" && w ? { x: w.pose[0], y: w.pose[1], yawDeg: w.pose[2] } : null, itemId: a.itemId ?? null, timeoutS: a.timeoutS } });
  } },
  { method: "POST", path: "robot/action-result", role: "admin", help: "ROS 桥上报动作结果(过期 id 会被拒绝); 仅设备 / 机器人桥(管理员令牌), 伪造结果会让引擎按假位姿继续", run: body(z.strictObject({ action_id: z.string().max(40), success: z.boolean(), arrival_error_m: z.number().min(0).max(20).optional(), arrival_error_deg: z.number().min(0).max(180).optional(), pose: z.tuple([z.number(), z.number(), z.number()]).optional(), item_pose: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), message: z.string().max(200).optional() }), async (v) => {
    const { result, state } = await withEngine((e) => C.actionResult(e, v.action_id, { success: v.success, arrivalErrorM: v.arrival_error_m, arrivalErrorDeg: v.arrival_error_deg, pose: v.pose, itemPose: v.item_pose, message: v.message }));
    // M3: 识别成功且任务进入"等老人确认" → 后台规划抓取策略。不等待(bridge 的请求超时只有 2 s), 等老人确认时再取用
    const t = state.activeTaskId ? state.tasks[state.activeTaskId] : null;
    if (result.ok && v.item_pose && state.robot.navMode === "external" && t?.kind === "fetch" && t.phase === "confirm") getLlm().request(t.id, graspContext(item(t.data.itemId!)!, [state.robot.x, state.robot.y, state.robot.yaw], t.data.detected));
    return send(result);
  }) },

  // M5: 身份映射(管理员)。明文只出现在请求 / 响应里, 落库即密文; 事件只带编号。密钥不可用时给出原因(消息不含密钥), 不走通用 500。
  { method: "GET", path: "identity", role: "admin", help: "身份映射: 称呼 / 家属联系方式明文(解不开的为 null); legacy = 仍是旧版明文", run: async () => keyErrors(async () => {
    const items = await identityItems();
    return Response.json({ ok: true, encrypted: items.every((i) => !i.legacy), keySource: identityKeySource(), items });
  }) },
  { method: "PUT", path: "identity/:id", role: "admin", help: "{elder_id, display_name: 1..20 字, family_contact?: 0..40 字(省略 = 清空)} 加密保存; 事件只记编号", run: async (c) => {
    const parsed = z.strictObject({ elder_id: elderId, display_name: z.string().trim().min(1).max(20), family_contact: z.string().trim().max(40).nullable().optional() }).safeParse(c.body);
    if (!parsed.success) return fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    if (c.params[0] !== parsed.data.elder_id) return fail(400, "invalid", "路径里的编号必须与 elder_id 一致");
    return keyErrors(async () => Response.json({ ok: true, message: "已加密保存", item: await putIdentity((await current()).run, { elderId: parsed.data.elder_id, displayName: parsed.data.display_name, familyContact: parsed.data.family_contact || null }) }));
  } },
  { method: "DELETE", path: "identity/:id", role: "admin", help: "删除映射(之后只显示编号)", run: async (c) => ((await deleteIdentity((await current()).run, c.params[0])) ? Response.json({ ok: true, message: "已删除" }) : fail(404, "not_found", "映射不存在")) },
  { method: "POST", path: "identity/migrate", role: "admin", help: "把老库里的明文身份映射加密回写(用 SQL 导入旧数据后调用; 平时启动后自动做一次)", run: async () => { await ensureIdentityEncrypted(true); return Response.json({ ok: true, message: "已检查并加密明文身份映射" }); } },
];

export function match(method: string, segments: string[]) {
  let pathExists = false;
  for (const route of routes) {
    const parts = route.path.split("/");
    if (parts.length !== segments.length || !parts.every((p, i) => p.startsWith(":") || p === segments[i])) continue;
    pathExists = true;
    if (route.method === method) return { route, params: segments.filter((_, i) => parts[i].startsWith(":")) };
  }
  return { route: null, params: [], pathExists };
}
