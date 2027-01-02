"""SampleMerger / BandSample / BandSource 接口的纯逻辑单测(不需要 ROS / bleak)。时间全部显式传入, 结果确定。

    python3 -m pytest -q home_care_ws/src/home_care_band/test
"""
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band.band_source import BATTERY_UNKNOWN, INGEST_FIELDS, BandSource, SampleMerger  # noqa: E402
from home_care_band.fake_source import FakeBandSource  # noqa: E402

INGEST_KEYS = {"device_id", "hr", "spo2", "battery", "link_state", "wearing"}


def feed(m, now, hr=72, spo2=98, battery=85, wearing=False, connected=True):
    """一次性给 merger 喂满字段(connected=False 时最后断开)。"""
    m.link(connected, now)
    m.update("hr", hr, now)
    m.update("spo2", spo2, now)
    m.update("battery", battery, now)
    m.update("wearing", wearing, now)


def test_merges_fields_from_separate_updates():
    m = SampleMerger("A01", stale_s=10.0)
    m.link(True, 0)
    m.update("hr", 72, 1)
    m.update("spo2", 98, 2)
    m.update("battery", 85, 3)
    m.update("wearing", True, 1)
    s = m.sample(5)
    assert (s.ts, s.device_id, s.hr, s.spo2, s.battery, s.wearing, s.link_state) == (5, "A01", 72, 98, 85, True, "online")


def test_stale_field_becomes_none_then_silence_goes_offline():
    m = SampleMerger("A01", stale_s=10.0)
    m.link(True, 0)
    m.update("hr", 72, 1)
    m.update("spo2", 98, 2)
    m.update("battery", 85, 2)
    assert m.sample(10.5).hr == 72  # 9.5 s < 10 s 仍有效
    s = m.sample(11.5)  # 心率 10.5 s 没更新 → None; 血氧 9.5 s 仍有效
    assert (s.hr, s.spo2, s.link_state) == (None, 98, "online")
    s = m.sample(12.5)  # 超过 10 s 没有任何字段更新: 即使连接还在也按 offline
    assert (s.hr, s.spo2, s.link_state, s.wearing) == (None, None, "offline", True)
    assert s.battery == 85  # 电量变化慢, 离线时保留最后读数
    assert m.sample(2 + 3600 + 1).battery is None  # 电量超过 battery_stale_s(1 h)没更新 → None


def test_not_connected_is_offline():
    s = SampleMerger("A01").sample(0)  # 从未连接
    assert (s.link_state, s.hr, s.spo2, s.battery, s.wearing) == ("offline", None, None, None, True)
    m = SampleMerger("A01")
    feed(m, 5)
    assert m.sample(6).link_state == "online"
    m.link(False, 7)
    s = m.sample(8)
    assert (s.link_state, s.hr, s.spo2, s.wearing) == ("offline", None, None, True)


def test_reconnect_does_not_reuse_old_vitals():
    m = SampleMerger("A01")
    feed(m, 1, wearing=True)
    m.link(False, 2)
    m.link(True, 3)
    s = m.sample(4)
    assert (s.link_state, s.hr, s.spo2, s.battery) == ("online", None, None, 85)  # 回连后要等新数据; 电量保留
    m.update("hr", 75, 5)
    assert m.sample(6).hr == 75


def test_wearing_rule_contact_bit_default_and_latch():
    m = SampleMerger("A01")
    m.link(True, 0)
    m.update("hr", 72, 0)
    assert m.sample(1).wearing is True  # 传感器不支持接触检测(从未报告 wearing)→ 默认 True
    m.update("wearing", False, 2)
    m.update("hr", 73, 9)
    assert m.sample(10).wearing is False  # 状态保持到下次更新, 不按 10 s 过期
    m.link(False, 11)
    m.link(True, 12)
    assert m.sample(13).wearing is True  # 重新连接后回到默认值, 等新的接触位


def test_none_value_means_no_reading_but_link_alive():
    m = SampleMerger("A01")
    feed(m, 0)
    m.update("spo2", None, 1)  # PLX 报 NaN
    s = m.sample(2)
    assert (s.spo2, s.link_state) == (None, "online")


