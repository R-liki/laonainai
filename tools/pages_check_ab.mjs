#!/usr/bin/env node
// M6 新页面的浏览器实测(/screen 机器人屏幕镜像、/login 口令登录、/console 控制台), 用 agent-browser(Chromium 无头)。
// 供没有 Firefox / geckodriver 的机器(如云端沙箱)使用; 与 tools/family_page_check_ab.mjs 同一套写法。
//   node tools/pages_check_ab.mjs --base http://127.0.0.1:3000 --out docs/evidence            # 演示模式服务
//   node tools/pages_check_ab.mjs --base http://127.0.0.1:3000 --secured http://127.0.0.1:3001 \
//        --family-token <家属令牌> --admin-token <管理员令牌> --out docs/evidence             # 再加一台配了令牌的服务, 测强制模式
// 每幕前 reset(清空业务数据), 实时时钟; 老人按屏幕的动作全部走真实接口。截图 shot_ab_<页面>_<情境>.png, 记录 pages_ab.txt。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt; };
const BASE = opt("base", "http://127.0.0.1:3000").replace(/\/$/, "");
const SECURED = opt("secured", "").replace(/\/$/, "");
const FAMILY_TOKEN = opt("family-token", "");
const ADMIN_TOKEN = opt("admin-token", "");
const OUT = resolve(opt("out", "docs/evidence")); // 绝对路径: agent-browser 的工作目录与本进程不同

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AB_DIR = join(tmpdir(), "laonainai-agent-browser");
mkdirSync(AB_DIR, { recursive: true });
const ab = (...args) => execFileSync("agent-browser", args, { encoding: "utf8", timeout: 130_000, cwd: AB_DIR, stdio: ["ignore", "pipe", "pipe"] }).trim();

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
async function click(text) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await evaluate((t) => { const n = [...document.querySelectorAll("button, a")].find((x) => x.textContent.trim() === t && x.offsetParent !== null); if (!n) return false; n.click(); return true; }, text)) return true;
    await sleep(100);
  }
  throw new Error(`找不到可见元素: ${text}`);
}
const find = (text) => evaluate((t) => [...document.querySelectorAll("button, a")].some((n) => n.textContent.trim() === t && n.offsetParent !== null), text);
// 页签文字可能带后缀(如"演示控制台（需管理员）"): 按开头文字找
async function clickStartsWith(text) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await evaluate((t) => { const n = [...document.querySelectorAll("button, a")].find((x) => x.textContent.trim().startsWith(t) && x.offsetParent !== null); if (!n) return false; n.click(); return true; }, text)) return true;
    await sleep(100);
  }
  throw new Error(`找不到可见元素(开头文字): ${text}`);
}
async function shot(name) {
  await evaluate(() => { window.scrollTo(0, 0); return true; });
  await sleep(250);
  ab("screenshot", join(OUT, name));
}
const open = async (url) => { ab("open", url); await sleep(300); };
const clearToken = () => evaluate(() => { localStorage.removeItem("home_care_token"); return true; });
const setToken = (t) => evaluate((v) => { localStorage.setItem("home_care_token", v); return true; }, t);

async function api(base, path, body, token) {
  const res = await fetch(`${base}/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(token && { "x-api-key": token }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, body: type.includes("application/json") ? await res.json() : await res.text() };
}
const ok = async (base, path, body, token) => { const r = await api(base, path, body, token); if (!r.body.ok) throw new Error(`${path}: HTTP ${r.status} ${r.body.message ?? JSON.stringify(r.body)}`); return r.body; };

const results = [];
function record(id, name, pass, detail) {
  results.push({ id, name, ok: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${id}  ${name}: ${detail}`);
}
const browserOf = async () => (await evaluate(() => navigator.userAgent)).replace(/^.*?(Chrome\/[\d.]+).*$/, "$1");

async function resetAndWait(text, timeoutMs = 15_000) {
  await ok(BASE, "reset", { clock: "realtime" });
  if (!(await waitText(text, timeoutMs))) throw new Error(`reset 后页面未回到空闲状态(没看到"${text}")`);
}

