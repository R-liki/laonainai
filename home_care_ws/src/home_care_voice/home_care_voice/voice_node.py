"""语音闭环节点(包内唯一 import rclpy 的文件; 其余模块都能脱离 ROS 单测)。

    ros2 run home_care_voice voice --ros-args -p asr_source:=sherpa -p asr_model:=<...>/asr \\
        -p tts_engine:=sherpa -p tts_model:=<...>/tts -p wake:=kws -p kws_model:=<...>/kws

没有模型 / 没有麦克风 / 没有扬声器时自动降级(文本 / WAV 注入 + 假 TTS), 见 README"三档运行方式"。
订阅(全部 std_msgs):
  /home/voice/say         String  后端 say 事件 JSON {text, priority: normal|urgent, repeat?} → TTS 播报(bridge 转发)
  /home/voice/wake        Empty   按键 / 网页按钮唤醒
  /home/voice/text        String  文本注入(纯文本; 绕过 ASR, 仍走回声过滤)
  /home/voice/wav         String  WAV 文件绝对路径 → 送 ASR
  /home/voice/wake_result  String  JSON {hit: true|false} / {false_wake: true} → 唤醒质量门
发布:
  /home/voice/in    String 纯文本(bridge 原样 POST 到后端 /api/voice)
  /home/voice/asr   String JSON 识别结果
  /home/voice/state String JSON 状态 / 是否静音 / 唤醒模式 / 降级原因
  /home/voice/timing String JSON {chars, synth_ms, say_to_audio_ms}("say → 出声 ≤ 2 s"的实测记录)
"""
from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from typing import Callable, Optional

import rclpy
from rclpy.node import Node
from std_msgs.msg import Empty, String

from .asr import MicrophoneSource, SherpaOnnxAsr, TextInjector, WaveFileSource
from .echo_gate import EchoGate
from .tts import FakeTts, SherpaOnnxVitsTts
from .voice_loop import LISTENING, VoiceLoop
from .wake import ButtonWake, SherpaOnnxKws, WakeQualityGate
from .wav_utils import TARGET_RATE, wav_bytes

TOPIC_IN, TOPIC_SAY, TOPIC_WAKE = "/home/voice/in", "/home/voice/say", "/home/voice/wake"
TOPIC_TEXT, TOPIC_WAV, TOPIC_ASR, TOPIC_STATE, TOPIC_TIMING, TOPIC_WAKE_RESULT = (
    "/home/voice/text", "/home/voice/wav", "/home/voice/asr", "/home/voice/state", "/home/voice/timing", "/home/voice/wake_result")

ASR_SOURCES = ("none", "mic", "wav", "text", "sherpa")
TTS_ENGINES = ("fake", "sherpa", "none")
WAKE_MODES = ("none", "kws", "button")
AUDIO_OUTS = ("auto", "none", "sounddevice", "aplay")

TICK_S = 0.05                 # 定时驱动 20 Hz
MIC_BLOCK_MS = 200            # 麦克风每块 200 ms
MIC_QUEUE_MAX = 25            # 5 s 的音频缓冲, 超过说明处理不过来 → 丢旧块控制时延
MIC_BACKLOG_CHUNKS = 5        # 积压超过 1 s 就开始丢
SAY_QUEUE_MAX = 10
KWS_MAX_ERRORS = 3


def now_ms() -> int:
    return time.monotonic_ns() // 1_000_000


# ---------- 播放器(都是阻塞播放; play() 返回即播完) ----------
class _Player:
    name = "none"

    def play(self, pcm: bytes, sample_rate: int, on_started: Callable[[], None]) -> None:
        raise NotImplementedError

    def stop(self) -> None:
        """打断当前播放(紧急播报到达时调用)。"""

    def close(self) -> None:
        pass


class _SleepPlayer(_Player):
    """没有音频设备: 按音频时长"睡"一遍, 静音窗口与真实播放一致(联调 / CI 用)。"""
    name = "none"

    def play(self, pcm: bytes, sample_rate: int, on_started: Callable[[], None]) -> None:
        on_started()
        time.sleep(len(pcm) / (2 * max(1, sample_rate)))


