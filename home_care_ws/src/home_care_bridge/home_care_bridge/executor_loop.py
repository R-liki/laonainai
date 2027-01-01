"""动作同步循环: 后端是大脑, 执行器是身体。不依赖 rclpy, 可直接对真实服务器测试。

执行器接口: start(action) / cancel() / poll() -> None 或 {"success": bool, ...}
安全规则: 动作变化/取消/急停时先 cancel 再执行; 后端失联超过 watchdog_s 立即取消并停车。
"""
from __future__ import annotations

import time


class BridgeLoop:
    def __init__(self, api, executor, watchdog_s: float = 2.0):
        self.api = api
        self.executor = executor
        self.watchdog_s = watchdog_s
        self.current_id: str | None = None
        self.reported_id: str | None = None
        self.last_ok = time.monotonic()

    def _drop(self):
        if self.current_id is not None:
            self.executor.cancel()
            self.current_id = None

    def tick(self) -> None:
        try:
            data = self.api.get("robot/action")
            if not data.get("ok"):
                raise OSError(data.get("message", "bad response"))
            self.last_ok = time.monotonic()
        except (OSError, ValueError):
            if time.monotonic() - self.last_ok > self.watchdog_s:
                self._drop()
            return
        action = data.get("action")
        if data.get("navMode") != "external" or data.get("estop"):
            action = None
        action_id = action["actionId"] if action else None
        if action_id != self.current_id:
            self._drop()
            if action and action_id != self.reported_id:
                self.current_id = action_id
                self.executor.start(action)
        if self.current_id is None:
            return
        result = self.executor.poll()
        if result is not None:
            try:
                self.api.post("robot/action-result", {"action_id": self.current_id, **result})
                self.reported_id = self.current_id
                self.current_id = None
            except (OSError, ValueError):
                pass  # 下个周期重发
