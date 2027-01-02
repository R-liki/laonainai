"""桥接节点的后台线程(F7): HTTP 全部挪出 rclpy 的执行器线程。

以前订阅回调 / 定时器回调里直接做 HTTP(每次最长 2 s): 后端一慢, 手环读数、语音、事件转发会把手环 1 Hz 的消息排成队,
看门狗 tick 也被拖慢。现在:
  - Poster:     订阅消息的 POST(voice / bracelet/ingest / person / sim/band / health/ack)进一个 FIFO 队列, 由一个守护线程按序发送;
  - ActionFeed:  守护线程每 0.2 s GET robot/action, 结果连同"最近一次成功的时刻"留给 tick 读 —— tick 不再做 HTTP;
  - EventFeed:  守护线程拉 events?after=..., 把要转发的事件放进收件箱, 由节点定时器(执行器线程)发布。
状态变更只在执行器线程发生: ActionFeed 的快照是整体替换的字典, Poster 的完成通知走线程安全的 acks 队列。
不依赖 rclpy, 可直接对真实服务器 / 假客户端测试。
"""
from __future__ import annotations

import json
import queue
import threading
import time

_STOP = object()


class Poster:
    """FIFO 发送线程: post() 立即返回; on_done(ok) 在后台线程调用。ok = 响应是 JSON 且 ok 为真。"""

    def __init__(self, api, logger=None, name="poster"):
        self.api = api
        self.log = logger
        self._q: queue.Queue = queue.Queue(maxsize=500)
        self._thread = threading.Thread(target=self._run, name=name, daemon=True)
        self.dropped = 0
        self.sent = 0
        self.failed = 0
        self._thread.start()

    def post(self, path: str, body, on_done=None) -> bool:
        try:
            self._q.put_nowait((path, body, on_done))
            return True
        except queue.Full:  # 后端长时间不通: 丢最旧的也不合适, 宁可丢这条并计数
            self.dropped += 1
            return False

    def _run(self):
        while True:
            item = self._q.get()
            if item is _STOP:
                return
            path, body, on_done = item
            ok = False
            try:
                res = self.api.post(path, body)
                if isinstance(res, dict) and res.get("ok"):
                    self.sent += 1
                    ok = True
                elif self.log:
                    self.log.warning(f"{path}: {res.get('message') if isinstance(res, dict) else res}")
            except Exception as err:  # 后端返回意料之外的类型 / 序列化失败等都算这一条失败; 线程本身不能死(死了 on_done 永远不来)
                self.failed += 1
                if self.log:
                    self.log.error(f"{path}: {err!r}")
            if on_done:
                try:
                    on_done(ok)
                except Exception as err:  # 回调异常只记日志: 线程一死, BridgeLoop 的回执队列就再也收不到东西
                    if self.log:
                        self.log.error(f"{path}: on_done raised {err!r}")

    def close(self, timeout: float = 3.0):
        """排空后退出(最多等 timeout 秒)。队列满时让出一个位置给停止标记(丢最旧的一条并计数), 不阻塞调用方。"""
        try:
            self._q.put_nowait(_STOP)
        except queue.Full:
            self._q.get_nowait()  # 丢最旧的一条, 让出一个位置给停止标记
            self.dropped += 1
            self._q.put(_STOP)  # 位置刚腾出来; 即使被订阅回调抢先占掉, 也只等线程取走一条(线程一直在消费)
        self._thread.join(timeout=timeout)


class ActionFeed:
    """后台轮询 GET robot/action。latest() = 最近一次成功的 JSON; age() = 距最近一次成功的秒数(从没成功过 = inf)。"""

    def __init__(self, api, period: float = 0.2):
        self.api = api
        self.period = period
        self._lock = threading.Lock()
        self._data = None
        self._last_ok: float | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="action-feed", daemon=True)
        self.errors = 0

    def start(self):
        self._thread.start()

    def stop(self, timeout: float = 1.5):
        self._stop.set()
        self._thread.join(timeout=timeout)

    def _run(self):
        while not self._stop.is_set():
            try:
                data = self.api.get("robot/action")
                if not isinstance(data, dict) or not data.get("ok"):
                    raise ValueError(data.get("message", "bad response") if isinstance(data, dict) else "bad response")
                with self._lock:
                    self._data = data
                    self._last_ok = time.monotonic()
            except (OSError, ValueError):
                self.errors += 1
            self._stop.wait(self.period)

    def latest(self):
        with self._lock:
            return self._data

    def age(self) -> float:
        with self._lock:
            return float("inf") if self._last_ok is None else time.monotonic() - self._last_ok


class EventFeed:
    """后台拉 events?after=<id>, 把要转发的事件 (type, payload JSON) 按序放进收件箱; 节点定时器从收件箱取出来发布。"""

    def __init__(self, api, period: float = 0.5, inbox_maxsize: int = 200):
        self.api = api
        self.period = period
        self.inbox: queue.Queue = queue.Queue(maxsize=inbox_maxsize)
        self.after = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="event-feed", daemon=True)
        self.dropped = 0
        self.errors = 0

    def start(self):
        self._thread.start()

    def stop(self, timeout: float = 1.5):
        self._stop.set()
        self._thread.join(timeout=timeout)

    def _run(self):
        while not self._stop.is_set():
            try:
                data = self.api.get(f"events?after={self.after}")
                for ev in data.get("items", []):
                    try:  # 收件箱放 (事件类型, payload 的 JSON 字符串): 节点定时器按类型挑发布器
                        self.inbox.put_nowait((ev["type"], json.dumps(ev["payload"], ensure_ascii=False)))
                    except queue.Full:
                        self.dropped += 1
                self.after = data.get("next", self.after)
            except (OSError, ValueError, KeyError, TypeError):
                self.errors += 1
            self._stop.wait(self.period)

