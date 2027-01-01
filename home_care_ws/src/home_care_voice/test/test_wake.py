#!/usr/bin/env python3
"""唤醒纯逻辑单测(不需要 ROS / sherpa): 按键唤醒防抖、唤醒质量门(命中率 / 误唤醒 / 降级 / 恢复)。

python3 -m pytest -q home_care_ws/src/home_care_voice/test/test_wake.py
"""
import importlib.util
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_voice.wake import ButtonWake, SherpaOnnxKws, WakeQualityGate  # noqa: E402

HOUR = 3_600_000


def attempt(g, hit, now):
    """一次唤醒尝试: 命中 / 未命中。"""
    return g.record_hit(now) if hit else g.record_miss(now)


def test_nine_of_ten_hits_is_not_downgraded():
    g = WakeQualityGate()
    t = 0
    for i in range(10):
        attempt(g, hit=(i != 0), now=t)                 # 1 次未命中, 9 次命中 = 90%
        t += 1_000
        assert g.downgraded is False
    assert g.mode == "kws" and g.success_rate() == pytest.approx(0.9)


def test_low_hit_rate_downgrades_to_button():
    g = WakeQualityGate()
    for i in range(9):                                    # 窗口未满之前不判定
        attempt(g, hit=(i < 7), now=i)
        assert g.downgraded is False
    g.record_miss(10_000)                                 # 第 10 次: 7/10 = 70% < 90%
    assert g.downgraded is True and g.mode == "button"
    assert "命中率" in g.reason and g.downgraded_at_ms == 10_000


def test_false_wakes_over_limit_downgrades():
    g = WakeQualityGate(max_false_per_hour=1.0)
    g.record_false_wake(0)
    assert g.downgraded is False                          # 1 次 / 小时 = 阈值, 不超限
    g.record_false_wake(60_000)                           # 1 小时内 2 次 > 1.0
    assert g.downgraded is True and g.mode == "button" and "误唤醒" in g.reason


def test_false_wakes_an_hour_apart_do_not_accumulate():
    g = WakeQualityGate()
    g.record_false_wake(0)
    g.record_false_wake(HOUR)                             # 第一次已过 1 小时窗口
    assert g.downgraded is False and g.false_wakes_last_hour(HOUR) == 1


def test_window_not_full_no_judgement():
    g = WakeQualityGate()
    for i in range(5):
        attempt(g, hit=(i == 0), now=i)                   # 1/5 命中, 但只有 5 条记录
    assert g.downgraded is False and g.mode == "kws"


def test_reset_restores_kws_mode_and_clears_stats():
    g = WakeQualityGate()
    for i in range(10):
        attempt(g, hit=False, now=i)
    assert g.downgraded
    g.reset()
    assert g.mode == "kws" and g.downgraded is False and g.downgraded_at_ms is None and g.reason == ""
    assert g.success_rate() is None and g.stats()["attempts"] == 0
    for i in range(10):                                   # 重新计数: 10 次全命中不降级
        attempt(g, hit=True, now=10_000 + i)
    assert g.downgraded is False


def test_downgrade_is_permanent_until_reset():
    g = WakeQualityGate()
    for i in range(10):
        attempt(g, hit=False, now=i)
    assert g.downgraded
    for i in range(10):
        g.record_hit(100_000 + i)                         # 之后再来 10 次命中也不恢复
    assert g.downgraded is True and g.mode == "button"


def test_thresholds_are_configurable():
    g = WakeQualityGate(min_success_rate=0.5, max_false_per_hour=3.0, window=4)
    for i in range(4):
        attempt(g, hit=(i < 2), now=i)                   # 2/4 = 50%, 刚好达标
    assert g.downgraded is False
    g = WakeQualityGate(min_success_rate=0.5, max_false_per_hour=3.0, window=4)
    for i in range(3):
        g.record_false_wake(i)
    assert g.downgraded is False                          # 3 次 = 阈值
    g.record_false_wake(10)
    assert g.downgraded is True and "3" in g.reason


def test_disable_marks_button_mode_with_reason():
    g = WakeQualityGate()
    g.disable("未安装 sherpa-onnx: 见 scripts/install_models.sh", 5)
    assert g.mode == "button" and g.downgraded and "sherpa-onnx" in g.reason
    g.disable("另一个原因", 6)                              # 第一条原因保留
    assert "sherpa-onnx" in g.reason


def test_button_wake_press_poll_and_debounce():
    b = ButtonWake(debounce_ms=300)
    assert b.mode == "button"
    assert b.press(0) is True
    assert b.press(100) is False                          # 防抖
    assert b.press(400) is True
    assert b.poll() is True and b.poll() is True and b.poll() is False


def kws_like(tmp_path, name="kws"):
    """摆一个"看起来像唤醒词模型"的目录(内容是假的, 只用来测路径逻辑)。"""
    d = tmp_path / name
    d.mkdir(exist_ok=True)
    for f in ("tokens.txt", "encoder-epoch-12.onnx", "decoder-epoch-12.onnx", "joiner-epoch-12.onnx", "keywords.txt"):
        (d / f).write_text("x\n", encoding="utf-8")
    return d


@pytest.mark.skipif(importlib.util.find_spec("sherpa_onnx") is not None, reason="本机装了 sherpa-onnx, 不走这条分支")
def test_kws_without_sherpa_raises_runtime_error(tmp_path):
    d = kws_like(tmp_path)
    with pytest.raises(RuntimeError, match="未安装 sherpa-onnx"):
        SherpaOnnxKws(d)                                   # 目录没问题, 缺的是 sherpa_onnx 包
    with pytest.raises(RuntimeError, match="未安装 sherpa-onnx"):
        SherpaOnnxKws(d, keywords_file=d / "keywords.txt")


def test_kws_with_bad_model_dir_is_value_error(tmp_path):
    (tmp_path / "empty").mkdir()
    (tmp_path / "no-tokens" / "encoder.onnx").parent.mkdir()
    (tmp_path / "no-tokens" / "encoder.onnx").write_bytes(b"x")
    with pytest.raises(ValueError, match="不存在"):
        SherpaOnnxKws(tmp_path / "missing")
    with pytest.raises(ValueError, match="唤醒词"):
        SherpaOnnxKws(tmp_path / "empty")
    with pytest.raises(ValueError, match="唤醒词"):
        SherpaOnnxKws(tmp_path / "no-tokens")             # 没有 tokens.txt 不算唤醒词模型目录
    with pytest.raises(ValueError, match="关键词表不存在"):
        SherpaOnnxKws(kws_like(tmp_path), keywords_file=tmp_path / "nope.txt")
