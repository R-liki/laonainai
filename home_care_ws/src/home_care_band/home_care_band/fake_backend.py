"""FakeBleakClient: 无蓝牙单测用的"假后端"。模拟 GATT 服务/特征表与 notify 回调, 接口对齐 bleak 的 BleakClient 子集
(connect / disconnect / start_notify / stop_notify / read_gatt_char / is_connected / services)。
另含构造 0x2A37 / 0x2A5E / 0x2A19 原始字节包的辅助函数, 供单测与演示使用。不依赖 bleak。
"""
from __future__ import annotations

import math
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Callable, Sequence

from . import gatt

# 特征 UUID → (所属服务 UUID, 属性), 构成假设备的 GATT 服务表(与标准 GATT 一致)
_CHAR_TABLE = {
    gatt.HEART_RATE_MEASUREMENT_UUID: (gatt.HEART_RATE_SERVICE_UUID, "notify"),
    gatt.PULSE_OXIMETRY_MEASUREMENT_UUID: (gatt.PULSE_OXIMETER_SERVICE_UUID, "notify"),
    gatt.BATTERY_LEVEL_UUID: (gatt.BATTERY_SERVICE_UUID, "read-notify"),
}
DEFAULT_CHARS = tuple(_CHAR_TABLE)  # 默认三个标准特征都有


def _key_of(spec) -> str:
    """UUID 字符串 / SIG 分配号(整数) → 规范化的小写 128 位字符串。"""
    return gatt.expand_uuid(spec) if isinstance(spec, int) else gatt.normalize_uuid(spec)


class FakeCharacteristic:
    def __init__(self, uuid: str, service: str, properties: str):
        self.uuid = uuid
        self.service = service
        self.properties = properties


class FakeServices:
    """对齐 bleak 的 client.services: get_service(uuid) / get_characteristic(uuid), 查不到返回 None。
    参数可为 UUID 字符串、SIG 分配号或特征对象。"""

    def __init__(self, chars: Sequence[str] | None = None):
        self.characteristics = {_key_of(c): FakeCharacteristic(_key_of(c), *_CHAR_TABLE.get(_key_of(c), ("", "notify")))
                                for c in (DEFAULT_CHARS if chars is None else chars)}

    def get_characteristic(self, spec) -> FakeCharacteristic | None:
        if isinstance(spec, FakeCharacteristic):
            return self.characteristics.get(spec.uuid)
        return self.characteristics.get(_key_of(spec))

    def get_service(self, spec) -> str | None:
        """服务(SIG 分配号或 UUID) → 有属于它的特征时返回服务 UUID, 否则 None。"""
        service = _key_of(spec)
        return next((c.service for c in self.characteristics.values() if c.service == service), None)


class FakeBleakClient:
    """假 bleak 客户端。push(uuid, bytes) 触发订阅回调(同步, 与 bleak 一致: 回调在事件循环线程里被同步调用);
    drop() 模拟断连(走出范围/关机), 之后可以再 connect() 模拟回连; log 记录全部操作。"""

    def __init__(self, address: str = "FAKE:AA:BB:CC:DD:EE", chars: Sequence[str] | None = None, battery_level: int = 85):
        if not 0 <= battery_level <= 100:
            raise ValueError("电量 0-100")
        self.address = address
        self.services = FakeServices(chars)
        self.log: list[str] = []
        self._connected = False
        self._callbacks: dict[str, list[Callable]] = {}
        self._battery_level = battery_level

    @property
    def is_connected(self) -> bool:
        return self._connected

    @property
    def battery_level(self) -> int:
        """read_gatt_char 读到的电量值(相当于手环当前电量)。"""
        return self._battery_level

    def set_battery(self, pct: int) -> None:
        """改手环电量(0-100); 需要通知时由测试自己 push 电量特征。"""
        if not 0 <= pct <= 100:
            raise ValueError("电量 0-100")
        self._battery_level = pct

    async def connect(self) -> None:
        self._connected = True
        self.log.append("connect")

    async def disconnect(self) -> None:
        self._connected = False
        self._callbacks.clear()
        self.log.append("disconnect")

    def _key(self, char) -> str:
        key = _key_of(char)
        if key not in self.services.characteristics:
            raise ValueError(f"特征不存在: {char}")
        return key

    async def start_notify(self, char, callback) -> None:
        if not self._connected:
            raise ConnectionError("尚未连接")
        key = self._key(char)
        self._callbacks.setdefault(key, []).append(callback)
        self.log.append(f"notify {key}")

    async def stop_notify(self, char) -> None:
        self._callbacks.pop(self._key(char), None)
        self.log.append(f"stop {self._key(char)}")

    async def read_gatt_char(self, char) -> bytearray:
        if not self._connected:
            raise ConnectionError("尚未连接")
        key = self._key(char)
        if key != gatt.BATTERY_LEVEL_UUID:
            raise ValueError(f"该特征不支持读取: {key}")
        self.log.append(f"read {key}")
        return bytearray([self._battery_level])

    def push(self, uuid, data: bytes) -> int:
        """设备发通知: 同步触发该特征的全部订阅回调, 返回回调个数; 未连接或未订阅则丢弃(记入 log)。"""
        key = gatt.normalize_uuid(uuid)
        if not self._connected:
            self.log.append(f"lost(not connected) {key}")
            return 0
        callbacks = list(self._callbacks.get(key, []))
        if not callbacks:
            self.log.append(f"ignored(no subscription) {key}")
            return 0
        payload = bytearray(data)
        for callback in callbacks:
            callback(self.services.get_characteristic(key), payload)
        self.log.append(f"push {key} {payload.hex()}")
        return len(callbacks)

    def drop(self) -> None:
        """模拟断连: 清空订阅(与真实断连一致: 之后不再有回调), 可再 connect() 模拟回连。"""
        self._connected = False
        self._callbacks.clear()
        self.log.append("drop")