def test_ingest_body_has_exactly_six_fields_and_no_ts():
    m = SampleMerger("A01")
    feed(m, 0, hr=72, spo2=98, battery=85, wearing=False)
    body = m.sample(1).to_ingest_json()
    assert set(body) == set(INGEST_KEYS) == set(INGEST_FIELDS)  # 不带 ts, 否则被后端 strict schema 拒绝
    assert body == {"device_id": "A01", "hr": 72.0, "spo2": 98.0, "battery": 85.0, "link_state": "online", "wearing": False}


def test_offline_ingest_body_keeps_battery_and_clears_vitals():
    m = SampleMerger("A01")
    feed(m, 0, battery=6, wearing=False)
    m.link(False, 1)
    assert m.sample(2).to_ingest_json() == {"device_id": "A01", "hr": None, "spo2": None, "battery": 6.0, "link_state": "offline", "wearing": True}


def test_ingest_body_battery_never_null():
    m = SampleMerger("A01")
    m.link(True, 0)  # 从未收到电量
    body = m.sample(1).to_ingest_json()
    assert (body["battery"], body["hr"], body["spo2"]) == (BATTERY_UNKNOWN, None, None)


@pytest.mark.parametrize("field, bad, expected", [
    ("hr", 400, {"hr": None, "spo2": 98.0, "battery": 85.0}),  # 超出后端范围 → null(不裁剪成 300)
    ("spo2", 120, {"hr": 72.0, "spo2": None, "battery": 85.0}),
    ("battery", 101, {"hr": 72.0, "spo2": 98.0, "battery": BATTERY_UNKNOWN}),
    ("hr", float("nan"), {"hr": None, "spo2": 98.0, "battery": 85.0}),
])
def test_ingest_body_nulls_out_of_range_readings(field, bad, expected):
    m = SampleMerger("A01")
    feed(m, 0, wearing=True)
    m.update(field, bad, 0)
    body = m.sample(1).to_ingest_json()
    assert {k: body[k] for k in expected} == expected and body["link_state"] == "online" and body["wearing"] is True


def test_rejects_bad_arguments():
    m = SampleMerger("A01")
    with pytest.raises(ValueError):
        m.update("bp", 120, 0)
    for kwargs in ({"stale_s": 0}, {"battery_stale_s": -1}):
        with pytest.raises(ValueError):
            SampleMerger("A01", **kwargs)


def test_merger_is_thread_safe_under_concurrent_access():
    m = SampleMerger("A01")
    m.link(True)
    errors = []

    def writer():
        try:
            for i in range(2000):
                m.update("hr", 60 + i % 20)
                m.update("spo2", 97)
                m.update("battery", 85)
        except Exception as err:
            errors.append(err)

    def reader():
        try:
            for _ in range(2000):
                s = m.sample()
                assert s.device_id == "A01" and (s.hr is None or 60 <= s.hr < 80)
        except Exception as err:
            errors.append(err)

    threads = [threading.Thread(target=writer) for _ in range(3)] + [threading.Thread(target=reader) for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors and m.sample().hr is not None


def test_fake_source_implements_band_source():
    assert issubclass(FakeBandSource, BandSource)
    src = FakeBandSource("A01", "normal", seed=1)
    r = src.tick(100.0)
    assert src.count == 1 and set(r) == {"hr", "spo2", "battery", "wearing", "online"}
    s = src.sample(100.5)
    assert (s.device_id, s.link_state, s.battery, s.wearing) == ("A01", "online", 86, True) and 71 <= s.hr <= 77


def test_on_field_callback_is_injectable():
    seen = []
    src = FakeBandSource("A01", on_field=lambda field, value, now: seen.append((field, value, now)))
    src.tick(5.0)
    assert [f for f, _, now in seen if now == 5.0] == ["hr", "spo2", "battery", "wearing"]
    assert src.sample(6.0).hr is None  # 自定义回调绕过了 merger: 连接状态仍进 merger, 但读数没有
