"""BleakBandSource: 用 bleak 订阅标准 GATT 通知(0x2A37 心率 / 0x2A5E 血氧 / 0x2A19 电量), 解析后交给 SampleMerger。

- bleak 延迟导入: 未安装时给出清楚的中文报错并指明 pip install bleak; backend 可注入假后端(FakeBleakClient)做无蓝牙单测。
- 本机没有蓝牙、也没装 bleak: 本文件只经过静态自查 + 假后端单测, 真机再验(见 README)。
- 运行模型: bleak 是异步库, 需要事件循环。rclpy 节点里 spin 占着主线程, 所以用 start() 在守护线程里
  asyncio.run(run())。BLE 回调(事件循环线程)与发布定时器(rclpy 线程)都访问 SampleMerger(内部有锁)。
- 适配器只负责"把字段交给 merger"; 按固定周期取 sample() 发布是节点的事。
"""
from __future__ import annotations

import asyncio
import functools
import time
from typing import Any, Callable, Protocol

from . import gatt
from .band_source import BandSource, SampleMerger


def import_bleak_client(address: str) -> Any:
    """延迟导入 bleak 并构造客户端(目标机 Ubuntu 22.04 需 pip install bleak; 本机无蓝牙也没有装)。"""
    try:
        from bleak import BleakClient  # noqa: E402  延迟导入是刻意的
    except ImportError as err:
        raise ModuleNotFoundError(f"未安装或无法导入 bleak(蓝牙 LE 库): {err}。请在目标机执行 pip install bleak; "
                                  "无蓝牙的机器请改用 source:=fake") from err
    return BleakClient(address)


class BleClient(Protocol):
    """适配器用到的 bleak BleakClient 子集(bleak ≥ 0.19 的接口); 注入的假后端只需实现这些。"""

    async def connect(self) -> None: ...

    async def disconnect(self) -> None: ...

    async def start_notify(self, char: Any, callback: Callable[[Any, bytearray], None]) -> None: ...

    async def stop_notify(self, char: Any) -> None: ...

    async def read_gatt_char(self, char: Any) -> bytearray: ...

    @property
    def is_connected(self) -> bool: ...

    @property
    def services(self) -> Any: ...


# 字段 → (特征 UUID, 解析函数, 日志名)
_SUBSCRIPTIONS = (
    ("hr", gatt.HEART_RATE_MEASUREMENT_UUID, gatt.parse_heart_rate, "心率 0x2A37"),
    ("spo2", gatt.PULSE_OXIMETRY_MEASUREMENT_UUID, gatt.parse_pulse_oximetry, "血氧 0x2A5E"),
    ("battery", gatt.BATTERY_LEVEL_UUID, gatt.parse_battery_level, "电量 0x2A19"),
)
_PARSERS = {field: parse for field, _, parse, _ in _SUBSCRIPTIONS}  # 通知回调按字段分发到解析函数