# ---- 构造原始字节包 ----
def encode_sfloat(value: float) -> int:
    """数值 → 16 位 SFLOAT 的原始位表示: 高 4 位有符号指数(基数 10, -8..7) + 低 12 位有符号尾数(-2045..2045)。
    精度放不下时逐位舍入; 非有限值 → 0x07FF(NaN)。"""
    if not math.isfinite(value):
        return gatt.SFLOAT_NAN
    d = Decimal(str(value))
    while True:
        sign, digits, exponent = d.as_tuple()
        mantissa = (-1 if sign else 1) * int("".join(map(str, digits)) or "0")
        if -2045 <= mantissa <= 2045:  # 指数 0 下的 ±2046..±2048 是特殊值, 不能用
            break
        d = d.quantize(Decimal(1).scaleb(exponent + 1), rounding=ROUND_HALF_EVEN)  # 退掉一位最低位
    if mantissa == 0:
        return 0
    if not -8 <= exponent <= 7:
        raise ValueError(f"{value} 无法用 SFLOAT 表示")
    return ((exponent & 0xF) << 12) | (mantissa & 0x0FFF)


def _sfloat_word(value) -> int:
    if value is None:
        return gatt.SFLOAT_NAN  # None → NaN
    if isinstance(value, int) and value in gatt.SFLOAT_SPECIALS:
        return value  # 直接给原始特殊值(NRes / ±INF / 保留)
    return encode_sfloat(value)


def hr_bytes(hr: int, uint16: bool = False, contact: int = 0b11, energy: int | None = None, rr: Sequence[int] | None = None) -> bytes:
    """构造 0x2A37。bit0 = uint16 心率; bit1-2 = 接触状态(0b11 已佩戴 / 0b10 未佩戴 / 0b00、0b01 不支持);
    energy = Energy Expended(uint16 kJ); rr = RR 间期列表(uint16, 1/1024 s)。"""
    if not 0 <= hr <= (0xFFFF if uint16 else 0xFF):
        raise ValueError("心率超出范围")
    flags = (1 if uint16 else 0) | ((contact & 0b11) << 1) | (8 if energy is not None else 0) | (16 if rr else 0)
    body = hr.to_bytes(2 if uint16 else 1, "little")
    if energy is not None:
        body += energy.to_bytes(2, "little")
    for interval in rr or []:
        body += interval.to_bytes(2, "little")
    return bytes([flags]) + body


def plx_bytes(spo2, pulse, fast=None, slow=None, status: bool = False, device_status: bool = False, pai=None) -> bytes:
    """构造 0x2A5E(PLX Continuous Measurement, 按 SIG Pulse Oximeter Service 1.0.1)。
    SpO2 / 脉率恒为 2 字节 SFLOAT, 可为数值、None(NaN)或原始特殊值; flags 只表示可选字段是否存在:
    bit0 = 带 SpO2PR-Fast(fast=(spo2, pulse)), bit1 = 带 SpO2PR-Slow, bit2 = 带 Measurement Status(16 位),
    bit3 = 带 Device and Sensor Status(24 位), bit4 = 带 Pulse Amplitude Index(SFLOAT)。"""
    def num(value) -> bytes:
        return _sfloat_word(value).to_bytes(2, "little")

    body = num(spo2) + num(pulse)
    if fast is not None:
        body += num(fast[0]) + num(fast[1])
    if slow is not None:
        body += num(slow[0]) + num(slow[1])
    if status:
        body += b"\x00\x00"
    if device_status:
        body += b"\x00\x00\x00"
    if pai is not None:
        body += num(pai)
    flags = (1 if fast is not None else 0) | (2 if slow is not None else 0) | (4 if status else 0) | (8 if device_status else 0) | (16 if pai is not None else 0)
    return bytes([flags]) + body


def battery_bytes(pct: int) -> bytes:
    """构造 0x2A19(uint8 百分比)。"""
    if not isinstance(pct, int) or not 0 <= pct <= 255:
        raise ValueError("电量必须是 0-255 的整数")
    return bytes([pct])
