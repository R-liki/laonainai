"""唤醒: 接口 + 按键唤醒 + sherpa-onnx 关键词唤醒(延迟导入) + 唤醒质量门(纯逻辑)。

sherpa-onnx 的 Python API 以安装版本为准(按 tag v2.0.4 的 sherpa-onnx/python/sherpa_onnx/keyword_spotter.py 核对):
  KeywordSpotter(tokens, encoder, decoder, joiner, keywords_file, num_threads=2, sample_rate=16000, feature_dim=80,
                 max_active_paths=4, keywords_score=1.0, keywords_threshold=0.25, num_trailing_blanks=1, provider="cpu", device=0)
  .create_stream() / .is_ready(s) / .decode_stream(s) / .get_result(s) -> str / .reset_stream(s)
关键词表格式: 每行 "拼音音素(空格分隔) @关键词", 如 "x iǎo y í @小颐"; 用模型自带的 keywords.txt 即可。
"""
from __future__ import annotations

from collections import deque
from pathlib import Path
from typing import Optional, Protocol

from .asr import _import_sherpa, _looks_like_kws_dir, _onnx_files, _pick, resolve_model_root
from .wav_utils import TARGET_RATE, PathLike, pcm16_to_floats

HOUR_MS = 3_600_000
MAX_DECODE_STEPS = 5_000                     # 同 asr.MAX_DECODE_STEPS: 只为防止库异常时死循环
DEFAULT_MIN_SUCCESS_RATE = 0.9
DEFAULT_MAX_FALSE_PER_HOUR = 1.0
DEFAULT_WINDOW = 10


class WakeEngine(Protocol):
    mode: str


class ButtonWake:
    """按键 / 网页按钮唤醒: press() 记一次按键(带防抖), poll() 取走(True = 有一次按键)。"""

    mode = "button"

    def __init__(self, debounce_ms: int = 300):
        self.debounce_ms = int(debounce_ms)
        self._pending = 0
        self._last_press_ms: Optional[int] = None

    def press(self, now_ms: int) -> bool:
        if self._last_press_ms is not None and now_ms - self._last_press_ms < self.debounce_ms:
            return False
        self._last_press_ms = now_ms
        self._pending += 1
        return True

    def poll(self) -> bool:
        if self._pending:
            self._pending -= 1
            return True
        return False


def _default_keywords(root: Path) -> Path:
    for cand in (root / "keywords.txt", root / "test_wavs" / "test_keywords.txt"):
        if cand.is_file():
            return cand
    hits = sorted(root.rglob("*keyword*.txt"))
    if hits:
        return hits[0]
    raise ValueError(f"{root}: 未找到关键词表(需要 keywords_file 参数, 或模型目录里有 keywords.txt)")


