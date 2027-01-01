#!/usr/bin/env python3
"""EchoGate 纯逻辑单测(不需要 ROS): 半双工静音、尾静音、看门狗、与后端 voice.ts 一致的回声规则。
注入时间(ms), 不 sleep。

python3 -m pytest -q home_care_ws/src/home_care_voice/test/test_echo_gate.py
"""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_voice.echo_gate import EchoGate, echo_window_ms, max_speak_ms, normalize  # noqa: E402

SAY = "现在没有可以取消的任务"                       # 11 字


def test_muted_while_speaking():
    g = EchoGate()
    g.on_say_start(SAY, 10_000)
    assert g.is_muted(10_000) and g.is_muted(15_000)
    assert g.speaking and g.mute_reason(15_000) == "speaking"


def test_tail_mute_300ms_after_end_then_unmuted():
    g = EchoGate(tail_mute_ms=300)
    g.on_say_start("好的。", 0)
    g.on_say_end(2_000)
    assert g.is_muted(2_000) and g.is_muted(2_299)       # 结束后 300 ms 内仍静音(等尾音 / 混响)
    assert not g.is_muted(2_300)                        # 之后解除
    assert not g.speaking
    assert g.mute_reason(2_100) == "tail" and g.mute_reason(2_300) is None


def test_watchdog_forces_unmute_when_tts_never_reports_end():
    g = EchoGate()
    budget = g.on_say_start("好的已停止呼叫并告知家属", 1_000)     # 12 字 → 3000 + 350 × 12 = 7200 ms
    assert budget == 7_200 == max_speak_ms("好的已停止呼叫并告知家属")
    assert g.is_muted(1_000 + 7_200 - 1)               # 看门狗到期前仍静音
    assert not g.is_muted(1_000 + 7_200)                # 到期强制解除: TTS 崩溃也不会永久静音
    assert g.watchdog_fired == 1 and not g.speaking
    assert not g.is_muted(10 ** 9)
    assert g.is_muted(10 ** 9) is False                 # 反复查询结果一致


def test_watchdog_formula():
    assert max_speak_ms("") == 3_000                    # 最短 3 s
    assert max_speak_ms("好") == 3_350                   # 每字 +0.35 s
    assert max_speak_ms("字" * 200) == 60_000            # 上限 60 s


def test_late_say_end_after_watchdog_applies_tail_mute():
    g = EchoGate()
    g.on_say_start("好的", 0)                           # 时限 3700 ms
    assert not g.is_muted(5_000)                       # 看门狗已解除
    g.on_say_end(6_000)                                 # 迟到的结束回报: 声音确实刚结束
    assert g.is_muted(6_299) and not g.is_muted(6_300)
    assert g.watchdog_fired == 1


def test_say_end_without_say_start_is_ignored():
    g = EchoGate()
    g.on_say_end(100)
    assert not g.is_muted(100) and g.mute_reason(100) is None


def test_empty_say_does_not_mute_or_record():
    g = EchoGate()
    assert g.on_say_start("", 0) == 0 and g.on_say_start("   ", 0) == 0
    assert not g.is_muted(0) and g.recent_says() == []


def test_new_say_replaces_previous_state():
    g = EchoGate()
    g.on_say_start("第一句", 0)
    g.on_say_start("第二句比较长一些", 100)
    assert g.is_muted(100 + max_speak_ms("第二句比较长一些") - 1)
    g.on_say_end(200)
    assert g.is_muted(499) and not g.is_muted(500)


# ---- 回声规则: 与后端 voice.ts isEcho 相同(≥ 6 字、仍在回声窗口内、最近播报的子串) ----
def test_echo_window_grows_with_say_length():
    # 8 s 起、每字加 250 ms、上限 20 s: 长句还没播完时截到的仍是回声
    assert echo_window_ms("") == 8_000
    assert echo_window_ms("字" * 80) == 28_000  # LLM 回复上限 80 字
    assert echo_window_ms("字" * 11) == 10_750
    assert echo_window_ms("字" * 200) == 30_000


def test_echo_identical_text_within_window():
    g = EchoGate()
    g.on_say_start(SAY, 0)                               # 11 字 → 窗口 10750 ms
    g.on_say_end(500)
    assert g.is_echo(SAY, 1_000)
    assert g.is_echo(SAY, 10_749)                       # 窗口内(8 s 之后仍算: 长句播得久)
    assert not g.is_echo(SAY, 10_750)                    # 窗口满


def test_echo_substring_of_recent_say():
    g = EchoGate()
    g.on_say_start("您好, " + SAY + "。", 0)
    assert g.is_echo("没有可以取消的任务", 1_000)          # 播报原文的片段
    assert g.is_echo("没有可以取消", 1_000)               # 刚好 6 字
    assert g.is_echo(SAY, 1_000)                        # 输入带标点 / 空白也会先规范化


def test_short_or_unrelated_text_is_not_echo():
    g = EchoGate()
    g.on_say_start(SAY, 0)
    assert not g.is_echo("取消的任务", 1_000)            # 5 字: 太短
    assert not g.is_echo("帮我拿遥控器", 1_000)          # 与播报无关
    assert not g.is_echo("。。 , ！", 1_000)             # 规范化后为空


def test_normalize_matches_backend_regex():
    assert normalize("你好, 现在没有可以取消的任务。") == "你好现在没有可以取消的任务"
    assert normalize(" a-b\n c") == "a-bc"               # 连字符不属于后端的标点集合, 保留


def test_history_keeps_last_five_says():
    g = EchoGate()
    for i in range(6):
        g.on_say_start(f"第{i}句播报内容一共十个字啦", i * 100)
    says = g.recent_says()
    assert len(says) == 5 and says[0]["text"].startswith("第1句")
    assert not g.is_echo("第0句播报内容一共十个字啦", 600)   # 第 0 句已被挤出历史


def test_reset_clears_everything():
    g = EchoGate()
    g.on_say_start(SAY, 0)
    g.reset()
    assert not g.is_muted(0) and g.recent_says() == [] and not g.is_echo(SAY, 0)


@pytest.mark.parametrize("tail", [0, 150, 300])
def test_tail_mute_configurable(tail):
    g = EchoGate(tail_mute_ms=tail)
    g.on_say_start("好的", 0)
    g.on_say_end(1_000)
    assert g.is_muted(1_000 + tail - 1) if tail > 0 else not g.is_muted(1_000)
    assert not g.is_muted(1_000 + tail)
