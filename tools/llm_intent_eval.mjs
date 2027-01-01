#!/usr/bin/env node
// LLM 意图评测(docs/项目计划.md M3 验收: 20 条改写指令意图正确 ≥ 18/20)。用例在 tools/llm_paraphrases.json。
//
//   先启动服务, 然后:
//   node tools/llm_intent_eval.mjs                                                        # 真实模型: 需 .env 配好并开启 LLM, 否则打印"待测"(退出码 2)
//   node tools/llm_intent_eval.mjs --mock --out docs/evidence/llm_intent_eval_mock.txt    # mock 脚本: 只证明管线通畅
// 参数: --base <url>  --out <文件>  --mock  --limit <条数>
// 每条用例前 reset(清空业务数据)并切手动时钟; --mock 会把模式切到 mock, 跑完恢复 off 并清空脚本(finally)。
// 退出码: 0 全部正确 / 1 有错误(或数据集 note 标注与实测不符)/ 2 无法评测(未开启、mock 冒充真实、连不上服务)。
//
// 判定看 GET /api/events?type=voice_in 最近一条(事件按 id 升序, ?limit=1 取的是最早一条, 所以取最后一条):
//   意图正确(取物还要物品正确)且 via 为 llm / llm_override → llm(规则与 LLM 一致, 或 LLM 改判); 正确且 via 为 rule 或没有 → rule(规则胜出); 不正确 → wrong。
//   陪伴对话分支(规则与 LLM 调和后仍是 unknown)不写 voice_in, 按 unknown 计。
// 规则基线由事件推得: via=llm 且 reconcile=agree → 规则自己也认对了; via=llm_override → 规则认不出或认错, 靠 LLM 才正确。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt; };
const BASE = opt("base", "http://127.0.0.1:3000").replace(/\/$/, "");
const OUT = opt("out", "docs/evidence/llm_intent_eval.txt");
const MOCK = argv.includes("--mock");
const LIMIT = Number(opt("limit", "0")) || 0;
const TOKEN = process.env.HOME_CARE_API_TOKEN;
const SCRIPT_CONFIDENCE = 0.95;
const MOCK_NOTICE = "**mock 脚本结果，只证明管线通畅，不代表任何模型能力**";
const PENDING = "待测：LLM 未开启（需在 .env 配置 HOME_CARE_LLM_BASE_URL / HOME_CARE_LLM_API_KEY / HOME_CARE_LLM_MODEL）";

