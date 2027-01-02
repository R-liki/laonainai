#!/usr/bin/env python3
"""无 Gazebo 全流程冒烟(走 HTTP API + 手动时钟, 仅标准库)。

    python3 tools/smoke_home_core.py --base http://127.0.0.1:3000 --rounds 10
每轮: 巡检 → 第一幕取物(中途插告警) → 第二幕吃药(确认/未确认交替) → 第三幕健康(确认 + 不确认升级)。
会清空业务数据。结果是【后端仿真】结果, 不代表 Gazebo / 实机。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request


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
            with err:
                try:
                    payload = json.load(err)
                except ValueError:  # 非 JSON 错误页(例如反向代理 502)
                    return {"ok": False, "message": f"HTTP {err.code} {err.reason}"}
                return payload if isinstance(payload, dict) else {"ok": False, "message": f"HTTP {err.code} 非对象响应"}

    def state(self) -> dict:
        return self.call("state")

    def step(self, seconds: float):
        return self.call("sim/step", {"seconds": seconds})

    def until(self, pred, max_s: int = 240) -> dict:
        for _ in range(max_s):
            s = self.state()
            if pred(s):
                return s
            self.step(1)
        raise AssertionError("等待状态超时")


def phase(s: dict, kind: str) -> str | None:
    t = s.get("activeTask")
    return t["phase"] if t and t["kind"] == kind else None


def idle(s: dict) -> bool:
    return not s["activeTask"] and not s["queue"]


def expect(cond: bool, what: str):
    if not cond:
        raise AssertionError(what)


def one_round(api: Api, i: int) -> dict:
    api.call("reset", {"clock": "manual"})
    # 巡检
    api.call("task", {"action": "start_patrol"})
    api.until(idle)
    report = api.call("patrol/reports")["items"][0]
    expect(report["arrivals"] == 4, f"巡检到达 {report['arrivals']}/4")
    # 第一幕 + 打断
    expect(api.call("voice", {"text": "帮我拿遥控器"})["ok"], "取物指令")
    api.until(lambda s: phase(s, "fetch") == "confirm")
    api.call("voice", {"text": "是"})
    api.step(1 + i % 12)  # 每轮在不同时刻打断
    api.call("sim/band", {"mode": "mild", "device_id": "A01"})
    s = api.until(lambda s: s["alerts"], 30)
    expect(s["activeTask"]["kind"] == "emergency", "告警未抢占")
    expect(api.call("voice", {"text": "我没事"})["ok"], "语音确认")
    api.call("sim/band", {"mode": "recover", "device_id": "A01"})
    api.until(lambda s: phase(s, "fetch") in ("handover", "confirm"))
    if phase(api.state(), "fetch") == "confirm":
        api.call("voice", {"text": "是"})
        api.until(lambda s: phase(s, "fetch") == "handover")
    expect(api.state()["robot"]["tray"] == "remote", "托盘无遥控器")
    api.call("voice", {"text": "拿到了"})
    api.until(idle)
    # 第二幕
    api.call("med/trigger", {"elder_id": "A02"})
    api.until(lambda s: phase(s, "med_remind") == "waiting")
    if i % 2 == 0:
        api.call("voice", {"text": "我吃了"})
        want = "confirmed"
    else:
        api.step(31)
        want = "escalated"
    got = api.call("med/logs")["items"][0]["state"]
    expect(got == want, f"服药记录 {got} != {want}")
    api.until(idle)
    # 第三幕: 紧急 + 不回答 —— 先问(15 s) → 拨号倒计时(10 s) → 通知家属 + 拨 120
    api.call("sim/band", {"mode": "urgent", "device_id": "A02"})
    s = api.until(lambda s: s["alerts"], 30)
    expect(s["alerts"][0]["state"] == "pending_confirm", "告警应先询问老人")
    api.step(12)
    alert = api.state()["alerts"][0]
    expect(alert["state"] == "pending_confirm" and alert.get("helpPhase") in ("ask", "countdown"), "询问阶段不应升级")
    expect(not [n for n in api.call("notifications")["items"] if n["level"] == "emergency"], "询问阶段不应有紧急通知")
    s = api.until(lambda s: s["alerts"] and s["alerts"][0]["state"] == "escalated", 30)
    alert = s["alerts"][0]
    expect(alert["severity"] == "urgent", "应为紧急级别")
    emergencies = [n for n in api.call("notifications")["items"] if n["level"] == "emergency"]
    expect(len(emergencies) == 1, f"紧急通知 {len(emergencies)} 条")
    calls = api.call("emergency")["items"]
    expect(len(calls) == 1 and calls[0]["trigger"] == "silent" and "120" in calls[0]["channels"], "沉默超时应记录一条含 120 的紧急呼叫")
    api.call("sim/band", {"mode": "recover", "device_id": "A02"})
    api.call("health/ack", {"alert_id": alert["alertId"], "source": "caregiver"})
    api.step(8)
    expect(not api.state()["alerts"], "未恢复关闭")
    m = api.call("metrics")
    return {"stop_latency_ms": m["emergencyStopLatencyMsMax"]["value"], "patrol_s": report["durationS"]}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:3000")
    ap.add_argument("--rounds", type=int, default=1)
    args = ap.parse_args()
    api = Api(args.base)
    passed, latencies, patrols = 0, [], []
    t0 = time.time()
    for i in range(args.rounds):
        try:
            r = one_round(api, i)
            passed += 1
            latencies.append(r["stop_latency_ms"])
            patrols.append(r["patrol_s"])
            print(f"round {i + 1:02d} PASS  停车延迟 {r['stop_latency_ms']} ms  巡检 {r['patrol_s']} s(仿真)")
        except Exception as err:  # noqa: BLE001 - 冒烟脚本需记录任何失败
            print(f"round {i + 1:02d} FAIL  {err}")
    api.call("reset", {"clock": "realtime"})
    print(f"\n三幕连续 {args.rounds} 轮: 通过 {passed}/{args.rounds}; 用时 {time.time() - t0:.0f} s")
    if latencies:
        print(f"停车延迟最大 {max(latencies)} ms; 巡检一圈 {min(patrols)}–{max(patrols)} s (仿真时间)")
    print("说明: 以上为后端仿真执行器结果, 不代表 Gazebo / Nav2 / MoveIt 实测。")
    return 0 if passed == args.rounds else 1


if __name__ == "__main__":
    sys.exit(main())
