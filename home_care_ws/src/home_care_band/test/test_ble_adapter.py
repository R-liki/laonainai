"""BleakBandSource + FakeBleakClient 的无蓝牙单测: 事件循环用 asyncio.run 驱动; 不需要 ROS / bleak。

    python3 -m pytest -q home_care_ws/src/home_care_band/test
"""
import asyncio
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band import gatt  # noqa: E402
from home_care_band.ble_adapter import BleakBandSource  # noqa: E402
from home_care_band.fake_backend import FakeBleakClient, battery_bytes, hr_bytes, plx_bytes  # noqa: E402

ADDR = "AA:BB:CC:DD:EE:FF"
HR, PLX, BAT = gatt.HEART_RATE_MEASUREMENT_UUID, gatt.PULSE_OXIMETRY_MEASUREMENT_UUID, gatt.BATTERY_LEVEL_UUID
INGEST_KEYS = {"device_id", "hr", "spo2", "battery", "link_state", "wearing"}


async def until(predicate, timeout=2.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        await asyncio.sleep(0.005)
    return predicate()


async def session_ready(messages, count=1, timeout=2.0):
    """等第 count 个"已连接"日志: 此时订阅与初始读电量都已完成, push 才不会被丢弃。"""
    return await until(lambda: sum(m.startswith("已连接") for m in messages) >= count, timeout)


def wait_until(predicate, timeout=2.0):  # 跨线程用(线程封装的测试)
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


def make(fake=None, **kwargs):
    fake = fake if fake is not None else FakeBleakClient(ADDR)
    messages = []
    src = BleakBandSource(ADDR, "A01", backend=fake, poll_s=0.01, retry_s=0.01, max_retry_s=0.02, log=messages.append, **kwargs)
    return fake, src, messages


def test_notifications_produce_online_sample():
    fake, src, messages = make()
    fake.set_battery(50)  # 初始读电量读到 50; 随后的电量通知改成 64

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(HR, hr_bytes(72))
            fake.push(PLX, plx_bytes(98, 71.5))
            fake.push(BAT, battery_bytes(64))
            assert await until(lambda: src.sample().battery == 64)
            s = src.sample()
            assert (s.link_state, s.spo2, s.battery, s.wearing, s.device_id) == ("online", 98, 64, True, "A01")
            assert s.hr == 71.5  # PLX 的脉率后到, 覆盖 HRM 的心率
            body = s.to_ingest_json()
            assert set(body) == INGEST_KEYS and body["link_state"] == "online"
            assert src.subscribed == {"hr", "spo2", "battery"} and src.missing == set()
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    assert fake.log[0] == "connect" and fake.log[-1] == "disconnect" and f"read {BAT}" in fake.log


def test_pulse_rate_feeds_hr_when_no_heart_rate_service():
    fake, src, messages = make(FakeBleakClient(ADDR, chars=(PLX, BAT)))  # 只有血氧 + 电量的手环(如指夹式血氧仪)

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(PLX, plx_bytes(97, 80))
            assert await until(lambda: src.sample().hr == 80)
            s = src.sample()
            assert (s.spo2, s.wearing, s.link_state) == (97, True, "online")
            assert src.missing == {"hr"}
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())


@pytest.mark.parametrize("contact, expected", [(0b10, False), (0b11, True), (0b00, True), (0b01, True)])
def test_wearing_follows_contact_bits(contact, expected):
    fake, src, messages = make()

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(HR, hr_bytes(72, contact=contact))  # 0b10 未接触 / 0b11 已接触 / 0b00、0b01 不支持判断(默认 True)
            assert await until(lambda: src.sample().hr == 72)
            assert src.sample().wearing is expected and src.sample().link_state == "online"
            assert src.sample().to_ingest_json()["wearing"] is expected
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())


def test_initial_battery_read_and_periodic_reread():
    fake = FakeBleakClient(ADDR, battery_level=42)
    fake, src, messages = make(fake, battery_poll_s=0.05)  # 周期重读调快, 便于单测

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            assert src.sample().battery == 42  # 电量只在变化时通知 → 连接后主动读, 不用等通知
            fake.set_battery(7)  # 模拟掉电到 7%, 不发电量通知
            assert await until(lambda: src.sample().battery == 7)
            assert src.sample().to_ingest_json()["battery"] == 7  # 低电量原样透传, 阈值由后端判断
            fake.push(BAT, battery_bytes(3))
            assert await until(lambda: src.sample().battery == 3)
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    assert fake.log.count(f"read {BAT}") >= 2


def test_drop_goes_offline_then_reconnects():
    fake, src, messages = make()

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(HR, hr_bytes(72))
            fake.push(PLX, plx_bytes(98, 72))
            assert await until(lambda: src.sample().hr == 72)
            fake.drop()  # 走出范围 / 关机
            assert await until(lambda: src.sample().link_state == "offline")
            s = src.sample()
            assert (s.hr, s.spo2, s.wearing) == (None, None, True) and s.battery == 85
            assert s.to_ingest_json() == {"device_id": "A01", "hr": None, "spo2": None, "battery": 85.0, "link_state": "offline", "wearing": True}
            # 自动重连: 回连后旧读数已清, 要等新数据才重新有值
            assert await session_ready(messages, count=2)
            assert src.sample().link_state == "online" and src.sample().hr is None
            fake.push(HR, hr_bytes(75))
            fake.push(PLX, plx_bytes(97, 75))
            assert await until(lambda: src.sample().hr == 75)
            assert src.sample().spo2 == 97
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    assert fake.log.count("connect") == 2 and "drop" in fake.log
    assert sum("连接已断开" in m for m in messages) == 1