async function screenScenes() {
  await open(`${BASE}/screen`);
  ab("set", "viewport", "1280", "1500");
  const browser = await browserOf();
  const idle = await waitText("现在没有需要您回答的问题", 20_000);
  const buttons = (await find("再说一遍")) && (await find("急停"));
  record("S0", "/screen 打开: 空闲提示 + 常驻按钮(再说一遍 / 急停)", idle && buttons, `空闲提示 ${idle ? "有" : "无"}, 按钮 ${buttons ? "齐" : "缺"} (Chromium ${browser} 无头)`);
  await shot("shot_ab_screen_idle.png");

  // 大字: A+ / A− 整页缩放
  const font0 = await evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  await click("A+");
  await sleep(200);
  const font1 = await evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  const stored = await evaluate(() => localStorage.getItem("home_care_font_scale"));
  await click("A−");
  await sleep(200);
  const font2 = await evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  record("S1", "A+ 放大整页字号, A− 还原(存 localStorage)", font1 > font0 && Math.abs(font2 - font0) < 0.01 && !!stored, `根字号 ${font0} → ${font1} → ${font2} px, 存 ${stored}`);

  // 急停 / 解除
  await click("急停");
  const e1 = await waitText("急停中", 5000);
  const estop = (await ok(BASE, "state")).robot.estop;
  await shot("shot_ab_screen_estop.png");
  await click("解除急停");
  const e2 = await waitGone("急停中", 5000);
  const released = (await ok(BASE, "state")).robot.estop;
  record("S2", "按【急停】→ 机器人急停; 按【解除急停】→ 恢复", e1 && estop === true && e2 && released === false, `页面 ${e1 ? "显示急停中" : "未更新"}, state.estop ${estop} → ${released}`);

  // 健康询问: 大按钮【不需要】与语音同等效力
  await resetAndWait("现在没有需要您回答的问题");
  await ok(BASE, "sim/band", { mode: "mild", device_id: "A01" });
  const asking = await waitText("机器人想问您", 25_000);
  await shot("shot_ab_screen_asking.png");
  const before = (await ok(BASE, "state")).alerts.find((a) => a.elderId === "A01");
  if (asking) await click("不需要");
  let after = (await ok(BASE, "state")).alerts.find((a) => a.elderId === "A01"); // 点击是异步请求: 等接口生效(最多 5 s)
  for (let i = 0; i < 50 && after?.state === "pending_confirm"; i++) { await sleep(100); after = (await ok(BASE, "state")).alerts.find((a) => a.elderId === "A01"); }
  const gone = await waitGone("机器人想问您", 5000);
  record("S3", "健康询问 → 按【不需要】: 告警 declined, 无呼叫", asking && before?.state === "pending_confirm" && after?.state === "declined" && gone && (await ok(BASE, "emergency")).items.length === 0,
    `询问 ${asking ? "出现" : "未出现"}, 告警 ${before?.state ?? "-"} → ${after?.state ?? "-"}, 呼叫 ${(await ok(BASE, "emergency")).items.length} 条`);

  // 取物: 确认【是，拿吧】→ 放上托盘 → 【拿到了】
  await resetAndWait("现在没有需要您回答的问题");
  await ok(BASE, "task", { action: "start_fetch", item: "remote" });
  const confirmShown = await waitText("取物确认", 90_000);
  await shot("shot_ab_screen_confirm.png");
  if (confirmShown) await click("是，拿吧");
  const trayShown = await waitText("请取走托盘上的", 120_000);
  await shot("shot_ab_screen_tray.png");
  const trayBefore = (await ok(BASE, "state")).robot.tray;
  if (trayShown) await click("拿到了");
  let trayAfter = trayBefore; // 点击是异步请求: 等接口生效(最多 5 s)
  for (let i = 0; i < 50 && trayAfter != null; i++) { await sleep(100); trayAfter = (await ok(BASE, "state")).robot.tray; }
  record("S4", "取物确认【是，拿吧】→ 托盘有物 → 按【拿到了】清空", confirmShown && trayShown && trayBefore === "remote" && trayAfter === null,
    `确认 ${confirmShown ? "出现" : "未出现"}, 托盘 ${trayBefore ?? "-"} → ${trayAfter ?? "空"}`);

  // 服药: 【我吃了】
  await resetAndWait("现在没有需要您回答的问题");
  await ok(BASE, "med/trigger", { elder_id: "A01" });
  const medShown = await waitText("该吃药了", 90_000);
  await shot("shot_ab_screen_med.png");
  // 先按【还没吃】: 走 POST /api/elder/reply(固定枚举, 家属令牌也可用), 提醒继续等待; 再按【我吃了】
  const laterOk = medShown ? await (async () => { await click("还没吃"); await sleep(800); return (await evaluate(() => document.body.innerText)).includes("该吃药了") && (await evaluate(() => document.body.innerText)).includes("慢慢来"); })() : false;
  if (medShown) await click("我吃了");
  const medDone = await waitGone("该吃药了", 5000);
  const openMed = (await ok(BASE, "state")).activeTask?.kind === "med_remind" || (await ok(BASE, "tasks")).items.some((t) => t.kind === "med_remind" && !["done", "failed", "cancelled"].includes(t.state));
  const medLog = (await ok(BASE, "med/logs")).items.some((l) => l.state === "confirmed");
  record("S5", "服药提醒 → 按【还没吃】提醒继续 → 按【我吃了】: 记确认, 提醒结束", medShown && laterOk && medDone && !openMed && medLog, `提醒 ${medShown ? "出现" : "未出现"}, 还没吃后仍在提醒 ${laterOk}, 已结束 ${medDone}, 服药记录确认 ${medLog ? "有" : "无"}`);
}

