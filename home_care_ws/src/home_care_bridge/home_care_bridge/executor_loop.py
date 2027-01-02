"""动作同步循环: 后端是大脑, 执行器是身体。不依赖 rclpy, 可直接对真实服务器测试。

执行器接口: start(action) / cancel() / poll() -> None 或 {"success": bool, ...}
安全规则: 动作变化/取消/急停时先 cancel 再执行; 后端失联超过 watchdog_s 立即取消并停车。

两种用法:
  - api 模式(默认): tick 里同步 GET /api/robot/action、同步 POST action-result —— 假执行器脚本 / 单测用, 不需要线程。
  - feed + poster 模式(F7, 桥接节点用): HTTP 全部在后台线程里做, tick 只读 feed 的快照、只往 poster 投递,
    rclpy 的执行器线程永不被 HTTP 阻塞(以前后端一慢, 2 s 超时会把 1 Hz 的手环消息排成队, 看门狗也被拖慢)。
    循环状态只在 tick 里变更: poster 的回执走线程安全的 acks 队列, 由 tick 取出。
"""
from __future__ import annotations

import queue
import time


class BridgeLoop:
    def __init__(self, api, executor, watchdog_s: float = 2.0, feed=None, poster=None):
        self.api = api
        self.executor = executor
        self.watchdog_s = watchdog_s
        self.feed = feed
        self.poster = poster
        self.acks: queue.Queue = queue.Queue()  # poster 线程 -> tick: True/False = action-result 是否送达
        self.pending_result: dict | None = None  # 已产生、还没被后端确认的 action-result
        self.in_flight = False  # pending_result 已投递给 poster, 等回执
        self.in_flight_ref: dict | None = None  # 已投递出去的那份结果(按对象身份): 回执只认它, 防止旧回执记到新结果头上
        self.current_id: str | None = None
        self.reported_id: str | None = None
        self.last_ok = time.monotonic()

    def _drop(self):
        if self.current_id is not None:
            self.executor.cancel()
            self.current_id = None
        self.pending_result = None

    def _latest_action(self) -> dict | None:
        """本次 tick 用的 robot/action 数据; None = 后端失联超过 watchdog_s。"""
        if self.feed is not None:
            data = self.feed.latest()
            return data if data is not None and self.feed.age() <= self.watchdog_s else None
        try:
            data = self.api.get("robot/action")
            if not data.get("ok"):
                raise OSError(data.get("message", "bad response"))
            self.last_ok = time.monotonic()
        except (OSError, ValueError):
            return None if time.monotonic() - self.last_ok > self.watchdog_s else False  # False = 这次没拿到, 但还没过看门狗
        return data

    def tick(self) -> None:
        data = self._latest_action()
        if data is None:
            self._drop()  # 后端失联超过 watchdog_s: 立即取消并停车
            return
        self._collect_acks()
        if data is False:
            return  # 短暂失败: 维持现状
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
        if self.pending_result is not None:
            self._resend_pending()  # 上一个结果还没送达: 不开始新动作、不重复 poll
            return
        result = self.executor.poll()
        if result is not None:
            self.pending_result = {"action_id": self.current_id, **result}
            self._resend_pending()

    def _resend_pending(self) -> None:
        if self.poster is None:  # api 模式: 同步发送, 失败留到下个周期
            try:
                self.api.post("robot/action-result", self.pending_result)
                self.reported_id = self.pending_result["action_id"]
                self.current_id = None
                self.pending_result = None
            except (OSError, ValueError):
                pass
            return
        if self.in_flight:
            return
        # 队列满: 没投出去(不会有回执), 不能置 in_flight —— 否则会等一个永远不来的回执, 之后再投不出去; 下个周期重试
        if not self.poster.post("robot/action-result", self.pending_result, on_done=self.acks.put):
            return
        self.in_flight, self.in_flight_ref = True, self.pending_result

    def _collect_acks(self) -> None:
        while True:
            try:
                ok = self.acks.get_nowait()
            except queue.Empty:
                return
            self.in_flight = False
            # 失败(后端没确认 / 超时): 保留 pending, 下个周期重发。
            # 成功的回执只结束"当时投递的那一份": 若它已被 _drop 清掉(pending 是新 poll 出来的另一份), 这份新结果仍要自己发一次
            if ok and self.pending_result is not None and self.pending_result is self.in_flight_ref:
                self.reported_id = self.pending_result["action_id"]
                self.current_id = None
                self.pending_result = None