def test_missing_characteristic_is_reported():
    fake, src, messages = make(FakeBleakClient(ADDR, chars=(HR, BAT)))  # 手环没有标准血氧特征

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(HR, hr_bytes(72))
            fake.push(PLX, plx_bytes(98, 72))  # 假设备没有这个特征: 通知被丢弃
            assert await until(lambda: src.sample().hr == 72)
            s = src.sample()
            assert (s.link_state, s.spo2, s.battery) == ("online", None, 85)
            assert src.subscribed == {"hr", "battery"} and src.missing == {"spo2"}
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    assert any("未提供标准特征 血氧 0x2A5E" in m for m in messages) and any("手环未提供标准特征: spo2" in m for m in messages)


def test_connected_but_silent_goes_offline_and_recovers():
    fake, src, messages = make(stale_s=0.05)

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            fake.push(HR, hr_bytes(72))
            fake.push(PLX, plx_bytes(98, 72))
            assert await until(lambda: src.sample().hr == 72)
            await asyncio.sleep(0.12)  # 之后没有任何通知(连接还在)
            s = src.sample()
            assert (s.hr, s.spo2, s.link_state) == (None, None, "offline")
            fake.push(HR, hr_bytes(72))  # 数据恢复 → 立即恢复在线
            assert await until(lambda: src.sample().link_state == "online" and src.sample().hr == 72)
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())


def test_bad_frames_are_ignored_without_crashing():
    fake, src, messages = make()

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            assert await session_ready(messages)
            for _ in range(3):
                fake.push(HR, b"")
                fake.push(PLX, b"\x00\x62")
                fake.push(BAT, b"\xff\x01")  # 长度不足 / 电量超出 0-100
            fake.push(HR, hr_bytes(72))
            assert await until(lambda: src.sample().hr == 72)
            for _ in range(97):
                fake.push(HR, b"")  # 心率坏帧累计到 100 → 再记一行
        finally:
            src.stop()
            await asyncio.wait_for(task, 2)

    asyncio.run(scenario())
    bad = [m for m in messages if "数据非法或长度不足" in m]
    assert sum("累计 1 次" in m for m in bad) == 3  # 每种坏帧只在第 1 次(与之后每第 100 次)记一行, 不随 1 Hz 刷屏
    assert sum("累计 100 次" in m for m in bad) == 1 and len(bad) == 4


def test_one_shot_connect_and_disconnect():
    messages = []
    fake = FakeBleakClient(ADDR)
    src = BleakBandSource(ADDR, "A02", backend=fake, log=messages.append)

    async def scenario():
        await src.connect()
        fake.push(HR, hr_bytes(64))
        fake.push(PLX, plx_bytes(99, 64))
        assert src.sample().to_ingest_json() == {"device_id": "A02", "hr": 64.0, "spo2": 99.0, "battery": 85.0, "link_state": "online", "wearing": True}
        await src.disconnect()
        assert src.sample().link_state == "offline" and not fake.is_connected

    asyncio.run(scenario())
    assert "disconnect" in fake.log

    class Refuses(FakeBleakClient):  # 设备不在范围 / 配对失败
        async def connect(self):
            raise OSError("device not found")

    refusing = Refuses(ADDR)
    src = BleakBandSource(ADDR, "A01", backend=refusing, log=messages.append)
    with pytest.raises(OSError):
        asyncio.run(src.connect())
    assert src.sample().link_state == "offline" and "disconnect" in refusing.log


def test_bleak_missing_is_reported_once_and_source_stays_offline():
    """backend=None 走真实 bleak(延迟导入)。把 bleak 在 sys.modules 里置为 None, 让导入必定失败, 与机器上装没装无关。"""
    messages = []
    src = BleakBandSource(ADDR, "A01", retry_s=0.01, log=messages.append)
    saved = sys.modules.get("bleak")
    sys.modules["bleak"] = None
    try:
        asyncio.run(asyncio.wait_for(src.run(), 2))  # 不重试 → run() 很快返回
    finally:
        if saved is None:
            sys.modules.pop("bleak", None)
        else:
            sys.modules["bleak"] = saved
    assert any("pip install bleak" in m for m in messages) and sum("bleak" in m for m in messages) == 1
    assert src.sample().link_state == "offline" and src.sample().hr is None


def test_address_is_required():
    with pytest.raises(ValueError):
        BleakBandSource("", "A01", backend=FakeBleakClient(ADDR))


def test_thread_wrapper_start_stop():
    """节点用的路径: start() 在守护线程里跑 run(), stop() 能把它停掉。"""
    messages = []
    src = BleakBandSource(ADDR, "A01", backend=FakeBleakClient(ADDR), poll_s=0.02, log=messages.append)
    thread = None
    try:
        src.start()
        thread = src._thread
        assert thread is not threading.current_thread() and thread.daemon
        src.start()
        assert src._thread is thread  # 重复 start 不重复起线程
        assert wait_until(lambda: any(m.startswith("已连接") for m in messages))
        src.client.push(HR, hr_bytes(72))  # 从别的线程推通知也没问题(merger 有锁)
        assert wait_until(lambda: src.sample().hr == 72 and src.sample().link_state == "online")
    finally:
        src.stop(timeout=3)
    assert not thread.is_alive()
    assert src.sample().link_state == "offline"  # 停掉之后节点仍可以继续发布 offline 样本
    src.start()  # 可以再次 start(): 新线程 + 新的事件循环
    try:
        assert wait_until(lambda: sum(m.startswith("已连接") for m in messages) >= 2)
        assert src.sample().link_state == "online"
    finally:
        src.stop(timeout=3)
    assert src._thread is not thread and not src._thread.is_alive()