async function consoleScenes(label, base) {
  await open(`${base}/console`);
  ab("set", "viewport", "1280", "1500");
  const browser = await browserOf();
  const tabs = ["总览", "服药记录", "任务历史", "巡检报告", "通知记录", "演示控制台"];
  const listed = (await Promise.all(tabs.map((t) => evaluate((x) => [...document.querySelectorAll('[role="tab"]')].some((n) => n.textContent.trim().startsWith(x)), t)))).every(Boolean);
  const role = await evaluate(() => document.body.innerText.includes("当前角色"));
  const details = [];
  for (const t of tabs) {
    await clickStartsWith(t);
    await sleep(400);
    const selected = await evaluate((x) => [...document.querySelectorAll('[role="tab"]')].find((n) => n.textContent.trim().startsWith(x))?.getAttribute("aria-selected") === "true", t);
    details.push(`${t}${selected ? "✓" : "✗"}`);
  }
  await clickStartsWith("总览");
  await sleep(300);
  await shot(`shot_ab_console_overview_${label}.png`);
  await clickStartsWith("任务历史");
  await sleep(300);
  await shot(`shot_ab_console_tasks_${label}.png`);
  record(`C0-${label}`, "/console 打开: 6 个页签可切换", listed && role && details.every((d) => d.endsWith("✓")), `页签 ${listed ? "齐" : "缺"}, ${details.join(" ")} (Chromium ${browser} 无头)`);
}

