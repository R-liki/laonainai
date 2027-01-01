"""gatt.py 的纯逻辑单测(不需要 ROS / bleak): 0x2A37 心率、0x2A5E 血氧、0x2A19 电量解析与 UUID 展开。
期望值按 Bluetooth SIG 规范手工推导(PLX 1.0.1 / Heart Rate Service 1.0 / IEEE 11073-20601 SFLOAT)。

    python3 -m pytest -q home_care_ws/src/home_care_band/test
"""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band import gatt  # noqa: E402


# ---- UUID ----
def test_expand_uuid_16_and_32_bit():
    assert gatt.expand_uuid(0x2A37) == "00002a37-0000-1000-8000-00805f9b34fb"
    assert gatt.expand_uuid(0x180D) == "0000180d-0000-1000-8000-00805f9b34fb"
    assert gatt.expand_uuid(0x12342A37) == "12342a37-0000-1000-8000-00805f9b34fb"  # 32 位分配号
    assert gatt.expand_uuid(0) == "00000000-0000-1000-8000-00805f9b34fb"


@pytest.mark.parametrize("bad", [-1, 0x100000000, "2a37", 10775.0, None, True])  # 越界 / 字符串 / 浮点 / None / bool
def test_expand_uuid_rejects_non_sig_numbers(bad):
    with pytest.raises(ValueError):
        gatt.expand_uuid(bad)


def test_uuid_constants_match_sig_numbers():
    for short, uuid in ((gatt.HEART_RATE_SERVICE, gatt.HEART_RATE_SERVICE_UUID), (gatt.HEART_RATE_MEASUREMENT, gatt.HEART_RATE_MEASUREMENT_UUID),
                        (gatt.PULSE_OXIMETER_SERVICE, gatt.PULSE_OXIMETER_SERVICE_UUID), (gatt.PULSE_OXIMETRY_MEASUREMENT, gatt.PULSE_OXIMETRY_MEASUREMENT_UUID),
                        (gatt.BATTERY_SERVICE, gatt.BATTERY_SERVICE_UUID), (gatt.BATTERY_LEVEL, gatt.BATTERY_LEVEL_UUID)):
        assert gatt.expand_uuid(short) == uuid == f"{short:08x}-0000-1000-8000-00805f9b34fb"


def test_plx_is_continuous_measurement_of_pulse_oximeter_service():
    assert (gatt.PULSE_OXIMETER_SERVICE, gatt.PULSE_OXIMETRY_MEASUREMENT) == (0x1822, 0x2A5E)  # 不是 0x1823 的 0x2A5F spot-check
    assert gatt.PULSE_OX_SPOT_CHECK_SERVICE == 0x1823
    assert (gatt.HEART_RATE_SERVICE, gatt.HEART_RATE_MEASUREMENT, gatt.BATTERY_SERVICE, gatt.BATTERY_LEVEL) == (0x180D, 0x2A37, 0x180F, 0x2A19)


# ---- SFLOAT(IEEE 11073-20601: 高 4 位有符号指数, 低 12 位有符号尾数) ----
@pytest.mark.parametrize("raw, expected", [
    (0x0062, 98), (0x0048, 72),  # 尾数 98 / 72, 指数 0
    (0xF3D9, 98.5),  # 尾数 985, 指数 -1(0xF)
    (0xE3D9, 9.85),  # 尾数 985, 指数 -2(0xE)
    (0x1062, 980), (0x2062, 9800),  # 98 × 10^1 / 10^2
    (0x0FFB, -5), (0x0B2E, -1234), (0x08FF, -1793),  # 负数是合法值(12 位补码)
    (0x007F, 127), (0x0000, 0.0),
])
def test_decode_sfloat(raw, expected):
    assert gatt.decode_sfloat(raw) == expected


@pytest.mark.parametrize("raw, name", [(0x07FF, "NaN"), (0x07FE, "+INF"), (0x0802, "-INF"), (0x0800, "NRes"), (0x0801, "reserved")])
def test_decode_sfloat_special_values_are_none(raw, name):
    """规范只定义了这 5 个特殊值(指数 0 + 尾数极值), 没有数值意义。"""
    assert gatt.decode_sfloat(raw) is None, name


# ---- 0x2A37 Heart Rate Measurement ----
@pytest.mark.parametrize("data, expected", [
    (b"\x00\x48", (72, None)),  # uint8 心率; 接触位 0b00 不支持
    (b"\x02\x48", (72, None)),  # 接触位 0b01 也不支持
    (b"\x06\x48", (72, True)),  # 0b11 支持且检测到接触 = 已佩戴
    (b"\x04\x48", (72, False)),  # 0b10 支持但未接触 = 未佩戴
    (b"\x01\x2c\x01", (300, None)),  # bit0=1: uint16 小端 0x012C = 300
    (b"\x05\x2c\x01", (300, False)),  # uint16 + 未佩戴
    (b"\x08\x48\x10\x27", (72, None)),  # Energy Expended = 10000(0x2710), 心率只取第 1 字节
    (b"\x10\x48\x00\x20\x00\x1f", (72, None)),  # RR 间期 8192/1024 = 8 s, 7936/1024 = 7.75 s
    (b"\x1e\x48\x10\x27\x00\x20\x00\x1f", (72, True)),  # uint8 + 已佩戴(0b0110) + Energy + RR
    (b"\x1a\x48\x10\x27\x00\x20\x00\x1f", (72, None)),  # 接触位 0b01(不支持) + Energy + RR
    (b"\x1f\x2c\x01\x10\x27\x00\x20", (300, True)),  # uint16 + 已佩戴 + Energy + RR
])
def test_parse_heart_rate(data, expected):
    assert gatt.parse_heart_rate(data) == expected


