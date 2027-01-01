"""语音闭环状态机(纯逻辑, 无 IO: ASR 引擎、时钟、WAV 读取器全部注入; 时间单位一律毫秒)。

  idle ──on_wake──▶ listening ──(端点 / 最长 8 s / 达到最大字节数)──▶ asr ──(文本非空且非回声)──▶ emit(text)
   ▲                    │                                                  │
   └────────────────────┴──────────── (空结果 / 失败 / 没有 ASR) ─────────┘

- on_text  文本注入: 走同一条回声过滤与发布路径, 但绕过 ASR, 不需要唤醒;
- on_wav   WAV 注入: 整句音频直接送 ASR(等价于"唤醒 + 一整段音频 + 结束"), 不绕过静音与回声过滤;
- on_audio 聆听中的音频块; TTS 播报中(含尾静音)的音频直接丢弃, 不进 ASR;
- 没有实时音频或没有 ASR 引擎 → fallback="injection"(只接受文本 / WAV 注入)。

输出全部通过回调: emit(text)(节点发布到 /home/voice/in)、on_state(state, info)、on_asr(result)。
"""
from __future__ import annotations

from collections import Counter
from typing import TYPE_CHECKING, Callable, Optional

from .echo_gate import EchoGate
from .wav_utils import TARGET_RATE, load_16k_mono, pcm16_duration_ms, pcm16_rms

if TYPE_CHECKING:
    from .asr import AsrEngine

IDLE, LISTENING, ASR = "idle", "listening", "asr"
DEFAULT_MAX_LISTEN_MS = 8_000
DEFAULT_MAX_AUDIO_BYTES = int(8 * TARGET_RATE * 2)      # 8 s × 16 kHz × 2 字节 = 256 000
DEFAULT_END_SILENCE_MS = 1_500      # 说过话之后连续静音多久算说完了(0 = 关闭, 一律等满 max_listen_ms)
DEFAULT_VAD_RMS = 400               # 能量 VAD 阈值(RMS, 满量程 32768); 以实测麦克风为准
MIN_ASR_SAMPLES = 160               # < 10 ms 不送识别


def _noop_emit(_text: str) -> None:
    pass


def _noop_on_state(_state: str, _info: dict) -> None:
    pass


def _noop_on_asr(_result: dict) -> None:
    pass


