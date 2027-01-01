#!/usr/bin/env node
// 家属端页面浏览器实测 —— agent-browser(Chromium 无头)版。
//
// 与 family_page_check.mjs(Firefox + geckodriver)用同一组 8 个场景、同一套判定, 只是把浏览器驱动换成 agent-browser CLI,
// 供没有 Firefox / geckodriver 的机器(如云端沙箱)复测家属端页面。需要先有可用的 agent-browser:
//   npm install -g agent-browser && agent-browser install
//   先启动服务(bash scripts/start_all.sh), 然后:
//   node tools/family_page_check_ab.mjs --base http://127.0.0.1:3000 --out docs/evidence
// 每幕前会 reset(清空业务数据), 用实时时钟跑。截图 shot_ab_family_*.png 写到 --out, 记录 family_page_ab.txt。
// 时延 = 页面横幅出现时刻(浏览器 MutationObserver) - 记录产生时刻(服务端墙钟); 浏览器与服务同机, 墙钟一致。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt; };
const BASE = opt("base", "http://127.0.0.1:3000").replace(/\/$/, "");
const OUT = resolve(opt("out", "docs/evidence")); // 绝对路径: agent-browser 的工作目录与本进程不同
const HEADLESS = opt("headless", "true") !== "false";
const ASKING = "机器人正在询问老人是否需要联系家属";
const EMERGENCY = "紧急呼叫进行中";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// agent-browser 的会话状态按工作目录隔离, 固定放到临时目录, 避免和用户自己开的浏览器会话串台
const AB_DIR = join(tmpdir(), "laonainai-agent-browser");
mkdirSync(AB_DIR, { recursive: true });
const ab = (...args) => execFileSync("agent-browser", args, { encoding: "utf8", timeout: 130_000, cwd: AB_DIR, stdio: ["ignore", "pipe", "pipe"] }).trim();

// 页面内执行函数: 结果按 JSON 返回(字符串带引号, 对象是 JSON 文本), 这里统一解析
const evaluate = async (fn, ...args) => JSON.parse(ab("eval", `(${fn.toString()})(...${JSON.stringify(args)})`));
const bodyText = async () => evaluate(() => document.body.innerText);
const hasText = async (t) => (await bodyText()).includes(t);
async function waitText(t, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await hasText(t)) return true;
    await sleep(100);
  }
  return false;
}
async function waitGone(t, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await hasText(t))) return true;
    await sleep(100);
  }
  return false;
}
// 按可见文字找元素(button / a), 返回是否找到
const find = (text) => evaluate((t) => [...document.querySelectorAll("button, a")].some((n) => n.textContent.trim() === t && n.offsetParent !== null), text);
async function click(text) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await evaluate((t) => { const n = [...document.querySelectorAll("button, a")].find((x) => x.textContent.trim() === t && x.offsetParent !== null); if (!n) return false; n.click(); return true; }, text)) return true;
    await sleep(100);
  }
  throw new Error(`找不到可见元素: ${text}`);
}
const attribute = async (text, name) => evaluate((t, a) => [...document.querySelectorAll("button, a")].find((x) => x.textContent.trim() === t && x.offsetParent !== null)?.getAttribute(a) ?? null, text, name);
async function shot(name) {
  await evaluate(() => { window.scrollTo(0, 0); return true; });
  await sleep(250);
  const file = join(OUT, name);
  ab("screenshot", file);
  return file;
}

async function api(path, body) {
  const res = await fetch(`${BASE}/api/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${path}: ${j.message ?? JSON.stringify(j)}`);
  return j;
}

// 页面里记录横幅首次出现时刻
const installMarks = () => evaluate((texts) => {
  window.__marks = {};
  const check = () => {
    const t = document.body.innerText; const now = Date.now();
    if (!window.__marks.asking && t.includes(texts[0])) window.__marks.asking = now;
    if (!window.__marks.emergency && t.includes(texts[1])) window.__marks.emergency = now;
  };
  new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
  return true;
}, [ASKING, EMERGENCY]);
const clearMarks = () => evaluate(() => { window.__marks = {}; return true; });
const marks = () => evaluate(() => ({ ...window.__marks }));