@pytest.mark.parametrize("data", [b"", b"\x00", b"\x01\x48", b"\x01", b"\x05\x48", b"\x09\x48"])  # 长度不足
def test_parse_heart_rate_too_short(data):
    assert gatt.parse_heart_rate(data) is None


def test_zero_heart_rate_is_no_signal():
    """设备没拿到信号时常上报 0 而不是 NaN: 当成有效值会触发假的"心率过慢"告警。"""
    assert gatt.parse_heart_rate(b"\x04\x00") == (None, False)
    assert gatt.parse_heart_rate(b"\x00\x00\x00") == (None, None)  # uint16 也是 0


# ---- 0x2A5E Pulse Oximetry Measurement(连续测量) ----
@pytest.mark.parametrize("data, expected", [
    (b"\x00\x62\x00\x48\x00", (98, 72)),  # flags + SpO2(2 字节 SFLOAT) + 脉率(2 字节 SFLOAT) = 最小 5 字节
    (b"\x00\xd9\xf3\x48\x00", (98.5, 72)),  # 98.5 = 985e-1
    (b"\x04\x62\x00\x48\x00\x00", (98, 72)),  # bit2: Measurement Status(16 位, 2 字节)
    (b"\x08\x62\x00\x48\x00\x00\x00\x00", (98, 72)),  # bit3: Device and Sensor Status(24 位, 3 字节)
    (b"\x10\x62\x00\x48\x00\x00", (98, 72)),  # bit4: Pulse Amplitude Index(SFLOAT)
    (b"\x01\x62\x00\x48\x00\x5f\x00\x50\x00", (98, 72)),  # bit0: SpO2PR-Fast(95, 80)排在 Normal 之后
    (b"\x02\x62\x00\x48\x00\x60\x00\x4c\x00", (98, 72)),  # bit1: SpO2PR-Slow
    (b"\x1f\x62\x00\x48\x00\x5f\x00\x50\x00\x60\x00\x4c\x00\x00\x00\x00\x00\x00\x00\x00", (98, 72)),  # 全部可选字段
    (b"\x00\xff\x07\x48\x00", (None, 72)),  # SpO2 = NaN(0x07FF)
    (b"\x00\x00\x08\x48\x00", (None, 72)),  # SpO2 = NRes(0x0800)
    (b"\x00\xfe\x07\x48\x00", (None, 72)),  # SpO2 = +INF
    (b"\x00\x02\x08\x48\x00", (None, 72)),  # SpO2 = -INF
    (b"\x00\x01\x08\x48\x00", (None, 72)),  # SpO2 = 保留值
    (b"\x00\x62\x00\x01\x08", (98, None)),  # 脉率 = 保留值
    (b"\x00\xff\x08\x48\x00", (None, 72)),  # 0x08FF = -1793: 负的 SpO2 不可能 → None(它是普通负数, 不是保留值)
    (b"\x00\x65\x00\x48\x00", (None, 72)),  # SpO2 = 101% 超出 0-100 → None
    (b"\x00\x62\x00\xfb\x0f", (98, None)),  # 脉率 = -5 → None
])
def test_parse_pulse_oximetry(data, expected):
    assert gatt.parse_pulse_oximetry(data) == expected


@pytest.mark.parametrize("data", [b"", b"\x00", b"\x00\x62", b"\x00\x62\x00\x48", b"\x04\x62\x00\x48"])  # 不足 5 字节
def test_parse_pulse_oximetry_too_short(data):
    assert gatt.parse_pulse_oximetry(data) is None


def test_zero_plx_values_are_no_signal():
    assert gatt.parse_pulse_oximetry(b"\x00\x00\x00\x00\x00") == (None, None)
    assert gatt.parse_pulse_oximetry(b"\x00\x62\x00\x00\x00") == (98, None)  # 血氧正常、脉率 0


# ---- 0x2A19 Battery Level ----
def test_parse_battery_level():
    assert gatt.parse_battery_level(b"\x55") == 85.0
    assert gatt.parse_battery_level(b"\x00") == 0.0
    assert gatt.parse_battery_level(b"\x64") == 100.0


@pytest.mark.parametrize("data", [b"", b"\x65", b"\xff", b"\x55\x00"])  # 空的 / 超出 0-100 / 长度不为 1
def test_parse_battery_level_invalid(data):
    assert gatt.parse_battery_level(data) is None
