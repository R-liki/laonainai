"""ASR 引擎与音频 / 文本来源。

- AsrEngine          引口(transcribe(pcm16_16k) -> str)
- SherpaOnnxAsr      sherpa-onnx 包装, 延迟导入; 优先流式 zipformer transducer, 兼容离线 zipformer / paraformer
- FakeAsr            假引擎(测试用): 按内容哈希或顺序返回文本
- TextInjector       文本注入(代替 ASR)
- WaveFileSource     WAV 文件音频源
- MicrophoneSource   麦克风源(sounddevice, 延迟导入, 可选)

sherpa_onnx / sounddevice 没装时一律抛 RuntimeError, 由 voice_node 捕获后降级为注入模式。
sherpa-onnx 的 Python API 以安装版本为准(本包装按 k2-fsa/sherpa-onnx tag v2.0.4 的源码核对):
  sherpa-onnx/python/sherpa_onnx/online_recognizer.py  OnlineRecognizer.from_transducer(tokens, encoder, decoder, joiner, num_threads, ...)
  sherpa-onnx/python/sherpa_onnx/offline_recognizer.py OfflineRecognizer.from_transducer / from_paraformer
  sherpa-onnx/python/csrc/online-stream.cc             stream.accept_waveform(sample_rate, waveform)  waveform: float, [-1, 1]
"""
from __future__ import annotations

import hashlib
import importlib
from collections import deque
from pathlib import Path
from typing import Callable, Optional, Protocol, Union

from .wav_utils import TARGET_RATE, PathLike, pcm16_to_floats

SHERPA_NOT_INSTALLED = "未安装 sherpa-onnx: 见 scripts/install_models.sh"
TAIL_PAD_SAMPLES = int(0.5 * TARGET_RATE)     # 流式识别尾部补 0.5 s 静音, 让解码器把最后几帧吐完
MIN_INPUT_SAMPLES = 160                       # < 10 ms 的音频直接当空
MAX_DECODE_STEPS = 5_000                     # 每次 decode 约消费 32 ms 音频; 加上限只为防止库异常时死循环


class AsrEngine(Protocol):
    name: str

    def transcribe(self, pcm16_16k: bytes) -> str:
        """16 kHz 单声道 PCM16(bytes) → 识别文本; 没听清返回空串。"""
        ...


def _import_sherpa():
    try:
        return importlib.import_module("sherpa_onnx")
    except ImportError as err:
        raise RuntimeError(f"{SHERPA_NOT_INSTALLED} ({err})") from err


def resolve_model_root(model_dir: PathLike, looks_right: Callable[[Path], bool], what: str) -> Path:
    """model_dir 可以直接是模型目录, 也可以是只含一个模型子目录的父目录(如 models/asr/)。"""
    root = Path(model_dir).expanduser()
    if not root.is_dir():
        raise ValueError(f"{what}模型目录不存在: {root}")
    if looks_right(root):
        return root
    subs = [p for p in sorted(root.iterdir()) if p.is_dir() and not p.name.startswith(".") and looks_right(p)]
    if len(subs) == 1:
        return subs[0]
    raise ValueError(f"{what}模型目录里找不到完整模型: {root}"
                     + (f"(含 tokens.txt 的子目录有多个: {[p.name for p in subs]}, 请直接指定其中一个)" if subs else ""))


def _onnx_files(root: Path, pattern: str) -> list[Path]:
    return sorted(p for p in root.glob(pattern) if p.is_file() and p.suffix == ".onnx")


def _pick(cands: list[Path], prefer_int8: bool) -> Optional[Path]:
    """同一类模型可能同时有 fp32 和 .int8. 两个文件, 按 prefer_int8 选。"""
    int8 = [p for p in cands if ".int8." in p.name]
    fp = [p for p in cands if ".int8." not in p.name]
    ordered = int8 + fp if prefer_int8 else fp + int8
    return ordered[0] if ordered else None


def _looks_like_asr_dir(p: Path) -> bool:
    if not (p / "tokens.txt").is_file():
        return False
    return any(True for _ in p.glob("encoder*.onnx")) or any(True for _ in p.glob("model*.onnx"))


def _looks_like_kws_dir(p: Path) -> bool:
    return (p / "tokens.txt").is_file() and any(True for _ in p.glob("encoder*.onnx"))