class VoiceLoop:
    def __init__(self, asr: Optional["AsrEngine"] = None, gate: Optional[EchoGate] = None, *, live_audio: bool = True,
                 fallback_reason: str = "", max_listen_ms: int = DEFAULT_MAX_LISTEN_MS,
                 max_audio_bytes: int = DEFAULT_MAX_AUDIO_BYTES, end_silence_ms: int = DEFAULT_END_SILENCE_MS,
                 vad_rms: int = DEFAULT_VAD_RMS, emit: Callable[[str], None] = _noop_emit,
                 on_state: Callable[[str, dict], None] = _noop_on_state, on_asr: Callable[[dict], None] = _noop_on_asr,
                 read_wav_16k: Callable[[str], bytes] = load_16k_mono, clock_ms: Optional[Callable[[], int]] = None):
        self.asr = asr
        self.gate = gate if gate is not None else EchoGate()
        self.live_audio = live_audio
        self._fallback_reason = fallback_reason
        self.max_listen_ms = max(1, int(max_listen_ms))
        self.max_audio_bytes = max(2, int(max_audio_bytes))
        self.end_silence_ms = max(0, int(end_silence_ms))
        self.vad_rms = float(vad_rms)
        self.emit = emit                      # 文本出口: 节点里发布到 /home/voice/in
        self.on_state = on_state
        self.on_asr = on_asr
        self.read_wav_16k = read_wav_16k       # WAV 注入时把文件读成 16 kHz PCM16(测试里换成假读取器)
        self.clock_ms = clock_ms              # 可选: 用来测 ASR 耗时
        self.state = IDLE
        self.stats: dict = {"wakes": 0, "asr_calls": 0, "asr_failures": 0, "emitted": 0, "echo_dropped": 0,
                            "muted_chunks": 0, "buffered_chunks": 0, "ignored_chunks": 0, "timeouts": 0, "drops": 0,
                            "wav_injections": 0, "callback_errors": 0}
        self.drop_counts: Counter = Counter()
        self.last_drop: Optional[dict] = None
        self.last_emit: Optional[dict] = None
        self.last_asr: Optional[dict] = None
        self.last_error: Optional[str] = None
        self._buffer = bytearray()
        self._deadline_ms = 0
        self._listen_started_ms = 0
        self._source = "none"
        self._heard_voice = False
        self._last_voice_ms: Optional[int] = None
        self._busy = False                     # 正在识别(同步), 防止回调重入
        self._now_ms = 0                       # 最近一次外部传入的时间
        self._mute_key: tuple = (False, None)  # 最近一次通知时的 (静音, 原因)

    # ---- 状态 ----
    @property
    def fallback(self) -> Optional[str]:
        """None = 实时语音可用; "injection" = 只接受文本 / WAV 注入。"""
        if self.asr is not None and self.live_audio:
            return None
        return "injection"

    @property
    def fallback_reason(self) -> str:
        if self.fallback is None:
            return ""
        if self._fallback_reason:
            return self._fallback_reason
        if self.asr is None:
            return "没有 ASR 引擎(未安装 sherpa-onnx 或未提供模型) → 只接受文本 / WAV 注入"
        return "没有实时音频(麦克风不可用) → 只接受文本 / WAV 注入"

    def is_muted(self, now_ms: int) -> bool:
        """此刻是否必须静音(播报中 / 尾静音)。"""
        return self.gate.is_muted(now_ms)

    def info(self, reason: str = "") -> dict:
        now = self._now_ms
        return {"state": self.state, "reason": reason, "at_ms": now, "muted": self.gate.is_muted(now),
                "mute_reason": self.gate.mute_reason(now), "fallback": self.fallback,
                "fallback_reason": self.fallback_reason, "asr": getattr(self.asr, "name", None),
                "buffered_bytes": len(self._buffer), "since_ms": self._listen_started_ms if self.state != IDLE else None,
                "stats": dict(self.stats), "last_drop": self.last_drop}

    # ---- 唤醒与音频 ----
    def on_wake(self, now_ms: int, source: str = "button") -> bool:
        """idle → listening。其它状态(正在聆听 / 正在识别)忽略。播报中也接受唤醒, 但音频要等静音结束才进 ASR。"""
        self._now_ms = now_ms
        if self._busy or self.state != IDLE:
            self._drop("busy", source, note=f"状态 {self.state}")
            return False
        self._source = source
        self._listen_started_ms = now_ms
        self._deadline_ms = now_ms + self.max_listen_ms
        self._buffer.clear()
        self._heard_voice = False
        self._last_voice_ms = None
        self.stats["wakes"] += 1
        self.state = LISTENING
        self._notify("wake")
        return True

    def on_audio(self, pcm: bytes, now_ms: int) -> str:
        """聆听中的音频块。返回 buffered / muted / ignored / closed(收满或到端点, 已送去识别)。"""
        self._now_ms = now_ms
        if self._busy or self.state != LISTENING:
            self.stats["ignored_chunks"] += 1
            return "ignored"
        if not pcm:
            return "ignored"
        if self.gate.is_muted(now_ms):                       # TTS 播报中 / 尾静音: 不进 ASR
            self.stats["muted_chunks"] += 1
            self._drop("muted", "audio")
            return "muted"
        pcm = bytes(pcm)
        room = self.max_audio_bytes - len(self._buffer)
        if room > 0:
            self._buffer += pcm[:room]
            self.stats["buffered_chunks"] += 1
            if pcm16_rms(pcm) >= self.vad_rms:
                self._heard_voice = True
                self._last_voice_ms = now_ms
        if len(self._buffer) >= self.max_audio_bytes:       # 达到最大字节数 → 立即识别
            self._finish(now_ms, "max_bytes")
            return "closed"
        if self._endpoint_reached(now_ms):
            self._finish(now_ms, "endpoint")
            return "closed"
        return "buffered"

    def tick(self, now_ms: int) -> None:
        """定时驱动: 静音状态变化、端点 / 超时结算(看门狗在 is_muted 里顺带结算)。"""
        self._now_ms = now_ms
        self._sync_mute(now_ms)
        if self._busy or self.state != LISTENING:
            return
        if self._endpoint_reached(now_ms):
            self._finish(now_ms, "endpoint")
        elif now_ms >= self._deadline_ms:
            self.stats["timeouts"] += 1
            if len(self._buffer) == 0:                      # 什么都没听到: 不浪费一次识别
                self.state = IDLE
                self._notify("timeout_no_audio")
            else:
                self._finish(now_ms, "timeout")

    def _endpoint_reached(self, now_ms: int) -> bool:
        return (self.end_silence_ms > 0 and self._heard_voice and self._last_voice_ms is not None
                and now_ms - self._last_voice_ms >= self.end_silence_ms)

    def _finish(self, now_ms: int, reason: str) -> None:
        """listening → asr → (非空且非回声) emit / 否则回 idle。"""
        pcm = bytes(self._buffer[: len(self._buffer) // 2 * 2])
        self._buffer.clear()
        self._busy = True
        self.state = ASR
        self._notify(reason)
        text, fail, ms = "", "", 0
        try:
            if self.asr is None:
                fail = "no_asr"
            elif len(pcm) < 2 * MIN_ASR_SAMPLES:
                fail = "no_audio"
            else:
                t0 = self.clock_ms() if self.clock_ms else None
                text = self.asr.transcribe(pcm)
                if t0 is not None:
                    ms = max(0, int(self.clock_ms() - t0))
        except Exception as err:                            # 引擎异常不能让循环卡死
            fail = "error"
            self.last_error = f"ASR 识别失败: {err}"
        finally:
            self._busy = False
        self.stats["asr_calls"] += 1
        text = (text or "").strip()
        self.last_asr = {"text": text, "source": self._source, "at_ms": now_ms, "audio_ms": pcm16_duration_ms(pcm),
                         "ms": ms, "reason": reason, "stop": fail}
        if not fail:
            fail = self._emit_text(text, now_ms, self._source)
        else:
            self.stats["asr_failures"] += 1
            self._drop(fail, self._source)
        self.last_asr["result"] = "ok" if fail == "" else fail
        self._safe(self.on_asr, "on_asr", dict(self.last_asr))
        self.state = IDLE
        self._notify(fail or "ok")

    # ---- 文本 / WAV 注入 ----
    def on_text(self, text: str, now_ms: int) -> bool:
        """文本注入: 绕过 ASR, 但走同一条回声过滤与发布路径。返回是否已发出。"""
        self._now_ms = now_ms
        if self._busy:
            self._drop("busy", "text", text)
            return False
        reason = self._emit_text(text, now_ms, "text")
        if reason:
            self._notify(reason)
        return reason == ""

    def on_wav(self, path: str, now_ms: int) -> bool:
        """WAV 注入: 整句音频直接识别(等价于"唤醒 + 一整段音频 + 结束"), 不绕过静音。"""
        self._now_ms = now_ms
        if self._busy or self.state == ASR:
            self._drop("busy", "wav", path)
            return False
        if self.gate.is_muted(now_ms):
            self._drop("muted", "wav", path)
            return False
        if self.asr is None:
            self._drop("no_asr", "wav", path)
            self._notify("no_asr")
            return False
        try:
            pcm = self.read_wav_16k(path)
        except Exception as err:                           # OSError(文件不存在) / ValueError(格式)
            self.last_error = f"读取 WAV 失败: {path}: {err}"
            self._drop("wav_error", "wav", path)
            self._notify("wav_error")
            return False
        self.stats["wav_injections"] += 1
        pcm = bytes(pcm)[: self.max_audio_bytes]
        if self.state == LISTENING:                         # 聆听中注入: 与已收到的音频拼在一起
            pcm = (bytes(self._buffer) + pcm)[: self.max_audio_bytes]
        self._buffer = bytearray(pcm)
        self._source = "wav"
        self.state = LISTENING                              # idle → listening → asr(紧接着在 _finish 里)
        self._finish(now_ms, "wav")
        return True

    # ---- 播报事件(驱动静音) ----
    def on_say_start(self, text: str, now_ms: int) -> int:
        """TTS 即将播报: 开始静音。返回看门狗时限(ms); 状态变化经 on_state 通知(reason="muted")。"""
        self._now_ms = now_ms
        budget = self.gate.on_say_start(text, now_ms)
        self._sync_mute(now_ms)
        return budget

    def on_say_end(self, now_ms: int) -> None:
        """TTS 播完: 进入尾静音(tail_mute_ms 后由 tick 解除)。"""
        self._now_ms = now_ms
        self.gate.on_say_end(now_ms)
        self._sync_mute(now_ms)

    # ---- 内部 ----
    def _emit_text(self, text: str, now_ms: int, source: str) -> str:
        """空 → "empty"; 回声 → "echo"; 否则 emit(text) 并返回 ""。"""
        text = (text or "").strip()
        if not text:
            self._drop("empty", source)
            return "empty"
        if self.gate.is_echo(text, now_ms):
            self.stats["echo_dropped"] += 1
            self._drop("echo", source, text)
            return "echo"
        self.stats["emitted"] += 1
        self.last_emit = {"text": text, "at_ms": now_ms, "source": source}
        try:
            self.emit(text)
        except Exception as err:
            self.last_error = f"emit 回调异常: {err}"
            self.stats["callback_errors"] += 1
            return "emit_error"
        return ""

    def _sync_mute(self, now_ms: int) -> None:
        """(静音, 原因)变了才通知, tick 每 50 ms 跑一次也不刷屏。"""
        muted = self.gate.is_muted(now_ms)
        key = (muted, self.gate.mute_reason(now_ms))
        if key != self._mute_key:
            self._mute_key = key
            self._notify("muted" if muted else "unmuted")

    def _notify(self, reason: str) -> None:
        try:
            self.on_state(self.state, self.info(reason))
        except Exception as err:
            self.last_error = f"on_state 回调异常: {err}"
            self.stats["callback_errors"] += 1

    def _safe(self, cb: Callable, name: str, *args) -> None:
        try:
            cb(*args)
        except Exception as err:
            self.last_error = f"{name} 回调异常: {err}"
            self.stats["callback_errors"] += 1

    def _drop(self, reason: str, source: str, text: Optional[str] = None, note: str = "") -> None:
        self.stats["drops"] += 1
        self.drop_counts[reason] += 1
        self.last_drop = {"reason": reason, "source": source, "text": text, "note": note, "at_ms": self._now_ms}


__all__ = ["VoiceLoop", "IDLE", "LISTENING", "ASR"]
