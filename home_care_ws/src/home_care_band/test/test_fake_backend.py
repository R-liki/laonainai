"""FakeBleakClient(假后端)与字节包构造函数的单测; 不需要蓝牙 / bleak, async 方法用 asyncio.run 驱动。

    python3 -m pytest -q home_care_ws/src/home_care_band/test
"""
import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band import gatt  # noqa: E402
from home_care_band.fake_backend import FakeBleakClient, battery_bytes, encode_sfloat, hr_bytes, plx_bytes  # noqa: E402

ADDR = "FAKE:AA:BB:CC:DD:EE"
HR, PLX, BAT = gatt.HEART_RATE_MEASUREMENT_UUID, gatt.PULSE_OXIMETRY_MEASUREMENT_UUID, gatt.BATTERY_LEVEL_UUID


def noop(sender, data):
    pass


def test_notify_lifecycle_and_push():
    fake = FakeBleakClient(ADDR)
    with pytest.raises(ConnectionError):
        asyncio.run(fake.start_notify(HR, noop))  # 未连接不能订阅
    assert not fake.is_connected
    asyncio.run(fake.connect())
    assert fake.is_connected
    got = []
    asyncio.run(fake.start_notify(HR, lambda sender, data: got.append((sender, bytes(data)))))
    asyncio.run(fake.start_notify(HR, lambda sender, data: got.append("second")))  # 同一特征可重复订阅
    assert fake.push(HR, hr_bytes(72)) == 2  # 触发 2 个回调
    assert got[0][0].uuid == HR and got[0][1] == hr_bytes(72) and got[1] == "second"
    asyncio.run(fake.stop_notify(HR))
    assert fake.push(HR, b"\x00\x48") == 0  # 已取消订阅 → 丢弃
    asyncio.run(fake.disconnect())
    assert not fake.is_connected and fake.push(HR, b"\x00\x48") == 0
    assert fake.log[:3] == ["connect", f"notify {HR}", f"notify {HR}"]  # 两次订阅各记一行
    assert f"push {HR} {hr_bytes(72).hex()}" in fake.log and "disconnect" in fake.log


def test_unknown_or_unreadable_characteristic_rejected():
    fake = FakeBleakClient(ADDR)
    asyncio.run(fake.connect())
    with pytest.raises(ValueError):
        asyncio.run(fake.start_notify(gatt.HEART_RATE_SERVICE_UUID, noop))  # 0x180D 是服务不是特征
    with pytest.raises(ValueError):
        asyncio.run(fake.read_gatt_char(HR))  # 只有电量特征可读(与标准 GATT 一致)
    with pytest.raises(ConnectionError):
        asyncio.run(FakeBleakClient(ADDR).read_gatt_char(BAT))


def test_service_table_lookup_and_partial_table():
    fake = FakeBleakClient(ADDR)
    assert fake.services.get_characteristic(HR).uuid == HR
    assert fake.services.get_characteristic(0x2A37).uuid == HR  # SIG 分配号也可查
    assert fake.services.get_characteristic(HR.upper()).uuid == HR  # 大小写无关
    assert fake.services.get_characteristic(fake.services.get_characteristic(HR)).uuid == HR  # 特征对象也可查
    assert fake.services.get_characteristic(gatt.HEART_RATE_SERVICE_UUID) is None
    assert fake.services.get_service(0x180D) == gatt.HEART_RATE_SERVICE_UUID and fake.services.get_service(0x1823) is None
    partial = FakeBleakClient(ADDR, chars=(HR, BAT))  # 模拟"手环缺血氧特征"
    assert partial.services.get_characteristic(PLX) is None and partial.services.get_service(0x1822) is None
    asyncio.run(partial.connect())
    with pytest.raises(ValueError):
        asyncio.run(partial.start_notify(PLX, noop))


def test_drop_then_reconnect_needs_resubscribe():
    fake = FakeBleakClient(ADDR)
    asyncio.run(fake.connect())
    seen = []
    asyncio.run(fake.start_notify(BAT, lambda sender, data: seen.append(bytes(data))))
    assert fake.push(BAT, battery_bytes(50)) == 1 and seen == [b"\x32"]
    fake.drop()
    assert not fake.is_connected
    assert fake.push(BAT, b"\x32") == 0 and seen == [b"\x32"]  # 断连后回调已清空, 不再有通知
    with pytest.raises(ConnectionError):
        asyncio.run(fake.read_gatt_char(BAT))
    asyncio.run(fake.connect())  # 回连(与真实 BLE 一致: 需要重新订阅)
    assert fake.is_connected and fake.push(BAT, b"\x32") == 0
    asyncio.run(fake.start_notify(BAT, lambda sender, data: seen.append(bytes(data))))
    assert fake.push(BAT, b"\x33") == 1 and seen[-1] == b"\x33"
    assert fake.log.count("connect") == 2 and "drop" in fake.log


