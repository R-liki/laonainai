"""标准 GATT 常量与纯解析函数(无 IO, 不依赖 bleak / rclpy), 可在本机单测。

适配范围(Bluetooth SIG 标准 GATT):
  0x180D Heart Rate Service      0x2A37 Heart Rate Measurement      → 心率 + 皮肤接触(是否佩戴)
  0x1822 Pulse Oximeter Service   0x2A5E Pulse Oximetry Measurement  → SpO2 + 脉率(连续测量)
  0x180F Battery Service          0x2A19 Battery Level               → 电量百分比
(0x2A5F 是 Pulse Oximetry Spot-check Measurement, 属于 0x1823 Spot-Check 服务, 不在本适配器范围。)

注意: 很多消费级手环并不实现标准 PLX(甚至不开放标准心率特征), 需要厂商私有协议;
      本适配器只支持标准 GATT, 私有协议不在本包范围。
解析函数遇到数据非法/长度不足时返回 None(不抛异常), 保证不会崩溃节点。
"""
from __future__ import annotations

from typing import NamedTuple

# ---- SIG 分配号(16 位) ----
HEART_RATE_SERVICE = 0x180D
HEART_RATE_MEASUREMENT = 0x2A37
PULSE_OXIMETER_SERVICE = 0x1822
PULSE_OXIMETRY_MEASUREMENT = 0x2A5E
PULSE_OX_SPOT_CHECK_SERVICE = 0x1823
BATTERY_SERVICE = 0x180F
BATTERY_LEVEL = 0x2A19

# 蓝牙 base UUID 的固定部分: 16 位分配号拼在前面就是 128 位形式
SIG_BASE_SUFFIX = "-0000-1000-8000-00805f9b34fb"

# ---- 128 位字符串(小写, 供 bleak 直接使用) ----
HEART_RATE_SERVICE_UUID = "0000180d-0000-1000-8000-00805f9b34fb"
HEART_RATE_MEASUREMENT_UUID = "00002a37-0000-1000-8000-00805f9b34fb"
PULSE_OXIMETER_SERVICE_UUID = "00001822-0000-1000-8000-00805f9b34fb"
PULSE_OXIMETRY_MEASUREMENT_UUID = "00002a5e-0000-1000-8000-00805f9b34fb"
BATTERY_SERVICE_UUID = "0000180f-0000-1000-8000-00805f9b34fb"
BATTERY_LEVEL_UUID = "00002a19-0000-1000-8000-00805f9b34fb"

# SFLOAT 特殊值(IEEE 11073-20601 / GSS): 指数 0000、尾数取极值, 没有数值意义
SFLOAT_NAN = 0x07FF
SFLOAT_SPECIALS = frozenset({0x07FF, 0x07FE, 0x0802, 0x0800, 0x0801})  # NaN / +INF / -INF / NRes / 保留
SPO2_RANGE = (0, 100)  # %, 物理可能范围; 超出视为无数值
PULSE_RANGE = (0, 300)  # bpm


def expand_uuid(short: int) -> str:
    """SIG 分配号(16/32 位整数) → 128 位小写字符串, 如 0x2A37 → 00002a37-0000-1000-8000-00805f9b34fb。"""
    if isinstance(short, bool) or not isinstance(short, int) or not 0 <= short <= 0xFFFFFFFF:
        raise ValueError(f"非法的 SIG 分配号: {short!r}")
    return f"{short:08x}{SIG_BASE_SUFFIX}"


def normalize_uuid(value) -> str:
    """UUID 字符串或特征对象(有 .uuid) → 小写字符串, 用作查找键。"""
    return str(getattr(value, "uuid", value)).strip().lower()


class HrMeasurement(NamedTuple):
    """0x2A37 的解析结果。wearing=None 表示传感器不支持接触检测, 无法判断是否佩戴。"""
    hr: float
    wearing: bool | None


class PlxMeasurement(NamedTuple):
    """0x2A5E 的解析结果。None 表示该值是 SFLOAT 特殊值或超出物理可能范围(当前无数值)。"""
    spo2: float | None
    pulse: float | None