class SherpaOnnxAsr:
    """sherpa-onnx 识别引擎(延迟导入 sherpa_onnx)。

    目录里有 encoder / decoder / joiner + tokens.txt → 先按流式 zipformer transducer 加载(中文流式 14M 模型);
    加载失败说明其实是离线 zipformer → 改用 OfflineRecognizer.from_transducer。
    目录里只有 model*.onnx + tokens.txt → 按离线 paraformer 加载(paraformer-zh 987.5 MB 超出本包预算, 不建议)。
    """
    name = "sherpa"

    def __init__(self, model_dir: PathLike, num_threads: int = 2, prefer_int8: Optional[bool] = None):
        root = resolve_model_root(model_dir, _looks_like_asr_dir, "ASR")   # 先查目录(没装 sherpa 也能给出准确的路径报错)
        tokens = root / "tokens.txt"
        num_threads = max(1, int(num_threads))
        prefer_int8 = False if prefer_int8 is None else bool(prefer_int8)
        encoder = _pick(_onnx_files(root, "encoder*.onnx"), prefer_int8)
        decoder = _pick(_onnx_files(root, "decoder*.onnx"), False)        # decoder 很小, 不量化
        joiner = _pick(_onnx_files(root, "joiner*.onnx"), prefer_int8)
        sherpa = _import_sherpa()                                   # 延迟导入 sherpa_onnx
        errors: list[str] = []
        if encoder and decoder and joiner:
            # 以安装版本 API 为准: OnlineRecognizer.from_transducer(tokens, encoder, decoder, joiner, num_threads, ...)
            try:
                self._recognizer = sherpa.OnlineRecognizer.from_transducer(
                    tokens=str(tokens), encoder=str(encoder), decoder=str(decoder), joiner=str(joiner), num_threads=num_threads)
                self.kind = "online_transducer"
            except Exception as err:
                errors.append(f"流式加载失败: {err}")
                try:
                    self._recognizer = sherpa.OfflineRecognizer.from_transducer(
                        encoder=str(encoder), decoder=str(decoder), joiner=str(joiner), tokens=str(tokens), num_threads=num_threads)
                    self.kind = "offline_transducer"
                except Exception as err2:
                    raise RuntimeError(f"{root}: 流式 / 离线 transducer 都加载失败: {errors[0]}; 离线: {err2}") from err2
        else:
            model = _pick(_onnx_files(root, "model*.onnx"), True)
            if not model:
                raise ValueError(f"{root}: 未找到模型文件(需要 encoder/decoder/joiner + tokens.txt, 或 model*.onnx + tokens.txt)")
            try:
                self._recognizer = sherpa.OfflineRecognizer.from_paraformer(
                    paraformer=str(model), tokens=str(tokens), num_threads=num_threads)
                self.kind = "offline_paraformer"
            except Exception as err:
                raise RuntimeError(f"{model.name}: 离线模型加载失败(本包装只适配 paraformer / zipformer): {err}") from err
        self.model_dir = str(root)
        self.sample_rate = TARGET_RATE

    def transcribe(self, pcm16_16k: bytes) -> str:
        """整段音频一次性识别。流式模型: 全部喂入 + 尾部静音 + 逐帧解码; 离线模型: 一次 decode。"""
        pcm = bytes(pcm16_16k)[: len(pcm16_16k) // 2 * 2]
        if len(pcm) < 2 * MIN_INPUT_SAMPLES:
            return ""
        samples = pcm16_to_floats(pcm)          # int16 ÷ 32768 → [-1, 1)
        try:
            if self.kind == "online_transducer":
                stream = self._recognizer.create_stream()
                stream.accept_waveform(TARGET_RATE, samples)
                stream.accept_waveform(TARGET_RATE, [0.0] * TAIL_PAD_SAMPLES)
                stream.input_finished()
                steps = 0
                while self._recognizer.is_ready(stream) and steps < MAX_DECODE_STEPS:
                    self._recognizer.decode_stream(stream)
                    steps += 1
                return self._recognizer.get_result(stream).strip()
            stream = self._recognizer.create_stream()
            stream.accept_waveform(TARGET_RATE, samples)
            self._recognizer.decode_stream(stream)
            return stream.result.text.strip()
        except Exception as err:
            raise RuntimeError(f"ASR 识别失败: {err}") from err


class FakeAsr:
    """假 ASR(测试 / 联调用, 不需要 sherpa)。script 三种写法:
      dict      {PCM16 内容的 sha1 前 16 位: 文本}  按内容哈希返回, 未命中返回 ""
      list      按调用顺序依次返回, 用完返回 ""
      callable  script(pcm16_16k) -> str
    """
    name = "fake"

    def __init__(self, script: Union[dict, list, tuple, Callable[[bytes], str]]):
        self._script = script
        self._seq_i = 0
        self.calls: list[bytes] = []

    @staticmethod
    def key(pcm: bytes) -> str:
        return hashlib.sha1(pcm).hexdigest()[:16]

    def transcribe(self, pcm16_16k: bytes) -> str:
        self.calls.append(bytes(pcm16_16k))
        s = self._script
        if isinstance(s, dict):
            return s.get(self.key(pcm16_16k), "")
        if isinstance(s, (list, tuple)):
            if self._seq_i >= len(s):
                return ""
            out = s[self._seq_i]
            self._seq_i += 1
            return out
        return s(pcm16_16k)


class TextInjector:
    """文本注入(代替 ASR): push 入队、drain 取走。绕过语音识别, 但仍走回声过滤与发布路径。"""

    def __init__(self, max_queue: int = 20, max_chars: int = 100):
        self._queue: deque[str] = deque(maxlen=max(1, int(max_queue)))
        self.max_chars = max(1, int(max_chars))

    def push(self, text: str) -> bool:
        text = (text or "").strip()
        if not text:
            return False
        if len(text) > self.max_chars:
            text = text[: self.max_chars]
        self._queue.append(text)                 # deque(maxlen) 满了自动丢最旧的
        return True

    def drain(self) -> list[str]:
        out = list(self._queue)
        self._queue.clear()
        return out

    def __len__(self) -> int:
        return len(self._queue)


class WaveFileSource:
    """WAV 文件音频源: 记录待识别的 WAV 路径(来自 /home/voice/wav 话题), drain 取走。"""

    def __init__(self, max_queue: int = 20):
        self._queue: deque[str] = deque(maxlen=max(1, int(max_queue)))

    def push(self, path: str) -> bool:
        path = (path or "").strip()
        if not path.lower().endswith(".wav"):
            return False
        self._queue.append(path)
        return True

    def drain(self) -> list[str]:
        out = list(self._queue)
        self._queue.clear()
        return out

    def __len__(self) -> int:
        return len(self._queue)


class MicrophoneSource:
    """麦克风源(sounddevice 延迟导入)。没装 sounddevice 或没有设备 → RuntimeError。
    start() 后音频线程每 block_ms 调一次 on_chunk(pcm16 bytes); 回调里只应做入队这类轻活。"""

    def __init__(self, sample_rate: int = TARGET_RATE, block_ms: int = 200, device: Optional[int] = None):
        self.sample_rate = int(sample_rate)
        self.block_ms = int(block_ms)
        self.device = device
        self.last_status = ""
        self.last_error = ""
        self._sd = None
        self._stream = None

    def start(self, on_chunk: Callable[[bytes], None]) -> None:
        try:
            sd = importlib.import_module("sounddevice")   # 延迟导入
        except ImportError as err:
            raise RuntimeError(f"未安装 sounddevice({err}): pip install sounddevice; "
                               "没有麦克风时请用 WAV / 文本注入(asr_source:=wav 或 text)") from err
        block = int(self.sample_rate * self.block_ms / 1000)

        def _callback(indata, frames, time_info, status):   # PortAudio 回调, 签名由 sounddevice 规定
            if status:
                self.last_status = str(status)
            try:
                on_chunk(bytes(indata))                # int16 ndarray → 原始字节
            except Exception as err:                   # 回调里不能抛
                self.last_error = str(err)

        self._stream = sd.InputStream(samplerate=self.sample_rate, channels=1, dtype="int16",
                                      blocksize=block, device=self.device, callback=_callback)
        self._stream.start()
        self._sd = sd

    def stop(self) -> None:
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            finally:
                self._stream = None


__all__ = ["SHERPA_NOT_INSTALLED", "AsrEngine", "SherpaOnnxAsr", "FakeAsr", "TextInjector", "WaveFileSource",
           "MicrophoneSource", "resolve_model_root"]
