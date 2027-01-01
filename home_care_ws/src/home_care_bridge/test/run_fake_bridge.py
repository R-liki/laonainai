#!/usr/bin/env python3
"""用假执行器对真实后端跑通桥接协议(不需要 ROS)。会重置业务数据。
   python3 run_fake_bridge.py http://127.0.0.1:3000
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_bridge.api_client import ApiClient  # noqa: E402
from home_care_bridge.executor_loop import BridgeLoop  # noqa: E402
from home_care_bridge.fake_executor import FakeExecutor  # noqa: E402


def drive(loop, api, pred, timeout=40.0):
    end = time.time() + timeout
    while time.time() < end:
        loop.tick()
        s = api.get("state")
        if pred(s):
            return s
        time.sleep(0.1)
    raise AssertionError("超时")


def main() -> int:
    api = ApiClient(sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3000", timeout=10)
    api.post("reset", {})
    items = {i["id"]: i for i in api.get("layout")["items"]}
    ex = FakeExecutor(items, polls=6)
    loop = BridgeLoop(api, ex)
    api.post("robot/mode", {"mode": "external"})
    api.post("voice", {"text": "帮我拿遥控器"})
    drive(loop, api, lambda s: s["activeTask"] and s["activeTask"]["phase"] == "nav_p1" and ex.action)
    api.post("voice", {"text": "呼叫帮助"})
    loop.tick()
    assert "cancel navigate" in ex.log, ex.log
    alert = api.get("state")["alerts"][0]["alertId"]
    api.post("health/ack", {"alert_id": alert, "source": "caregiver"})
    drive(loop, api, lambda s: s["activeTask"] and s["activeTask"]["phase"] == "confirm")
    api.post("voice", {"text": "是"})
    s = drive(loop, api, lambda s: s["activeTask"] and s["activeTask"]["phase"] == "handover")
    assert s["robot"]["tray"] == "remote", s["robot"]
    print("\n".join(ex.log))
    print("PASS: 外部执行器协议(抢占先取消导航 → 恢复 → 抓取 → 递送)。注意: 假执行器, 非 ROS 实测。")
    api.post("reset", {})
    return 0


if __name__ == "__main__":
    sys.exit(main())