class _AplayPlayer(_Player):
    """用系统的 aplay(ALSA) 播放 WAV 字节, 不需要 Python 依赖。"""
    name = "aplay"

    def __init__(self, device: Optional[str] = None):
        self._cmd = ["aplay", "-q"] + (["-D", device] if device else [])
        self._proc: Optional[subprocess.Popen] = None

    def play(self, pcm: bytes, sample_rate: int, on_started: Callable[[], None]) -> None:
        wav = wav_bytes(pcm, sample_rate)
        self._proc = subprocess.Popen(self._cmd, stdin=subprocess.PIPE)
        on_started()
        try:
            self._proc.communicate(wav)
        finally:
            self._proc = None

    def stop(self) -> None:
        proc = self._proc
        if proc is not None and proc.poll() is None:
            proc.terminate()


class _SoundDevicePlayer(_Player):
    """sounddevice 播放(pip install sounddevice, 需要 libportaudio2)。"""
    name = "sounddevice"

    def __init__(self, device: Optional[int] = None):
        import sounddevice as sd   # 延迟导入; 没装会抛 ImportError, 由调用方降级
        self._sd = sd
        self.device = device
        self._play_obj = None

    def play(self, pcm: bytes, sample_rate: int, on_started: Callable[[], None]) -> None:
        wave_obj = self._sd.WaveObject(raw_data=pcm, sample_rate=sample_rate, sample_width=2, channels=1, device=self.device)
        self._play_obj = wave_obj.play()                   # 流启动后返回
        on_started()
        self._play_obj.wait()

    def stop(self) -> None:
        self._sd.stop()