async function call(path, body) {
  const res = await fetch(`${BASE}/api/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(TOKEN && { "x-api-key": TOKEN }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`${path} → HTTP ${res.status}: ${text.slice(0, 200)}`); }
  return { status: res.status, json };
}
/** 控制类接口: ok:false 即失败。 */
async function api(path, body) {
  const r = await call(path, body);
  if (!r.json.ok) throw new Error(`${path}: ${r.json.message ?? JSON.stringify(r.json)}`);
  return r.json;
}
/** /api/voice 的业务结果(422 / 404 等是正常的, 评测只看意图)也要拿到。 */
const voice = (text) => call("voice", { text });
const lastEvent = async (type) => (await api(`events?type=${type}&limit=200`)).items.at(-1)?.payload;

function loadCases() {
  const file = join(dirname(fileURLToPath(import.meta.url)), "llm_paraphrases.json");
  const all = JSON.parse(readFileSync(file, "utf8")).cases;
  if (!Array.isArray(all) || !all.length) throw new Error(`${file}: 没有 cases`);
  for (const [i, c] of all.entries()) {
    if (typeof c.text !== "string" || !c.text || typeof c.intent !== "string" || !c.intent) throw new Error(`${file}: 第 ${i + 1} 条缺 text / intent`);
    if (c.intent === "fetch" && !c.item_id) throw new Error(`${file}: 第 ${i + 1} 条是取物却没有 item_id`);
  }
  return LIMIT > 0 ? all.slice(0, LIMIT) : all;
}

async function runCase(c, i, total) {
  if (!MOCK) process.stderr.write(`\r评测中 ${i + 1}/${total}`);
  await api("reset", { clock: "manual" });
  if (MOCK) {
    await api("llm/mock", {});
    await api("llm/mock", { kind: "intent", response: JSON.stringify({ intent: c.intent, item_id: c.item_id, confidence: SCRIPT_CONFIDENCE }) });
  }
  const r = await voice(c.text);
  const ev = await lastEvent("voice_in");
  const s = await api("state");
  const item = [s.activeTask, ...s.queue].find((t) => t?.kind === "fetch")?.item ?? null;
  const intent = ev?.intent ?? "unknown";
  return {
    no: i + 1, text: c.text, expected: c.intent === "fetch" ? `fetch/${c.item_id}` : c.intent,
    actual: intent === "fetch" ? `fetch/${item ?? "?"}` : intent, http: r.status, code: r.json.code ?? "",
    correct: intent === c.intent && (c.intent !== "fetch" || item === c.item_id),
    verdict: null, via: ev?.via ?? null,
    // LLM 开启时规则胜出也带 via:"rule" + reconcile(见 handleVoicePlan); 陪伴对话分支不写 voice_in, 记下是不是它
    reconcile: ev?.reconcile ?? (ev?.llmFallback ? `fallback:${ev.llmFallback}` : null),
    chat: !ev && (await lastEvent("llm_chat"))?.text === c.text,
  };
}

/** note 开头的 [规则正确] / [规则认不出] / [规则认错→…] 是数据集对规则基线的标注。 */
const TAG = /^\[(规则正确|规则认不出|规则认错[^\]]*)\]/;
const taggedRuleMiss = (note) => { const m = TAG.exec(note ?? ""); return m ? m[1] !== "规则正确" : null; };

/** 报告同时打印并写出 --out(目录不存在就建)。 */
const emit = (text) => { console.log(text); mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, `${text}\n`); console.log(`\n已写入 ${OUT}`); };
const info = (modeText, n, st = {}) =>
  `日期: ${new Date().toLocaleString("zh-CN", { hour12: false })}  服务: ${BASE}  模式: ${modeText}  模型: ${st.model ?? "-"}(${st.provider ?? "-"})  用例: tools/llm_paraphrases.json(${n} 条${LIMIT > 0 ? `, 取前 ${LIMIT} 条` : ""})`;

async function main() {
  const cases = loadCases();
  const status = await api("llm");

  if (!MOCK && !status.enabled) {
    emit([
      "# LLM 意图评测 · 改写指令", "", info(status.mode, cases.length), "", PENDING, "",
      "开启方法: .env 里配置 HOME_CARE_LLM_BASE_URL / HOME_CARE_LLM_API_KEY / HOME_CARE_LLM_MODEL(可选 HOME_CARE_LLM_MODE=env)后重启服务, 再运行本工具; 无密钥时可加 --mock 验证评测管线(不代表模型能力)。",
    ].join("\n"));
    return 2;
  }
  if (!MOCK && status.mode === "mock") {
    console.log(`拒绝: 当前是 mock 模式, mock 结果不能当模型能力; 换成真实模型(或去掉 --mock 前先 POST /api/llm {"mode":"off"} 并配置 .env)后再跑。只验证管线请加 --mock。`);
    return 2;
  }

  const rows = [];
  let restored = "";
  if (MOCK) {
    const before = status.mode;
    if (before !== "mock") await api("llm", { mode: "mock" });
    const st = await api("llm");
    if (!st.enabled || st.provider !== "mock") throw new Error("mock 模式未生效(服务端 getLlm 状态异常)");
    try {
      for (const [i, c] of cases.entries()) rows.push(await runCase(c, i, cases.length));
    } finally {
      // 必须恢复: 其它测试与页面按"LLM 关闭"运行; 脚本也清空
      await api("llm/mock", {});
      await api("llm", { mode: "off" });
      await api("reset", { clock: "realtime" });
      restored = `  (运行前模式 ${before} → mock → off, 已恢复; mock 脚本已清空)`;
    }
  } else {
    try {
      for (const [i, c] of cases.entries()) rows.push(await runCase(c, i, cases.length));
      process.stderr.write("\n");
    } finally {
      await api("reset", { clock: "realtime" });
    }
  }

  for (const r of rows) {
    // via: "llm"(规则与 LLM 一致) / "llm_override"(LLM 改判) 记 llm; "rule"(规则胜出) 或没有(LLM 关闭) 记 rule
    r.verdict = !r.correct ? "wrong" : r.via === "llm" || r.via === "llm_override" ? "llm" : "rule";
    if (r.chat) r.reconcile ??= "聊天分支(无 voice_in)";
    else if (r.verdict === "rule" && r.correct) r.reconcile ??= "规则胜出(LLM 关闭或事件不带 reconcile)";
  }
  const total = rows.length;
  const correct = rows.filter((r) => r.correct).length;
  const wrong = total - correct;
  const needLlm = rows.filter((r) => r.correct && r.via === "llm_override").length;
  const ruleRight = correct - needLlm;
  // 规则基线标注核对: 正确且带标注的行里, via=llm_override 表示规则认不出/认错, 其余表示规则自己认对(错误的行看不出规则的单独结果, 不比)
  const compared = rows.filter((r) => r.correct && TAG.test(cases[r.no - 1].note ?? ""));
  const off = compared.filter((r) => taggedRuleMiss(cases[r.no - 1].note) !== (r.via === "llm_override")).map((r) => r.no);
  const pct = (n) => `${Math.round((n / total) * 1000) / 10}%`;
  const pass = correct * 20 >= 18 * total;
  const notice = MOCK ? `  ${MOCK_NOTICE}` : "";
  const cell = (v) => String(v).replace(/\|/g, "\\|");
  const modeText = MOCK ? "mock(每条前排脚本 {intent, item_id, confidence: 0.95})" : status.mode;
  const text = [
    `# LLM 意图评测 · 改写指令(${MOCK ? "mock 脚本" : "真实模型"})`,
    ...(MOCK ? ["", MOCK_NOTICE] : []),
    "", info(modeText, cases.length, MOCK ? { model: "mock 脚本", provider: "mock" } : status), restored, "",
    "| # | 原话 | 期望 | 实际 | 判定 | reconcile 原因 |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.no} | ${cell(r.text)} | ${r.expected} | ${cell(r.actual)} · HTTP ${r.http}${r.code ? ` ${r.code}` : ""} | ${r.verdict} | ${cell(r.reconcile ?? "-")} |`),
    "",
    `汇总(共 ${total} 条): 正确 ${correct}(${pct(correct)}), 错误 ${wrong}(${pct(wrong)})${notice}`,
    `规则独立正确 ${ruleRight} 条(规则自己就认对: LLM 一致 agree 或规则胜出); 需要 LLM 才正确 ${needLlm} 条(规则认不出或认错, 由 LLM 改判 llm_override)${notice}`,
    `规则基线标注核对: note 开头的 [规则正确]/[规则认不出]/[规则认错] 与实测一致 ${compared.length - off.length} 条${off.length ? `, 不一致 ${off.length} 条(第 ${off.join("、")} 条)` : ""}(错误的 ${wrong} 条与无标注的行不比对)${notice}`,
    `验收线 18/20(≥ 90%): 本表 ${correct}/${total}(${pct(correct)}) → ${pass ? "达到" : "未达到"}验收线${notice}`,
    "",
    "判定: llm = 意图正确且事件 via 为 llm / llm_override(规则与 LLM 一致, 或 LLM 改判); rule = 正确且由规则胜出(LLM 关闭, 或 LLM 认不出 / 置信度不足 / 关键意图只认规则 / 聊天分支不写 voice_in); wrong = 意图或物品不对。",
    "HTTP 状态是动作结果(如无待确认提醒时“我吃了”404、无任务时“取消”404), 评测只看意图。关键意图(需要/不需要/不舒服/取消/急停/吃药/是否)只认规则: LLM 与规则一致才算, 规则认不出时 LLM 判对也不采纳。",
  ].join("\n");
  emit(text);
  return wrong > 0 || off.length > 0 ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  const unreachable = /fetch failed|ECONNREFUSED|ECONNRESET/i.test(String(err?.cause?.code ?? "") + err.message);
  console.error(`失败: ${err.message}${unreachable ? `\n连不上 ${BASE}: 先启动服务(bash scripts/start_all.sh)` : ""}`);
  console.error(`若 mock 评测中途失败, 请确认已恢复: curl -X POST ${BASE}/api/llm -d '{"mode":"off"}' 与 curl -X POST ${BASE}/api/llm/mock -d '{}'`);
  code = unreachable ? 2 : 1;
}
process.exit(code);