async function loginScenes() {
  await open(`${BASE}/login`);
  ab("set", "viewport", "1280", "1500");
  const demo = await waitText("演示模式", 15_000);
  await shot("shot_ab_login_demo.png");
  record("L0", "/login(演示模式服务): 提示未配置口令, 可直接进入", demo, demo ? "显示演示模式提示" : "未显示");

  if (!SECURED) { console.log("跳过强制模式: 未提供 --secured(配了令牌的服务地址)"); return; }
  if (!FAMILY_TOKEN) throw new Error("--secured 需要 --family-token");

  // 1) 未登录直接开 /screen → 请先登录 → 去登录
  await open(`${SECURED}/screen`);
  await clearToken();
  await open(`${SECURED}/screen`);
  const needLogin = await waitText("请先登录", 15_000);
  const link = await find("去登录");
  await shot("shot_ab_login_needed.png");
  record("L1", "强制模式: 未登录开 /screen → 请先登录 + 去登录", needLogin && link, `提示 ${needLogin ? "有" : "无"}, 链接 ${link ? "有" : "无"}`);

  // 2) 错口令 → 口令无效(whoami 公开: 200 + anonymous)
  if (link) await click("去登录");
  await waitText("输入口令", 10_000);
  ab("fill", "form input[type=password]", "wrong-token");
  ab("click", "form button[type=submit]");
  const bad = await waitText("口令无效", 10_000);
  await shot("shot_ab_login_wrong.png");
  record("L2", "错口令 → 口令无效, 不跳转", bad && (await evaluate(() => location.pathname)) === "/login", bad ? "显示口令无效" : "未提示");

  // 3) 家属口令 → 回到 /screen; 称呼可见(家属 ≥ family)
  ab("fill", "form input[type=password]", FAMILY_TOKEN);
  ab("click", "form button[type=submit]");
  const back = await waitText("现在没有需要您回答的问题", 15_000);
  const path = await evaluate(() => location.pathname);
  await sleep(1000);
  const who = await ok(SECURED, "whoami", undefined, FAMILY_TOKEN);
  const state = await ok(SECURED, "state?show_names=1", undefined, FAMILY_TOKEN);
  record("L3", "家属口令 → 回到 /screen, 接口按家属角色放行", back && path === "/screen" && who.role === "family" && state.elders.some((e) => !!e.name),
    `落地 ${path}, whoami ${who.role}, 称呼 ${state.elders.some((e) => !!e.name) ? "可见" : "不可见"}`);
  await shot("shot_ab_screen_family.png");

  // 4) 家属访问管理员接口 → 403; 控制台以家属身份可用(演示页签标注需管理员)
  const forbidden = await api(SECURED, "sim/band", { mode: "mild", device_id: "A01" }, FAMILY_TOKEN);
  await consoleScenes("family", SECURED);
  const demoMark = await clickStartsWith("演示控制台") && (await waitText("需管理员", 5000));
  record("L4", "家属: 仿真接口 403; 控制台可用, 演示页签标注需管理员", forbidden.status === 403 && !!demoMark, `sim/band HTTP ${forbidden.status}, 标注 ${demoMark ? "有" : "无"}`);

  // 5) 管理员口令
  if (ADMIN_TOKEN) {
    await open(`${SECURED}/login`);
    await clearToken();
    ab("fill", "form input[type=password]", ADMIN_TOKEN);
    ab("click", "form button[type=submit]");
    await sleep(500);
    const admin = await ok(SECURED, "whoami", undefined, ADMIN_TOKEN);
    const sim = await api(SECURED, "sim/band", { mode: "normal", device_id: "A01" }, ADMIN_TOKEN);
    record("L5", "管理员口令: 仿真接口 200", admin.role === "admin" && sim.status === 200, `whoami ${admin.role}, sim/band HTTP ${sim.status}`);
  }
  await clearToken();
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  try {
    await screenScenes();
    await resetAndWait("现在没有需要您回答的问题");
    await consoleScenes("demo", BASE);
    await loginScenes();
  } catch (err) {
    console.error(`失败: ${err.message}`);
    results.push({ id: "!", name: "脚本中断", ok: false, detail: err.message });
  } finally {
    ab("close");
  }
  const passed = results.filter((r) => r.ok).length;
  const lines = [
    "# M6 页面实测(Chromium 无头, 实时时钟)", "",
    `日期: ${new Date().toLocaleString("zh-CN", { hour12: false })}  演示模式服务: ${BASE}  强制模式服务: ${SECURED || "(未测)"}`, "",
    "| # | 场景 | 结果 | 记录 |", "|---|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail} |`), "",
    `通过 ${passed}/${results.length}`, "",
    "说明: 云端沙箱 agent-browser(Chromium)实测, 只证明页面与接口在同一台机器上的交互; 不含真机、局域网时延与触屏体验。",
  ];
  writeFileSync(join(OUT, "pages_ab.txt"), lines.join("\n") + "\n");
  console.log(`\nM6 页面实测(Chromium 无头): 通过 ${passed}/${results.length}`);
  process.exit(passed === results.length ? 0 : 1);
}

main();
