"""隐私策略(纯逻辑, 不依赖 ROS / numpy): "图像不落盘"的硬约束、消息 / 日志的元数据清洗、只含编号与统计的审计事件。

边界(与 docs/项目计划.md §4 一致): 不做人脸识别; 摄像头只做人体存在 / 位置与目标物品检测; 图像不落盘、不转发;
业务数据只带设备编号(A01 / A02), 不携带姓名。本模块不接触图像内容, 只处理"关于检测的字典"。
"""
from __future__ import annotations

import math
import re
from typing import Any

from .detector import DEVICE_IDS

MAX_FRAMES_IN_MEMORY_DEFAULT = 2  # 当前帧 + 上一帧; 不缓存历史帧
MAX_FRAMES_IN_MEMORY_LIMIT = 4  # 上限: 再大就没有意义(两帧一致判定用), 只会多占内存

# 白名单: 允许出现在消息 / 日志里的字段。其它键一律丢弃(白名单比黑名单稳: 新加的身份字段默认进不来)。
ID_KEYS = frozenset({"device_id", "id", "track_id", "label", "facing", "gesture", "kind"})  # 编号 / 标签: 短字符串
TEXT_KEYS = frozenset({"frame", "reason"})  # 本包自己产生的说明文字
NUMBER_KEYS = frozenset({"x", "y", "z", "w", "h", "stamp", "score", "depth_m", "yaw_deg", "bearing_deg", "range_m",
                        "slant_m", "frames", "items", "persons", "others", "invalid", "images_saved"})
BOX_KEY = "bbox"  # [x, y, w, h] 像素
LIST_KEYS = frozenset({"items", "persons"})  # 记录列表: 逐条递归清洗
OPTIONAL_KEYS = frozenset({"depth_m", "yaw_deg", "track_id", "facing", "gesture"})  # 观测不到就是 None: 保留 null, 不丢弃也不编造
ANONYMOUS_ID_KEYS = frozenset({"track_id", "label", "facing", "gesture"})  # 匿名记录(人体)只许这些编号: 不许 device_id / id, 不把画面里的人绑到编号上
# 不允许出现的键(只是给人看 / 给单测用; 实际靠白名单): 姓名、人脸、图片、路径、嵌入向量……
FORBIDDEN_KEY_SAMPLES = ("name", "elder_name", "face", "face_embedding", "embedding", "image", "jpeg", "png", "path", "file", "photo", "age", "gender")
_ID_RE = re.compile(r"^[\w.\-]{1,32}$")  # \w 含中文; 允许点号(事件 kind 如 vision.frame), 不允许 / : 空格等 → 路径、URL、base64 都过不了
_IMAGE_DATA_MARKERS = ("data:image", "/9j/", "iVBOR", "data:application/octet-stream")  # base64 图片 / 文件的头部


class ImagePolicy:
    """节点的隐私策略。所有方法都是纯函数式的, 不做 IO。"""

    def __init__(self, max_frames_in_memory: int = MAX_FRAMES_IN_MEMORY_DEFAULT):
        if not isinstance(max_frames_in_memory, int) or isinstance(max_frames_in_memory, bool) \
                or not 1 <= max_frames_in_memory <= MAX_FRAMES_IN_MEMORY_LIMIT:
            raise ValueError(f"max_frames_in_memory 必须是 1–{MAX_FRAMES_IN_MEMORY_LIMIT} 的整数, 收到 {max_frames_in_memory!r}")
        self.max_frames_in_memory = int(max_frames_in_memory)

    def allow_save(self) -> bool:
        """恒为 False: 图像不落盘是硬约束, 没有任何参数 / 开关能把它变成 True。"""
        return False

    def scrub_metadata(self, record: dict, anonymous: bool = False) -> dict:
        """只保留白名单里的编号 / 位置 / 几何字段, 返回新字典(不改入参)。其它键一律丢弃。
        anonymous=True(人体记录): 连 device_id / id 也不许出现, 只留临时编号。persons 列表里的记录一律按匿名处理。"""
        _check_dict(record)
        scrubbed, _ = _scrub(record, [], "", anonymous)
        return scrubbed

    def dropped_fields(self, record: dict, anonymous: bool = False) -> list[str]:
        """scrub_metadata 会丢掉的键(含嵌套, 记成 a.b), 给日志看"拦下了什么"。"""
        _check_dict(record)
        _, dropped = _scrub(record, [], "", anonymous)
        return dropped

    def audit_event(self, kind: str, device_id: str, *, frames: int = 0, items: int = 0, persons: int = 0, others: int = 0,
                    invalid: int = 0) -> dict:
        """只含编号与统计的事件字典: 没有图像数据, 没有框, 没有人脸 / 姓名字段。images_saved 恒为 0(allow_save() 恒为 False)。"""
        if device_id not in DEVICE_IDS:
            raise ValueError(f"device_id 只能是 {DEVICE_IDS} 之一, 收到 {device_id!r}")
        if not _ID_RE.match(kind or ""):
            raise ValueError(f"kind 只能是短标识符, 收到 {kind!r}")
        counts = {"frames": frames, "items": items, "persons": persons, "others": others, "invalid": invalid}
        for key, value in counts.items():
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                raise ValueError(f"{key} 必须是非负整数, 收到 {value!r}")
        return {"kind": kind, "device_id": device_id, **counts, "images_saved": 0}


def _check_dict(record: Any) -> None:
    if not isinstance(record, dict):
        raise TypeError(f"scrub_metadata 只接受字典, 收到 {type(record).__name__}")


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _text_ok(value: str, markers: bool = True) -> bool:
    return isinstance(value, str) and len(value) <= 64 and (not markers or not any(m in value for m in _IMAGE_DATA_MARKERS))


def _scrub(record: Any, dropped: list[str], prefix: str = "", anonymous: bool = False) -> tuple[Any, list[str]]:
    """递归清洗: 返回 (清洗后的值, 丢弃的键列表)。只认 dict; 列表只在 LIST_KEYS 里(persons 列表里的记录按匿名处理)。"""
    if not isinstance(record, dict):
        return None, dropped
    out: dict = {}
    for key, value in record.items():
        name = f"{prefix}{key}"
        if isinstance(value, (bytes, bytearray)) or (isinstance(value, str) and not _text_ok(value)):
            dropped.append(name)  # 原始字节(图像数据!)/ base64 图片头 / 超长字符串
            continue
        if value is None and key in OPTIONAL_KEYS:
            out[key] = None  # 观测不到的可选字段: 保留 null
            continue
        if key in ID_KEYS:
            ok = isinstance(value, str) and _ID_RE.match(value) is not None and not (anonymous and key not in ANONYMOUS_ID_KEYS)
        elif key in TEXT_KEYS:
            ok = isinstance(value, str)
        elif key == BOX_KEY:
            ok = isinstance(value, (list, tuple)) and len(value) == 4 and all(_is_number(v) for v in value)
            value = list(value) if ok else value
        elif key in LIST_KEYS and isinstance(value, list):  # items / persons 是记录列表(消息)时逐条清洗; 是计数(审计)时走数字分支
            if all(isinstance(r, dict) for r in value):
                rows = []
                for r in value:
                    row, dropped = _scrub(r, dropped, name + ".", anonymous or key == "persons")
                    rows.append(row)
                out[key] = rows
            else:
                dropped.append(name)  # 列表里混进了非记录元素: 整个键丢弃(fail closed)
            continue
        elif key in NUMBER_KEYS:
            ok = _is_number(value)
        else:
            ok = False
        if ok:
            out[key] = value
        else:
            dropped.append(name)
    return out, dropped
