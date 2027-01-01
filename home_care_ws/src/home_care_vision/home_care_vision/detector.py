"""检测器接口与占位: Detector(抽象) / FakeDetector(剧本) / YoloDetector(占位, 延迟导入 ultralytics)。

纯 Python: 不依赖 ROS、numpy、torch; 本模块顶层不 import torch / ultralytics, 没装它们也能导入与单测。
边界: 只做目标物品(遥控器 / 水杯 / 手帕纸)与人体存在检测; 没有人脸识别, 不做跌倒 / 姿态判断。
"""
from __future__ import annotations

import math
import random
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any

# 物品标签 → 物品编号。编号与 home_care_gazebo/config/items.json 的 id 一致(本包不跨包读文件, 保持独立; 改了物品表要同步这里)
ITEM_LABELS = {"遥控器": "remote", "水杯": "cup", "手帕纸": "tissue_pack"}
ITEM_ALIASES = {"remote": "remote", "cup": "cup", "tissue_pack": "tissue_pack"}  # YOLO 类名(COCO 的 remote / cup)或自训小模型的类名
LABEL_TO_ITEM = {**ITEM_LABELS, **ITEM_ALIASES}
ITEM_IDS = ("remote", "cup", "tissue_pack")
PERSON_LABELS = ("person", "人")  # COCO 类名 person 与中文标签
DEVICE_IDS = ("A01", "A02")  # 与 home_care_band 一致: 后端只认这两个设备编号


@dataclass(frozen=True)
class Detection:
    """一次检测。bbox 是像素 (x, y, w, h), 左上角起。可选字段观测不到就是 None, 节点不会替它们编造数值。"""
    label: str
    score: float  # 0–1
    bbox: tuple[int, int, int, int]
    depth_m: float | None = None  # 深度相机给的直线距离(米); 本机器人是普通相机 → None, 距离交给 geometry 估计
    yaw_deg: float | None = None  # 物体朝向(相对光轴水平投影, 逆时针为正); 2D 检测器观测不到 → None, 此时节点不发布 /home/detect/item_pose
    track_id: str | None = None  # 人体的临时跟踪编号(如 "P1"), 只在本次运行内有意义, 不是身份
    facing: str | None = None  # 人体朝向(toward / away / side); 没有对应模型就保持 None, 不去猜
    gesture: str | None = None  # 手势标签; 没有对应模型就保持 None

    def __post_init__(self) -> None:
        if len(self.bbox) != 4:
            raise ValueError(f"bbox 必须是 (x, y, w, h), 收到 {self.bbox!r}")
        x, y, w, h = self.bbox
        if x < 0 or y < 0 or w <= 0 or h <= 0:
            raise ValueError(f"bbox 必须是 (x, y, w, h) 且 x, y ≥ 0, w, h > 0, 收到 {self.bbox!r}")
        if not 0.0 <= self.score <= 1.0:
            raise ValueError(f"score 必须在 0–1, 收到 {self.score!r}")
        if self.depth_m is not None and self.depth_m <= 0:
            raise ValueError("depth_m 必须为正数(米)")

    def is_item(self) -> bool:
        return self.label in LABEL_TO_ITEM

    def is_person(self) -> bool:
        return self.label in PERSON_LABELS

    def item_id(self) -> str | None:
        return LABEL_TO_ITEM.get(self.label)

    def to_json(self) -> dict:
        """检测本身的字典(bbox 转成列表), 给消息构造与日志用; 不含图像内容。"""
        return {"label": self.label, "score": round(self.score, 4), "bbox": list(self.bbox), "depth_m": self.depth_m,
                "yaw_deg": self.yaw_deg, "track_id": self.track_id, "facing": self.facing, "gesture": self.gesture}


class Detector(ABC):
    """所有检测器的接口。frame_bgr 是 BGR 图像(numpy 数组); 假检测器只读 .shape, 也允许 None。
    now_s: 当前时间(秒, ROS 时钟), 剧本类检测器按它取相位; 真实检测器不用。"""
    name: str

    @abstractmethod
    def detect(self, frame_bgr: Any, now_s: float | None = None) -> list[Detection]:
        raise NotImplementedError

    def close(self) -> None:
        """释放模型等资源; 默认无事可做。"""


