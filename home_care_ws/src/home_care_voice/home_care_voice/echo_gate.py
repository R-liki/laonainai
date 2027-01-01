"""半双工静音与文本回声过滤(纯逻辑, 无 IO; 时间单位一律是毫秒)。

节点侧的"第二层防线", 与后端(src/server/core/voice.ts 的 isEcho / normalize, commands.ts 的 handleVoice)同一套规则:
- 播报中静音 ASR(否则麦克风会把自己刚说的话送进识别); 播报结束后再静音 tail_mute_ms(默认 300 ms), 等尾音和混响过去;
- 看门狗: TTS 没有回报结束时, 在 max_speak_ms = min(60 s, 3 s + 0.35 s × 字数) 之后强制解除静音。
  绝不会因为 TTS 崩溃 / 播放器卡死而永久静音;
- 文本回声: 规范化(去空白和标点)后长度 ≥ 6、且仍在那句播报的回声窗口内(8 s 起, 每字加 250 ms, 上限 30 s —— 长句播得久,
  播完之前都算)、且是最近播报文本(规范化后)的子串 → 视为回声丢弃。保留最近 5 句播报。与后端 voice.ts 的 ECHO_* 常量保持一致。

EchoGate 带一把可重入锁: 播报开始 / 结束可能来自 TTS 工作线程, tick 在定时器线程, 两者会并发访问。
"""
from __future__ import annotations

import re
import threading
from collections import deque
from dataclasses import dataclass
from typing import Optional

# 与后端 voice.ts 的 normalize 用同一套字符: 空白 + 中英文标点
PUNCT_RE = re.compile(r"[\s,.!?;:~，。！？、；：～…\"'“”‘’()（）]")

WATCHDOG_BASE_MS = 3_000      # 看门狗: 3 s + 0.35 s × 字数, 上限 60 s
WATCHDOG_PER_CHAR_MS = 350
WATCHDOG_MAX_MS = 60_000
DEFAULT_TAIL_MUTE_MS = 300
ECHO_BASE_MS = 8_000            # = 后端 voice.ts ECHO_BASE_MS
ECHO_PER_CHAR_MS = 250           # = 后端 ECHO_PER_CHAR_MS
ECHO_MAX_MS = 30_000             # = 后端 ECHO_MAX_MS(LLM 回复最长 80 字 ≈ 28 s)
MIN_ECHO_CHARS = 6
HISTORY_SIZE = 5


def normalize(text: str) -> str:
    """与后端 voice.ts 的 normalize 相同: 去掉空白与中英文标点。"""
    return PUNCT_RE.sub("", text or "")


def echo_window_ms(norm_text: str) -> int:
    """回声窗口: min(30000, 8000 + 250 × 规范化字数)。与后端 voice.ts isEcho 相同。"""
    return min(ECHO_MAX_MS, ECHO_BASE_MS + ECHO_PER_CHAR_MS * len(norm_text or ""))


def max_speak_ms(text: str) -> int:
    """看门狗时限: min(60000, 3000 + 350 × 字数)。字数按原文长度算(含标点, 宁松勿紧)。"""
    return min(WATCHDOG_MAX_MS, WATCHDOG_BASE_MS + WATCHDOG_PER_CHAR_MS * len(text or ""))


@dataclass
class _Say:
    text: str
    norm: str
    at_ms: int


class EchoGate:
    def __init__(self, tail_mute_ms: int = DEFAULT_TAIL_MUTE_MS,
                 min_echo_chars: int = MIN_ECHO_CHARS, history_size: int = HISTORY_SIZE):
        self.tail_mute_ms = int(tail_mute_ms)
        self.min_echo_chars = int(min_echo_chars)
        self._lock = threading.RLock()
        self._speaking: Optional[str] = None       # 播报中的文本(看门狗解除后为 None)
        self._deadline_ms: Optional[int] = None     # 看门狗到期时刻
        self._pending_end = False                    # 已开始、还没收到结束回报(含看门狗已解除的情况)
        self._tail_until_ms: Optional[int] = None    # 尾静音截止时刻(不含); None = 没有尾静音
        self._history: deque[_Say] = deque(maxlen=max(1, int(history_size)))
        self.watchdog_fired = 0                      # 看门狗触发次数(放进状态话题, 用来发现 TTS 回报链路的问题)

    # ---- 播报事件 ----
    def on_say_start(self, text: str, now_ms: int) -> int:
        """一次播报开始(即将出声)。返回本次的看门狗时限(ms)。空文本不开静音、不记历史。"""
        text = (text or "").strip()
        with self._lock:
            if not text:
                return 0
            self._history.append(_Say(text, normalize(text), now_ms))
            self._speaking = text
            self._deadline_ms = now_ms + max_speak_ms(text)
            self._pending_end = True
            self._tail_until_ms = None
            return self._deadline_ms - now_ms

    def on_say_end(self, now_ms: int) -> None:
        """播报结束(播放器回报): 开始尾静音。没有进行中的播报时忽略。
        看门狗解除之后才到的结束回报同样会开始一段尾静音(声音确实刚刚结束)。"""
        with self._lock:
            if not self._pending_end:
                return
            self._tail_until_ms = now_ms + self.tail_mute_ms   # 先设尾静音再清 speaking, 中间不会出现"未静音"的瞬间
            self._speaking = None
            self._deadline_ms = None
            self._pending_end = False

    # ---- 查询 ----
    def is_muted(self, now_ms: int) -> bool:
        """True: 此刻 ASR / 唤醒词必须静音。顺带结算看门狗。"""
        with self._lock:
            if self._speaking is not None:
                if now_ms < self._deadline_ms:
                    return True
                # 看门狗: TTS 一直没有回报结束 → 强制解除静音
                self._speaking = None
                self._deadline_ms = None
                self.watchdog_fired += 1
                return False
            return self._tail_until_ms is not None and now_ms < self._tail_until_ms

    @property
    def speaking(self) -> bool:
        """是否处于"播报中"(看门狗触发后为 False)。"""
        with self._lock:
            return self._speaking is not None

    def mute_reason(self, now_ms: int) -> Optional[str]:
        """"speaking" / "tail" / None。只读, 不结算看门狗(状态话题用)。"""
        with self._lock:
            if self._speaking is not None:
                return "speaking"
            if self._tail_until_ms is not None and now_ms < self._tail_until_ms:
                return "tail"
            return None

    def is_echo(self, text: str, now_ms: int) -> bool:
        """与后端 isEcho 同一规则: 规范化后 ≥ 6 字、仍在那句的回声窗口内、是最近播报(规范化后)的子串。"""
        norm = normalize(text)
        if len(norm) < self.min_echo_chars:
            return False
        with self._lock:
            return any(now_ms - s.at_ms < echo_window_ms(s.norm) and norm in s.norm for s in self._history)

    def recent_says(self) -> list[dict]:
        with self._lock:
            return [{"text": s.text, "at_ms": s.at_ms} for s in self._history]

    def reset(self) -> None:
        with self._lock:
            self._speaking = None
            self._deadline_ms = None
            self._pending_end = False
            self._tail_until_ms = None
            self._history.clear()


__all__ = ["normalize", "max_speak_ms", "echo_window_ms", "EchoGate"]
