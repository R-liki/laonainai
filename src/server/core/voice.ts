// 固定指令关键词匹配(模拟 ASR)。顺序很重要: 必须先判否定, 否则"不是"会命中"是"。
import { ITEMS } from "./layout";

// 全部意图(运行期列表; LLM 结构化输出的取值范围由它生成, 新增意图只改这里)
export const INTENTS = [
  "call_help", "unwell", "need_help", "decline_help", "med_refuse", "med_not_yet", "estop", "cancel", "taken", "fetch", "fetch_unsupported",
  "repeat", "med_ack", "health_ok", "no", "yes", "start_patrol", "go_home", "unknown",
] as const;
export type Intent = (typeof INTENTS)[number];

export interface Parsed { intent: Intent; itemId?: string; text: string }

export const normalize = (input: string) => input.replace(/[\s,.!?;:~，。！？、；：～…"'“”‘’()（）]/g, "");

/** 回声窗口: 8 s 起算, 再按播报字数加长(中文约 4 字/秒, 给老人放的语速更慢, 每字按 250 ms 计), 最长 30 s(LLM 回复最长 80 字 ≈ 28 s)。 */
export const ECHO_BASE_MS = 8000;
export const ECHO_PER_CHAR_MS = 250;
export const ECHO_MAX_MS = 30000;

/** 麦克风可能收到机器人自己的播报: 播报之后的一段时间内、≥6 字且是播报原文片段的输入视为回声。 */
export function isEcho(input: string, says: { text: string; at: number }[], now: number): boolean {
  const text = normalize(input);
  if (text.length < 6) return false;
  return says.some((s) => {
    const window = Math.min(ECHO_MAX_MS, ECHO_BASE_MS + ECHO_PER_CHAR_MS * normalize(s.text).length);
    return now - s.at < window && normalize(s.text).includes(text);
  });
}

/**
 * 文案的回声风险: 2–5 字的片段能命中任何意图, 或(不足 6 字、过滤不掉的)整句能命中意图。
 * 播报文案必须零风险 —— isEcho 只拦 ≥6 字的输入, 短片段只能靠"文案里不含指令词"。
 */
const riskCache = new Map<string, string[]>();
export function speechRisk(text: string): string[] {
  const key = normalize(text);
  const hit = riskCache.get(key);
  if (hit) return hit;
  const hits = new Set<string>();
  if (key.length && key.length < 6 && parseIntent(key).intent !== "unknown") hits.add(key);
  // 句首单字 + 标点("是, 您先歇着"): ASR 只截到这一个字就是一条指令
  const lead = /^[要对停不否是行好嗯]\s*[，,、；;。！？!?]/.exec(text);
  if (lead) hits.add(lead[0][0]);
  for (let i = 0; i < key.length; i++) for (let len = 2; len <= 5 && i + len <= key.length; len++) {
    const frag = key.slice(i, i + len);
    if (parseIntent(frag).intent !== "unknown") hits.add(frag);
  }
  const out = [...hits];
  if (riskCache.size > 2000) riskCache.clear();
  riskCache.set(key, out);
  return out;
}

export function parseIntent(input: string): Parsed {
  const text = normalize(input);
  const out = (intent: Intent, itemId?: string): Parsed => ({ intent, itemId, text });
  const has = (re: RegExp) => re.test(text);

  if (has(/急停/)) return out("estop");
  // 复述的口语说法: "再说一次""再讲一次""重复一遍 / 重复一下(刚才的话)"。单独的"再说""重复""一次"不算;
  // "重复吃药了""不要重复吃"里没有"重复一下", 不受影响(仍然往下走)。
  // "我再说一遍 / 我再说一次 / 我重复一遍"是老人在强调自己刚才的话("我再说一次, 我不要吃药"), 不是要复述, 不算;
  // "你跟我再说一遍""对我再说一次"里的"我"是介词宾语, 仍然算。
  if (has(/(?<=[跟对给和向诉])我(?:再|又)?(?:说|讲|重复)(?:一遍|一次|一下)|(?<![我咱])(?:再说一遍|再说一次|再讲一遍|再讲一次|重复一遍|重复一下)|没听清|听不清|你说什么|说啥/)) return out("repeat");
  if (has(/((取消|不用|撤销|停止|别)呼叫)/)) return out("cancel");
  if (has(/呼叫帮助|呼叫家人|叫人来|帮我叫人|救命|帮帮我|快来人|我不行了|撑不住了?/)) return out("call_help");
  // 老人对"要不要通知家里人 / 打急救电话"的回答。注意: 机器人的播报里不能出现这些触发词, 否则麦克风会把自己的话当成回答。
  // 先判"不需要": "别打 120""不需要帮我打 120"这类句子里也有"打 120"。否定形式(不要联系 / 不想通知)也要先于"联系家里人"。
  // "不用了"开头但后面是停止词(不用了你先停下)不是在回答"不需要", 留给下面的取消判断。
  if (has(/不需要|^不用了(?!.{0,8}(?:停|取消|算了|别动|暂停|不要了))|不用了?$|^不用$|不用麻烦|不要联系|不联系|不想联系|先不联系|不想通知|先不通知|别打|别联系|别通知|不要打|不要叫|不用叫|不用联系|不要通知|不用通知|别叫救护车|我自己来|没大事/)) return out("decline_help");
  if (has(/需要帮助|需要你们?帮|^需要$|^要$|帮我打\s*(急救|电话|120)|打\s*120|拨打\s*120|(联系|通知)我?(子女|家人|家里人)|叫救护车|帮我联系/)) return out("need_help");
  // 否定不适("没有不舒服""不难受")要先于不适判断; "不是很好"要先于"很好"。
  const negatedPain = /(没有|没|不)(不舒服|难受|头晕|胸闷|胸痛|疼|痛)/g;
  const rest = text.replace(negatedPain, "");
  if (/不舒服|难受|不太好|很不好|不大好|不是很好|不是很舒服|不怎么好|不怎么舒服|不太舒服|胸闷|胸痛|头晕|喘不上|好疼|很痛|好痛|很疼|^不好$|我不好/.test(rest)) return out("unwell");
  if (rest !== text) return out("health_ok");
  // "不要吃": 只在不涉及取物动词时算拒服("不要吃凉的, 帮我拿热水"是取物)
  if (has(/不吃|不想吃|不要吃(?!.{0,12}(?:拿|取|递|送))|不用吃|不肯吃|不服用|拒绝吃|拒绝服用/)) return out("med_refuse");
  // 停止词要先于"等一下": "等一下停下"是取消任务, 不是"药还没吃"
  if (has(/停下|停一下|^停$|停一停|先停|暂停|别动/)) return out("cancel");
  // "过一会儿(再吃)"也是推迟吃药。句首"过一会儿"后面若是交给机器人去做的事(拿 / 取 / 递 / 送 / 过来), 说的是"过一会儿你帮我拿…", 不算。
  if (has(/没吃|还没|等一下|等一会|等会|待会|^过一?会儿(?!.{0,10}(?:拿|取|递|送|过来))|过一?会儿.{0,6}吃/)) return out("med_not_yet");
  // "别去拿 / 先别拿 / 先不拿水杯了" 这类否定要早于下面的"拿"判断; "把巡检停了" 要早于巡检判断;
  // "停了" 只认有停机语境的说法(你/先/把/它/任务/巡检/巡逻 之后, 或句首), "电梯停了 / 心脏停了" 不算
  if (has(/(?<=[你先把它任务巡检巡逻])停了|^停了|取消|算了|(?<![分特性别差区个辨告送伸])别(去|帮(我|您)|替我)?拿|不要(去)?拿|不用(去)?拿|不(要|去)?拿.{0,8}了|不要了/)) return out("cancel");
  if (has(/^(对|是|好)?的?拿吧$|就是它|就是这个/)) return out("yes");
  // "取走了 / 取出来了": 带"了"的完成体 = 老人说东西已经拿在手里("从托盘上取走了")。没有"了"的"取走托盘上的东西""帮我取出来"
  // 是请求, 不能算 taken, 交给下面的取物判断。
  if (has(/拿到了|拿到啦|拿走了|收到了|取走了|取出来了/)) return out("taken");
  if (has(/拿|取|递|送/)) {
    // 长别名优先, 避免"纸巾盒"被"纸巾"抢走
    const match = ITEMS.flatMap((i) => i.aliases.map((a) => ({ a, id: i.id, enabled: i.enabled })))
      .sort((x, y) => y.a.length - x.a.length)
      .find((x) => text.includes(x.a));
    return match?.enabled ? out("fetch", match.id) : out("fetch_unsupported", match?.id);
  }
  // 疑问句("我吃过药了吗")不算确认; "天气还行"不是在说身体
  if (has(/吃了|吃过了|吃过药(?!了吗|没有|没)|已经吃|服过了|服药了/)) return out("med_ack");
  if (has(/没事|还好|挺好|很好|没问题|不用担心|(?<!气)还行|身体不错/)) return out("health_ok");
  if (has(/不是|不对|^不$|^不用了?$|^否$|错了/)) return out("no");
  if (has(/^(是的?|对的?|对呀|好的?|好呀|嗯+|可以|行)$|知道了|好的|^是这个|对是|是的/)) return out("yes");
  // 巡检的口语说法:
  //  - "检查一遍": 后面不能跟"了" —— 带"了"的是过去的事("医生给我检查了一遍""我刚检查了一遍"), 不是让机器人出门;
  //  - "走一圈看看": 裸"走一圈"不算; 老人说自己要出去走走的"我走一圈看看就回来""我出去走一圈看看"(我 + 3 字以内)
  //    也不算, 否则机器人会自己出门巡检。代价: "帮我走一圈看看"同样被排除(留给 LLM / 提示)。
  if (has(/巡检|巡逻|转一圈|检查一遍(?!了)|(?<!我.{0,3})走一圈看看/)) return out("start_patrol");
  // 回位的口语说法:
  //  - "回你的(位置 / 地方 / 那儿)": "你回你的, 我走我的"后面没有地点名词, 不算; 老人说自己"我回你那儿"也不算(我 + 3 字以内)。
  //  - "回到起点那里(待命) / 回起点待命": "起点"后面必须紧跟 那 / 吧 / 去 / 待 / 等 / 歇。裸"回到起点"不收 —— 回位与回起点失败的播报是
  //    "好嘞, 稍后我回到起点。""回起点这一步没成功, 请人工协助。", "回到起点""回起点这"若能命中, 就是机器人自己触发的指令(回声)。
  if (has(/回去|回充|回原位|充电|(?<!我.{0,3})回(到|去)?[你您](?:的|自己的?|原来的?|原本的?)?(?:位置|位子|座位|地方|老地方|那儿|那里|那边)|(?<!我.{0,3})回到?起点(?=[那吧去待等歇])/)) return out("go_home");
  return out("unknown");
}