# 剧本: 每项 (标签, 基础分数, (x0, y0, x1, y1) 占帧宽高的比例)。数值都是编的演示值, 不是实测。
# 按 URDF 相机(高 1.10 m, 俯角 40°)用 geometry 估算: 相机比桌面高 0.48 m, 桌面越远的物体在图像里越靠上 ——
# 桌面物品(底边 0.255H, 茶几平面 0.62 m)约 0.9 m, 远桌面(底边 0.144H)约 1.2 m; 站在地面的人(底边 0.81H)约 0.6 m。
_SCRIPT = {
    "table": [("遥控器", 0.91, (0.28, 0.235, 0.44, 0.255)), ("水杯", 0.87, (0.47, 0.140, 0.53, 0.255)), ("手帕纸", 0.80, (0.60, 0.200, 0.76, 0.255))],
    "table_far": [("遥控器", 0.71, (0.33, 0.135, 0.41, 0.144)), ("水杯", 0.66, (0.47, 0.085, 0.51, 0.144)), ("手帕纸", 0.64, (0.56, 0.115, 0.64, 0.144))],
    "person": [("人", 0.93, (0.40, 0.18, 0.58, 0.81)), ("遥控器", 0.88, (0.30, 0.235, 0.42, 0.255))],
    "handover": [("人", 0.95, (0.36, 0.10, 0.62, 0.92)), ("手帕纸", 0.82, (0.64, 0.200, 0.76, 0.255))],
    "noisy": [("遥控器", 0.91, (0.28, 0.235, 0.44, 0.255)), ("水杯", 0.87, (0.47, 0.140, 0.53, 0.255)), ("手帕纸", 0.80, (0.60, 0.200, 0.76, 0.255)),
              ("水杯", 0.22, (0.10, 0.30, 0.16, 0.36))],  # 末尾是低分误检: 用来验证节点的 min_score 过滤
    "empty": [],
}
_CYCLE_LABELS = ("遥控器", "水杯", "手帕纸")
PERSON_TRACK_ID = "P1"  # 剧本里只有一个人, 临时编号固定为 P1(仅演示; 真实跟踪编号由跟踪器分配)
FAKE_ITEM_YAW = {"遥控器": 0.0, "水杯": 30.0, "手帕纸": 60.0}  # 剧本朝向(度, 相对光轴水平投影): 默认不给; scripted_yaw=True 才给, 仅用于演示 ITEM_POSE 契约
FAKE_PROFILES = tuple(_SCRIPT) + ("cycle",)


