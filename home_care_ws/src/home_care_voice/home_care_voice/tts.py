"""TTS 引擎: 接口 + 假引擎 + sherpa-onnx VITS 包装(延迟导入) + write_wav。

sherpa-onnx 的 Python API 以安装版本为准(按 k2-fsa/sherpa-onnx tag v2.0.4 源码核对)。注意: v2.0.x 的包里已经没有
offline_tts.py, TTS 类直接由 C 扩展导出, 核对的是绑定源码与官方示例 python-api-examples/offline-tts.py:
  python/csrc/offline-tts-vits-model-config.cc  OfflineTtsVitsModelConfig(model, lexicon="", tokens, data_dir="",
                                                dict_dir="", noise_scale=0.667, noise_scale_w=0.8, length_scale=1.0)   model / tokens 必填
  python/csrc/offline-tts-model-config.cc       OfflineTtsModelConfig(vits=, matcha=, ..., num_threads=1, debug=False, provider="cpu")
  python/csrc/offline-tts.cc                   OfflineTtsConfig(model, rule_fsts="", rule_fars="", max_num_sentences=1, silence_scale=0.2).validate()
                                                OfflineTts(config).generate(text, sid=0, speed=1.0) → GeneratedAudio(.samples 浮点, .sample_rate), 属性 .sample_rate
"""
from __future__ import annotations

import array
import importlib
import math
from pathlib import Path
from typing import Protocol

from .asr import SHERPA_NOT_INSTALLED, resolve_model_root
from .wav_utils import TARGET_RATE, PathLike, WavData, floats_to_pcm16, write_wav

TONE_HZ = 440.0
TONE_AMPLITUDE = 800            # 低幅正弦 ≈ -32 dBFS
FAKE_SECONDS_PER_CHAR = 0.12
RULE_FST_ORDER = ("phone.fst", "date.fst", "number.fst")   # 官方示例里的顺序: 文本规范化从左到右
_VOCODER_WORDS = ("vocos", "hifigan", "vocoder")


class TtsEngine(Protocol):
    name: str
    sample_rate: int

    def synthesize(self, text: str) -> tuple[bytes, int]:
        """文本 → (PCM16 bytes, sample_rate)。"""
        ...


def _import_sherpa():
    try:
        return importlib.import_module("sherpa_onnx")
    except ImportError as err:
        raise RuntimeError(f"{SHERPA_NOT_INSTALLED} ({err})") from err


def _is_vocoder(name: str) -> bool:
    low = name.lower()
    return any(w in low for w in _VOCODER_WORDS)


def _looks_like_vits_dir(p: Path) -> bool:
    if not (p / "tokens.txt").is_file():
        return False
    return any(q.is_file() and q.suffix == ".onnx" and not _is_vocoder(q.name) for q in p.iterdir())


def _pick_vits_model(root: Path) -> Path:
    onnx = [q for q in root.iterdir() if q.is_file() and q.suffix == ".onnx" and not _is_vocoder(q.name)]
    if not onnx:
        raise ValueError(f"{root}: 未找到 VITS 模型(*.onnx)")
    matcha = [q for q in onnx if q.name.startswith("model-steps")]
    if matcha and len(onnx) == len(matcha):
        raise ValueError(f"{root}: 看起来是 Matcha 声学模型(matcha-icefall-zh-baker 需要另配声码器 vocos), 本包装只适配 VITS")
    return max(onnx, key=lambda q: q.stat().st_size)      # 声学模型一定是最大的那个 onnx


def _rule_fsts(root: Path) -> str:
    """文本规范化 FST: 整包的 rule.fst 优先, 否则按官方示例顺序拼接 phone/date/number。"""
    combined = root / "rule.fst"
    if combined.is_file():
        return str(combined)
    return ",".join(str(root / n) for n in RULE_FST_ORDER if (root / n).is_file())


def _build(cls, kwargs: dict, optional: tuple[str, ...]):
    """按关键字构造; 安装版本不认识的 *可选* 参数(新旧版本字段有差异)就逐个去掉重试, 必填参数出问题原样抛出。"""
    try:
        return cls(**kwargs)
    except TypeError as first:
        for name in optional:
            if name not in kwargs:
                continue
            reduced = {k: v for k, v in kwargs.items() if k != name}
            try:
                return cls(**reduced)
            except TypeError:
                continue
        raise first