def test_battery_read_and_set():
    fake = FakeBleakClient(ADDR, battery_level=42)
    asyncio.run(fake.connect())
    assert asyncio.run(fake.read_gatt_char(BAT)) == bytearray([42]) and fake.log[-1] == f"read {BAT}"
    fake.set_battery(7)
    assert asyncio.run(fake.read_gatt_char(BAT)) == bytearray([7])
    with pytest.raises(ValueError):
        fake.set_battery(101)
    with pytest.raises(ValueError):
        FakeBleakClient(ADDR, battery_level=255)


# ---- 字节包构造 ----
def test_hr_bytes_round_trip():
    assert hr_bytes(72) == b"\x06\x48"  # 默认 contact=0b11(已佩戴)
    assert hr_bytes(300, uint16=True, contact=0b10) == b"\x05\x2c\x01"
    assert hr_bytes(72, contact=0b00, energy=10000, rr=[8192, 7936]) == b"\x18\x48\x10\x27\x00\x20\x00\x1f"
    for contact, wearing in ((0b11, True), (0b10, False), (0b01, None), (0b00, None)):
        assert gatt.parse_heart_rate(hr_bytes(88, contact=contact)) == (88, wearing)
    assert gatt.parse_heart_rate(hr_bytes(300, uint16=True)) == (300, True)
    with pytest.raises(ValueError):
        hr_bytes(256)
    with pytest.raises(ValueError):
        hr_bytes(70000, uint16=True)


def test_plx_bytes_round_trip():
    assert plx_bytes(98, 72) == b"\x00\x62\x00\x48\x00"  # flags + SpO2 + 脉率 = 5 字节
    assert plx_bytes(98.5, 72.5) == b"\x00\xd9\xf3\xd5\xf2"  # 98.5 = 985e-1, 72.5 = 725e-1
    assert gatt.parse_pulse_oximetry(plx_bytes(97, 0)) == (97, None)  # 脉率 0 = 没拿到信号, 不是有效读数
    assert plx_bytes(98, 72, fast=(95, 80)) == b"\x01\x62\x00\x48\x00\x5f\x00\x50\x00"  # bit0: Fast 排在 Normal 之后
    assert plx_bytes(98, 72, slow=(96, 74)) == b"\x02\x62\x00\x48\x00\x60\x00\x4a\x00"  # bit1: Slow
    assert plx_bytes(98, 72, status=True) == b"\x04\x62\x00\x48\x00\x00\x00"  # bit2: Measurement Status(16 位, 2 字节)
    assert plx_bytes(98, 72, device_status=True) == b"\x08\x62\x00\x48\x00\x00\x00\x00"  # bit3: Device and Sensor Status(24 位)
    assert plx_bytes(98, 72, pai=8) == b"\x10\x62\x00\x48\x00\x08\x00"  # bit4: Pulse Amplitude Index
    for extra in ({"status": True}, {"fast": (95, 80)}, {"device_status": True, "pai": 8}):
        assert gatt.parse_pulse_oximetry(plx_bytes(98.5, 72.25, **extra)) == (98.5, 72.2)  # 可选字段不影响取值
    assert plx_bytes(None, 0x0800) == b"\x00\xff\x07\x00\x08"  # None → NaN; 0x0800(NRes)原样写入
    assert gatt.parse_pulse_oximetry(plx_bytes(None, 0x0800)) == (None, None)


def test_encode_sfloat():
    assert encode_sfloat(98) == 0x0062 and encode_sfloat(98.5) == 0xF3D9 and encode_sfloat(97.0) == 0xF3CA
    assert encode_sfloat(0) == 0 and encode_sfloat(-5) == 0x0FFB and encode_sfloat(980) == 0x03D4 and encode_sfloat(9800) == 0x13D4  # 9800 放不下 → 980e+1
    assert encode_sfloat(72.25) == 0xF2D2  # 尾数放不下: 退一位精度 → 72.2
    assert encode_sfloat(98.501) == 0xF3D9  # → 98.5
    assert encode_sfloat(float("nan")) == gatt.SFLOAT_NAN and encode_sfloat(float("inf")) == gatt.SFLOAT_NAN
    for value in (98, 98.5, -5, 980, 72.2, -1234):
        assert gatt.decode_sfloat(encode_sfloat(value)) == pytest.approx(value)
    with pytest.raises(ValueError):
        encode_sfloat(10 ** 12)  # 指数超出 SFLOAT 的 -8..7


def test_battery_bytes():
    assert battery_bytes(85) == b"\x55" and battery_bytes(255) == b"\xff"
    with pytest.raises(ValueError):
        battery_bytes(256)
    with pytest.raises(ValueError):
        battery_bytes(85.0)
