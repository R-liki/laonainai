#!/usr/bin/env node
// 家属端页面浏览器实测(Firefox + geckodriver, WebDriver 协议, 无第三方依赖)。
//
//   先启动服务(bash scripts/start_all.sh), 然后:
//   node tools/family_page_check.mjs --base http://127.0.0.1:3000 --out docs/evidence
// 每幕前会 reset(清空业务数据), 用实时时钟跑。截图 shot_family_*.png 写到 --out,
// 时延 = 页面横幅出现时刻(浏览器 MutationObserver) - 记录产生时刻(服务端墙钟); 浏览器与服务同机, 墙钟一致。
// 若服务端启用了局域网访问令牌(HOME_CARE_API_TOKEN), 脚本读取同名环境变量:
//   api() 请求带 x-api-key; 浏览器页通过同源 POST /api/auth 换取 HttpOnly cookie 后再加载 /family(SSE 自动携带)。
//   未设置该环境变量时行为与原来一致。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt; };
const BASE = opt("base", "http://127.0.0.1:3000").replace(/\/$/, "");
const OUT = opt("out", "docs/evidence");
const PORT = Number(opt("port", "4447"));
const HEADLESS = opt("headless", "true") !== "false";
const TOKEN = process.env.HOME_CARE_API_TOKEN ?? "";
const DRIVER = ["firefox.geckodriver", "geckodriver"].find((d) => existsSync(`/snap/bin/${d}`)) ?? "geckodriver";
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
const ASKING = "机器人正在询问老人是否需要联系家属";
const EMERGENCY = "紧急呼叫进行中";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const driver = spawn(DRIVER, [`--port=${PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
let driverLog = "";
driver.stdout.on("data", (d) => { driverLog += d; });
driver.stderr.on("data", (d) => { driverLog += d; });
let exited = false;
driver.on("exit", () => { exited = true; });

let sid = null;
async function wd(method, path, body) {
  if (exited) throw new Error(`geckodriver 已退出:\n${driverLog.slice(-800)}`);
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${PORT}${sid ? `/session/${sid}` : ""}${path}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(130_000),
    });
  } catch (err) { throw new Error(`${method} ${path} 连不上 geckodriver: ${err.message}\n${driverLog.slice(-800)}`); }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 200)}`); }
  if (!res.ok || json.value?.error) throw new Error(`${method} ${path} → ${json.value?.error ?? res.status}: ${json.value?.message ?? ""}`);
  return json.value;
}

const evaluate = (fn, ...args) => wd("POST", "/execute/sync", { script: `return (${fn.toString()})(...arguments)`, args });
const bodyText = () => evaluate(() => document.body.innerText);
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
// 按可见文字找元素(button / a), 返回 WebDriver 元素引用
async function find(text, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const el = await evaluate((t) => {
      for (const n of document.querySelectorAll("button, a")) if (n.textContent.trim() === t && n.offsetParent !== null) return n;
      return null;
    }, text);
    if (el && el[ELEMENT_KEY]) return el[ELEMENT_KEY];
    await sleep(100);
  }
  throw new Error(`找不到可见元素: ${text}`);
}
const click = async (text, timeoutMs) => wd("POST", `/element/${await find(text, timeoutMs)}/click`, {});
const attribute = async (text, name, timeoutMs) => wd("GET", `/element/${await find(text, timeoutMs)}/attribute/${name}`);
async function shot(name, scrollSel = "") {
  await evaluate((sel) => { (sel && document.querySelector(sel)?.scrollIntoView({ block: "start" })) || window.scrollTo(0, 0); return true; }, scrollSel);
  await sleep(250);
  const file = join(OUT, name);
  writeFileSync(file, Buffer.from(await wd("GET", "/screenshot"), "base64"));
  return file;
}

