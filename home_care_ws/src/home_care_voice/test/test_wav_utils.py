#!/usr/bin/env python3
"""wav_utils 纯逻辑单测(不需要 ROS / sherpa): WAV 读写、16 kHz 单声道归一化、线性插值重采样。
临时 WAV 用标准库 wave 模块生成(tmp_path)。

python3 -m pytest -q home_care_ws/src/home_care_voice/test/test_wav_utils.py
"""
import struct
import sys
import wave
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_voice import wav_utils  # noqa: E402
from home_care_voice.wav_utils import INT16_MAX, INT16_MIN, TARGET_RATE, floats_to_pcm16, pcm16_to_floats  # noqa: E402


def pcm16(samples) -> bytes:
    return struct.pack(f"<{len(samples)}h", *[int(s) for s in samples])


def make_wav(path, raw: bytes, rate: int, sampwidth: int = 2, channels: int = 1):
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(rate)
        wf.writeframes(raw)
    return Path(path)


def samples_of(pcm: bytes) -> list:
    return [s[0] for s in struct.iter_unpack("<h", pcm)]


def test_round_trip_16k_mono(tmp_path):
    src = pcm16(range(-500, 500))
    p = make_wav(tmp_path / "a.wav", src, 16_000)
    wav = wav_utils.read_wav(p)
    assert (wav.sample_rate, wav.channels, wav.num_frames, wav.duration_ms) == (16_000, 1, 1000, 62)
    assert wav.to_16k_mono() == src                      # 已是目标格式: 原样返回
    assert wav_utils.load_16k_mono(p) == src


def test_resample_8k_to_16k_linear_interpolation(tmp_path):
    ramp = pcm16(range(0, 800, 1))                      # 8 kHz, 0.1 s, 每个采样 +1
    p = make_wav(tmp_path / "b.wav", ramp, 8_000)
    out = wav_utils.load_16k_mono(p)
    assert len(out) == 2 * 1600                          # 时长 0.1 s 保持 → 1600 个采样
    s = samples_of(out)
    assert s[0] == 0 and s[1] == 0                       # 中点 = (0 + 1) / 2 = 0.5 → round → 0(银行家舍入)
    assert s[2] == 1 and s[3] == 2                      # i*0.5 → 偶数下标落在整数点, 奇数下标落在中点
    assert s[-1] == 799
    assert wav_utils.pcm16_duration_ms(out) == 100


def test_resample_preserves_constant_signal_and_duration(tmp_path):
    const = pcm16([1234] * 4410)                        # 44.1 kHz, 0.1 s
    p = make_wav(tmp_path / "c.wav", const, 44_100)
    out = wav_utils.load_16k_mono(p)
    assert set(samples_of(out)) == {1234}
    assert len(out) // 2 in (1600, 1601)                 # 0.1 s ≈ 1600 个采样(±1)


def test_stereo_mixdown_averages_channels(tmp_path):
    left, right = [1000] * 400, [3000] * 400
    raw = b"".join(struct.pack("<hh", l, r) for l, r in zip(left, right))
    p = make_wav(tmp_path / "d.wav", raw, 16_000, channels=2)
    wav = wav_utils.read_wav(p)
    assert wav.channels == 2 and wav.num_frames == 400
    assert set(samples_of(wav.to_16k_mono())) == {2000}


def test_int16_range_is_respected_in_mixdown(tmp_path):
    pairs = [(INT16_MAX, INT16_MAX), (INT16_MIN, INT16_MIN), (INT16_MAX, INT16_MIN), (32766, 32767)]
    raw = b"".join(struct.pack("<hh", *pair) for pair in pairs)
    mono = samples_of(wav_utils.read_wav(make_wav(tmp_path / "e.wav", raw, 16_000, channels=2)).to_16k_mono())
    assert mono[0] == INT16_MAX and mono[1] == INT16_MIN
    assert abs(mono[2]) <= 1                           # (32767 + -32768) / 2 = -0.5
    assert mono[3] in (32766, 32767)


def test_8bit_unsigned_wav(tmp_path):
    p = make_wav(tmp_path / "f.wav", bytes([128, 255, 0, 200]), 8_000, sampwidth=1)
    assert samples_of(wav_utils.read_wav(p).pcm) == [0, 32512, INT16_MIN, 18432]


def test_24bit_and_32bit_wav_map_to_int16(tmp_path):
    raw24 = (0x7FFFFF).to_bytes(3, "little") + (-8388608).to_bytes(3, "little", signed=True)
    assert samples_of(wav_utils.read_wav(make_wav(tmp_path / "g.wav", raw24, 16_000, sampwidth=3)).pcm) == [INT16_MAX, INT16_MIN]
    raw32 = struct.pack("<4i", 32767 << 16, -32768 << 16, 2**31 - 1, -(2**31))
    assert samples_of(wav_utils.read_wav(make_wav(tmp_path / "h.wav", raw32, 16_000, sampwidth=4)).pcm) == [32767, INT16_MIN, INT16_MAX, INT16_MIN]


def test_write_and_read_back(tmp_path):
    pcm = pcm16([0, 1, -1, INT16_MAX, INT16_MIN])
    p = tmp_path / "out.wav"
    wav_utils.write_wav(p, pcm, TARGET_RATE)
    assert wav_utils.read_wav(p).pcm == pcm
    with pytest.raises(ValueError):
        wav_utils.write_wav(tmp_path / "bad.wav", b"\x00", TARGET_RATE)    # 半个采样


def test_read_errors(tmp_path):
    with pytest.raises(OSError):
        wav_utils.read_wav(tmp_path / "missing.wav")
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"not a wav file at all")
    with pytest.raises(ValueError):
        wav_utils.read_wav(bad)


def test_edge_cases():
    assert wav_utils.resample_linear(b"", 8_000, 16_000) == b""
    assert wav_utils.resample_linear(pcm16([7]), 8_000, 16_000) == pcm16([7, 7])
    assert wav_utils.resample_linear(pcm16([1, 2, 3]), 16_000, 16_000) == pcm16([1, 2, 3])
    assert wav_utils.mixdown_mono(pcm16([1, 2]), 1) == pcm16([1, 2])
    assert wav_utils.pcm16_rms(b"") == 0.0
    with pytest.raises(ValueError):
        wav_utils.resample_linear(pcm16([1]), 0, 16_000)


def test_float_conversion_round_trip_and_clamp():
    pcm = floats_to_pcm16([1.0, -1.0, 2.0, -2.0, 0.5, 0.25])
    assert samples_of(pcm) == [32767, -32767, INT16_MAX, INT16_MIN, 16384, 8192]   # ±2.0 超出范围 → 限幅
    assert pcm16_to_floats(pcm[:4]) == [32767 / 32768, -32767 / 32768]   # 前两个采样
    assert floats_to_pcm16([]) == b""


def test_rms_matches_audioop_semantics():
    assert wav_utils.pcm16_rms(bytes(2 * 100)) == 0.0
    assert wav_utils.pcm16_rms(pcm16([1000] * 50)) == pytest.approx(1000.0)
    assert wav_utils.pcm16_rms(pcm16([1000, -1000] * 25)) == pytest.approx(1000.0)


def test_write_wav_reexported_from_tts_module():
    from home_care_voice.tts import write_wav
    assert write_wav is wav_utils.write_wav
