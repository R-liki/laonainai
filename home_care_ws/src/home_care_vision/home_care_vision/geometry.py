"""像素框 → 方位角与距离的几何(纯逻辑, 不依赖 ROS / numpy, 可单测)。

思路与 ArUco 节点(home_care_bridge/marker_math.py)相同: 不用 PnP, 把框**底边中点**的像素射线与一个已知高度的水平面求交
(地面的 z = 0, 或桌面 / 已知支撑面 z = plane_z)。距离完全来自这个"支撑平面假设", 没有深度相机。

公式与假设(全部**未实测, 待测**; 误差来源见 README):
  1. 针孔模型: 像素 (u, v) 在光学系(x 右, y 下, z 前)里的射线是 d_opt = ((u - cx) / fx, (v - cy) / fy, 1)。
  2. 光学系 → 相机连杆系: x_opt = -y_link, y_opt = -z_link, z_opt = x_link, 所以 d_link = (1, -dx, -dy)。
  3. 相机只有向下的俯仰 pitch(URDF: rpy '0 0.69813 0'), 绕 y 轴转动 → 机器人系(x 前, y 左, z 上)射线
     d_base = (cos p - sin p·dy, -dx, -sin p - cos p·dy)。dy 越大(像素越靠图像下方)射线越陡, 落点越近。
  4. 相机光心在机器人系的 (x_m, y_m, height_m); 与平面 z = plane_z 的交点: t = (height_m - plane_z) / (-d_base.z) > 0,
     P = (x_m + t·d_base.x, y_m + t·d_base.y, plane_z)。
  5. 方位角一律**向左为正**(绕 z 轴逆时针): 相机系 = atan2(d_base.y, d_base.x)(相对光轴的水平投影),
     机器人系 = atan2(P.y, P.x)(相对机器人原点); range_m 是机器人原点到 P 的水平距离, slant_m 是相机沿射线的直线距离。
  6. 有深度相机时(Detection.depth_m)不做平面假设: 用框**中心**像素的射线, 取直线距离 = depth_m。

假设相机无滚转、无偏航(与 URDF 一致); 机器人站的地面水平; 框底边就是物体与支撑面的接触处。
"""
from __future__ import annotations

import math
from dataclasses import dataclass

# 与 URDF / tools/home_layout.py 的 ROBOT["camera"] 一致: 1280×960, hfov 66°, 光心 (-0.06, 0, 1.10), 俯角 40°
URDF_CAMERA = {"width": 1280, "height": 960, "hfov_deg": 66.0, "x_m": -0.06, "y_m": 0.0, "height_m": 1.10, "pitch_down_deg": 40.0}
FLOOR_Z = 0.0
COFFEE_TABLE_Z = 0.62  # 茶几桌面高度(tools/home_layout.py FURNITURE coffee_table height), 物品摆在它上面


@dataclass(frozen=True)
class CameraModel:
    """针孔内参 + 相机相对机器人(base_footprint: x 前, y 左, z 上)的安装位姿。"""
    fx: float
    fy: float
    cx: float
    cy: float
    height_m: float  # 光心离地高度(米)
    pitch_down_deg: float  # 光轴向下俯角
    width: int = 1280
    height: int = 960
    x_m: float = 0.0  # 光心在机器人系的水平位置
    y_m: float = 0.0

    def __post_init__(self) -> None:
        if not (self.fx > 0 and self.fy > 0):
            raise ValueError("fx / fy 必须为正数")
        if not (self.height_m > 0 and self.width > 0 and self.height > 0):
            raise ValueError("height_m / width / height 必须为正数")
        if not (0.0 <= self.pitch_down_deg < 90.0):
            raise ValueError("pitch_down_deg 必须在 [0, 90)")


def intrinsics_from_fov(width: int, height: int, hfov_deg: float) -> tuple[float, float, float, float]:
    """按针孔模型由视场角算 (fx, fy, cx, cy): fx = fy = (W / 2) / tan(hfov / 2), 主点在图像中心。
    只是 CameraInfo 没到时的兜底; 相机发布 CameraInfo 后以 K 为准。"""
    if width <= 0 or height <= 0 or not 0 < hfov_deg < 180:
        raise ValueError("width / height 必须为正数, hfov_deg 必须在 (0, 180)")
    f = (width / 2) / math.tan(math.radians(hfov_deg) / 2)
    return f, f, width / 2, height / 2


def default_camera() -> CameraModel:
    """URDF 里头部相机的模型(由 URDF_CAMERA 算内参)。改了 URDF 的相机参数要同步 URDF_CAMERA。"""
    c = URDF_CAMERA
    fx, fy, cx, cy = intrinsics_from_fov(c["width"], c["height"], c["hfov_deg"])
    return CameraModel(fx=fx, fy=fy, cx=cx, cy=cy, height_m=c["height_m"], pitch_down_deg=c["pitch_down_deg"],
                       width=c["width"], height=c["height"], x_m=c["x_m"], y_m=c["y_m"])