class VoiceNode(Node):
    def __init__(self):
        super().__init__("home_care_voice")
        p = self._declare_params()
        self._api_base = p["api_base"].rstrip("/")
        self.gate = EchoGate(tail_mute_ms=p["tail_mute_ms"])
        self._shutdown = False
        self._interrupt = threading.Event()
        self._jobs: deque = deque()
        self._jobs_cv = threading.Condition()
        self._mic_q: queue.Queue = queue.Queue(maxsize=MIC_QUEUE_MAX)
        self._mic: Optional[MicrophoneSource] = None
        self._kws_errors = 0
        self._last_state_pub = -10**9
        self._last_backlog_warn = 0.0
        self._last_wake_ms: Optional[int] = None

        asr, asr_err = self._make_asr(p)
        tts = self._make_tts(p)
        player = self._make_player(p)
        self.kws, wake_gate = self._make_wake(p)
        live_audio, mic_err = self._start_mic(p, asr)
        reasons = [r for r in (asr_err, mic_err) if r]   # 降级原因全部写进状态, 方便排查
        fallback_reason = "; ".join(reasons) or f"asr_source={p['asr_source']}: 没有实时音频 → 只接受文本 / WAV 注入"
        self.loop = VoiceLoop(asr=asr, gate=self.gate, live_audio=live_audio, fallback_reason=fallback_reason,
                              max_listen_ms=p["max_listen_ms"], max_audio_bytes=p["max_audio_bytes"],
                              end_silence_ms=p["end_silence_ms"], vad_rms=p["vad_rms"], emit=self._emit,
                              on_state=self._on_state, on_asr=self._on_asr, clock_ms=now_ms)
        self._asr_source = p["asr_source"]
        self._auto_false_wake = p["auto_false_wake"]
        self.button = ButtonWake()
        self._wake_enabled = p["wake"] != "none"
        self.wake_gate = wake_gate
        self.tts = tts
        self._player = player
        self._text_injector = TextInjector()
        self._wav_source = WaveFileSource()

        self._pub_in = self.create_publisher(String, TOPIC_IN, 10)
        self._pub_asr = self.create_publisher(String, TOPIC_ASR, 10)
        self._pub_state = self.create_publisher(String, TOPIC_STATE, 10)
        self._pub_timing = self.create_publisher(String, TOPIC_TIMING, 10)
        self.create_subscription(String, TOPIC_SAY, self._say_cb, 10)
        self.create_subscription(Empty, TOPIC_WAKE, lambda _m: self.button.press(now_ms()), 10)
        self.create_subscription(String, TOPIC_TEXT, lambda m: self._text_injector.push(m.data), 10)
        self.create_subscription(String, TOPIC_WAV, lambda m: self._wav_source.push(m.data), 10)
        self.create_subscription(String, TOPIC_WAKE_RESULT, self._wake_result_cb, 10)
        self.create_timer(TICK_S, self._tick)
        self._worker = threading.Thread(target=self._tts_worker, name="home_care_voice_tts", daemon=True)
        self._worker.start()
        self.get_logger().info(
            f"voice 节点就绪: asr_source={p['asr_source']} asr={getattr(asr, 'name', None)} fallback={self.loop.fallback} "
            f"tts={getattr(tts, 'name', None)} wake={wake_gate.mode} 播放={player.name} live_audio={live_audio}")
        self._publish_state()

    # ---------- 参数 ----------
    def _declare_params(self) -> dict:
        env_models = os.environ.get("HOME_CARE_VOICE_MODELS", "")

        def model_default(kind: str) -> str:
            return f"{env_models}/{kind}" if env_models else ""

        def choice(name: str, default: str, allowed: tuple) -> str:
            value = str(self.declare_parameter(name, default).value)
            if value not in allowed:
                self.get_logger().warning(f"参数 {name}={value!r} 不在 {allowed} 里, 按 {default} 处理")
                value = default
            return value

        p = {
            "asr_source": choice("asr_source", "none", ASR_SOURCES),
            "tts_engine": choice("tts_engine", "fake", TTS_ENGINES),
            "wake": choice("wake", "none", WAKE_MODES),
            "audio_out": choice("audio_out", "auto", AUDIO_OUTS),
            "asr_model": str(self.declare_parameter("asr_model", model_default("asr")).value),
            "tts_model": str(self.declare_parameter("tts_model", model_default("tts")).value),
            "kws_model": str(self.declare_parameter("kws_model", model_default("kws")).value),
            "kws_keywords": str(self.declare_parameter("kws_keywords", "").value),
            "kws_threshold": float(self.declare_parameter("kws_threshold", 0.25).value),
            "num_threads": int(self.declare_parameter("num_threads", 2).value),
            "max_audio_bytes": int(self.declare_parameter("max_audio_bytes", 256_000).value),
            "max_listen_ms": int(self.declare_parameter("max_listen_ms", 8_000).value),
            "end_silence_ms": int(self.declare_parameter("end_silence_ms", 1_500).value),
            "vad_rms": int(self.declare_parameter("vad_rms", 400).value),
            "tail_mute_ms": int(self.declare_parameter("tail_mute_ms", 300).value),
            "api_base": str(self.declare_parameter("api_base", "").value),
            "tts_sid": int(self.declare_parameter("tts_sid", 0).value),
            "tts_speed": float(self.declare_parameter("tts_speed", 1.0).value),
            "mic_device": int(self.declare_parameter("mic_device", -1).value),
            "speaker_device": int(self.declare_parameter("speaker_device", -1).value),
            "aplay_device": str(self.declare_parameter("aplay_device", "").value),
            "auto_false_wake": bool(self.declare_parameter("auto_false_wake", False).value),
            "wake_min_success_rate": float(self.declare_parameter("wake_min_success_rate", 0.9).value),
            "wake_max_false_per_hour": float(self.declare_parameter("wake_max_false_per_hour", 1.0).value),
            "wake_window": int(self.declare_parameter("wake_window", 10).value),
        }
        return p

    # ---------- 引擎装配(任何一步失败都降级, 不让节点起不来) ----------
    def _make_asr(self, p: dict) -> tuple[Optional[SherpaOnnxAsr], str]:
        model = p["asr_model"] or None
        if not model:
            return None, "未指定 asr_model(或 $HOME_CARE_VOICE_MODELS 下没有 asr/) → 没有 ASR 引擎"
        try:
            asr = SherpaOnnxAsr(model, num_threads=p["num_threads"])
        except (RuntimeError, ValueError, OSError) as err:
            self.get_logger().warning(f"ASR 引擎不可用, 降级为注入模式: {err}")
            return None, str(err)
        self.get_logger().info(f"ASR 就绪: {asr.model_dir}({asr.kind}, 线程 {p['num_threads']})")
        return asr, ""

    def _make_tts(self, p: dict):
        engine = p["tts_engine"]
        if engine == "none":
            return None
        if engine == "fake":
            return FakeTts()
        model = p["tts_model"] or None
        if model:
            try:
                tts = SherpaOnnxVitsTts(model, num_threads=p["num_threads"], sid=p["tts_sid"], speed=p["tts_speed"])
                self.get_logger().info(f"TTS 就绪: {tts.model_dir}(采样率 {tts.sample_rate} Hz)")
                return tts
            except (RuntimeError, ValueError, OSError) as err:
                self.get_logger().warning(f"TTS 引擎不可用, 降级为假 TTS: {err}")
        else:
            self.get_logger().warning("tts_engine:=sherpa 但未指定 tts_model, 降级为假 TTS")
        return FakeTts()

    def _make_player(self, p: dict) -> _Player:
        mode = p["audio_out"]
        candidates = {"auto": ("sounddevice", "aplay"), "none": (), "sounddevice": ("sounddevice",), "aplay": ("aplay",)}[mode]
        for name in candidates:
            try:
                if name == "sounddevice":
                    device = p["speaker_device"] if p["speaker_device"] >= 0 else None
                    return _SoundDevicePlayer(device)
                if shutil.which("aplay"):
                    return _AplayPlayer(p["aplay_device"] or None)
                self.get_logger().warning("audio_out=aplay 但系统里没有 aplay(apt install alsa-utils)")
            except Exception as err:                      # ImportError / 设备问题 → 试下一个
                self.get_logger().warning(f"播放器 {name} 不可用: {err}")
        if mode == "auto":
            self.get_logger().warning("没有可用的音频输出(sounddevice / aplay), 按 audio_out=none 处理: 播报不发声")
        return _SleepPlayer()

    def _make_wake(self, p: dict) -> tuple[Optional[SherpaOnnxKws], WakeQualityGate]:
        gate = WakeQualityGate(min_success_rate=p["wake_min_success_rate"], max_false_per_hour=p["wake_max_false_per_hour"],
                               window=p["wake_window"])
        mode = p["wake"]
        if mode != "kws":
            gate.use_button("wake:=none(不接受唤醒, 只接受注入)" if mode == "none" else "wake:=button(按键 / 网页按钮)")
            return None, gate
        model = p["kws_model"] or None
        if not model:
            self.get_logger().warning("wake:=kws 但未指定 kws_model, 降级为按键 / 网页按钮唤醒")
            gate.disable("wake:=kws 但未指定 kws_model", now_ms())
            return None, gate
        try:
            kws = SherpaOnnxKws(model, keywords_file=p["kws_keywords"] or None, num_threads=p["num_threads"],
                                keywords_threshold=p["kws_threshold"])
        except (RuntimeError, ValueError, OSError) as err:
            self.get_logger().warning(f"唤醒词引擎不可用, 降级为按键唤醒: {err}")
            gate.disable(str(err), now_ms())
            return None, gate
        self.get_logger().info(f"唤醒词就绪: {kws.model_dir}(关键词表 {kws.keywords_file})")
        return kws, gate

    def _start_mic(self, p: dict, asr) -> tuple[bool, str]:
        """返回(是否拿到了实时音频, 失败原因)。麦克风失败 → (False, 原因), 节点照常运行, 只接受注入。"""
        if p["asr_source"] not in ("mic", "sherpa"):
            return False, ""
        mic = MicrophoneSource(sample_rate=TARGET_RATE, block_ms=MIC_BLOCK_MS, device=p["mic_device"] if p["mic_device"] >= 0 else None)
        try:
            mic.start(self._on_mic_chunk)
        except Exception as err:                         # ImportError / PortAudioError(没有设备 / ALSA)
            self.get_logger().warning(f"麦克风不可用, 降级为 WAV / 文本注入: {err}")
            return False, f"麦克风不可用({err}) → 只接受文本 / WAV 注入"
        self._mic = mic
        self.get_logger().info(f"麦克风已打开(16 kHz, 每 {MIC_BLOCK_MS} ms 一块)")
        return True, ""

    # ---------- 麦克风 ----------
    def _on_mic_chunk(self, pcm: bytes) -> None:
        """PortAudio 回调线程: 只入队。"""
        try:
            self._mic_q.put_nowait(pcm)
        except queue.Full:
            pass                                         # 积压满就丢, 时延比完整性重要

    def _drain_mic(self) -> None:
        dropped = 0
        while True:
            try:
                pcm = self._mic_q.get_nowait()
            except queue.Empty:
                break
            if self._mic_q.qsize() >= MIC_BACKLOG_CHUNKS:   # 处理不过来: 丢掉旧块
                dropped += 1
                continue
            self._route_chunk(pcm)
        if dropped and time.monotonic() - self._last_backlog_warn > 5:
            self._last_backlog_warn = time.monotonic()
            self.get_logger().warning(f"音频积压, 丢弃 {dropped} 块旧音频")

    def _route_chunk(self, pcm: bytes) -> None:
        now = now_ms()
        if self.loop.state == LISTENING:
            self.loop.on_audio(pcm, now)
            return
        kws = self.kws
        if kws is not None and self.wake_gate.mode == "kws":
            if self.gate.is_muted(now):                   # TTS 播报中不喂唤醒词, 否则会把自己的话当唤醒词
                return
            try:
                hit = kws.accept(pcm)
            except RuntimeError as err:
                self._kws_error(err)
                return
            if hit:
                self._on_wake("kws", f"关键词「{hit}」")

    def _kws_error(self, err: Exception) -> None:
        """检测出错: 先换一条音频流重试, 连续 KWS_MAX_ERRORS 次(或换流也失败)就降级为按键唤醒。"""
        self._kws_errors += 1
        self.get_logger().error(f"唤醒词检测出错({self._kws_errors}/{KWS_MAX_ERRORS}): {err}")
        kws = self.kws
        if kws is None or self._kws_errors >= KWS_MAX_ERRORS:
            self._disable_kws(f"唤醒词引擎连续出错: {err}")
            return
        try:
            kws.reset()
        except Exception as err2:
            self._disable_kws(f"唤醒词引擎出错且无法重建音频流: {err2}")

    def _disable_kws(self, reason: str) -> None:
        self.kws = None
        self.wake_gate.disable(reason, now_ms())
        self._after_wake_mode_change()

    def _after_wake_mode_change(self) -> None:
        self.get_logger().warning(f"唤醒方式降级为 {self.wake_gate.mode}: {self.wake_gate.reason}")
        self._publish_state()

    # ---------- 唤醒质量门 ----------
    def _on_wake(self, source: str, detail: str = "") -> None:
        if source == "button" and not self._wake_enabled:
            self.get_logger().debug("wake:=none, 忽略按键唤醒")
            return
        if self.loop.on_wake(now_ms(), source):
            self.get_logger().info(f"唤醒({source}) {detail}")
            self._last_wake_ms = now_ms()

    def _wake_result_cb(self, msg: String) -> None:
        """实测 / 运营回填: {hit: true|false} 记一次尝试, {false_wake: true} 记一次误唤醒。"""
        now = now_ms()
        try:
            data = json.loads(msg.data)
            if not isinstance(data, dict):
                raise ValueError("不是 JSON 对象")
        except (ValueError, json.JSONDecodeError):
            self.get_logger().warning(f"非法 wake_result: {msg.data[:80]!r}")
            return
        before = self.wake_gate.mode
        if data.get("false_wake"):
            self.wake_gate.record_false_wake(now)
        elif "hit" in data:
            (self.wake_gate.record_hit if data.get("hit") else self.wake_gate.record_miss)(now)
        else:
            self.get_logger().warning(f"wake_result 缺少 hit / false_wake 字段: {msg.data[:80]!r}")
            return
        self._publish_state()
        if self.wake_gate.mode != before:
            self._after_wake_mode_change()

    # ---------- 定时驱动 ----------
    def _tick(self) -> None:
        now = now_ms()
        self._drain_mic()
        for text in self._text_injector.drain():
            self.loop.on_text(text, now_ms())
        for path in self._wav_source.drain():
            self.get_logger().info(f"WAV 注入: {path}")
            self.loop.on_wav(path, now_ms())
        if self.button.poll():                              # 按键 / 网页按钮(ButtonWake 已做防抖)
            self._on_wake("button", "按键 / 网页按钮")
        self.loop.tick(now)
        if now - self._last_state_pub >= 1000:           # 1 Hz 状态心跳(尾静音到期等也会靠它刷新)
            self._publish_state()

    # ---------- 文本出口 ----------
    def _emit(self, text: str) -> None:
        """VoiceLoop 的文本出口: 默认发布 /home/voice/in(bridge 原样 POST 到后端); 配了 api_base 就直接 POST。"""
        # 默认(info)级别不写指令原话(可能含健康信息), 原话只在 debug 级别; 字数足够排障
        self.get_logger().info(f"发出指令: {len(text)} 字")
        self.get_logger().debug(f"发出指令原话: 「{text}」")
        if self._api_base:
            threading.Thread(target=self._post_voice, args=(text,), daemon=True, name="voice_post").start()
        else:
            self._pub_in.publish(String(data=text))

    def _post_voice(self, text: str) -> None:
        headers = {"content-type": "application/json"}
        token = os.environ.get("HOME_CARE_API_TOKEN")    # 与 bridge 的 ApiClient 同一来源; 不在代码里写密钥
        if token:
            headers["x-api-key"] = token
        req = urllib.request.Request(f"{self._api_base}/api/voice", data=json.dumps({"text": text}).encode("utf-8"), headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=2.0) as res:
                body = json.load(res)
            self.get_logger().info(f"后端 /api/voice: {body if body.get('ok') else body}")
        except (OSError, ValueError, urllib.error.URLError) as err:
            self.get_logger().error(f"POST /api/voice 失败: {err}")

    # ---------- 状态 / 结果发布 ----------
    def _on_state(self, state: str, info: dict) -> None:
        self._publish_state(state, info)

    def _on_asr(self, result: dict) -> None:
        self.get_logger().info(
            f"识别({result['source']}, {result['audio_ms']} ms 音频 / {result['ms']} ms): {len(result['text'])} 字 → {result['result']}")
        self.get_logger().debug(f"识别原话: 「{result['text']}」")  # 原话只在 debug 级别(ROS 日志没有保留期限策略)
        if self._auto_false_wake and result["source"] == "kws" and not result["text"]:
            self.get_logger().warning("唤醒后没有听到任何指令, 记一次误唤醒")
            if self.wake_gate.record_false_wake(now_ms()) and self.wake_gate.mode != "kws":
                self._after_wake_mode_change()
        self._pub_asr.publish(String(data=json.dumps(dict(result, emit=result["result"] == "ok"), ensure_ascii=False)))

    def _publish_state(self, state: Optional[str] = None, info: Optional[dict] = None) -> None:
        info = info or self.loop.info()
        now = now_ms()
        self._last_state_pub = now
        payload = {
            "state": state or info["state"], "muted": info["muted"], "mute_reason": info["mute_reason"],
            "fallback": info["fallback"], "fallback_reason": info["fallback_reason"], "reason": info["reason"],
            "asr_source": self._asr_source, "asr": info["asr"], "tts": getattr(self.tts, "name", None),
            "playback": self._player.name, "wake_mode": self.wake_gate.mode, "wake_downgraded": self.wake_gate.downgraded,
            "wake_reason": self.wake_gate.reason, "wake": self.wake_gate.stats(now),
            "watchdog_fired": self.gate.watchdog_fired, "recent_says": self.gate.recent_says(),
            "stats": info["stats"], "last_drop": info["last_drop"], "error": self.loop.last_error, "at_ms": now}
        self._pub_state.publish(String(data=json.dumps(payload, ensure_ascii=False)))

    # ---------- 播报(say → TTS → 播放) ----------
    @staticmethod
    def _parse_say(raw: str) -> tuple[str, str]:
        """bridge 发来的是事件 payload JSON; 手工测试时也接受纯文本。"""
        raw = (raw or "").strip()
        if not raw:
            return "", "normal"
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            return raw, "normal"
        if isinstance(data, dict):
            priority = data.get("priority") if data.get("priority") in ("normal", "urgent") else "normal"
            return str(data.get("text") or "").strip(), priority
        return raw, "normal"

    def _say_cb(self, msg: String) -> None:
        text, priority = self._parse_say(msg.data)
        if not text:
            self.get_logger().warning("say 事件为空, 忽略")
            return
        with self._jobs_cv:
            if len(self._jobs) >= SAY_QUEUE_MAX:
                victim = next((j for j in self._jobs if j[1] != "urgent"), self._jobs[0])
                self._jobs.remove(victim)
                self.get_logger().warning(f"播报队列满, 丢弃「{victim[0][:20]}」")
            job = (text, priority, now_ms())
            if priority == "urgent":
                self._jobs.appendleft(job)               # 紧急播报插到最前面, 并打断当前普通播报
                self._interrupt.set()
                self._player.stop()
            else:
                self._jobs.append(job)
            self._jobs_cv.notify_all()

    def _tts_worker(self) -> None:
        while True:
            with self._jobs_cv:
                while not self._jobs and not self._shutdown:
                    self._jobs_cv.wait(timeout=0.2)
                if self._shutdown and not self._jobs:
                    return
                text, priority, t_arrival = self._jobs.popleft()
                self._interrupt.clear()
            try:
                self._speak(text, priority, t_arrival)
            except Exception as err:                          # 单条播报出问题不能让工作线程退出
                self.get_logger().error(f"播报线程异常「{text[:20]}」: {err}")
                try:
                    self.loop.on_say_end(now_ms())              # 兜底: 别让静音挂着(看门狗最终也会解除)
                except Exception:
                    pass

    def _speak(self, text: str, priority: str, t_arrival: int) -> None:
        if self.tts is None:
            self.get_logger().debug(f"tts_engine=none, 不播报「{text}」")
            return
        t0 = now_ms()
        try:
            pcm, rate = self.tts.synthesize(text)
        except Exception as err:                         # 合成失败不能卡死工作线程; 看门狗也没启动
            self.get_logger().error(f"TTS 合成失败「{text[:20]}」: {err}")
            self._pub_timing.publish(String(data=json.dumps({"chars": len(text), "synth_ms": now_ms() - t0, "say_to_audio_ms": None,
                                                             "error": str(err), "priority": priority}, ensure_ascii=False)))
            return
        synth_ms = now_ms() - t0
        if self._interrupt.is_set():                      # 合成期间来了紧急播报: 这条过期不播
            self.get_logger().info(f"「{text[:20]}」被紧急播报抢断, 不播")
            return
        self.loop.on_say_start(text, now_ms())             # 开始静音 ASR(看门狗时限由文本长度决定)
        started = {"ms": None}

        def _on_started() -> None:
            started["ms"] = now_ms() - t_arrival           # say 到达 → 真正出声

        try:
            self._player.play(pcm, rate, _on_started)
        except Exception as err:
            self.get_logger().error(f"播放失败({self._player.name}): {err}")
        finally:
            self.loop.on_say_end(now_ms())                # 进入尾静音
        self._pub_timing.publish(String(data=json.dumps({
            "chars": len(text), "synth_ms": synth_ms, "say_to_audio_ms": started["ms"], "audio_ms": len(pcm) * 1000 // (2 * rate),
            "sample_rate": rate, "playback": self._player.name, "tts": self.tts.name, "priority": priority,
            "interrupted": self._interrupt.is_set(), "text": text}, ensure_ascii=False)))

    # ---------- 生命周期 ----------
    def shutdown(self) -> None:
        self._shutdown = True
        with self._jobs_cv:
            self._jobs_cv.notify_all()
        if self._mic is not None:
            self._mic.stop()
        self._player.stop()
        worker = getattr(self, "_worker", None)
        if worker is not None:
            worker.join(timeout=3.0)
        self._player.close()


def main() -> None:
    rclpy.init()
    try:
        node = VoiceNode()
    except Exception:
        rclpy.shutdown()
        raise
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.shutdown()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
