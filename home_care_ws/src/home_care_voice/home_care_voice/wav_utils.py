"""WAV 读写与 16 kHz 单声道 PCM16 归一化。

只用标准库 wave / array(不用 audioop: Python 3.13 已移除)。
包内 ASR / 唤醒词路径的音频统一为: 16 kHz、单声道、16 位小端有符号 PCM(bytes)。
TTS 输出保持模型自己的采样率(vits-zh 系列多为 22.05 / 44.1 kHz), 只在需要时重采样。
"""
from __future__ import annotations

import array
import io
import math
import os
import struct
import sys
import wave
from dataclasses import dataclass
from typing import Iterable, Union

TARGET_RATE = 16000                      # ASR / 唤醒词模型要求的采样率
BYTES_PER_SAMPLE = 2
INT16_MIN, INT16_MAX = -32768, 32767
_LITTLE_ENDIAN = sys.byteorder == "little"

PathLike = Union[str, os.PathLike]


@dataclass
class WavData:
    pcm: bytes          # 16 位有符号 PCM(各声道交错), 采样率仍是文件原值
    sample_rate: int
    channels: int

    @property
    def num_frames(self) -> int:
        return len(self.pcm) // (BYTES_PER_SAMPLE * self.channels)

    @property
    def duration_ms(self) -> int:
        return self.num_frames * 1000 // self.sample_rate

    def to_16k_mono(self) -> bytes:
        return to_16k_mono(self.pcm, self.sample_rate, self.channels)


def _clamp16(v: int) -> int:
    return INT16_MIN if v < INT16_MIN else INT16_MAX if v > INT16_MAX else v


def _h_array_to_bytes(a: array.array) -> bytes:
    """array('h') 是本机字节序 → WAV 要求的小端。"""
    if not _LITTLE_ENDIAN:
        swapped = array.array("h", a)
        swapped.byteswap()
        return swapped.tobytes()
    return a.tobytes()