class BleakBandSource(BandSource):
    """标准 GATT 手环数据源。backend 默认为真实 bleak(连接时才导入), 单测注入 FakeBleakClient。

    stale_s: 合并器的超时阈值(与后端"10 s 无数据按离线"一致);
    poll_s: 检查连接是否还在的周期; retry_s / max_retry_s: 断线重连退避的起止间隔;
    battery_poll_s: 主动重读电量的周期(电量 notify 通常只在变化时才发)。
    """

    def __init__(self, address: str, device_id: str, backend: BleClient | None = None, stale_s: float = 10.0, *,
                 poll_s: float = 1.0, retry_s: float = 2.0, max_retry_s: float = 60.0, battery_poll_s: float = 300.0,
                 battery_stale_s: float = 3600.0, on_field: Callable[[str, float | bool | None, float], None] | None = None,
                 log: Callable[[str], None] | None = None):
        if not address:
            raise ValueError("必须提供手环蓝牙地址 address(MAC 地址)")
        super().__init__(SampleMerger(device_id, stale_s, battery_stale_s), on_field=on_field, log=log)
        self.address = address
        self.backend = backend  # None → 真实 bleak(连接时才导入)
        self.client: BleClient | None = None
        self.subscribed: set[str] = set()  # 本次连接已成功订阅的字段
        self.missing: set[str] = set()     # 手环没有提供(或订阅失败)的标准特征
        self.poll_s = poll_s
        self.retry_s = retry_s
        self.max_retry_s = max_retry_s
        self.battery_poll_s = battery_poll_s
        self._bad_frames: dict[str, int] = {}

    # ---- 长驻任务 ----
    async def run(self) -> None:
        """连接 → 订阅 → 保活; 断开后按退避重连, 直到 stop()。任何异常都在这里兜住(记日志 + 标记离线), 不向外抛。"""
        self._begin()
        retry = self.retry_s
        while not self._stopping.is_set() and not self._stop_evt.is_set():
            try:
                await self._session()
                retry = self.retry_s  # 会话曾建立: 退避复位
            except asyncio.CancelledError:
                raise
            except ImportError as err:  # bleak 未安装: 重试没有意义
                self.log(f"错误: {err}")
                break
            except Exception as err:  # BLE 连接失败 / 断开 / 超时等, 全部按"离线 + 重连"处理
                self.log(f"蓝牙连接失败或中断: {err!r}")
            self.merger.link(False)
            if await self._sleep(retry):
                break
            retry = min(retry * 2, self.max_retry_s)
        self.merger.link(False)

    async def connect(self) -> None:
        """一次性连接 + 订阅 + 读电量(不自动重连; 长驻请用 run() / start())。失败时标记离线并把异常抛给调用方。"""
        client = self._new_client()
        self.client = client
        try:
            await client.connect()
            self.merger.link(True)  # 先标记在线, 通知一到就生效; 之后任何失败都在下面统一按离线处理
            self.subscribed, self.missing = await self._subscribe(client)
            await self._read_battery(client)
        except BaseException:
            self.merger.link(False)
            await self._safe_disconnect(client)
            raise

    async def disconnect(self) -> None:
        self.merger.link(False)
        if self.client is not None:
            await self._safe_disconnect(self.client)

    # ---- 内部 ----
    def _new_client(self) -> BleClient:
        return self.backend if self.backend is not None else import_bleak_client(self.address)

    async def _session(self) -> None:
        """一次完整的连接会话; 返回表示 stop() 被调用, 抛异常表示连接失败或断开。"""
        client = self._new_client()
        self.client = client
        await client.connect()
        self.merger.link(True)  # 先标记在线, 通知一到就生效; 之后失败由 run() 按离线处理
        try:
            self.subscribed, self.missing = await self._subscribe(client)
            await self._read_battery(client)
            self.log(f"已连接 {self.address}(手环 {self.device_id}): 已订阅 [{' '.join(sorted(self.subscribed)) or '无'}]"
                     + (f"; 手环未提供标准特征: {' '.join(sorted(self.missing))}(需要厂商私有协议, 本适配器只支持标准 GATT)" if self.missing else ""))
            next_battery = time.monotonic() + self.battery_poll_s
            while not self._stopping.is_set() and not self._stop_evt.is_set():
                if not self._is_connected(client):
                    raise ConnectionError("连接已断开")
                if time.monotonic() >= next_battery:
                    await self._read_battery(client)
                    next_battery = time.monotonic() + self.battery_poll_s
                if await self._sleep(self.poll_s):
                    break
        finally:
            await self._safe_disconnect(client)

    async def _subscribe(self, client: BleClient) -> tuple[set[str], set[str]]:
        """订阅三个标准特征; 手环没有的特征跳过并说明, 单个特征订阅失败不影响其它字段。"""
        subscribed, missing = set(), set()
        for field, uuid, _, label in _SUBSCRIPTIONS:
            char = self._find_characteristic(client, uuid)
            if char is None:
                missing.add(field)
                self.log(f"手环未提供标准特征 {label}: 该字段无法获取")
                continue
            try:
                await client.start_notify(char, functools.partial(self._on_notify, field))
                subscribed.add(field)
            except Exception as err:
                missing.add(field)
                self.log(f"订阅 {label} 失败: {err!r}")
        return subscribed, missing

    def _on_notify(self, field: str, _sender: Any, data: bytearray) -> None:
        """bleak 通知回调: 在事件循环线程里被同步调用。解析失败只记日志, 绝不抛出(否则会伤到事件循环)。"""
        raw = bytes(data)
        try:
            parsed = _PARSERS[field](raw)
            reason = "数据非法或长度不足"
        except Exception as err:  # 解析函数对非法数据返回 None, 这里是兜底
            parsed, reason = None, f"解析异常 {err!r}"
        if parsed is None:
            self._log_bad_frame(field, f"{reason}: {raw.hex()}")
            return
        now = time.monotonic()
        if field == "hr":
            self.on_field("hr", parsed.hr, now)
            if parsed.wearing is not None:  # 传感器不支持接触检测时不更新, merger 用默认值 True
                self.on_field("wearing", parsed.wearing, now)
        elif field == "spo2":  # PLX 同时带脉率; 手环若没有标准心率特征, 脉率就是心率
            self.on_field("spo2", parsed.spo2, now)
            if parsed.pulse is not None:
                self.on_field("hr", parsed.pulse, now)
        else:
            self.on_field("battery", parsed, now)

    def _log_bad_frame(self, field: str, reason: str) -> None:
        """坏帧只打第 1 次与每第 100 次, 避免坏设备 1 Hz 刷屏。"""
        count = self._bad_frames[field] = self._bad_frames.get(field, 0) + 1
        if count == 1 or count % 100 == 0:
            self.log(f"{field} 通知{reason}(累计 {count} 次, 已忽略)")

    async def _read_battery(self, client: BleClient) -> None:
        """主动读一次电量: 电量 notify 通常只在变化时才发, 刚连上时必须主动读, 否则要等到下次变化才有值。"""
        char = self._find_characteristic(client, gatt.BATTERY_LEVEL_UUID)
        if char is None:
            return
        try:
            level = gatt.parse_battery_level(bytes(await client.read_gatt_char(char)))
        except Exception as err:
            self.log(f"读取电量失败: {err!r}")
            return
        if level is None:
            self.log("电量数据非法, 已忽略")
            return
        self.on_field("battery", level, time.monotonic())

    @staticmethod
    def _find_characteristic(client: BleClient, uuid: str) -> Any:
        """在已发现的服务表里按 UUID 找特征(bleak ≥ 0.19: client.services.get_characteristic 找不到返回 None)。"""
        try:
            return client.services.get_characteristic(uuid)
        except (AttributeError, KeyError, TypeError, ValueError):  # 旧版 API / 服务表为空
            return None

    @staticmethod
    def _is_connected(client: BleClient) -> bool:
        try:
            return bool(client.is_connected)
        except Exception:
            return False

    @staticmethod
    async def _safe_disconnect(client: BleClient) -> None:
        try:
            await client.disconnect()
        except Exception:
            pass  # 早已断开 / 后端异常: 忽略, 下次重连