const results = [];
const latencies = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}: ${detail}`);
}
async function resetAndWait() {
  await api("reset", { clock: "realtime" });
  await clearMarks();
  const idle = await waitText("状态：正常", 6000) && (await waitGone(ASKING, 3000)) && (await waitGone(EMERGENCY, 3000));
  if (!idle) throw new Error("reset 后页面未回到空闲状态");
}
// 手环异常 → 页面出现"询问中"横幅; 返回时延与告警(startedAt 是异常读数开始时刻, 早于告警创建约 5 s 确认窗口)
async function trigger(mode = "mild", elder = "A01") {
  await api("sim/band", { mode, device_id: elder });
  const shown = await waitText(ASKING, 20_000);
  const m = await marks();
  const alert = (await api("state")).alerts.find((a) => a.elderId === elder);
  if (!shown || !alert) throw new Error("告警未出现或页面未显示询问横幅");
  const created = (await api("events?type=alert&limit=50")).items.find((x) => x.payload?.alertId === alert.alertId && x.payload?.event === "created");
  const createdAt = created ? Date.parse(created.ts) : NaN;
  return { alert, createdAt, latencyMs: m.asking - createdAt };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  ab(HEADLESS ? "open" : "open", `${BASE}/family`, ...(HEADLESS ? [] : ["--headed"]));
  ab("set", "viewport", "1280", "1500");
  const browser = (await evaluate(() => navigator.userAgent)).replace(/^.*?(Chrome\/[\d.]+).*$/, "$1");
  await installMarks();
  const sse = await waitText("实时推送已连接", 15_000);
  const idle = await waitText("状态：正常", 15_000);
  record("0", "页面打开: 老人卡片 + SSE 已连接", sse && idle, `SSE ${sse ? "已连接" : "未连接"}, 卡片 ${idle ? "正常" : "未渲染"} (Chromium ${browser} 无头)`);
  await click("展开演示控制台（模拟手环异常与老人回答）");
  await shot("shot_ab_family_idle.png");

  // A 老人按"不需要"
  await resetAndWait();
  let r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  await shot("shot_ab_family_asking.png");
  await click("不需要");
  const a1 = await waitText("老人说: 不需要", 5000);
  const a2 = await waitGone(ASKING, 3000) && !(await hasText(EMERGENCY));
  const a3 = (await api("emergency")).items.length === 0 && (await api("notifications")).items.every((n) => n.level !== "emergency");
  record("A", "页面按\"不需要\" → 不联系家属、不拨 120", a1 && a2 && a3, `卡片 ${a1 ? "显示 不需要" : "未更新"}, 横幅 ${a2 ? "已消失" : "仍在"}, 呼叫/紧急通知 ${a3 ? "0" : "有"}; 告警产生→询问横幅 ${r.latencyMs} ms`);
  await shot("shot_ab_family_declined.png");

  // B 老人按"需要" → 紧急横幅 → 停止呼叫 → 标记已处理
  await resetAndWait();
  r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  await click("需要");
  const b1 = await waitText(EMERGENCY, 5000);
  const calls = (await api("emergency")).items;
  const href = b1 ? await attribute("拨打 120", "href") : null;
  const b2 = (await find("停止呼叫")) && (await find("我已处理"));
  const b3 = calls.length === 1 && calls[0].trigger === "accepted" && calls[0].channels.includes("120") && (await hasText("老人同意"));
  const b4 = (await api("notifications")).items.some((n) => n.level === "emergency");
  record("B1", "页面按\"需要\" → 紧急横幅 + 拨打 120 + 家属通知", b1 && b2 && b3 && b4 && href === "tel:120",
    `横幅 ${b1 ? "出现" : "未出现"}, 拨打 120 链接 ${href}, 停止呼叫/我已处理 ${b2 ? "有" : "缺"}, 呼叫 ${calls.length} 条(${calls[0]?.trigger ?? "-"}${calls[0]?.channels.join("+") ?? ""}), 紧急通知 ${b4 ? "有" : "无"}`);
  await shot("shot_ab_family_emergency.png");
  await click("停止呼叫");
  const c1 = await waitGone(EMERGENCY, 5000);
  const c2 = (await api("emergency")).items[0]?.status === "cancelled";
  record("B2", "家属按\"停止呼叫\" → 横幅消失, 呼叫已停止", c1 && c2 && (await hasText("紧急呼叫：已停止")), `横幅 ${c1 ? "消失" : "仍在"}, 记录 ${c2 ? "cancelled" : "其它"}`);
  await shot("shot_ab_family_cancelled.png");
  await click("标记已处理");
  const c3 = await waitText("状态：已处理", 5000);
  record("B3", "家属按\"标记已处理\" → 告警关闭", c3 && (await api("state")).alerts[0]?.state === "handled", `卡片 ${c3 ? "已处理" : "未更新"}`);

  // C 老人按"我没事"
  await resetAndWait();
  r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  await click("我没事");
  const d1 = await waitText("老人说: 我没事", 5000);
  const d2 = await waitGone(ASKING, 3000) && !(await hasText(EMERGENCY));
  record("C", "页面按\"我没事\" → 不升级", d1 && d2 && (await api("emergency")).items.length === 0, `卡片 ${d1 ? "我没事" : "未更新"}, 呼叫 ${(await api("emergency")).items.length} 条`);
  await shot("shot_ab_family_fine.png");

  // D 老人沉默 → 倒计时 → 自动通知 + 拨 120 → 家属"我已处理"
  await resetAndWait();
  r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  const countdown = await waitText("后拨号", 25_000);
  await shot("shot_ab_family_countdown.png");
  const e1 = await waitText(EMERGENCY, 25_000);
  const m = await marks();
  const callsD = (await api("emergency")).items;
  const e2 = callsD.length === 1 && callsD[0].trigger === "silent" && callsD[0].channels.includes("120");
  const e3 = await hasText("老人未回应");
  if (callsD[0] && m.emergency) latencies.push(["紧急横幅", m.emergency - Date.parse(callsD[0].createdAt)]);
  record("D1", "老人沉默 → 倒计时提示 → 自动通知家属 + 拨 120", countdown && e1 && e2 && e3,
    `倒计时 ${countdown ? "显示" : "未显示"}, 横幅 ${e1 ? "出现" : "未出现"}, 呼叫 ${callsD.length} 条(${callsD[0]?.trigger ?? "-"}), 异常开始→升级 ${Math.round((Date.parse(callsD[0]?.createdAt ?? 0) - Date.parse(r.alert.startedAt)) / 1000)} s(确认 5 + 询问 15 + 倒计时 10)`);
  await shot("shot_ab_family_silent.png");
  await click("我已处理");
  const f1 = await waitGone(EMERGENCY, 5000);
  const f2 = (await api("emergency")).items[0]?.status === "handled";
  record("D2", "家属按\"我已处理\" → 呼叫与告警关闭", f1 && f2 && (await hasText("状态：已处理")), `横幅 ${f1 ? "消失" : "仍在"}, 记录 ${f2 ? "handled" : "其它"}`);
  await shot("shot_ab_family_handled.png");

  // 收尾: 清空
  await resetAndWait();
  await api("reset", { clock: "realtime" });
  const maxLat = latencies.map((x) => x[1]);
  console.log(`时延(记录产生 → 页面横幅出现): ${latencies.map(([k, v]) => `${k} ${v} ms`).join(", ")}`);
  const passed = results.filter((x) => x.ok).length;
  const okLat = maxLat.length > 0 && Math.max(...maxLat) <= 1000;
  const lines = ["# 家属端页面 · 浏览器实测(agent-browser / Chromium 无头, 实时时钟)", "", `日期: ${new Date().toLocaleString("zh-CN", { hour12: false })}  通过 ${passed}/${results.length}`, "",
    "| # | 场景 | 结果 | 记录 |", "|---|---|---|---|", ...results.map((x) => `| ${x.id} | ${x.name} | ${x.ok ? "PASS" : "FAIL"} | ${x.detail} |`), "",
    `告警产生 → 页面横幅出现(墙钟, ${latencies.map(([k, v]) => `${k} ${v} ms`).join(", ")}): ${okLat ? "≤ 1 s" : "超过 1 s"}`, "",
    "说明: 实时推送 = SSE(事件表每 0.8 s 轮询) + 页面每 1 s 轮询兜底; 时延为本机同机测量, 不含广域网。",
    "与 family_page_check.mjs(Firefox + geckodriver)是同一组场景与判定, 只是浏览器不同; 证据文件带 _ab 后缀, 不覆盖 Firefox 的记录。"];
  writeFileSync(join(OUT, "family_page_ab.txt"), lines.join("\n") + "\n");
  console.log(`\n家属端页面实测(Chromium 无头): 通过 ${passed}/${results.length}; 横幅时延最大 ${Math.max(...maxLat)} ms (${okLat ? "≤ 1 s" : "超过 1 s"})`);
  return passed === results.length && okLat ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`失败: ${err.message}`);
  await shot("shot_ab_family_error.png").catch(() => {});
} finally {
  try { ab("close"); } catch { /* 浏览器没起来 */ }
}
process.exit(code);