def _bytes_to_h_array(b: bytes) -> array.array:
    a = array.array("h")
    a.frombytes(b[: len(b) // 2 * 2])
    if not _LITTLE_ENDIAN:
        a.byteswap()
    return a


def _raw_to_pcm16(raw: bytes, sampwidth: int) -> bytes:
    """8 位无符号 / 16 / 24 / 32 位有符号整数 PCM → 16 位有符号(高位对齐, 低位移掉)。"""
    if sampwidth == 2:
        return bytes(raw)
    if sampwidth == 1:
        return _h_array_to_bytes(array.array("h", ((b - 128) << 8 for b in raw)))
    if sampwidth == 3:
        n = len(raw) // 3
        return _h_array_to_bytes(
            array.array("h", (int.from_bytes(raw[i * 3:i * 3 + 3], "little", signed=True) >> 8 for i in range(n))))
    if sampwidth == 4:
        n = len(raw) // 4
        return _h_array_to_bytes(
            array.array("h", (_clamp16(s >> 16) for s in struct.unpack(f"<{n}i", raw[: n * 4]))))
    raise ValueError(f"不支持的 WAV 采样位宽: {sampwidth * 8} 位(只支持整数 PCM 8/16/24/32 位)")


def read_wav(path: PathLike) -> WavData:
    """读 PCM WAV, 统一成 16 位有符号 PCM(原采样率、原声道数)。
    文件不存在 / 打不开 → OSError; 格式不支持(如浮点 WAV)或内容损坏 → ValueError。"""
    try:
        with wave.open(str(path), "rb") as wf:
            channels, width, rate, frames = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
            raw = wf.readframes(frames)
    except (wave.Error, EOFError) as err:      # wave.Error 不是内建异常的子类, 统一成 ValueError
        raise ValueError(f"无法读取 WAV {path}: {err}") from err
    if rate <= 0 or channels < 1:
        raise ValueError(f"WAV 参数非法 {path}: sample_rate={rate}, channels={channels}")
    return WavData(_raw_to_pcm16(raw, width), rate, channels)


def _write_pcm16_wav(target, pcm: bytes, sample_rate: int, channels: int) -> None:
    if channels < 1 or sample_rate <= 0:
        raise ValueError(f"WAV 参数非法: sample_rate={sample_rate}, channels={channels}")
    if len(pcm) % (BYTES_PER_SAMPLE * channels):
        raise ValueError(f"PCM 字节数 {len(pcm)} 不是 {channels} 声道 × 2 字节的整帧数")
    with wave.open(target, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(BYTES_PER_SAMPLE)
        wf.setframerate(int(sample_rate))
        wf.writeframes(bytes(pcm))


def write_wav(path: PathLike, pcm: bytes, sample_rate: int, channels: int = 1) -> None:
    """写 16 位 PCM WAV 文件。"""
    _write_pcm16_wav(str(path), pcm, sample_rate, channels)


def wav_bytes(pcm: bytes, sample_rate: int, channels: int = 1) -> bytes:
    """PCM16 → 内存里的 WAV 文件字节(给 aplay / sounddevice.WaveObject 这类只吃 WAV 或原始 PCM 的播放器用)。"""
    buf = io.BytesIO()
    _write_pcm16_wav(buf, pcm, sample_rate, channels)
    return buf.getvalue()


def mixdown_mono(pcm: bytes, channels: int) -> bytes:
    """多声道 → 单声道: 各声道取平均, 四舍五入并限幅到 16 位有符号范围。"""
    if channels == 1:
        return bytes(pcm)
    if channels < 1:
        raise ValueError(f"channels={channels} 非法")
    samples = _bytes_to_h_array(pcm)
    usable = len(samples) // channels * channels
    out = array.array("h", bytes(BYTES_PER_SAMPLE * (usable // channels)))
    for i in range(0, usable, channels):
        acc = 0
        for c in range(i, i + channels):
            acc += samples[c]
        out[i // channels] = _clamp16(round(acc / channels))
    return _h_array_to_bytes(out)


def resample_linear(pcm: bytes, src_rate: int, dst_rate: int = TARGET_RATE) -> bytes:
    """单声道 PCM16 线性插值重采样, 时长保持(±1 个采样)。纯 Python, 短音频足够快。"""
    if src_rate <= 0 or dst_rate <= 0:
        raise ValueError(f"采样率非法: {src_rate} → {dst_rate}")
    if src_rate == dst_rate:
        return bytes(pcm)
    samples = _bytes_to_h_array(pcm)
    n = len(samples)
    if n == 0:
        return b""
    n_out = -(-n * dst_rate // src_rate)            # ceil, 保证时长不缩短
    if n == 1:
        return _h_array_to_bytes(array.array("h", [samples[0]] * n_out))
    out = array.array("h", bytes(BYTES_PER_SAMPLE * n_out))
    last = n - 1
    for i in range(n_out):
        num = i * src_rate                          # 源位置 = i × src/dst, 全整数运算
        j = num // dst_rate
        if j >= last:
            out[i] = samples[last]
            continue
        rem = num - j * dst_rate                    # 0 ≤ rem < dst_rate
        out[i] = round(samples[j] + (samples[j + 1] - samples[j]) * rem / dst_rate)
    return _h_array_to_bytes(out)


def to_16k_mono(pcm: bytes, sample_rate: int, channels: int = 1) -> bytes:
    """任意采样率 / 声道数的 PCM16 → 16 kHz 单声道 PCM16。"""
    return resample_linear(mixdown_mono(pcm, channels), sample_rate, TARGET_RATE)


def load_16k_mono(path: PathLike) -> bytes:
    """读 WAV 文件并归一化成 16 kHz 单声道 PCM16(WAV 注入 / 识别率评测用)。"""
    return read_wav(path).to_16k_mono()


def pcm16_duration_ms(pcm: bytes, sample_rate: int = TARGET_RATE) -> int:
    return len(pcm) * 1000 // (BYTES_PER_SAMPLE * sample_rate)


def pcm16_rms(pcm: bytes) -> float:
    """一个音频块的 RMS 幅度(简易能量 VAD, 代替 audioop.rms)。"""
    samples = _bytes_to_h_array(pcm)
    n = len(samples)
    if n == 0:
        return 0.0
    return math.sqrt(sum(s * s for s in samples) / n)


def pcm16_to_floats(pcm: bytes) -> list[float]:
    """PCM16 → 浮点列表(÷32768, 范围 [-1, 1)); sherpa-onnx accept_waveform 的输入格式。"""
    return [s / 32768.0 for s in _bytes_to_h_array(pcm)]


def floats_to_pcm16(samples: Iterable[Union[float, int]]) -> bytes:
    """浮点采样(标称 [-1, 1]) → PCM16; 超出范围限幅, 四舍五入。"""
    return _h_array_to_bytes(array.array("h", (_clamp16(round(float(s) * 32767.0)) for s in samples)))


__all__ = ["TARGET_RATE", "INT16_MIN", "INT16_MAX", "WavData", "read_wav", "write_wav", "wav_bytes", "mixdown_mono",
           "resample_linear", "to_16k_mono", "load_16k_mono", "pcm16_duration_ms", "pcm16_rms",
           "pcm16_to_floats", "floats_to_pcm16"]