class FakeDetector(Detector):
    """按帧号 / 时间剧本给出检测的假检测器: 无相机演示与单测用。可配置剧本、帧尺寸、随机种子; 同种子同调用序列 → 同结果。"""

    name = "fake"

    def __init__(self, profile: str = "table", width: int = 1280, height: int = 960, seed: int | None = 0, jitter_px: int = 2,
                 cycle_s: float = 2.0, depth_m: float | None = None, scripted_yaw: bool = False):
        if profile not in FAKE_PROFILES:
            raise ValueError(f"未知剧本 {profile!r}, 可选: {' '.join(FAKE_PROFILES)}")
        if width <= 0 or height <= 0:
            raise ValueError("帧尺寸 width / height 必须为正数")
        if jitter_px < 0 or cycle_s <= 0:
            raise ValueError("jitter_px 必须 ≥ 0, cycle_s 必须为正数")
        if depth_m is not None and depth_m <= 0:
            raise ValueError("depth_m 必须为正数(米)")
        self.profile = profile
        self.width, self.height = int(width), int(height)
        self.seed, self.jitter_px, self.cycle_s = seed, int(jitter_px), float(cycle_s)
        self.depth_m = depth_m
        self.scripted_yaw = bool(scripted_yaw)  # True 时物品带剧本朝向(演示 ITEM_POSE 契约用); 默认不给, 和真实 2D 检测器一致
        self.rng = random.Random(seed)
        self.frames = 0  # 已处理的帧数(帧号剧本用)

    def set_profile(self, name: str) -> None:
        """切换剧本; 未知剧本抛 ValueError, 不改变当前剧本。"""
        if name not in FAKE_PROFILES:
            raise ValueError(f"未知剧本 {name!r}, 可选: {' '.join(FAKE_PROFILES)}")
        self.profile = name

    def _shape(self, frame_bgr: Any) -> tuple[int, int]:
        shape = getattr(frame_bgr, "shape", None)
        if shape is not None and len(shape) >= 2 and shape[0] > 0 and shape[1] > 0:  # numpy 数组 (h, w[, c])
            return int(shape[0]), int(shape[1])
        return self.height, self.width  # 没有图像(None / 其它对象) → 用配置的帧尺寸

    def detect(self, frame_bgr: Any = None, now_s: float | None = None) -> list[Detection]:
        self.frames += 1
        h, w = self._shape(frame_bgr)
        if self.profile == "cycle":  # 按时间(没给时间就按帧号, 从 0 起)轮流给出一件物品, 每件持续 cycle_s 秒
            t = (self.frames - 1) * self.cycle_s if now_s is None else now_s
            entries = [_SCRIPT["table"][int(t // self.cycle_s) % len(_CYCLE_LABELS)]]
        else:
            entries = _SCRIPT[self.profile]
        j = self.jitter_px
        dets = []
        for label, score, (x0, y0, x1, y1) in entries:
            x, y = max(0, round(x0 * w) + self.rng.randint(-j, j)), max(0, round(y0 * h) + self.rng.randint(-j, j))
            box = (x, y, round((x1 - x0) * w), round((y1 - y0) * h))
            s = round(min(0.99, max(0.01, score + self.rng.uniform(-0.02, 0.02))), 3)
            person = label in PERSON_LABELS
            dets.append(Detection(label, s, box, depth_m=self.depth_m, yaw_deg=None if person or not self.scripted_yaw else FAKE_ITEM_YAW[label],
                                  track_id=PERSON_TRACK_ID if person else None, facing="toward" if person else None))
        return dets


class YoloDetector(Detector):
    """YOLO 占位: 构造函数里延迟导入 ultralytics(没装就抛带中文说明的 ModuleNotFoundError), 不在构造时加载权重;
    权重到首次 detect() 才加载。推理代码未在真实 ultralytics 上运行过(本仓库的云端沙箱没有 torch), 以目标机验证为准。"""

    name = "yolo"

    def __init__(self, weights: str = "yolov8n.pt", conf: float = 0.25, imgsz: int = 320, device: str = "cpu"):
        try:
            import ultralytics  # noqa: F401  延迟导入: 本模块顶层不 import torch / ultralytics
        except ModuleNotFoundError as err:
            raise ModuleNotFoundError(
                "未安装 ultralytics(它还会带上 torch 与模型权重)。YOLO 检测需要到目标机 pip install ultralytics, "
                "权重用 scripts/install_vision_models.sh --list 查看后下载; 本仓库不附带权重。没有它们请改用 detector:=fake。") from err
        if not 0.0 < conf < 1.0:
            raise ValueError("conf 必须在 0–1 之间")
        if imgsz <= 0:
            raise ValueError("imgsz 必须为正数")
        self._ultralytics = ultralytics
        self.weights, self.conf, self.imgsz, self.device = str(weights), float(conf), int(imgsz), str(device)
        self._model = None  # 首次 detect() 才 YOLO(weights)
        self._names: dict = {}

    def detect(self, frame_bgr: Any, now_s: float | None = None) -> list[Detection]:
        if frame_bgr is None:
            return []  # 没有图像不推理, 也不会伪造结果
        if self._model is None:
            self._model = self._ultralytics.YOLO(self.weights)
            self._names = dict(getattr(self._model, "names", {}) or {})
        result = self._model.predict(frame_bgr, conf=self.conf, imgsz=self.imgsz, device=self.device, verbose=False)[0]
        dets = []
        for box, cf, cls in zip(result.boxes.xyxy.tolist(), result.boxes.conf.tolist(), result.boxes.cls.tolist()):
            x1, y1, x2, y2 = box  # xyxy(像素) → (x, y, w, h), 四个分量都四舍五入
            dets.append(Detection(label=str(self._names.get(int(cls), str(int(cls)))), score=float(cf),
                                  bbox=(int(round(x1)), int(round(y1)), int(round(x2 - x1)), int(round(y2 - y1)))))
        return dets

    def close(self) -> None:
        self._model = None


def build_detector(kind: str, **kwargs: Any) -> Detector:
    """节点用: kind 为 fake / yolo; 其它值抛 ValueError。"""
    if kind == "fake":
        return FakeDetector(**kwargs)
    if kind == "yolo":
        return YoloDetector(**kwargs)
    raise ValueError(f"参数 detector 只能是 fake(假检测器) 或 yolo(需 ultralytics), 收到 {kind!r}")


def is_finite_number(value: Any) -> bool:
    """参数校验用: 是 int / float(不含 bool)且有限。"""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
