#!/usr/bin/env python3
"""读取 / 改写 URDF 里相机 sensor 的分辨率与帧率。默认 dry-run: 只打印将要改的内容, 加 --apply 才真改文件。纯标准库。

    python3 tools/set_camera_resolution.py                                   # 只打印两个 URDF 当前的相机参数
    python3 tools/set_camera_resolution.py --width 640 --height 480 --fps 15   # dry-run: 打印将要改的内容
    python3 tools/set_camera_resolution.py --width 640 --height 480 --apply     # 真改文件
    python3 tools/set_camera_resolution.py --urdf home_care_ws/src/home_care_gazebo/urdf/home_robot_single_arm.urdf --width 640
    python3 tools/set_camera_resolution.py --restore                           # 只打印 git 恢复建议, 不执行 git

只允许改 home_care_ws/src/home_care_gazebo/urdf/ 下的 home_robot_single_arm.urdf 与 home_robot_base_only.urdf。
校验: 宽 / 高各为 16 的倍数且在 160–1920; fps 在 0.5–60。
fps 只写进**相机 sensor 自己的** <update_rate>(同一文件里 diff_drive / wheel_states / ground_truth / 雷达 / imu 的 <update_rate>
一律不碰); 相机 sensor 没有 <update_rate> 时也不插入。除此之外不动任何内容(改写后自检: sensor 块之外字节一致, 其它 <update_rate> 不变)。
注意: 这两个 URDF 由 tools/build_home_robot.py 从 tools/home_layout.py(ROBOT["camera"])生成, 生成器把相机的 <update_rate>2</update_rate>
写死; 重新生成会覆盖本工具的修改。长期方案是改 home_layout.py / 生成器, 本工具只用于目标机上临时调整。
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
URDF_DIR = REPO / "home_care_ws" / "src" / "home_care_gazebo" / "urdf"
ALLOWED_NAMES = ("home_robot_single_arm.urdf", "home_robot_base_only.urdf")
WIDTH_RANGE, HEIGHT_RANGE, FPS_RANGE = (160, 1920), (160, 1920), (0.5, 60.0)
MULTIPLE_OF = 16  # 视频编码 / 推理常用对齐
GENERATOR_NOTE = ("注意: 该文件由 tools/build_home_robot.py 从 tools/home_layout.py(ROBOT['camera'])生成, 相机 <update_rate> 写死在生成器里; "
                  "重新生成会覆盖本次修改。长期方案是改 home_layout.py / 生成器。")

SENSOR_RE = re.compile(r"<sensor\b[^>]*\btype\s*=\s*(['\"])camera\1[^>]*>(?:(?!</sensor>).)*?</sensor>", re.S)
IMAGE_RE = re.compile(r"<image>(?:(?!</image>).)*?</image>", re.S)
WIDTH_RE = re.compile(r"(<width>)(\d+)(</width>)")
HEIGHT_RE = re.compile(r"(<height>)(\d+)(</height>)")
RATE_RE = re.compile(r"(<update_rate>)([^<]+)(</update_rate>)")
NAME_RE = re.compile(r"<sensor\b[^>]*\bname\s*=\s*(['\"])([^'\"]+)\1")
ALL_RATES_RE = re.compile(r"<update_rate>([^<]+)</update_rate>")


def validate(width: int | None, height: int | None, fps: float | None) -> None:
    """参数范围: 宽高 160–1920 且各为 16 的倍数; fps 0.5–60。不合法抛 ValueError(带中文说明)。"""
    for name, value, (low, high) in (("--width", width, WIDTH_RANGE), ("--height", height, HEIGHT_RANGE)):
        if value is not None and not (low <= value <= high and value % MULTIPLE_OF == 0):
            raise ValueError(f"{name} 必须是 {low}–{high} 之间 {MULTIPLE_OF} 的倍数, 收到 {value}")
    if fps is not None and not (FPS_RANGE[0] <= fps <= FPS_RANGE[1]):
        raise ValueError(f"--fps 必须在 {FPS_RANGE[0]}–{FPS_RANGE[1]} 之间, 收到 {fps}")


def parse_camera(text: str) -> dict | None:
    """找第一个相机 sensor, 返回 {name, width, height, fps(None = 没有 <update_rate>), block_start, block_end, image_span, rate_span}。
    没有相机 sensor 或结构不符合预期返回 None。"""
    m = SENSOR_RE.search(text)
    if not m:
        return None
    block = m.group(0)
    name = NAME_RE.search(block)
    img = IMAGE_RE.search(block)
    w, h = (WIDTH_RE.search(img.group(0)) if img else None), (HEIGHT_RE.search(img.group(0)) if img else None)
    rate = RATE_RE.search(block)
    if not (w and h):
        return None
    span = lambda match: (m.start() + match.start(), m.start() + match.end())  # noqa: E731  相对整段文本的位置
    try:
        fps = float(rate.group(2)) if rate else None
    except ValueError:
        fps = None
    return {"name": name.group(2) if name else "?", "width": int(w.group(2)), "height": int(h.group(2)), "fps": fps,
            "block_start": m.start(), "block_end": m.end(), "image_span": span(img) if img else None, "rate_span": span(rate) if rate else None,
            "rate_text": rate.group(2) if rate else None}


def rewrite_camera(text: str, width: int | None = None, height: int | None = None, fps: float | None = None) -> tuple[str, list[str], list[str]]:
    """返回 (新文本, 变更说明列表, 跳过说明列表)。只改相机 sensor 块里的 <width> / <height> / 相机自己的 <update_rate>。"""
    info = parse_camera(text)
    if info is None:
        return text, [], ["找不到相机 sensor(<sensor type='camera'>)或其 <image><width>/<height>, 不改"]
    changes: list[str] = []
    notes: list[str] = []
    edits: list[tuple[int, int, str]] = []  # (起点, 终点, 新文本) 都在整段文本里的绝对位置; 从后往前替换, 互不错位
    if width is not None or height is not None:
        if info["image_span"] is None:
            notes.append("相机 sensor 里没有 <image> 块, 分辨率不改")
        else:
            s, e = info["image_span"]
            image = text[s:e]
            new_image = image
            if width is not None:
                new_image = WIDTH_RE.sub(lambda mo: f"{mo.group(1)}{width}{mo.group(3)}", new_image, count=1)
            if height is not None:
                new_image = HEIGHT_RE.sub(lambda mo: f"{mo.group(1)}{height}{mo.group(3)}", new_image, count=1)
            if new_image != image:
                edits.append((s, e, new_image))
                if width is not None and width != info["width"]:
                    changes.append(f"width {info['width']} -> {width}")
                if height is not None and height != info["height"]:
                    changes.append(f"height {info['height']} -> {height}")
    if fps is not None:
        if info["rate_span"] is None:
            notes.append("相机 sensor 自己没有 <update_rate>, 不插入, fps 不改")
        else:
            new_value = f"{fps:g}"  # 15.0 → "15", 7.5 → "7.5"
            if info["rate_text"] != new_value:
                s, e = info["rate_span"]
                edits.append((s, e, f"<update_rate>{new_value}</update_rate>"))
                changes.append(f"fps {info['fps']:g} -> {fps:g}(只改相机 sensor 自己的 <update_rate>)")
    new_text = text
    for s, e, replacement in sorted(edits, key=lambda item: item[0], reverse=True):
        new_text = new_text[:s] + replacement + new_text[e:]
    _self_check(text, new_text, info)
    return new_text, changes, notes


def _self_check(old: str, new: str, info: dict) -> None:
    """改写后的自检: sensor 块之外字节一致; 全部 <update_rate> 中至多相机自己的那一个变了。失败抛 RuntimeError(不会写文件)。"""
    head, tail = info["block_start"], info["block_end"]
    if new[:head] != old[:head] or new[-(len(old) - tail):] != old[tail:]:  # 块之前 / 块之后(从末尾数同样长度)逐字节相同
        raise RuntimeError("自检失败: 相机 sensor 块之外的内容被改动, 拒绝写入")
    before, after = ALL_RATES_RE.findall(old), ALL_RATES_RE.findall(new)
    if len(before) != len(after):
        raise RuntimeError("自检失败: <update_rate> 的个数变了, 拒绝写入")
    camera_index = len(ALL_RATES_RE.findall(old[:info["rate_span"][0]])) if info["rate_span"] is not None else None  # 相机的那个是第几个
    for i, (a, b) in enumerate(zip(before, after)):
        if a != b and i != camera_index:
            raise RuntimeError(f"自检失败: 非相机的 <update_rate> #{i + 1} 从 {a} 变成 {b}, 拒绝写入")
    try:
        ET.fromstring(new)  # 仍是合法 XML(URDF)
    except ET.ParseError as err:
        raise RuntimeError(f"自检失败: 改写后不是合法 XML: {err}") from None


def allowed_path(arg: str) -> Path:
    """把 --urdf 参数解析成允许的文件; 不在允许名单里直接拒绝(无论是否 --apply)。"""
    p = Path(arg).resolve()
    if p.parent != URDF_DIR.resolve() or p.name not in ALLOWED_NAMES:
        raise argparse.ArgumentTypeError(f"只允许改 {URDF_DIR} 下的 {' / '.join(ALLOWED_NAMES)}, 收到 {arg}")
    if not p.is_file():
        raise argparse.ArgumentTypeError(f"文件不存在: {p}")
    return p


def changed_lines(old: str, new: str) -> list[tuple[int, str, str]]:
    """按行对比, 返回 (行号, 旧行, 新行) —— 只给打印用。"""
    a, b = old.splitlines(), new.splitlines()
    if len(a) != len(b):
        return [(1, "<行数变化>", "")]
    return [(i + 1, x, y) for i, (x, y) in enumerate(zip(a, b)) if x != y]


def write_atomic(path: Path, text: str) -> None:
    """原子写入(先写临时文件再替换), 保留文件权限; 不留备份文件在仓库里(git 就是备份)。"""
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(text.encode("utf-8"))
        shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def restore_suggestions() -> None:
    print("[restore] 不执行 git, 只打印建议(在仓库根目录执行):")
    for name in ALLOWED_NAMES:
        rel = Path("home_care_ws") / "src" / "home_care_gazebo" / "urdf" / name
        print(f"  git status --short -- {rel}\n  git diff -- {rel}\n  git checkout -- {rel}      # 或 git restore {rel}")
    print("  " + GENERATOR_NOTE)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=GENERATOR_NOTE, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--width", type=int, help=f"图像宽度(像素): {WIDTH_RANGE[0]}–{WIDTH_RANGE[1]}, {MULTIPLE_OF} 的倍数")
    ap.add_argument("--height", type=int, help=f"图像高度(像素): {HEIGHT_RANGE[0]}–{HEIGHT_RANGE[1]}, {MULTIPLE_OF} 的倍数")
    ap.add_argument("--fps", type=float, help=f"相机 sensor 的 <update_rate>(Hz): {FPS_RANGE[0]}–{FPS_RANGE[1]}")
    ap.add_argument("--urdf", type=str, action="append", help="只处理这一个 URDF(可重复; 默认两个); 必须在允许名单里")
    ap.add_argument("--apply", action="store_true", help="真改文件(默认 dry-run 只打印)")
    ap.add_argument("--restore", action="store_true", help="只打印 git 恢复建议, 不执行 git, 不改文件")
    ap.add_argument("--show", action="store_true", help="只打印当前相机参数")
    args = ap.parse_args(argv)
    try:
        validate(args.width, args.height, args.fps)
        paths = [allowed_path(p) for p in args.urdf] if args.urdf else [allowed_path(str(URDF_DIR / n)) for n in ALLOWED_NAMES]
    except (ValueError, argparse.ArgumentTypeError) as err:
        print(f"参数错误: {err}", file=sys.stderr)
        return 2
    if args.restore:
        if args.apply or args.width or args.height or args.fps:
            print("--restore 只打印建议, 与 --apply / --width / --height / --fps 互斥", file=sys.stderr)
            return 2
        restore_suggestions()
        return 0
    if args.width is None and args.height is None and args.fps is None:
        args.show = True  # 没给目标值 → 只打印当前值
    if args.show:
        for p in paths:
            info = parse_camera(p.read_text(encoding="utf-8"))
            if info is None:
                print(f"{p.relative_to(REPO)}: 找不到相机 sensor")
                continue
            fps_text = f"fps {info['fps']:g}(<update_rate>)" if info["fps"] is not None else "无 <update_rate>"
            print(f"{p.relative_to(REPO)}: 相机 sensor '{info['name']}' width {info['width']} / height {info['height']} / {fps_text}")
        return 0
    print("[dry-run] 默认不写文件; 加 --apply 才真改。" if not args.apply else "[apply] 真改文件。")
    changed = 0
    for p in paths:
        old = p.read_text(encoding="utf-8")
        try:
            new, changes, notes = rewrite_camera(old, args.width, args.height, args.fps)
        except RuntimeError as err:
            print(f"{p.relative_to(REPO)}: {err}")
            return 1
        rel = p.relative_to(REPO)
        if not changes:
            print(f"{rel}: 已是目标值, 无需修改。{' '.join(notes)}".rstrip("。"))
            continue
        info = parse_camera(old)
        print(f"{rel}: 相机 sensor '{info['name']}'")
        print("  将改: " + " | ".join(changes) + ("; " + "; ".join(notes) if notes else ""))
        for lineno, a, b in changed_lines(old, new):
            print(f"  - 行 {lineno}: {a.strip()}\n  + 行 {lineno}: {b.strip()}")
        print("  " + GENERATOR_NOTE)
        if args.apply:
            write_atomic(p, new)
            print(f"  已写入 {rel}")
            changed += 1
    if not args.apply:
        print("未改任何文件(dry-run)。")
    else:
        print(f"完成: 改了 {changed} 个文件; 恢复用 git checkout -- <文件>(或 --restore 查看建议)。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
