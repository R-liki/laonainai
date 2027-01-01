"""BandSource 抽象接口 + SampleMerger(合并心率/血氧/电量, 超时 → None / offline) + BandSample 与 ingest JSON。

不依赖 rclpy / bleak / asyncio, 可在本机单测。隐私边界: 样本只带设备编号(A01/A02), 不携带姓名, 也不需要。
后端契约(/api/bracelet/ingest, strict schema): 恰好 device_id / hr / spo2 / battery / link_state / wearing 六个字段。
"""
from __future__ import annotations

import asyncio
import sys
import threading
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Callable

DEVICE_IDS = ("A01", "A02")  # 后端只接受这两个设备编号
LINK_ONLINE = "online"
LINK_OFFLINE = "offline"
INGEST_FIELDS = ("device_id", "hr", "spo2", "battery", "link_state", "wearing")
BATTERY_UNKNOWN = 100.0  # 电量未知时上报的保守值: 后端要求 battery 是 0-100 的数字(不能 null), 报 100 不会误报"电量低"

FieldCallback = Callable[[str, "float | bool | None", float], None]


def _default_log(msg: str) -> None:
    print(f"[home_care_band] {msg}", file=sys.stderr, flush=True)


def _within(value, low: float, high: float) -> float | None:
    """只放行 low ≤ value ≤ high 的数值; None / NaN / 越界 → None。
    不做裁剪: 裁剪会把 400 bpm 伪装成 300, 可能在后端触发(假的)"心率过快"告警, 不如如实报"无数值"。"""
    if value is None or not low <= value <= high:  # 与 NaN 的比较恒为 False
        return None
    return float(value)


@dataclass
class BandSample:
    """某一时刻的合并结果。ts 是本机单调时钟, 只用于本地判断, 不上报(ingest 是 strict schema)。"""
    ts: float
    device_id: str
    hr: float | None
    spo2: float | None
    battery: float | None
    link_state: str
    wearing: bool

    def to_ingest_json(self) -> dict:
        """/api/bracelet/ingest 的请求体(dict, 由调用方 json.dumps)。恰好这 6 个字段, 不带 ts;
        越界读数按 null 上报; battery 未知时用 BATTERY_UNKNOWN 顶替(后端不接受 null)。"""
        battery = _within(self.battery, 0, 100)
        return {
            "device_id": self.device_id,
            "hr": _within(self.hr, 0, 300),
            "spo2": _within(self.spo2, 0, 100),
            "battery": BATTERY_UNKNOWN if battery is None else battery,
            "link_state": LINK_ONLINE if self.link_state == LINK_ONLINE else LINK_OFFLINE,
            "wearing": bool(self.wearing),
        }


