#!/usr/bin/env python3
"""TTS 合成时延实测(无 ROS): 已装 sherpa-onnx 且有 TTS 模型 → 对 10 句播报逐句合成, 记录 synth_ms 并写 WAV; 否则打印"待测"。

    python3 home_care_ws/src/home_care_voice/scripts/measure_voice_latency.py [--tts-model DIR] [--out DIR] [--num-threads N] [--sid N]

输出: <out>/01.wav … 10.wav 和 <out>/latency.json(逐句 + 汇总)。默认 out=./voice_latency_out。
说明: "say → 出声 ≤ 2 s"还包含播放启动那一段, 要在有扬声器的机器上跑 voice 节点看 /home/voice/timing; 本脚本只量合成部分。
模型目录: --tts-model, 或 $HOME_CARE_VOICE_MODELS/tts(由 scripts/install_models.sh 下载)。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SENTENCES = [  # 10 句后端真实播报文案(src/server/core), 长短不一
    "好的。",
    "刚才我没有说话。",
    "那就好。",
    "好的, 已停止呼叫, 并告知家属。",
    "现在没有可以取消的任务。",
    "好的, 您慢慢来, 我等您。",
    "这句我没听懂。",
    "好的, 稍后返回充电位。",
    "我看到您在招手, 需要帮忙吗?",
    "好的, 我不会通知任何人, 会继续留意您的读数。有需要随时告诉我。",
]


def model_dir(kind: str, arg: Optional[str]) -> Optional[Path]:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("HOME_CARE_VOICE_MODELS")
    if env:
        cand = Path(env).expanduser() / kind
        return cand if cand.is_dir() else None
    return None


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="TTS 合成时延实测(10 句)")
    ap.add_argument("--tts-model", help="TTS 模型目录(缺省用 $HOME_CARE_VOICE_MODELS/tts)")
    ap.add_argument("--out", default="voice_latency_out", help="WAV 与 latency.json 的输出目录")
    ap.add_argument("--num-threads", type=int, default=1)
    ap.add_argument("--sid", type=int, default=0, help="说话人编号(多说话人模型)")
    ap.add_argument("--speed", type=float, default=1.0)
    args = ap.parse_args(argv)
    from home_care_voice.tts import SherpaOnnxVitsTts, write_wav
    from home_care_voice.wav_utils import pcm16_duration_ms

    tts_dir = model_dir("tts", args.tts_model)
    if tts_dir is None:
        print("待测: 未找到 TTS 模型目录。先运行 scripts/install_models.sh, 再 export HOME_CARE_VOICE_MODELS=<...>/models, "
              "或用 --tts-model 指定。")
        return 2
    try:
        t_load = time.perf_counter()
        tts = SherpaOnnxVitsTts(tts_dir, num_threads=args.num_threads, sid=args.sid, speed=args.speed)
        load_ms = (time.perf_counter() - t_load) * 1000
    except (RuntimeError, ValueError) as err:
        print(f"待测: TTS 引擎不可用: {err}")
        return 2
    print(f"模型加载 {load_ms:.0f} ms; 模型 {tts.model_file}; 采样率 {tts.sample_rate} Hz; 说话人数 {tts.num_speakers}")
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    rows, cold_ms = [], None
    for i, text in enumerate(SENTENCES, 1):
        t0 = time.perf_counter()
        pcm, rate = tts.synthesize(text)
        ms = (time.perf_counter() - t0) * 1000
        if i == 1:                                       # 首次调用含 ONNX 预热: 单独记下来, 再合成一遍取热态时间
            cold_ms = ms
            t0 = time.perf_counter()
            pcm, rate = tts.synthesize(text)
            ms = (time.perf_counter() - t0) * 1000
        audio_ms = pcm16_duration_ms(pcm, rate)
        write_wav(out / f"{i:02d}.wav", pcm, rate)
        rows.append({"i": i, "text": text, "chars": len(text), "synth_ms": round(ms, 1), "audio_ms": audio_ms,
                     "rtf": round(ms / max(1, audio_ms), 3)})
        print(f"{i:02d}  {len(text):2d} 字  合成 {ms:7.1f} ms  音频 {audio_ms:6d} ms  RTF {rows[-1]['rtf']:.3f}  {text}")
    synth = [r["synth_ms"] for r in rows]
    summary = {"model_dir": tts.model_dir, "num_threads": args.num_threads, "sample_rate": tts.sample_rate,
               "cold_first_call_ms": cold_ms, "cold_first_call_note": "首次合成含预热, 不计入下面 10 句",
               "rows": rows, "max_synth_ms": max(synth), "mean_synth_ms": round(sum(synth) / len(synth), 1),
               "p95_synth_ms": round(sorted(synth)[int(0.95 * (len(synth) - 1))], 1),
               "note": "只量了合成; say → 出声 ≤ 2 s 的出声时延要在机器人上跑 voice 节点看 /home/voice/timing"}
    (out / "latency.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"合成时延(热态): 最大 {summary['max_synth_ms']} ms, 平均 {summary['mean_synth_ms']} ms, "
          f"p95 {summary['p95_synth_ms']} ms; 首次调用(含预热) {cold_ms:.0f} ms")
    print(f"WAV 与 latency.json 已写到 {out.resolve()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