def _floats_to_pcm16(samples) -> bytes:
    """sherpa 的 GeneratedAudio.samples 是浮点列表(或 ndarray); 有 numpy 就用 numpy, 否则纯 Python。"""
    try:
        import numpy as np
    except ImportError:
        return floats_to_pcm16(samples)
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return b""
    return np.rint(np.clip(arr, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


class FakeTts:
    """假 TTS: 按字数生成对应时长的 PCM16(低幅正弦或静音), 用来测"say → 出声"的流水线时延、在没有模型时跑通链路。"""

    name = "fake"

    def __init__(self, sample_rate: int = TARGET_RATE, seconds_per_char: float = FAKE_SECONDS_PER_CHAR,
                 mode: str = "tone", frequency: float = TONE_HZ, amplitude: int = TONE_AMPLITUDE):
        if mode not in ("tone", "silence"):
            raise ValueError(f"FakeTts mode 只能是 tone / silence: {mode}")
        self._rate = int(sample_rate)
        self.seconds_per_char = float(seconds_per_char)
        self.mode = mode
        self.frequency = float(frequency)
        self.amplitude = int(amplitude)
        self.calls: list[str] = []

    @property
    def sample_rate(self) -> int:
        return self._rate

    @staticmethod
    def count_chars(text: str) -> int:
        return len("".join((text or "").split()))          # 去掉空白后的字数

    def duration_ms(self, text: str) -> int:
        return int(round(self.count_chars(text) * self.seconds_per_char * 1000))

    def synthesize(self, text: str) -> tuple[bytes, int]:
        self.calls.append(text)
        n = int(round(self.count_chars(text) * self.seconds_per_char * self._rate))
        rate = self._rate
        if self.mode == "silence" or self.amplitude <= 0 or n <= 0:
            return bytes(2 * n), rate
        fade = max(1, int(0.005 * rate))                  # 5 ms 淡入淡出, 避免咔哒声
        step = 2 * math.pi * self.frequency / rate
        amp = self.amplitude

        def _sample(i: int) -> int:
            env = min(1.0, i / fade, (n - 1 - i) / fade)
            return int(amp * env * math.sin(step * i))

        return array.array("h", (_sample(i) for i in range(n))).tobytes(), rate


class SherpaOnnxVitsTts:
    """sherpa-onnx 离线 VITS TTS(延迟导入 sherpa_onnx)。
    model_dir 自动识别: 最大的 *.onnx(声学模型)、lexicon.txt、tokens.txt、dict/(jieba 分词)、rule.fst 或 phone/date/number.fst。
    适配: vits-zh-hf-fanchen-C(113.8 MB)、vits-zh-aishell3(140.1 MB)等 vits-zh 系列。
    """
    name = "sherpa-vits"

    def __init__(self, model_dir: PathLike, num_threads: int = 1, sid: int = 0, speed: float = 1.0):
        root = resolve_model_root(model_dir, _looks_like_vits_dir, "TTS")    # 先查目录(没装 sherpa 也能给出准确的路径报错)
        model = _pick_vits_model(root)
        tokens = root / "tokens.txt"
        lexicon = root / "lexicon.txt"
        dict_dir = root / "dict"
        vits_kwargs: dict = {"model": str(model),
                             "tokens": str(tokens) if tokens.is_file() else "",
                             "lexicon": str(lexicon) if lexicon.is_file() and lexicon.stat().st_size > 0 else ""}
        if dict_dir.is_dir():
            vits_kwargs["dict_dir"] = str(dict_dir)
        sherpa = _import_sherpa()                                         # 延迟导入 sherpa_onnx
        # 以安装版本 API 为准: OfflineTtsVitsModelConfig(model, lexicon, tokens, data_dir, dict_dir, ...)
        vits = _build(sherpa.OfflineTtsVitsModelConfig, vits_kwargs, optional=("dict_dir", "lexicon"))
        model_config = sherpa.OfflineTtsModelConfig(vits=vits, num_threads=max(1, int(num_threads)), provider="cpu")
        rule_fsts = _rule_fsts(root)
        try:
            config = sherpa.OfflineTtsConfig(model=model_config, rule_fsts=rule_fsts)
        except TypeError:                                   # 更老的版本没有关键字构造
            config = sherpa.OfflineTtsConfig()
            config.model = model_config
            config.rule_fsts = rule_fsts
        validate = getattr(config, "validate", None)
        if callable(validate) and not validate():
            raise ValueError(f"TTS 配置校验失败: {root}(模型 {model.name}, lexicon={vits_kwargs['lexicon'] or '无'}, "
                             f"rule_fsts={rule_fsts or '无'}); 请对照 sherpa-onnx 文档里该模型的用法")
        self._tts = sherpa.OfflineTts(config)
        self.model_dir = str(root)
        self.model_file = str(model)
        self.rule_fsts = rule_fsts
        self.sid = int(sid)
        self.speed = float(speed)

    @property
    def sample_rate(self) -> int:
        return int(self._tts.sample_rate)

    @property
    def num_speakers(self) -> int:
        return int(getattr(self._tts, "num_speakers", 0))

    def synthesize(self, text: str) -> tuple[bytes, int]:
        text = (text or "").strip()
        if not text:
            return b"", self.sample_rate
        try:
            try:
                # 以安装版本 API 为准: generate(text, sid=0, speed=1.0, callback=None) → .samples / .sample_rate
                audio = self._tts.generate(text, sid=self.sid, speed=self.speed)
            except TypeError:
                audio = self._tts.generate(text, self.sid, self.speed)   # 旧版本不接受关键字参数
        except Exception as err:
            raise RuntimeError(f"TTS 合成失败: {err}") from err
        pcm = _floats_to_pcm16(audio.samples)
        if not pcm:
            raise RuntimeError("TTS 合成结果为空(请看 sherpa-onnx 的报错日志, 通常是 lexicon / rule.fst 配置不对)")
        return pcm, int(audio.sample_rate)


def to_wav_data(pcm: bytes, sample_rate: int) -> WavData:
    return WavData(pcm, sample_rate, 1)


__all__ = ["TtsEngine", "FakeTts", "SherpaOnnxVitsTts", "write_wav", "to_wav_data"]
