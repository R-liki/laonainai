#!/usr/bin/env python3
"""固定指令识别率评测(无 ROS): 用 WAV 目录(01.wav … 10.wav)跑 sherpa-onnx ASR, 与 config/fixed_commands.txt 逐条比对。

    python3 home_care_ws/src/home_care_voice/scripts/eval_fixed_commands.py --wav-dir DIR [--asr-model DIR] [--num-threads N] [--report FILE]

判定: 规范化(去标点 / 空白, 与后端 voice.ts normalize 相同)后逐字相等, ≥ 9/10 → 通过。
录音: 安静环境、正常语速, 单声道(任意采样率, 自动重采样到 16 kHz), 每条 2–4 秒, 文件名 01.wav … 10.wav。
退出码: 0 通过 / 1 未通过 / 2 待测(没有模型或没有录音)。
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

PKG = Path(__file__).resolve().parents[1]
PASS_COUNT = 9
TOTAL = 10


def load_commands(path: Path) -> list[tuple[str, str]]:
    """→ [(指令原文, 行尾注释)]。"""
    out = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        body, _, comment = line.partition("#")
        if body.strip():
            out.append((body.strip(), comment.strip()))
    return out


def model_dir(kind: str, arg: Optional[str]) -> Optional[Path]:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("HOME_CARE_VOICE_MODELS")
    if env:
        cand = Path(env).expanduser() / kind
        return cand if cand.is_dir() else None
    return None


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="固定指令识别率评测(10 条, ≥ 9/10 通过)")
    ap.add_argument("--wav-dir", default=os.environ.get("HOME_CARE_VOICE_WAV_DIR", "fixed_commands_wav"),
                    help="含 01.wav … 10.wav 的目录(第 i 个文件对应 fixed_commands.txt 第 i 条)")
    ap.add_argument("--asr-model", help="ASR 模型目录(缺省用 $HOME_CARE_VOICE_MODELS/asr)")
    ap.add_argument("--num-threads", type=int, default=2)
    ap.add_argument("--report", help="可选: 把逐条结果写成 JSON")
    args = ap.parse_args(argv)
    from home_care_voice.asr import SherpaOnnxAsr
    from home_care_voice.echo_gate import normalize
    from home_care_voice.wav_utils import load_16k_mono

    commands = load_commands(PKG / "config" / "fixed_commands.txt")
    if len(commands) != TOTAL:
        print(f"fixed_commands.txt 应有 {TOTAL} 条, 实际 {len(commands)} 条")
        return 2
    wav_dir = Path(args.wav_dir).expanduser()
    wavs = [wav_dir / f"{i:02d}.wav" for i in range(1, TOTAL + 1)]
    missing = [p.name for p in wavs if not p.is_file()]
    if missing:
        print(f"待测: 录音不全({wav_dir} 缺 {', '.join(missing)})。按 config/fixed_commands.txt 的顺序录 10 条, "
              f"命名 01.wav … 10.wav 后重跑。")
        return 2
    asr_dir = model_dir("asr", args.asr_model)
    if asr_dir is None:
        print("待测: 未找到 ASR 模型目录。先运行 scripts/install_models.sh, 再 export HOME_CARE_VOICE_MODELS=<...>/models, "
              "或用 --asr-model 指定。")
        return 2
    try:
        asr = SherpaOnnxAsr(asr_dir, num_threads=args.num_threads)
    except (RuntimeError, ValueError) as err:
        print(f"待测: ASR 引擎不可用: {err}")
        return 2
    print(f"模型 {asr.model_dir}({asr.kind}), 线程 {args.num_threads}, 录音目录 {wav_dir}")
    rows, correct = [], 0
    for (expected, comment), path in zip(commands, wavs):
        pcm = load_16k_mono(path)
        t0 = time.perf_counter()
        heard = asr.transcribe(pcm)
        ms = (time.perf_counter() - t0) * 1000
        ok = normalize(heard) == normalize(expected)
        correct += ok
        rows.append({"wav": path.name, "expected": expected, "intent": comment, "heard": heard, "ok": ok,
                     "audio_ms": len(pcm) * 1000 // 32000, "asr_ms": round(ms, 1)})
        print(f"{path.name}  {'对' if ok else '错'}  期望「{expected}」  听到「{heard}」  ({comment}; {ms:.0f} ms)")
    passed = correct >= PASS_COUNT
    print(f"识别率: {correct}/{TOTAL} → {'通过(≥ 9/10)' if passed else '未通过(要求 ≥ 9/10)'}")
    if args.report:
        Path(args.report).write_text(json.dumps({"correct": correct, "total": TOTAL, "passed": passed,
                                                 "model_dir": asr.model_dir, "rows": rows}, ensure_ascii=False, indent=2),
                                     encoding="utf-8")
        print(f"报告已写到 {Path(args.report).resolve()}")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
