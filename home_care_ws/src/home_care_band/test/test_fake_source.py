"""FakeBandSource(假数据源)的单测: 剧本读数、抖动范围、ingest 合法性、run() 循环; 不需要蓝牙 / ROS。

    python3 -m pytest -q home_care_ws/src/home_care_band/test
"""
import asyncio
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band.band_source import INGEST_FIELDS, BandSource  # noqa: E402
from home_care_band.fake_source import HR_JITTER, PROFILES, SPO2_JITTER, FakeBandSource  # noqa: E402

EXPECTED_PROFILES = ("normal", "mild", "urgent", "brady", "low_spo2", "critical_spo2", "offline", "off_wrist", "low_battery")
RANGES = {"hr": (0, 300), "spo2": (0, 100), "battery": (0, 100)}  # 后端 ingest 的取值范围


def test_profiles_are_the_backend_band_modes():
    """剧本名与后端 sim/band 的模式、页面"手环模式"按钮一致。"""
    assert tuple(PROFILES) == EXPECTED_PROFILES and set(PROFILES["normal"]) == {"hr", "spo2", "battery", "wearing", "online"}


@pytest.mark.parametrize("profile", EXPECTED_PROFILES)
def test_readings_stay_close_to_profile_and_within_ingest_ranges(profile):
    src = FakeBandSource("A01", profile, seed=7)
    p = PROFILES[profile]
    hrs = set()
    for now in range(0, 200):
        r = src.tick(now)
        body = src.sample(now + 0.1).to_ingest_json()
        assert set(body) == set(INGEST_FIELDS) and body["device_id"] == "A01"
        for field, (low, high) in RANGES.items():
            assert body[field] is None or low <= body[field] <= high, (field, body[field])
        assert body["link_state"] == ("online" if p["online"] else "offline")
        assert body["wearing"] is p["wearing"]
        if p["online"] and p["hr"] is not None:
            assert abs(r["hr"] - p["hr"]) <= HR_JITTER and abs(r["spo2"] - p["spo2"]) <= SPO2_JITTER and r["spo2"] <= 99
            assert body["battery"] == p["battery"]
            hrs.add(body["hr"])
        else:
            assert body["hr"] is None and body["spo2"] is None
    if p["online"] and p["hr"] is not None:
        assert len(hrs) > 3  # 抖动确实在变化


def test_jitter_is_small_and_reproducible():
    a = [FakeBandSource("A01", "normal", seed=3).tick(0)["hr"] for _ in range(300)]
    b = [FakeBandSource("A01", "normal", seed=3).tick(0)["hr"] for _ in range(300)]
    assert a == b and 74 - HR_JITTER <= min(a) and max(a) <= 74 + HR_JITTER


def test_set_profile_switches_and_rejects_unknown():
    src = FakeBandSource("A01", "normal", seed=1)
    assert src.profile == "normal" and src.tick(0)["battery"] == 86
    src.set_profile("low_battery")
    assert src.tick(1)["battery"] == 6 and src.sample(1.5).to_ingest_json()["battery"] == 6  # 低电量透传, 节点不判断阈值
    with pytest.raises(ValueError):
        src.set_profile("critical")
    assert src.profile == "low_battery"
    with pytest.raises(ValueError):
        FakeBandSource("A01", "nope")
    with pytest.raises(ValueError):
        FakeBandSource("A01", rate_hz=0)


def test_connect_disconnect_are_no_ops_on_link_only():
    src = FakeBandSource("A02", "offline", seed=1)
    asyncio.run(src.connect())
    assert src.sample(0).link_state == "offline"  # offline 剧本即使 connect 也离线
    src.set_profile("normal")
    asyncio.run(src.connect())
    assert src.sample(0.1).link_state == "online"
    asyncio.run(src.disconnect())
    assert src.sample(0.2).link_state == "offline"
    assert isinstance(src, BandSource)


def test_run_loop_feeds_merger_until_stop():
    src = FakeBandSource("A02", "urgent", rate_hz=200, seed=1)

    async def scenario():
        task = asyncio.create_task(src.run())
        try:
            end = time.monotonic() + 2
            while time.monotonic() < end and src.count < 20:
                await asyncio.sleep(0.005)
            assert src.count >= 20
            s = src.sample()
            assert (s.device_id, s.link_state, s.wearing) == ("A02", "online", True) and 138 - HR_JITTER <= s.hr <= 138 + HR_JITTER
        finally:
            src.stop()  # 与 run() 同线程: 只置标志, 循环在下次醒来时退出
            await asyncio.wait_for(task, 2)
        assert src.sample().link_state == "offline"

    asyncio.run(scenario())