class SherpaOnnxKws:
    """sherpa-onnx 关键词唤醒(流式 transducer + 关键词表), 延迟导入 sherpa_onnx。
    accept(pcm) 喂 16 kHz PCM16, 检测到关键词返回关键词文本, 否则 None。"""

    def __init__(self, model_dir: PathLike, keywords_file: Optional[PathLike] = None, num_threads: int = 2,
                 keywords_threshold: float = 0.25, keywords_score: float = 1.0, prefer_int8: Optional[bool] = None):
        root = resolve_model_root(model_dir, _looks_like_kws_dir, "唤醒词")   # 先查目录(没装 sherpa 也能给出准确的路径报错)
        tokens = root / "tokens.txt"
        if keywords_file:
            kw = Path(keywords_file).expanduser()
            if not kw.is_file():
                raise ValueError(f"关键词表不存在: {kw}")
        else:
            kw = _default_keywords(root)
        prefer_int8 = False if prefer_int8 is None else bool(prefer_int8)
        encoder = _pick(_onnx_files(root, "encoder*.onnx"), prefer_int8)
        decoder = _pick(_onnx_files(root, "decoder*.onnx"), False)
        joiner = _pick(_onnx_files(root, "joiner*.onnx"), prefer_int8)
        if not (encoder and decoder and joiner):
            raise ValueError(f"{root}: 未找到 encoder / decoder / joiner 模型文件")
        sherpa = _import_sherpa()                                         # 延迟导入 sherpa_onnx
        self.keywords_threshold = float(keywords_threshold)
        self.keywords_score = float(keywords_score)
        self._kws = sherpa.KeywordSpotter(
            tokens=str(tokens), encoder=str(encoder), decoder=str(decoder), joiner=str(joiner), keywords_file=str(kw),
            num_threads=max(1, int(num_threads)), keywords_threshold=self.keywords_threshold, keywords_score=self.keywords_score)
        self.keywords_file = str(kw)
        self.model_dir = str(root)
        self._stream = self._kws.create_stream()

    def reset(self) -> None:
        """换一条新的流(出错后调用)。"""
        self._stream = self._kws.create_stream()

    def accept(self, pcm: bytes) -> Optional[str]:
        pcm = bytes(pcm)[: len(pcm) // 2 * 2]
        if len(pcm) < 2 * 160:
            return None
        try:
            self._stream.accept_waveform(TARGET_RATE, pcm16_to_floats(pcm))
            hit: Optional[str] = None
            steps = 0
            while self._kws.is_ready(self._stream) and steps < MAX_DECODE_STEPS:
                self._kws.decode_stream(self._stream)
                steps += 1
                result = self._kws.get_result(self._stream)
                if result and hit is None:
                    hit = result
                    self._kws.reset_stream(self._stream)      # 检测到关键词后必须立即 reset(官方示例要求)
            return hit
        except Exception as err:
            raise RuntimeError(f"唤醒词检测失败: {err}") from err


class WakeQualityGate:
    """唤醒质量门(纯逻辑): 记录每次尝试(命中 / 未命中)与误唤醒, 不达标就把唤醒方式永久降级为按键 / 网页按钮。

    - 命中率: 最近 window(默认 10)次尝试的命中率 < min_success_rate(默认 0.9) → 降级; 窗口未满不判定。
    - 误唤醒: 最近 1 小时内误唤醒次数 > max_false_per_hour(默认 1.0, 即 ≥ 2 次) → 降级。
    降级后 mode="button", 直到节点重启或显式 reset()。阈值是初始值, 以"唤醒词 10 次实测记录"为准再调。
    """

    def __init__(self, min_success_rate: float = DEFAULT_MIN_SUCCESS_RATE, max_false_per_hour: float = DEFAULT_MAX_FALSE_PER_HOUR,
                 window: int = DEFAULT_WINDOW):
        self.min_success_rate = float(min_success_rate)
        self.max_false_per_hour = float(max_false_per_hour)
        self.window = max(1, int(window))
        self.mode = "kws"                                    # "kws" | "button"
        self.downgraded = False
        self.downgraded_at_ms: Optional[int] = None
        self.reason = ""
        self._results: deque[bool] = deque(maxlen=self.window)
        self._false_times: deque[int] = deque()

    # ---- 记录 ----
    def record_hit(self, now_ms: int) -> bool:
        """一次尝试命中(说了唤醒词, 机器人进入了聆听)。返回当前是否已降级。"""
        self._results.append(True)
        return self.maybe_downgrade(now_ms)

    def record_miss(self, now_ms: int) -> bool:
        """一次尝试未命中(说了唤醒词, 机器人没有反应)。"""
        self._results.append(False)
        return self.maybe_downgrade(now_ms)

    def record_false_wake(self, now_ms: int) -> bool:
        """一次误唤醒(没人叫它却自己进入聆听)。"""
        self._false_times.append(now_ms)
        return self.maybe_downgrade(now_ms)

    # ---- 统计 ----
    def success_rate(self) -> Optional[float]:
        if not self._results:
            return None
        return sum(self._results) / len(self._results)

    def false_wakes_last_hour(self, now_ms: int) -> int:
        while self._false_times and now_ms - self._false_times[0] >= HOUR_MS:
            self._false_times.popleft()
        return len(self._false_times)

    def stats(self, now_ms: Optional[int] = None) -> dict:
        rate = self.success_rate()
        return {"mode": self.mode, "downgraded": self.downgraded, "reason": self.reason,
                "attempts": len(self._results), "success_rate": None if rate is None else round(rate, 3),
                "false_wakes_1h": self.false_wakes_last_hour(now_ms) if now_ms is not None else len(self._false_times)}

    # ---- 判定 ----
    def maybe_downgrade(self, now_ms: int) -> bool:
        """检查两条阈值, 不达标就降级。返回当前是否已降级。"""
        if self.downgraded:
            return True
        if len(self._results) >= self.window:                 # 窗口未满不判定
            rate = self.success_rate()
            if rate < self.min_success_rate:
                self._downgrade(now_ms, f"最近 {self.window} 次尝试命中率 {rate:.0%} < {self.min_success_rate:.0%}")
                return True
        false_n = self.false_wakes_last_hour(now_ms)
        if false_n > self.max_false_per_hour:
            self._downgrade(now_ms, f"最近 1 小时误唤醒 {false_n} 次 > {self.max_false_per_hour:g}/小时")
            return True
        return False

    def disable(self, reason: str, now_ms: int) -> None:
        """唤醒词引擎不可用(没装 / 加载失败)时直接进入按键模式。"""
        if not self.downgraded:
            self._downgrade(now_ms, reason)

    def use_button(self, reason: str) -> None:
        """按配置进入按键模式(wake:=button / wake:=none), 不算质量降级。"""
        self.mode = "button"
        self.reason = reason

    def reset(self) -> None:
        """恢复唤醒词模式并清空统计(节点重启也会)。"""
        self.mode = "kws"
        self.downgraded = False
        self.downgraded_at_ms = None
        self.reason = ""
        self._results.clear()
        self._false_times.clear()

    def _downgrade(self, now_ms: int, reason: str) -> None:
        self.mode = "button"
        self.downgraded = True
        self.downgraded_at_ms = now_ms
        self.reason = reason


__all__ = ["WakeEngine", "ButtonWake", "SherpaOnnxKws", "WakeQualityGate"]
