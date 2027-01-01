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

/** 麦克风可能收到机器人自己的播报: 8 s 内、≥6 字且是播报原文片段的输入视为回声。 */
export function isEcho(input: string, says: { text: string; at: number }[], now: number): boolean {
  const text = normalize(input);
  return text.length >= 6 && says.some((s) => now - s.at < 8000 && normalize(s.text).includes(text));
}

export function parseIntent(input: string): Parsed {
  const text = normalize(input);
  const out = (intent: Intent, itemId?: string): Parsed => ({ intent, itemId, text });
  const has = (re: RegExp) => re.test(text);

  if (has(/急停/)) return out("estop");
  if (has(/再说一遍|再讲一遍|没听清|听不清|你说什么|说啥/)) return out("repeat");
  if (has(/(取消|不用|撤销)呼叫/)) return out("cancel");
  if (has(/呼叫帮助|呼叫家人|叫人来|帮我叫人|救命|帮帮我|快来人/)) return out("call_help");
  // 老人对"要不要通知家里人 / 打急救电话"的回答。注意: 机器人的播报里不能出现这些触发词, 否则麦克风会把自己的话当成回答。
  // 先判"不需要": "别打 120""不需要帮我打 120"这类句子里也有"打 120"。
  if (has(/不需要|不用了?$|^不用$|不用麻烦|别打|别联系|别通知|不要打|不要叫|不用叫|不用联系|不要通知|不用通知|别叫救护车|我自己来|没大事/)) return out("decline_help");
  if (has(/需要帮助|需要你们?帮|^需要$|^要$|帮我打\s*(急救|电话|120)|打\s*120|拨打\s*120|联系(子女|家人|家里人)|通知(子女|家人|家里人)|叫救护车|帮我联系/)) return out("need_help");
  // 否定不适("没有不舒服""不难受")要先于不适判断; "不是很好"要先于"很好"。
  const negatedPain = /(没有|没|不)(不舒服|难受|头晕|胸闷|胸痛|疼|痛)/g;
  const rest = text.replace(negatedPain, "");
  if (/不舒服|难受|不太好|很不好|不大好|不是很好|不是很舒服|不怎么好|不怎么舒服|不太舒服|胸闷|胸痛|头晕|喘不上|好疼|很痛|好痛|很疼|^不好$|我不好/.test(rest)) return out("unwell");
  if (rest !== text) return out("health_ok");
  if (has(/不吃|不想吃|不用吃|拒绝吃/)) return out("med_refuse");
  if (has(/没吃|还没|等一下|等一会|等会|待会/)) return out("med_not_yet");
  // "别去拿 / 先别拿 / 别帮我拿" 这类否定要早于下面的"拿"判断, 否则"先别去拿水杯了"会变成取物
  if (has(/停下|停一下|^停$|别动|取消|算了|别(去|帮(我|您)|替我)?拿|不要(去)?拿|不用(去)?拿|不拿了|不要了/)) return out("cancel");
  if (has(/^(对|是|好)?的?拿吧$|就是它|就是这个/)) return out("yes");
  if (has(/拿到了|拿到啦|拿走了|收到了/)) return out("taken");
  if (has(/拿|取|递|送/)) {
    // 长别名优先, 避免"纸巾盒"被"纸巾"抢走
    const match = ITEMS.flatMap((i) => i.aliases.map((a) => ({ a, id: i.id, enabled: i.enabled })))
      .sort((x, y) => y.a.length - x.a.length)
      .find((x) => text.includes(x.a));
    return match?.enabled ? out("fetch", match.id) : out("fetch_unsupported", match?.id);
  }
  if (has(/吃了|吃过了|已经吃|服过了/)) return out("med_ack");
  if (has(/没事|还好|挺好|很好|没问题|不用担心/)) return out("health_ok");
  if (has(/不是|不对|^不$|^不用了?$|^否$|错了/)) return out("no");
  if (has(/^(是的?|对的?|对呀|好的?|好呀|嗯+|可以|行)$|知道了|好的|^是这个|对是|是的/)) return out("yes");
  if (has(/巡检|巡逻|转一圈/)) return out("start_patrol");
  if (has(/回去|回充|回原位|充电/)) return out("go_home");
  return out("unknown");
}
