"""话题消息体(std_msgs/String 里的 JSON)的构造, 纯逻辑可单测。字段契约与 home_care_bridge/topics.py 及消费方一致
(不跨包 import, 保持本包独立; 改契约时两边一起改)。

- /home/detect/item_pose: 与 bridge 的 ITEM_POSE 同一形态 {id, x, y, z, yaw_deg, stamp}, **map 系**, 一次一条。
  消费方(nav2_executor._on_item)按 id 收集最近 5 条, 要求停稳后两帧位置差 < 5 mm 才采信; stamp 用 ROS 时钟。
- /home/detect/vision/items 与 /home/detect/vision/persons: 本包自有话题, 机器人系(base_footprint), 一帧一条数组消息。
  人体记录只有临时编号 / 框 / 距离 / 方位 / 朝向 / 手势, 没有姓名、没有人脸、不带设备编号。
"""
from __future__ import annotations

import math

from .detector import Detection
from .geometry import GroundEstimate
from .privacy import ImagePolicy

ITEM_POSE_TOPIC = "/home/detect/item_pose"  # 与 home_care_bridge/topics.py 的 ITEM_POSE 一致
ITEMS_TOPIC = "/home/detect/vision/items"
PERSONS_TOPIC = "/home/detect/vision/persons"
ITEM_POSE_FIELDS = ("id", "x", "y", "z", "yaw_deg", "stamp")
ROBOT_FRAME = "base_footprint"
_ND = 4  # 位置 / 角度保留 4 位小数(0.1 mm / 0.0001°), 足够且消息短


def _round(value: float | None, nd: int = _ND) -> float | None:
    return None if value is None else round(float(value), nd)


def wrap_yaw(deg: float) -> float:
    """角度归一到 (-180, 180]。"""
    deg = (deg + 180.0) % 360.0 - 180.0
    return 180.0 if deg == -180.0 else deg


def item_pose_json(item_id: str, point_map, yaw_map_deg: float, stamp: float) -> dict:
    """ITEM_POSE 的消息体: 恰好这 6 个字段(多了可能被下游误读)。point_map 是 map 系 (x, y, z)。"""
    if not item_id or not isinstance(item_id, str):
        raise ValueError("item_id 必须是非空字符串(物品编号)")
    x, y, z = point_map
    if not all(math.isfinite(v) for v in (x, y, z)) or not math.isfinite(yaw_map_deg) or not math.isfinite(stamp):
        raise ValueError("位姿 / 时间戳必须是有限数")
    return {"id": item_id, "x": round(float(x), _ND), "y": round(float(y), _ND), "z": round(float(z), _ND),
            "yaw_deg": round(wrap_yaw(yaw_map_deg), _ND), "stamp": float(stamp)}


def item_record(det: Detection, est: GroundEstimate, policy: ImagePolicy | None = None) -> dict | None:
    """机器人系的一条物品记录(det 必须是物品且估计有效), 否则 None。"""
    if not det.is_item() or not est.valid:
        return None
    rec = {"id": det.item_id(), "label": det.label, "score": round(det.score, 3), "bbox": list(det.bbox),
           "x": _round(est.x), "y": _round(est.y), "z": _round(est.z), "bearing_deg": _round(est.bearing_robot_deg),
           "range_m": _round(est.range_m), "depth_m": _round(det.depth_m), "yaw_deg": _round(det.yaw_deg)}
    return policy.scrub_metadata(rec) if policy else rec


def person_record(det: Detection, est: GroundEstimate, policy: ImagePolicy | None = None) -> dict | None:
    """匿名的一条人体记录: 只有临时编号 / 框 / 位置 / 距离 / 方位 / 朝向 / 手势。没有姓名、没有人脸、不带设备编号。"""
    if not det.is_person() or not est.valid:
        return None
    rec = {"track_id": det.track_id, "score": round(det.score, 3), "bbox": list(det.bbox), "x": _round(est.x), "y": _round(est.y),
           "z": _round(est.z), "bearing_deg": _round(est.bearing_robot_deg), "range_m": _round(est.range_m),
           "depth_m": _round(det.depth_m), "facing": det.facing, "gesture": det.gesture}
    return policy.scrub_metadata(rec, anonymous=True) if policy else rec


def frame_json(kind: str, records: list[dict], stamp: float, policy: ImagePolicy | None = None) -> dict:
    """本包自有话题的一帧消息: {"stamp", "frame", kind: [...]}; kind 为 "items" / "persons"; 没有记录时也发布(空数组 = 本帧没有)。"""
    if kind not in ("items", "persons"):
        raise ValueError("kind 只能是 items 或 persons")
    msg = {"stamp": float(stamp), "frame": ROBOT_FRAME, kind: list(records)}
    return policy.scrub_metadata(msg) if policy else msg
