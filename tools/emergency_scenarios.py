#!/usr/bin/env python3
"""紧急联系"先问老人"的 7 个场景(docs/项目计划.md §4 / M5 验收), 通过 HTTP + 手动时钟跑, 输出记录表。

    先启动服务, 然后:
    python3 tools/emergency_scenarios.py --base http://127.0.0.1:3000
会清空业务数据。结果是【后端引擎】结果(手动时钟), 时延按仿真时钟计算。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime


class Api:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        self.token = os.environ.get("HOME_CARE_API_TOKEN")

    def call(self, path: str, body: dict | None = None) -> dict:
        headers = {"content-type": "application/json"}
        if self.token:
            headers["x-api-key"] = self.token
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"{self.base}/api/{path}", data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                return json.load(res)
        except urllib.error.HTTPError as err:
            return json.load(err)

    def state(self) -> dict:
        return self.call("state")

    def step(self, seconds: float) -> dict:
        return self.call("sim/step", {"seconds": seconds})

    def until(self, pred, max_s: int = 240) -> dict:
        for _ in range(max_s):
            s = self.state()
            if pred(s):
                return s
            self.step(1)
        raise TimeoutError("等待状态超时")

    def now_ms(self) -> int:
        return int(datetime.fromisoformat(self.state()["clock"]["now"].replace("Z", "+00:00")).timestamp() * 1000)

    def notifications(self, level: str | None = None) -> list:
        items = self.call("notifications")["items"]
        return [n for n in items if level is None or n["level"] == level]

    def calls(self) -> list:
        return self.call("emergency")["items"]

    def alert(self, elder: str = "A01") -> dict:
        return next(a for a in self.state()["alerts"] if a["elderId"] == elder)


def raise_alert(api: Api, elder: str = "A01", mode: str = "mild") -> dict:
    api.call("sim/band", {"mode": mode, "device_id": elder})
    return api.until(lambda s: any(a["elderId"] == elder for a in s["alerts"]), 20)["alerts"][0]


RESULTS: list[tuple[str, str, str, str]] = []


def record(sid: str, name: str, ok: bool, detail: str):
    RESULTS.append((sid, name, "PASS" if ok else "FAIL", detail))
    print(f"{sid} {'PASS' if ok else 'FAIL'}  {name}: {detail}")


def reset(api: Api):
    r = api.call("reset", {"clock": "manual"})
    assert r.get("ok"), r


def scenario_1_need(api: Api):
    reset(api)
    raise_alert(api)
    t0 = api.now_ms()
    r = api.call("health/respond", {"alert_id": api.alert()["alertId"], "answer": "need_help", "source": "voice"})
    t1 = api.now_ms()
    calls = api.calls()
    notes = api.notifications("emergency")
    ok = r.get("ok") and api.alert()["state"] == "escalated" and len(calls) == 1 and calls[0]["trigger"] == "accepted" and "120" in calls[0]["channels"] and len(notes) == 1
    record("1", "老人说\"需要\" → 立即通知家属 + 呼叫(含 120)", ok, f"通知 {len(notes)} 条, 呼叫 {len(calls)} 条({calls[0]['trigger'] if calls else '-'}), 响应时延 {t1 - t0} ms (仿真时钟)")


def scenario_2_decline(api: Api):
    reset(api)
    api.call("task", {"action": "start_fetch", "item": "remote"})
    raise_alert(api)
    aid = api.alert()["alertId"]
    r = api.call("voice", {"text": "不需要"})
    api.until(lambda s: not any(t["kind"] == "emergency" for t in ([s["activeTask"]] if s["activeTask"] else []) + s["queue"]), 10)
    resumed = (api.state()["activeTask"] or {}).get("kind") == "fetch"
    api.step(100)
    n_mid, c_mid = len(api.notifications("emergency")), len(api.calls())
    s = api.until(lambda s: s["alerts"] and s["alerts"][0]["state"] == "pending_confirm", 30)
    reasks1 = s["alerts"][0]["reasks"]
    api.step(16)  # 再问不回应 → 回到 declined, 不联系
    s1 = api.alert()
    api.step(125)
    s = api.until(lambda s: s["alerts"] and s["alerts"][0]["state"] == "pending_confirm", 30)
    reasks2 = s["alerts"][0]["reasks"]
    api.step(16)
    api.step(300)
    a = api.alert()
    ok = (r.get("ok") and resumed and n_mid == 0 and c_mid == 0 and reasks1 == 1 and s1["state"] == "declined" and reasks2 == 2 and a["state"] == "declined"
          and a["reasks"] == 2 and len(api.notifications("emergency")) == 0 and len(api.calls()) == 0)
    record("2", "老人说\"不需要\" → 零通知零呼叫, 机器人继续任务; 2 分钟后再问最多 2 次", ok,
           f"恢复任务 {resumed}, 紧急通知 {len(api.notifications('emergency'))} 条, 呼叫 {len(api.calls())} 条, 再问 {a['reasks']} 次, 最终 {a['state']}")


def scenario_3_silence(api: Api):
    reset(api)
    a = raise_alert(api)
    t_alert = datetime.fromisoformat(a["startedAt"].replace("Z", "+00:00")).timestamp()
    api.step(12)
    n_ask, c_ask = len(api.notifications("emergency")), len(api.calls())
    s = api.until(lambda s: s["alerts"][0].get("helpPhase") == "countdown", 10)
    t_countdown = datetime.fromisoformat(api.state()["clock"]["now"].replace("Z", "+00:00")).timestamp()
    s = api.until(lambda s: s["alerts"][0]["state"] == "escalated", 15)
    t_up = datetime.fromisoformat(api.state()["clock"]["now"].replace("Z", "+00:00")).timestamp()
    calls, notes = api.calls(), api.notifications("emergency")
    ok = n_ask == 0 and c_ask == 0 and len(calls) == 1 and calls[0]["trigger"] == "silent" and "120" in calls[0]["channels"] and len(notes) == 1
    record("3a", "沉默 → 询问 15 s + 倒计时 10 s → 通知家属 + 拨 120", ok,
           f"询问阶段紧急通知 {n_ask}/呼叫 {c_ask}; 异常开始→倒计时 {t_countdown - t_alert:.0f} s(含连续异常确认约 5 s + 询问 15 s), 倒计时→升级 {t_up - t_countdown:.0f} s; 呼叫 trigger {calls[0]['trigger'] if calls else '-'}")
    # 3b 倒计时期间说"不需要" → 取消
    reset(api)
    raise_alert(api)
    api.until(lambda s: s["alerts"][0].get("helpPhase") == "countdown", 20)
    r = api.call("voice", {"text": "不用了"})
    api.step(30)
    ok = r.get("ok") and api.alert()["state"] == "declined" and len(api.calls()) == 0 and len(api.notifications("emergency")) == 0
    record("3b", "倒计时期间说\"不需要\" → 取消拨号, 不联系", ok, f"状态 {api.alert()['state']}, 呼叫 {len(api.calls())} 条, 紧急通知 {len(api.notifications('emergency'))} 条")


def scenario_4_fine(api: Api):
    reset(api)
    raise_alert(api)
    r = api.call("voice", {"text": "我没事"})
    st0 = api.alert()["state"]
    api.step(20)
    ok = r.get("ok") and st0 == "confirmed" and api.alert()["state"] == "confirmed" and len(api.calls()) == 0 and len(api.notifications("emergency")) == 0
    record("4", "老人说\"我没事\" → confirmed, 不升级", ok, f"状态 {st0} → {api.alert()['state']}, 呼叫 {len(api.calls())} 条, 紧急通知 {len(api.notifications('emergency'))} 条")


def scenario_5_family(api: Api):
    reset(api)
    raise_alert(api)
    api.step(30)
    calls = api.calls()
    cid = calls[0]["callId"]
    r1 = api.call(f"emergency/{cid}/ack", {"action": "cancel", "source": "family"})
    st1 = api.alert()["state"]
    r2 = api.call(f"emergency/{cid}/ack", {"action": "handled", "source": "caregiver"})
    ok1 = r1.get("ok") and api.calls()[0]["status"] == "cancelled" and st1 == "escalated" and not r2.get("ok")
    record("5a", "家属停止呼叫 → 呼叫 cancelled, 告警仍待处理; 重复处理被拒", ok1, f"呼叫 {api.calls()[0]['status']}, 告警 {st1}, 二次处理 ok={r2.get('ok')}")
    reset(api)
    raise_alert(api)
    api.step(30)
    cid = api.calls()[0]["callId"]
    r = api.call(f"emergency/{cid}/ack", {"action": "handled", "source": "family"})
    ok2 = r.get("ok") and api.calls()[0]["status"] == "handled" and api.alert()["state"] == "handled"
    record("5b", "家属标记已处理 → 呼叫 handled, 告警 handled", ok2, f"呼叫 {api.calls()[0]['status']}, 告警 {api.alert()['state']}")


def scenario_6_two_elders(api: Api):
    reset(api)
    api.call("sim/band", {"mode": "mild", "device_id": "A01"})
    api.call("sim/band", {"mode": "urgent", "device_id": "A02"})
    api.until(lambda s: len(s["alerts"]) == 2, 20)
    r1 = api.call("voice", {"text": "需要"})
    r2 = api.call("voice", {"text": "不需要"})
    a1 = api.alert("A01")["alertId"]
    a2 = api.alert("A02")["alertId"]
    r3 = api.call("health/respond", {"alert_id": a1, "answer": "decline_help", "source": "screen"})
    r4 = api.call("health/respond", {"alert_id": a2, "answer": "need_help", "source": "page"})
    calls = api.calls()
    ok = (not r1.get("ok") and not r2.get("ok") and r3.get("ok") and r4.get("ok") and len(calls) == 1 and calls[0]["elderId"] == "A02")
    record("6", "两位老人同时告警: 语音不代答(ambiguous); 屏幕/页面按编号处理", ok,
           f"语音 需要 ok={r1.get('ok')}({r1.get('code')}), 不需要 ok={r2.get('ok')}({r2.get('code')}); A01={api.alert('A01')['state']}, A02={api.alert('A02')['state']}, 呼叫 {len(calls)} 条({calls[0]['elderId'] if calls else '-'})")


def scenario_7_normal_24h(api: Api):
    reset(api)
    for _ in range(144):  # 24 h, 每次 10 分钟
        r = api.step(600)
        assert r.get("ok"), r
    alerts = api.state()["alerts"]
    calls = api.calls()
    notes = api.notifications("emergency")
    ok = not alerts and not calls and not notes
    record("7", "正常数据 24 h 模拟: 0 告警 0 呼叫 0 紧急通知(误拨 0 次)", ok, f"告警 {len(alerts)}, 呼叫 {len(calls)}, 紧急通知 {len(notes)}")


def scenario_8_no_duplicate_calls(api: Api):
    """VM 实测回归(F2 / F5): 已升级的告警掉线再恢复不重复呼叫; 再答"需要"不重复拨号但留痕; 标记已处理与呼叫一起收尾。"""
    reset(api)
    raise_alert(api)
    api.until(lambda s: s["alerts"][0]["state"] == "escalated", 30)  # 沉默 → 呼叫(silent)
    first = api.calls()[0]
    api.call("sim/band", {"mode": "offline", "device_id": "A01"})
    api.step(6)
    lost = api.alert().get("signalLost")
    api.call("sim/band", {"mode": "mild", "device_id": "A01"})
    api.step(40)  # 够再走一遍"询问 15 s + 倒计时 10 s"
    a = api.alert()
    ok1 = lost is True and a["state"] == "escalated" and a.get("helpPhase") is None and len(api.calls()) == 1 and a.get("emergencyCallId") == first["callId"] and len(api.notifications("emergency")) == 1
    record("8a", "已升级的告警掉线再恢复(仍异常) → 不重新询问, 不重复呼叫 / 拨 120", ok1,
           f"掉线标记 {lost}, 状态 {a['state']}, 呼叫 {len(api.calls())} 条, 告警关联呼叫 {a.get('emergencyCallId')}, 紧急通知 {len(api.notifications('emergency'))} 条")
    # 8b 再答"需要": 呼叫进行中 → 不新建, 记时间线 + 通知
    n_before = len(api.notifications("emergency"))
    r = api.call("health/respond", {"alert_id": a["alertId"], "answer": "need_help", "source": "voice"})
    api.step(1)
    evs = [e["event"] for e in api.call(f"alerts/{a['alertId']}").get("timeline", [])]
    n_after = len(api.notifications("emergency"))
    ok2 = r.get("ok") and len(api.calls()) == 1 and "elder_reiterated_need" in evs and n_after == n_before + 1
    record("8b", "已升级(呼叫进行中)再答\"需要\" → 不重复拨号, 记时间线与通知", ok2, f"呼叫 {len(api.calls())} 条, 时间线含 elder_reiterated_need={('elder_reiterated_need' in evs)}, 紧急通知 {n_before} → {n_after}")
    # 8c 家属先停止呼叫, 老人再答"需要" → 新建一条呼叫(旧的那条已结束)
    api.call(f"emergency/{first['callId']}/ack", {"action": "cancel", "source": "family"})
    r = api.call("health/respond", {"alert_id": a["alertId"], "answer": "need_help", "source": "voice"})
    new_calls = [c for c in api.calls() if c["callId"] != first["callId"]]
    ok3 = r.get("ok") and len(api.calls()) == 2 and new_calls[0]["trigger"] == "accepted" and new_calls[0]["status"] == "triggered"
    record("8c", "呼叫被家属停止后再答\"需要\" → 新建一条呼叫", ok3, f"呼叫 {len(api.calls())} 条, 新建 {new_calls[0]['trigger']}/{new_calls[0]['status'] if new_calls else '-'}")
    # 8d 护理端"标记已处理" → 关联呼叫一起收尾
    r = api.call("health/ack", {"alert_id": a["alertId"], "source": "caregiver"})
    live = next(c for c in api.calls() if c["callId"] == new_calls[0]["callId"])  # 重新取(8c 里的对象是旧的)
    ok4 = r.get("ok") and live["status"] == "handled" and api.alert()["state"] == "handled"
    record("8d", "护理端标记已处理 → 呼叫与告警一起收尾", ok4, f"呼叫 {live['status']}, 告警 {api.alert()['state']}")
    # 8e 确认后仍异常升级(只通知)后再答"需要" → 新建呼叫 + 通知
    reset(api)
    raise_alert(api)
    api.call("voice", {"text": "我没事"})
    api.step(70)
    st = api.alert()["state"]
    c_before = len(api.calls())
    r = api.call("health/respond", {"alert_id": api.alert()["alertId"], "answer": "need_help", "source": "voice"})
    n = len(api.notifications("emergency"))
    ok5 = st == "escalated" and c_before == 0 and r.get("ok") and len(api.calls()) == 1 and n == 2
    record("8e", "确认后仍异常升级(只通知)后再答\"需要\" → 新建呼叫并通知", ok5, f"升级时呼叫 {c_before} → 现 {len(api.calls())} 条, 紧急通知 {n} 条")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:3000")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    api = Api(args.base)
    if api.call("state").get("clock", {}).get("mode") != "manual" and not api.call("reset", {"clock": "manual"}).get("ok"):
        print("无法切到手动时钟"); return 2
    scenario_1_need(api)
    scenario_2_decline(api)
    scenario_3_silence(api)
    scenario_4_fine(api)
    scenario_5_family(api)
    scenario_6_two_elders(api)
    scenario_7_normal_24h(api)
    scenario_8_no_duplicate_calls(api)
    api.call("reset", {"clock": "realtime"})
    passed = sum(1 for r in RESULTS if r[2] == "PASS")
    lines = ["# 紧急联系先问老人 · 场景记录(后端引擎, 手动时钟)", "", f"日期: {datetime.now().strftime('%Y-%m-%d %H:%M')}  通过 {passed}/{len(RESULTS)}", "",
             "| # | 场景 | 结果 | 记录 |", "|---|---|---|---|"] + [f"| {a} | {b} | {c} | {d} |" for a, b, c, d in RESULTS]
    text = "\n".join(lines)
    print("\n" + text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    return 0 if passed == len(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