def camera_from_camera_info(k, width: int, height: int, height_m: float, pitch_down_deg: float, x_m: float = 0.0, y_m: float = 0.0) -> CameraModel:
    """用 sensor_msgs/CameraInfo 的 3×3 内参矩阵 k(行优先 9 个数)建模型(与 ArUco 节点取 k[0], k[4], k[2], k[5] 相同)。"""
    return CameraModel(fx=float(k[0]), fy=float(k[4]), cx=float(k[2]), cy=float(k[5]), height_m=height_m,
                       pitch_down_deg=pitch_down_deg, width=int(width), height=int(height), x_m=x_m, y_m=y_m)


@dataclass(frozen=True)
class GroundEstimate:
    """一次方位 / 距离估计。valid 为 False 时 reason 说明原因, 其余字段为 None。"""
    valid: bool
    reason: str = ""
    u: int = 0  # 用的像素列
    v: int = 0  # 用的像素行
    bearing_cam_deg: float | None = None  # 相机系方位角(相对光轴水平投影, 左正)
    bearing_robot_deg: float | None = None  # 机器人系方位角(atan2(y, x), 左正)
    range_m: float | None = None  # 机器人原点到落点的水平距离
    slant_m: float | None = None  # 相机沿射线的直线距离
    x: float | None = None  # 落点(机器人系)
    y: float | None = None
    z: float | None = None

    def point(self) -> tuple[float, float, float] | None:
        return None if not self.valid else (self.x, self.y, self.z)


def _ray_base(u: float, v: float, cam: CameraModel) -> tuple[float, float, float]:
    """像素在机器人系的射线(未归一化, 光学系 z 分量 = 1)。"""
    dx, dy = (u - cam.cx) / cam.fx, (v - cam.cy) / cam.fy
    p = math.radians(cam.pitch_down_deg)
    return math.cos(p) - math.sin(p) * dy, -dx, -math.sin(p) - math.cos(p) * dy


def horizon_row(cam: CameraModel) -> float:
    """射线水平的像素行(地平线在图像里的位置)。俯角大时为负数 = 地平线在图像上方, 整幅图都朝下。"""
    return cam.cy - cam.fy * math.tan(math.radians(cam.pitch_down_deg))


def _clamp(value: float, low: float, high: float) -> float:
    return min(max(value, low), high)


def ground_estimate(bbox, cam: CameraModel, plane_z: float = FLOOR_Z) -> GroundEstimate:
    """框底边中点射线与 z = plane_z 平面求交。bbox 像素 (x, y, w, h); 平面不低于相机 / 射线不朝下时 valid=False。"""
    x, y, w, h = bbox
    if w <= 0 or h <= 0:
        return GroundEstimate(False, "框宽高必须为正数")
    if plane_z >= cam.height_m:
        return GroundEstimate(False, "参考平面不低于相机, 射线到不了平面")
    u, v = _clamp(x + w / 2, 0, cam.width), _clamp(y + h, 0, cam.height)  # 底边中点, 裁到图像范围
    rx, ry, rz = _ray_base(u, v, cam)
    if rz >= -1e-6:
        return GroundEstimate(False, "射线不朝下(目标在地平线以上)", u, v)
    t = (cam.height_m - plane_z) / -rz
    px, py = cam.x_m + t * rx, cam.y_m + t * ry
    return GroundEstimate(True, "", int(u), int(v), math.degrees(math.atan2(ry, rx)), math.degrees(math.atan2(py, px)),
                         math.hypot(px, py), t * math.sqrt(rx * rx + ry * ry + rz * rz), px, py, plane_z)


def depth_estimate(bbox, cam: CameraModel, depth_m: float) -> GroundEstimate:
    """有深度相机时: 框中心像素的射线, 沿射线直线距离 depth_m(米)。不做平面假设。"""
    x, y, w, h = bbox
    if w <= 0 or h <= 0:
        return GroundEstimate(False, "框宽高必须为正数")
    if depth_m <= 0:
        return GroundEstimate(False, "depth_m 必须为正数(米)")
    u, v = _clamp(x + w / 2, 0, cam.width), _clamp(y + h / 2, 0, cam.height)
    rx, ry, rz = _ray_base(u, v, cam)
    t = depth_m / math.sqrt(rx * rx + ry * ry + rz * rz)
    px, py, pz = cam.x_m + t * rx, cam.y_m + t * ry, cam.height_m + t * rz
    return GroundEstimate(True, "", int(u), int(v), math.degrees(math.atan2(ry, rx)), math.degrees(math.atan2(py, px)),
                         math.hypot(px, py), float(depth_m), px, py, pz)


def estimate_position(bbox, cam: CameraModel, plane_z: float = FLOOR_Z, depth_m: float | None = None) -> GroundEstimate:
    """节点用: 有 depth_m 就按深度, 否则按支撑平面求交。"""
    return depth_estimate(bbox, cam, depth_m) if depth_m is not None else ground_estimate(bbox, cam, plane_z)
