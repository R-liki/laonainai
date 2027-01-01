// 回声防线静态审计: 核心引擎里所有会被机器人播报的文案(say / reply 的参数, 以及 !ok 时会经 withIntent 播出的 message),
// 逐条用 speechRisk 检查 —— 不足 6 字的整句不能命中任何意图; 任意 2–5 字片段不能命中任何意图。
// 背景见 docs/项目计划.md §4 "回声防线": 麦克风会收到机器人自己的话; ≥6 字且是播报原文片段的输入由 isEcho 丢弃,
// 2–5 字的短片段过滤不掉, 只能靠"文案里不含指令词"来保证。运行期还有一道闸: Engine.say 对 speechRisk 非零的文案拒绝播报(say_blocked)。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CANNED } from "../src/server/core/llm/chat";
import { INTENTS, parseIntent, speechRisk } from "../src/server/core/voice";

const ROOT = join(process.cwd(), "src/server/core");
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });

/** 从 start(的位置开始, 读到配对的右括号为止的源码(跳过字符串里的括号)。 */
function callArgs(src: string, start: number): string {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return src.slice(start + 1, i);
  }
  return "";
}

/** 参数里的全部字符串字面量; 三元表达式 `cond ? "a" : "b"` 用两种展开各出一条。 */
function literals(args: string): string[] {
  const out: string[] = [];
  const stack = [args];
  while (stack.length) {
    const s = stack.pop()!;
    const ternary = /\?[^"'`]*?(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*:\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3/.exec(s);
    if (ternary) {
      stack.push(s.slice(0, ternary.index) + ternary[2] + s.slice(ternary.index + ternary[0].length));
      stack.push(s.slice(0, ternary.index) + ternary[4] + s.slice(ternary.index + ternary[0].length));
      continue;
    }
    for (const m of s.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) out.push(m[2]);
  }
  return out;
}

/** 模板里的表达式用样例值替换(与测试里用到的字段一一对应; 新增字段时在这里补样例)。 */
const SAMPLES: [RegExp, string][] = [
  [/\$\{nameOf\(t\)\}/g, "遥控器"], [/\$\{it\.name\}/g, "遥控器"], [/\$\{it\.color_name\}/g, "黑色"], [/\$\{t\.data\.medName\}/g, "降压药"],
  [/\$\{a\.elderId\}/g, "A01"], [/\$\{r\.helpCountdownS\}/g, "10"], [/\$\{spoken\}/g, "您的心率有点快"], [/\$\{phrase\(t\)\}/g, "A01 您好, 该吃降压药了"],
  [/\$\{nameOf\(dup\)\}/g, "水杯"], [/\$\{item\(onTray\)!\.name\}/g, "水杯"], [/\$\{item\(onTray\)!\.name\}/g, "手帕纸"], [/\$\{nameOf\(dup\)\}/g, "遥控器"],
  [/\$\{a\.values\.items\.join\("、"\)\}/g, "心率偏快、血氧偏低"], [/\$\{a\.state\}/g, "escalated"],
  [/\$\{[^}]+\}/g, "样例"],
];
export function sampleOf(text: string): string {
  let t = text;
  for (const [re, v] of SAMPLES) t = t.replace(re, v);
  return t;
}

describe("回声防线: 所有播报文案静态审计", () => {
  const files = walk(ROOT);
  const spoken: { file: string; text: string }[] = [];
  const add = (file: string, t: string) => { for (const s of new Set([t, sampleOf(t)])) spoken.push({ file, text: s }); };
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const rel = file.slice(ROOT.length + 1);
    for (const m of src.matchAll(/\.say\(/g)) for (const t of literals(callArgs(src, m.index! + m[0].length - 1))) add(rel, t);
    for (const m of src.matchAll(/\breply\(\s*(?:true|false|ok),/g)) for (const t of literals(callArgs(src, m.index! + "reply".length))) add(rel, t);
    // withIntent 在 !ok 时播出返回值里的 message: 只取 `ok: false` 对象里的字面量(ok: true 的 message 只回给接口, 不播报)
    for (const m of src.matchAll(/ok:\s*false,\s*code:\s*"[a-z_]+",\s*message:/g)) {
      const tail = src.slice(m.index! + m[0].length).split("\n")[0];
      for (const t of literals(tail)) add(rel, t);
    }
  }
  for (const t of Object.values(CANNED)) add("llm/chat.ts", t);

  it("确实抽到了播报文案(抽取器失效时这里会先报)", () => {
    expect(spoken.length).toBeGreaterThan(60);
    for (const f of ["health.ts", "commands.ts", "tasks/fetch.ts", "tasks/medication.ts", "tasks/patrol.ts", "llm/chat.ts"]) expect(spoken.some((s) => s.file === f), f).toBe(true);
  });

  it("speechRisk 能认出旧文案的回声风险(审计器自身的有效性检查)", () => {
    // 每条都是本项目曾用过、会被麦克风截成指令的说法: [旧说法, 会命中的意图]
    const old = [
      ["好的, 我去拿遥控器。", "fetch"], ["去拿遥控器", "fetch"], ["是这个吗?", "yes"], ["好的", "yes"], ["可以", "yes"], ["先不拿了", "cancel"], ["拿到了", "taken"],
      ["巡检完成", "start_patrol"], ["已急停", "estop"], ["取消呼叫", "cancel"], ["返回充电位", "go_home"], ["没听清", "repeat"], ["需要", "need_help"], ["不用了", "decline_help"],
      ["我吃了", "med_ack"], ["我没事", "health_ok"], ["吃过药了", "med_ack"], ["我身体还行", "health_ok"], ["把巡检停了", "cancel"], ["先不拿水杯了", "cancel"],
    ];
    for (const [text, intent] of old) expect([parseIntent(text!).intent, speechRisk(text!).length > 0], text).toEqual([intent, true]);
    expect(speechRisk("好嘞, 这就去办遥控器这件事。")).toEqual([]);
    expect(speechRisk("我看到一个黑色遥控器, 是您要的那件吗?")).toEqual([]);
  });

  it("任意 2–5 字片段、以及不足 6 字的整句, 都不会命中任何意图", () => {
    const bad = spoken.flatMap((s) => speechRisk(s.text).map((f: string) => `${f} ← "${s.text}" (${s.file})`));
    expect(bad).toEqual([]);
  });

  it("意图清单里共 19 个意图; 新增意图时本审计自动覆盖", () => {
    expect(INTENTS.length).toBe(19);
    expect(parseIntent("不需要").intent).toBe("decline_help");
  });
});