async function api(path, body) {
  const res = await fetch(`${BASE}/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(TOKEN ? { "x-api-key": TOKEN } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`${path}: ${j.message ?? JSON.stringify(j)}`);
  return j;
}

// 在页面同源上下文执行 POST /api/auth, 让浏览器保存 HttpOnly cookie(供 fetch 与 EventSource 携带)
async function authenticateBrowser() {
  if (!TOKEN) return;
  const r = await evaluate(async (token) => {
    const res = await fetch("/api/auth", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }), credentials: "same-origin",
    });
    const j = await res.json().catch(() => ({}));
    return { ok: res.ok && !!j.ok, status: res.status, message: j.message ?? "" };
  }, TOKEN);
  if (!r?.ok) throw new Error(`浏览器 /api/auth 授权失败: HTTP ${r?.status ?? "?"} ${r?.message ?? ""}`);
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
  const tPost = Date.now();
  await api("sim/band", { mode, device_id: elder });
  const shown = await waitText(ASKING, 20_000);
  const m = await marks();
  const alert = (await api("state")).alerts.find((a) => a.elderId === elder);
  if (!shown || !alert) throw new Error("告警未出现或页面未显示询问横幅");
  const created = (await api("events?type=alert&limit=50")).items.find((x) => x.payload?.alertId === alert.alertId && x.payload?.event === "created");
  const createdAt = created ? Date.parse(created.ts) : NaN;
  return { alert, createdAt, latencyMs: m.asking - createdAt, sincePostMs: m.asking - tPost };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  for (let i = 0; i < 100 && !exited; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/status`)).ok) break; } catch { /* 等端口 */ } await sleep(100); }
  const caps = await wd("POST", "/session", { capabilities: { alwaysMatch: { "moz:firefoxOptions": { args: [...(HEADLESS ? ["-headless"] : []), "-width", "1280", "-height", "1500"] } } } });
  sid = caps.sessionId;
  const browser = `Firefox ${caps.capabilities?.browserVersion ?? "?"} ${HEADLESS ? "headless" : "有头"}`;
  await wd("POST", "/timeouts", { script: 120_000, pageLoad: 60_000 });
  await wd("POST", "/window/rect", { width: 1280, height: 1500 });
  await wd("POST", "/url", { url: `${BASE}/family` });
  if (TOKEN) {
    await authenticateBrowser();
    await wd("POST", "/url", { url: `${BASE}/family` }); // 带 cookie 重新加载, 页面首轮请求即可鉴权并建立 SSE
  }
  await installMarks();
  const sse = await waitText("实时推送已连接", 15_000);
  const idle = await waitText("状态：正常", 15_000);
  record("0", "页面打开: 老人卡片 + SSE 已连接", sse && idle, `SSE ${sse ? "已连接" : "未连接"}, 卡片 ${idle ? "正常" : "未渲染"} (${browser})`);
  await click("展开演示控制台（模拟手环异常与老人回答）", 5000);
  await shot("shot_family_idle.png");

  // A 老人按"不需要"
  await resetAndWait();
  let r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  await shot("shot_family_asking.png");
  await click("不需要");
  const a1 = await waitText("老人说: 不需要", 5000);
  const a2 = await waitGone(ASKING, 3000) && !(await hasText(EMERGENCY));
  const a3 = (await api("emergency")).items.length === 0 && (await api("notifications")).items.every((n) => n.level !== "emergency");
  record("A", "页面按\"不需要\" → 不联系家属、不拨 120", a1 && a2 && a3, `卡片 ${a1 ? "显示 不需要" : "未更新"}, 横幅 ${a2 ? "已消失" : "仍在"}, 呼叫/紧急通知 ${a3 ? "0" : "有"}; 告警产生→询问横幅 ${r.latencyMs} ms(手环异常开始→横幅 ${Math.round(r.sincePostMs / 100) / 10} s)`);
  await shot("shot_family_declined.png");

  // B 老人按"需要" → 紧急横幅 → 停止呼叫 → 标记已处理
  await resetAndWait();
  r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  await click("需要");
  const b1 = await waitText(EMERGENCY, 5000);
  const calls = (await api("emergency")).items;
  const href = b1 ? await attribute("拨打 120", "href", 3000).catch(() => null) : null;
  const b2 = await find("停止呼叫", 3000).then(() => true, () => false) && await find("我已处理", 3000).then(() => true, () => false);
  const b3 = calls.length === 1 && calls[0].trigger === "accepted" && calls[0].channels.includes("120") && (await hasText("老人同意"));
  const b4 = (await api("notifications")).items.some((n) => n.level === "emergency");
  record("B1", "页面按\"需要\" → 紧急横幅 + 拨打 120 + 家属通知", b1 && b2 && b3 && b4 && href === "tel:120",
    `横幅 ${b1 ? "出现" : "未出现"}, 拨打 120 链接 ${href}, 停止呼叫/我已处理 ${b2 ? "有" : "缺"}, 呼叫 ${calls.length} 条(${calls[0]?.trigger ?? "-"}${calls[0]?.channels.join("+") ?? ""}), 紧急通知 ${b4 ? "有" : "无"}`);
  await shot("shot_family_emergency.png", "section[role=alert]");
  await click("停止呼叫");
  const c1 = await waitGone(EMERGENCY, 5000);
  const c2 = (await api("emergency")).items[0]?.status === "cancelled";
  record("B2", "家属按\"停止呼叫\" → 横幅消失, 呼叫已停止", c1 && c2 && (await hasText("紧急呼叫：已停止")), `横幅 ${c1 ? "消失" : "仍在"}, 记录 ${c2 ? "cancelled" : "其它"}`);
  await shot("shot_family_cancelled.png");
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
  await shot("shot_family_fine.png");

  // D 老人沉默 → 倒计时 → 自动通知 + 拨 120 → 家属"我已处理"
  await resetAndWait();
  r = await trigger();
  latencies.push(["询问横幅", r.latencyMs]);
  const countdown = await waitText("后拨号", 25_000);
  await shot("shot_family_countdown.png");
  const e1 = await waitText(EMERGENCY, 25_000);
  const m = await marks();
  const callsD = (await api("emergency")).items;
  const e2 = callsD.length === 1 && callsD[0].trigger === "silent" && callsD[0].channels.includes("120");
  const e3 = await hasText("老人未回应");
  if (callsD[0] && m.emergency) latencies.push(["紧急横幅", m.emergency - Date.parse(callsD[0].createdAt)]);
  record("D1", "老人沉默 → 倒计时提示 → 自动通知家属 + 拨 120", countdown && e1 && e2 && e3,
    `倒计时 ${countdown ? "显示" : "未显示"}, 横幅 ${e1 ? "出现" : "未出现"}, 呼叫 ${callsD.length} 条(${callsD[0]?.trigger ?? "-"}), 异常开始→升级 ${Math.round((Date.parse(callsD[0]?.createdAt ?? 0) - Date.parse(r.alert.startedAt)) / 1000)} s(确认 5 + 询问 15 + 倒计时 10)`);
  await shot("shot_family_silent.png");
  await click("我已处理");
  const f1 = await waitGone(EMERGENCY, 5000);
  const f2 = (await api("emergency")).items[0]?.status === "handled";
  record("D2", "家属按\"我已处理\" → 呼叫与告警关闭", f1 && f2 && (await hasText("状态：已处理")), `横幅 ${f1 ? "消失" : "仍在"}, 记录 ${f2 ? "handled" : "其它"}`);
  await shot("shot_family_handled.png");

  // 收尾: 清空
  await resetAndWait();
  await api("reset", { clock: "realtime" });
  const maxLat = latencies.map((x) => x[1]);
  console.log(`时延(记录产生 → 页面横幅出现): ${latencies.map(([k, v]) => `${k} ${v} ms`).join(", ")}`);
  const passed = results.filter((x) => x.ok).length;
  const okLat = maxLat.length > 0 && Math.max(...maxLat) <= 1000;
  const lines = ["# 家属端页面 · 浏览器实测(Firefox + geckodriver, 实时时钟)", "", `日期: ${new Date().toLocaleString("zh-CN", { hour12: false })}  通过 ${passed}/${results.length}`, "",
    "| # | 场景 | 结果 | 记录 |", "|---|---|---|---|", ...results.map((x) => `| ${x.id} | ${x.name} | ${x.ok ? "PASS" : "FAIL"} | ${x.detail} |`), "",
    `告警产生 → 页面横幅出现(墙钟, ${latencies.map(([k, v]) => `${k} ${v} ms`).join(", ")}): ${okLat ? "≤ 1 s" : "超过 1 s"}`, "",
    "说明: 实时推送 = SSE(事件表每 0.8 s 轮询) + 页面每 1 s 轮询兜底; 时延为本机同机测量, 不含广域网。"];
  writeFileSync(join(OUT, "family_page_vm.txt"), lines.join("\n") + "\n");
  console.log(`\n家属端页面实测: 通过 ${passed}/${results.length}; 横幅时延最大 ${Math.max(...maxLat)} ms (${okLat ? "≤ 1 s" : "超过 1 s"})`);
  return passed === results.length && okLat ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`失败: ${err.message}`);
  if (sid) await shot("shot_family_error.png").catch(() => {});
} finally {
  if (sid && !exited) await wd("DELETE", "/session").catch(() => {});
  driver.kill("SIGTERM");
}
process.exit(code);
