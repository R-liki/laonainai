#!/usr/bin/env python3
"""VoiceLoop 纯逻辑单测(不需要 ROS / sherpa): 状态机、静音、回声、注入与降级。
时钟全部注入(ms), 不 sleep; 假 ASR 按顺序返回文本; WAV 读取器换成假函数(不做文件 IO)。

python3 -m pytest -q home_care_ws/src/home_care_voice/test/test_voice_loop.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_voice.asr import FakeAsr  # noqa: E402
from home_care_voice.echo_gate import max_speak_ms  # noqa: E402
from home_care_voice.voice_loop import ASR, IDLE, LISTENING, VoiceLoop  # noqa: E402

SAY = "现在没有可以取消的任务"


def pcm16_const(value: int, ms: int) -> bytes:
    """16 kHz 下每毫秒 16 个采样; RMS = value(≥ 默认 VAD 阈值 400 即"有声")。"""
    return (value & 0xFFFF).to_bytes(2, "little") * int(16 * ms)


def silence(ms: int = 500) -> bytes:
    return bytes(2 * int(16 * ms))


def make(asr=None, **kw):
    out, states, asr_log = [], [], []
    loop = VoiceLoop(asr=asr, emit=out.append, on_state=lambda s, i: states.append((s, i["reason"])),
                     on_asr=asr_log.append, **kw)
    return loop, out, states, asr_log


def reasons(states, state):
    """某状态的(非静音变化)通知原因, 按顺序。"""
    return [r for s, r in states if s == state and r not in ("muted", "unmuted")]


def boom(_pcm: bytes) -> str:
    raise RuntimeError("模型崩了")


def no_file(path: str) -> bytes:
    raise FileNotFoundError(path)


# ---- 文本注入 ----
def test_text_injection_emits_without_wake():
    loop, out, _, _ = make(FakeAsr(["应该不会被用到"]))
    assert loop.on_text("帮我拿遥控器", 1_000) is True
    assert out == ["帮我拿遥控器"] and loop.state == IDLE
    assert loop.last_emit["source"] == "text"
    assert loop.asr.calls == []                            # 绕过 ASR
    assert loop.on_text("   ", 1_100) is False            # 空文本丢弃


def test_text_injection_that_is_echo_is_dropped():
    loop, out, _, _ = make(FakeAsr([""]))
    loop.on_say_start(SAY, 0)
    loop.on_say_end(100)
    assert loop.on_text("现在没有可以取消的任务", 500) is False      # 与刚播报的相同 → 回声
    assert loop.on_text("没有可以取消的任务", 600) is False         # 播报原文的子串也丢
    assert loop.on_text("帮我拿遥控器", 700) is True                  # 无关文本照常
    assert out == ["帮我拿遥控器"] and loop.stats["echo_dropped"] == 2
    assert loop.last_drop["reason"] == "echo"


# ---- 静音: 播报中音频不进 ASR ----
def test_audio_during_say_is_dropped_not_sent_to_asr():
    asr = FakeAsr(["不该被调用"])
    loop, out, _, _ = make(asr, end_silence_ms=0)
    loop.on_say_start(SAY, 0)                            # 时限 6850 ms, 不回报结束
    assert loop.on_wake(100, "button") is True             # 播报中允许唤醒, 但音频要等静音结束才进 ASR
    assert loop.on_audio(pcm16_const(1000, 500), 200) == "muted"
    loop.tick(2_000)                                        # 仍在播报
    assert loop.on_audio(pcm16_const(1000, 500), 2_000) == "muted"
    assert asr.calls == [] and len(loop._buffer) == 0
    loop.on_say_end(2_100)
    assert loop.on_audio(pcm16_const(1000, 500), 2_200) == "muted"   # 尾静音 300 ms 内也丢
    loop.tick(2_400)
    assert loop.on_audio(pcm16_const(1000, 500), 2_400) == "buffered"  # 解除后正常收音
    assert asr.calls == [] and out == []


def test_say_events_drive_mute_state():
    loop, _, states, _ = make(FakeAsr([""]))
    loop.on_say_start("好的", 1_000)
    assert loop.is_muted(1_500) and states[-1] == (IDLE, "muted")
    loop.on_say_end(2_000)
    assert loop.is_muted(2_000) and states[-1] == (IDLE, "muted")     # 进入尾静音
    assert loop.info()["mute_reason"] == "tail"
    loop.tick(2_300)
    assert not loop.is_muted(2_300) and states[-1] == (IDLE, "unmuted")


def test_watchdog_unmutes_inside_loop():
    loop, _, states, _ = make(FakeAsr([""]))
    loop.on_say_start("好的", 0)                           # 时限 3700 ms, 不回报结束
    loop.tick(max_speak_ms("好的") - 1)
    assert loop.is_muted(max_speak_ms("好的") - 1) and loop.gate.speaking
    loop.tick(max_speak_ms("好的") + 1)
    assert not loop.is_muted(max_speak_ms("好的") + 1)
    assert states[-1] == (IDLE, "unmuted") and loop.gate.watchdog_fired == 1


# ---- 唤醒 → 聆听 → ASR → 发布 ----
def test_wake_listen_asr_emit():
    asr = FakeAsr(["帮我拿遥控器"])
    loop, out, states, asr_log = make(asr)
    assert loop.on_wake(0, "kws") is True and loop.state == LISTENING
    assert loop.on_audio(pcm16_const(1000, 500), 300) == "buffered"
    assert loop.on_audio(pcm16_const(1000, 500), 800) == "buffered"
    loop.tick(2_300)                                        # 最后一次有声 800 + 端点静音 1500 → 提前结束聆听
    assert loop.state == IDLE and out == ["帮我拿遥控器"]
    assert len(asr.calls) == 1 and len(asr.calls[0]) == 2 * (2 * 500 * 16)   # 两块 500 ms: 采样数 × 2 字节
    assert reasons(states, LISTENING) == ["wake"] and reasons(states, ASR) == ["endpoint"]
    assert reasons(states, IDLE) == ["ok"]
    assert asr_log[0]["text"] == "帮我拿遥控器" and asr_log[0]["source"] == "kws" and asr_log[0]["result"] == "ok"
    assert loop.stats["emitted"] == 1


def test_second_wake_while_listening_is_ignored():
    loop, _, _, _ = make(FakeAsr([""]))
    assert loop.on_wake(0) is True
    assert loop.on_wake(100) is False                     # 正在聆听
    assert loop.stats["wakes"] == 1 and loop.last_drop["reason"] == "busy"


def test_listen_timeout_returns_idle():
    asr = FakeAsr([""])
    loop, out, states, _ = make(asr, end_silence_ms=0)    # 关闭端点, 只看 8 s 超时
    loop.on_wake(0)
    assert loop.on_audio(pcm16_const(1000, 500), 300) == "buffered"
    loop.tick(7_999)
    assert loop.state == LISTENING
    loop.tick(8_000)                                        # 最长 8 s
    assert loop.state == IDLE and out == [] and loop.stats["timeouts"] == 1
    assert reasons(states, ASR) == ["timeout"] and reasons(states, IDLE) == ["empty"]
    assert len(asr.calls) == 1


def test_listen_timeout_with_no_audio_skips_asr():
    asr = FakeAsr([""])
    loop, out, states, asr_log = make(asr)
    loop.on_wake(0)
    loop.tick(8_000)
    assert loop.state == IDLE and out == [] and asr.calls == [] and asr_log == []
    assert reasons(states, IDLE) == ["timeout_no_audio"] and loop.stats["timeouts"] == 1


def test_asr_empty_result_returns_idle():
    loop, out, states, asr_log = make(FakeAsr([""]), end_silence_ms=0, max_audio_bytes=3200)
    loop.on_wake(0)
    assert loop.on_audio(pcm16_const(1000, 300), 200) == "closed"
    assert loop.state == IDLE and out == [] and loop.stats["emitted"] == 0
    assert reasons(states, IDLE) == ["empty"] and asr_log[0]["result"] == "empty"


def test_asr_error_returns_idle_and_loop_recovers():
    loop, out, states, _ = make(FakeAsr(boom), end_silence_ms=0, max_audio_bytes=3200)
    loop.on_wake(0)
    loop.on_audio(pcm16_const(1000, 300), 100)
    assert loop.state == IDLE and out == [] and "模型崩了" in loop.last_error
    assert reasons(states, IDLE) == ["error"] and loop.stats["asr_failures"] == 1
    loop.on_wake(5_000)                                    # 出错后循环继续可用
    assert loop.state == LISTENING


def test_asr_result_that_is_echo_is_dropped():
    asr = FakeAsr([SAY])
    loop, out, states, _ = make(asr, end_silence_ms=0, max_audio_bytes=3200)
    loop.on_say_start(SAY, 0)
    loop.on_say_end(100)
    loop.tick(400)                                         # 尾静音结束
    loop.on_wake(500)
    loop.on_audio(pcm16_const(1000, 300), 600)             # 识别结果正好是刚播报的话
    assert out == [] and reasons(states, IDLE) == ["echo"] and loop.stats["echo_dropped"] == 1


def test_max_audio_bytes_closes_listening_immediately():
    asr = FakeAsr(["我吃了"])
    loop, out, states, _ = make(asr, max_audio_bytes=3200, end_silence_ms=0)
    loop.on_wake(0)
    assert loop.on_audio(pcm16_const(1000, 50), 100) == "buffered"
    assert loop.on_audio(pcm16_const(1000, 500), 300) == "closed"   # 收满 3200 字节立即识别
    assert out == ["我吃了"] and len(asr.calls[0]) == 3200 and reasons(states, ASR) == ["max_bytes"]


def test_audio_ignored_when_not_listening():
    asr = FakeAsr([""])
    loop, _, _, _ = make(asr)
    assert loop.on_audio(pcm16_const(1000, 500), 0) == "ignored"
    loop.tick(9_000)
    assert asr.calls == []


# ---- 降级 ----
def test_no_asr_engine_falls_back_to_injection():
    loop, out, states, _ = make(None)
    assert loop.fallback == "injection" and loop.info()["fallback"] == "injection"
    assert "没有 ASR 引擎" in loop.fallback_reason
    assert loop.on_text("呼叫帮助", 0) is True and out == ["呼叫帮助"]   # 文本注入仍可用
    loop.on_wake(1_000)
    loop.on_audio(pcm16_const(1000, 500), 1_100)
    loop.tick(9_000)
    assert loop.state == IDLE and reasons(states, IDLE) == ["no_asr"]
    assert loop.on_wav("/tmp/01.wav", 10_000) is False and loop.last_drop["reason"] == "no_asr"


def test_no_live_audio_falls_back_to_injection_with_reason():
    loop, _, _, _ = make(FakeAsr([""]), live_audio=False, fallback_reason="麦克风不可用", read_wav_16k=no_file)
    assert loop.fallback == "injection" and loop.fallback_reason == "麦克风不可用"
    assert loop.on_wav("/x.wav", 0) is False               # WAV 读不出来(文件不存在)
    assert loop.last_drop["reason"] == "wav_error" and loop.state == IDLE


def test_full_pipeline_has_no_fallback():
    loop, _, _, _ = make(FakeAsr([""]))
    assert loop.fallback is None and loop.fallback_reason == ""


# ---- WAV 注入 ----
def test_wav_injection_goes_through_asr():
    asr = FakeAsr({FakeAsr.key(pcm16_const(1000, 400)): "帮我拿遥控器"})
    loop, out, states, asr_log = make(asr, read_wav_16k=lambda p: pcm16_const(1000, 400))
    assert loop.on_wav("/wav/01.wav", 5_000) is True        # 不需要唤醒
    assert out == ["帮我拿遥控器"] and len(asr.calls) == 1 and loop.state == IDLE
    assert reasons(states, ASR) == ["wav"] and asr_log[0]["reason"] == "wav" and loop.last_asr["source"] == "wav"


def test_wav_injection_respects_mute_and_echo():
    asr = FakeAsr([SAY, "我吃了"])
    loop, out, _, _ = make(asr, read_wav_16k=lambda p: pcm16_const(1000, 400))
    loop.on_say_start("别的播报内容很长", 0)                 # 播报中
    assert loop.on_wav("/w/01.wav", 10) is False and loop.last_drop["reason"] == "muted"
    loop.on_say_end(100)
    loop.on_say_start(SAY, 200)                           # 刚播过 SAY
    loop.on_say_end(300)
    loop.tick(700)                                        # 静音结束
    loop.on_wav("/w/01.wav", 800)                          # 识别结果 == SAY → 回声丢弃
    loop.on_wav("/w/02.wav", 900)                          # 下一条正常
    assert out == ["我吃了"] and loop.stats["echo_dropped"] == 1 and loop.stats["wav_injections"] == 2


def test_wav_read_error_is_reported():
    loop, _, states, _ = make(FakeAsr([""]), read_wav_16k=no_file)
    assert loop.on_wav("/missing.wav", 0) is False
    assert loop.last_drop["reason"] == "wav_error" and reasons(states, IDLE) == ["wav_error"]
    assert "读取 WAV 失败" in loop.last_error
