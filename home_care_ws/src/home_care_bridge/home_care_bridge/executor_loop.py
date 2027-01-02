"""动作同步循环: 后端是大脑, 执行器是身体。不依赖 rclpy, 可直接对真实服务器测试。

执行器接口: start(action) / cancel() / poll() -> None 或 {"success": bool, ...}
安全规则: 动作变化/取消/急停时先 cancel 再执行; 后端失联超过 watchdog_s 立即取消并停车。
上报规则: action-result 只有被后端确认(ok)才算消费; 发送失败/超时/非 JSON 时清掉 reported_id
与当前动作, 等后端仍返回同一 actionId 时重新派发, 并做指数退避避免每个周期都重发。
"""
from __future__ import annotations

import time

# 后端明确拒绝(动作已过期/已取消/参数不合法)时重发同一动作也不会成功, 直接视为已消费
PERMANENT_REJECT_CODES = frozenset({"stale", "invalid", "conflict", "privacy"})


class BridgeLoop:
    def __init__(self, api, executor, watchdog_s: float = 2.0, backoff_base_s: float = 0.25, backoff_max_s: float = 2.0):
        self.api = api
        self.executor = executor
        self.watchdog_s = watchdog_s
        self.backoff_base_s = backoff_base_s
        self.backoff_max_s = backoff_max_s
        self.current_id: str | None = None
        self.reported_id: str | None = None
        self.post_failures = 0
        self.retry_at = 0.0
        self.backoff_id: str | None = None
        self.last_ok = time.monotonic()

    def _drop(self):
        if self.current_id is not None:
            self.executor.cancel()
            self.current_id = None

    def _post_failed(self, action_id: str, now: float) -> None:
        self.post_failures += 1
        delay = min(self.backoff_max_s, self.backoff_base_s * (2 ** (self.post_failures - 1)))
        self.retry_at = now + delay
        self.backoff_id = action_id
        self.reported_id = None
        self._drop()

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
            # 同一 actionId 上报失败后按退避等待; 新动作不受旧退避阻塞
            blocked = action_id is not None and action_id == self.backoff_id and time.monotonic() < self.retry_at
            if action and action_id != self.reported_id and not blocked:
                self.current_id = action_id
                self.executor.start(action)
        if self.current_id is None:
            return
        result = self.executor.poll()
        if result is not None:
            failed_id = self.current_id
            try:
                res = self.api.post("robot/action-result", {"action_id": failed_id, **result})
                if not isinstance(res, dict):
                    raise ValueError("action-result 响应不是对象")
                if res.get("ok") is not True and res.get("code") not in PERMANENT_REJECT_CODES:
                    raise OSError(str(res.get("message") or "action-result 被拒绝"))
            except (OSError, ValueError):
                self._post_failed(failed_id, time.monotonic())
                return
            self.reported_id = failed_id
            self.current_id = None
            self.post_failures = 0
            self.retry_at = 0.0
            self.backoff_id = None