class SampleMerger:
    """把不同来源、不同节奏的字段更新合并成一份样本。线程安全(BLE 回调线程写, 发布定时器读)。

    - update(field, value, now): 记录某字段的最新值; value=None 表示"该字段当前无数值"(如 PLX 的 NaN), 同样刷新时间戳。
    - link(connected, now):     连接状态变化时调用; 重新连接时清掉上一次连接的心率/血氧/佩戴(电量变化慢, 保留)。
    - sample(now):
        hr / spo2 超过 stale_s 没更新 → None; battery 超过 battery_stale_s 没更新 → None
        (电量的 notify 通常只在变化时才发, 不能按 10 s 判过期, 否则真低电量永远报不上去)。
        offline 的判定: 未连接; 或虽已连接但超过 stale_s 没有任何字段更新(连接后先给 stale_s 的宽限)。
        offline 样本的 hr / spo2 一律 None, wearing 回到默认值。
    - wearing: 是"状态"而非"测量值", 保持最后一次接触位, 直到下次更新或重新连接;
      HR 传感器不支持接触检测(或手环没有 HRM)时默认 wearing_default=True。
    """

    FIELDS = ("hr", "spo2", "battery")  # 数值字段: 各自按时间戳判断是否过期
    VITAL_FIELDS = ("hr", "spo2")       # 按 stale_s 判过期; offline 时一律 None

    def __init__(self, device_id: str, stale_s: float = 10.0, battery_stale_s: float = 3600.0, wearing_default: bool = True):
        if stale_s <= 0 or battery_stale_s <= 0:
            raise ValueError("超时阈值必须为正数")
        self.device_id = device_id
        self.stale_s = stale_s
        self.battery_stale_s = battery_stale_s
        self.wearing_default = bool(wearing_default)
        self._lock = threading.Lock()
        self._values: dict[str, float | bool | None] = {}
        self._ts: dict[str, float] = {}
        self._connected = False
        self._link_ts: float | None = None  # 最近一次 link() 的时间
        self._rx_ts: float | None = None    # 最近一次 update() 的时间

    def update(self, field: str, value: float | bool | None, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        with self._lock:
            if field not in self.FIELDS and field != "wearing":
                raise ValueError(f"未知字段: {field!r}")
            self._values[field] = value
            self._ts[field] = now
            self._rx_ts = now

    def link(self, connected: bool, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        with self._lock:
            if connected != self._connected:  # 状态翻转: 不沿用上一次连接的读数
                for field in ("hr", "spo2", "wearing"):
                    self._values.pop(field, None)
                    self._ts.pop(field, None)
            self._connected = connected
            self._link_ts = now

    def _fresh(self, field: str, now: float, limit: float):
        ts = self._ts.get(field)
        return None if ts is None or now - ts > limit else self._values.get(field)

    def sample(self, now: float | None = None) -> BandSample:
        now = time.monotonic() if now is None else now
        with self._lock:
            activity = [t for t in (self._rx_ts, self._link_ts) if t is not None]
            online = self._connected and bool(activity) and now - max(activity) <= self.stale_s
            return BandSample(
                ts=now, device_id=self.device_id,
                hr=self._fresh("hr", now, self.stale_s) if online else None,
                spo2=self._fresh("spo2", now, self.stale_s) if online else None,
                battery=self._fresh("battery", now, self.battery_stale_s),  # 电量与在线与否无关: 保留最后读数
                link_state=LINK_ONLINE if online else LINK_OFFLINE,
                wearing=self._values.get("wearing", self.wearing_default) if online else self.wearing_default,
            )


class BandSource(ABC):
    """手环数据源接口(BLE 适配器与假数据源都实现它, 节点只依赖这个接口)。

    实现类的职责: 拿到读数后调 on_field(field, value, ts) 交给 SampleMerger, 连接状态变化时调 merger.link();
    不关心发布频率与后端。节点(或测试)按固定周期调 sample() 取合并结果。
    connect()/disconnect()/run() 是协程: run() 是带自动重连的长驻任务; start()/stop() 把它放到守护线程里跑。
    """

    def __init__(self, merger: SampleMerger, *, on_field: FieldCallback | None = None, log: Callable[[str], None] | None = None):
        self.merger = merger
        self.on_field = on_field or merger.update
        self.device_id = merger.device_id
        self.log = log or _default_log
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_evt: asyncio.Event | None = None
        self._stopping = threading.Event()  # 跨线程的停止标志
        self._ready = threading.Event()     # run() 已在事件循环里就绪

    def sample(self, now: float | None = None) -> BandSample:
        return self.merger.sample(now)

    @abstractmethod
    async def connect(self) -> None: ...

    @abstractmethod
    async def disconnect(self) -> None: ...

    @abstractmethod
    async def run(self) -> None: ...

    # ---- 线程封装(节点用): rclpy.spin 占着主线程, 而 bleak 需要事件循环 → 后台线程里 asyncio.run(run()) ----
    def _begin(self) -> None:
        """run() 开头调用: 绑定当前事件循环并建立本循环的停止事件(3.10/3.11 的 Event 会绑定循环, 不能跨 start() 复用)。"""
        self._loop = asyncio.get_running_loop()
        self._stop_evt = asyncio.Event()
        self._ready.set()

    async def _sleep(self, seconds: float) -> bool:
        """可被 stop() 立即唤醒的 sleep; 返回 True 表示应当停止。"""
        if self._stopping.is_set():
            return True
        try:
            await asyncio.wait_for(self._stop_evt.wait(), timeout=seconds)
            return True
        except asyncio.TimeoutError:
            return self._stopping.is_set()

    def start(self) -> None:
        """在守护线程里用自己的事件循环跑 run()(线程还活着时不重复起)。"""
        if self._thread is not None and self._thread.is_alive():
            return
        self._stopping.clear()
        self._ready.clear()
        self._loop, self._stop_evt = None, None
        self._thread = threading.Thread(target=self._thread_main, name=f"band-source-{self.device_id}", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        """请求 run() 退出并等待线程结束(超时也不强杀: 线程是守护线程, 进程退出时自然结束)。"""
        self._stopping.set()
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            self._ready.wait(2.0)  # 等 run() 建好停止事件, 再唤醒它
            if self._loop is not None and self._stop_evt is not None:
                try:
                    self._loop.call_soon_threadsafe(self._stop_evt.set)
                except RuntimeError:
                    pass  # 事件循环已经关闭
            thread.join(timeout)
        self.merger.link(False)

    def _thread_main(self) -> None:
        try:
            asyncio.run(self.run())
        except Exception as err:  # run() 自己兜住所有异常, 这里是最后防线
            self.log(f"数据源线程异常退出: {err!r}")
        finally:
            self.merger.link(False)