def decode_sfloat(raw: int) -> float | None:
    """IEEE 11073-20601 的 16 位 SFLOAT: 高 4 位有符号指数(基数 10), 低 12 位有符号尾数。
    5 个特殊值(NaN / +INF / -INF / NRes / 保留)没有数值意义 → None; 负数是合法值(如 0x0B2E = -1234)。"""
    if raw in SFLOAT_SPECIALS:
        return None
    mantissa = raw & 0x0FFF
    if mantissa >= 0x0800:
        mantissa -= 0x1000
    exponent = raw >> 12
    if exponent >= 8:
        exponent -= 16
    return mantissa * 10 ** exponent if exponent >= 0 else mantissa / 10 ** -exponent


def _physical(value: float | None, low: float, high: float) -> float | None:
    """把超出物理可能范围的读数(SpO2 > 100%、负的脉率等)按无数值处理。

    0 也按无数值处理: 不少设备在没贴好皮肤 / 没拿到信号时上报 0, 而不是 NaN。活人的心率与血氧不会是 0,
    当成有效值会在后端触发假的"心率过慢 / 血氧过低"告警。
    """
    return None if value is None or value == 0 or not low <= value <= high else value


def parse_heart_rate(data: bytes) -> HrMeasurement | None:
    """0x2A37 Heart Rate Measurement → (心率 bpm, 是否佩戴); 长度不足 → None。

    第 0 字节 flags: bit0 = 心率格式(0 → uint8 在第 1 字节, 1 → uint16 小端在第 1-2 字节);
    bit1-2 = 传感器接触状态(0b11 支持且检测到接触 = 已佩戴, 0b10 支持但未接触 = 未佩戴,
    0b00/0b01 不支持判断 → wearing=None); bit3 = 其后有 Energy Expended(uint16 kJ);
    bit4 = 其后有若干 RR 间期(uint16, 1/1024 s)。Energy/RR 本项目不用, 只要长度算对即可。
    """
    if len(data) < 1:
        return None
    flags = data[0]
    width = 2 if flags & 0x01 else 1
    if len(data) < 1 + width:
        return None
    hr = int.from_bytes(data[1:1 + width], "little")
    contact = (flags >> 1) & 0b11
    return HrMeasurement(None if hr == 0 else hr, None if contact < 0b10 else contact == 0b11)  # 心率 0 = 没拿到信号


def parse_pulse_oximetry(data: bytes) -> PlxMeasurement | None:
    """0x2A5E Pulse Oximetry Measurement(连续测量) → (SpO2 %, 脉率 bpm); 长度不足 5 字节 → None。

    按 SIG Pulse Oximeter Service 1.0.1: SpO2PR-Normal 紧跟 flags, 强制存在, SpO2 与脉率恒为 2 字节 SFLOAT
    (小端), 不存在 float32 等其它格式。flags 只表示后面的可选字段是否存在, 与这两个值无关:
      bit0 = 有 SpO2PR-Fast    bit1 = 有 SpO2PR-Slow    bit2 = 有 Measurement Status(16 位)
      bit3 = 有 Device and Sensor Status(24 位)    bit4 = 有 Pulse Amplitude Index(SFLOAT)    bit5-7 保留
    字段顺序: flags → SpO2PR-Normal → [Fast] → [Slow] → [Measurement Status] → [Device and Sensor Status] → [PAI]
    可选字段一律忽略, 只取 SpO2 与脉率。
    """
    if len(data) < 5:
        return None
    spo2 = _physical(decode_sfloat(int.from_bytes(data[1:3], "little")), *SPO2_RANGE)
    pulse = _physical(decode_sfloat(int.from_bytes(data[3:5], "little")), *PULSE_RANGE)
    return PlxMeasurement(spo2, pulse)


def parse_battery_level(data: bytes) -> float | None:
    """0x2A19 Battery Level → 电量百分比(uint8, 0-100); 长度不为 1 或超出 0-100 → None。"""
    if len(data) != 1 or data[0] > 100:
        return None
    return float(data[0])
