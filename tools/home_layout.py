"""颐护智伴（居家版）——户型/家具/航点/机器人尺寸的【唯一真源】。

单位: 米 / 度。世界原点在户型内角(西/南墙内交点), X 向东, Y 向北。
改完本文件后按依赖顺序(DAG)运行:
    arm_reachability -> export_layout -> build_home_robot -> build_home_world
    -> generate_home_map -> check/--check -> Ubuntu acceptance
  1) python3 tools/arm_reachability.py   # 机械臂可达性 + 关节预设(arm_presets.json / fetch_targets.yaml)
  2) python3 tools/export_layout.py      # 后端 JSON + ROS 配置(--check 校验是否过期)
  3) python3 tools/build_home_robot.py   # URDF(base_only / single_arm)
  4) python3 tools/build_home_world.py   # Gazebo world
  5) python3 tools/generate_home_map.py  # 地图 pgm + yaml
  6) python3 tools/check_home_geometry.py  # 几何/静态一致性校验(只读)
  7) Ubuntu/Gazebo 验收复测
"""
from __future__ import annotations

ROOM = {"width": 7.0, "depth": 5.0, "wall_thickness": 0.12, "wall_height": 1.5}
PARTITION = {"x": 4.4, "door_y": [2.0, 2.9]}

# box = [x0, x1, y0, y1]
FURNITURE = [
    {"id": "sofa", "name": "沙发", "box": [1.10, 2.90, 4.10, 4.85], "height": 0.75, "color": "0.45 0.55 0.70 1"},
    {"id": "coffee_table", "name": "茶几", "box": [1.60, 2.80, 2.65, 3.25], "height": 0.62, "color": "0.60 0.45 0.30 1"},
    {"id": "tv_cabinet", "name": "电视柜", "box": [1.30, 3.10, 0.10, 0.50], "height": 0.50, "color": "0.35 0.30 0.28 1"},
    {"id": "charger", "name": "充电座", "box": [0.08, 0.28, 0.65, 0.95], "height": 0.15, "color": "0.15 0.60 0.35 1"},
    {"id": "bed", "name": "床", "box": [5.70, 6.90, 2.85, 4.85], "height": 0.55, "color": "0.85 0.85 0.90 1"},
    {"id": "nightstand", "name": "床头柜", "box": [5.225, 5.675, 4.40, 4.80], "height": 0.55, "color": "0.55 0.40 0.28 1"},
    {"id": "bookshelf", "name": "书架(背景)", "box": [5.40, 6.60, 0.02, 0.30], "height": 1.20, "color": "0.50 0.38 0.25 1"},
    {"id": "sideboard", "name": "餐边柜(背景)", "box": [3.50, 4.30, 0.02, 0.40], "height": 0.80, "color": "0.50 0.38 0.25 1"},
    # 厨房 / 餐厅一角: 只做视觉背景, 不设航点, 不开放导航(见 check_home_geometry 的"背景件离路线"校验)
    {"id": "kitchen_counter", "name": "厨房台面(背景)", "box": [0.00, 0.60, 1.60, 3.40], "height": 0.90, "color": "0.82 0.82 0.80 1"},
    {"id": "dining_table", "name": "餐桌(背景)", "box": [0.15, 0.95, 4.15, 4.85], "height": 0.75, "color": "0.70 0.55 0.35 1"},
]
DECOR_IDS = ["bookshelf", "sideboard", "kitchen_counter", "dining_table"]

# 老人(只放编号,姓名单独存 identity schema)。
#   visual = "actor_walk"  : Gazebo 官方骨骼动画 actor, 按 ACTORS 里的航点轨迹走动(无碰撞体, 不进地图/代价地图)
#   visual = "bed_patient" : 卧床老人, 用 models/elder_bed(复制自医护的 ElderLadyPatient), 碰撞由床盒子负责
#   visual = "cylinder"    : 圆柱占位(默认), 站立的(on_furniture=None)会进导航障碍物
ELDERS = [
    {"id": "A01", "device_id": "A01", "room": "living", "pose": [3.30, 3.60, -90.0], "radius": 0.20, "on_furniture": None, "visual": "actor_walk"},
    {"id": "A02", "device_id": "A02", "room": "bedroom", "pose": [6.30, 3.93, 0.0], "radius": 0.30, "on_furniture": "bed", "visual": "bed_patient"},
]

# 可动老人(Gazebo actor)。skin/animation 打包在 models/elder_actor/walk.dae(取自 Gazebo Classic 11 官方 walk.dae, 零下载)。
# waypoints = [到达时刻 s, x, y, 朝向 yaw°]; 相邻航点之间匀速直线, 走完最后一点回到第一点循环。
# 老人步速按 0.25–0.3 m/s; 路线避开茶几/沙发/电视柜和机器人 P0–P3 巡检路线的主要停靠点。
ACTOR_SKIN = "model://elder_actor/walk.dae"
ACTORS = {
    "A01": {"animation": "walking", "loop_s": 36.0, "waypoints": [
        [0.0, 3.30, 3.60, -90.0],   # 茶几东侧, 面向南
        [9.0, 3.30, 1.20, 180.0],   # 向南走到客厅南通道
        [18.0, 1.00, 1.20, 90.0],   # 向西走到电视柜西侧
        [27.0, 1.00, 3.60, 20.0],   # 向北走到沙发前
        [31.0, 2.00, 3.80, -9.0],   # 沿沙发与茶几之间的通道向东
        [36.0, 3.30, 3.60, -90.0],  # 回到起点(与首点重合, 循环无缝)
    ]},
}
# 卧床老人模型(长轴在模型 x 方向): 由 build_home_world.py 以 yaw 旋转放到床盒子上。
BED_MODEL = {"name": "elder_bed", "size_xyz": [2.141, 1.089, 1.028], "center_offset_x": 0.080, "yaw_deg": -90.0}

PILLBOX = {"pose": [5.45, 4.60, 0.57], "size": [0.12, 0.08, 0.04]}

# doc_pose = 项目文档 v1.0 的建议值; pose = 可达性/几何核验后的采用值。
WAYPOINTS = [
    {"id": "P0", "name": "起点/充电位", "room": "living", "pose": [0.70, 0.80, 0.0], "doc_pose": [0.70, 0.80, 0.0]},
    {"id": "P1", "name": "茶几前抓取位", "room": "living", "pose": [2.20, 2.33, 90.0], "doc_pose": [2.20, 2.30, 90.0]},
    {"id": "P2", "name": "沙发旁递送位", "room": "living", "pose": [3.45, 4.30, 180.0], "doc_pose": [3.45, 4.30, 180.0]},
    {"id": "P3", "name": "卧室服药提醒位", "room": "bedroom", "pose": [5.00, 3.55, 90.0], "doc_pose": [5.00, 3.55, 90.0]},
]
PATROL_ROUTE = ["P1", "P2", "P3", "P0"]  # 从 P0 出发: P0→P1→P2→P3→P0

# pose=[x, y, z_center]; size=[长, 宽, 高]; yaw_deg = 长轴的世界朝向。
# OpenMANIPULATOR-X 没有腕部滚转: 夹爪只能沿"垂直于臂平面"的方向合拢,
# 所以长条物体的长轴必须大致指向肩关节(见 arm_reachability.py 的推导)。
ITEMS = [
    {"id": "remote", "name": "遥控器", "aliases": ["遥控器", "遥控"], "color_name": "黑色", "marker_id": 0,
     "pose": [2.20, 2.735, 0.630], "size": [0.16, 0.05, 0.02], "yaw_deg": 118.0, "round": False,
     "mass_kg": 0.12, "enabled": True},
    {"id": "cup", "name": "小水杯", "aliases": ["水杯", "杯子"], "color_name": "蓝色", "marker_id": 1,
     "pose": [2.43, 2.71, 0.665], "size": [0.055, 0.055, 0.09], "yaw_deg": 0.0, "round": True,
     "mass_kg": 0.20, "enabled": True},
    {"id": "tissue_pack", "name": "手帕纸", "aliases": ["手帕纸", "纸巾包", "纸巾"], "color_name": "白色", "marker_id": 2,
     "pose": [2.32, 2.72, 0.635], "size": [0.105, 0.055, 0.03], "yaw_deg": 93.0, "round": False,
     "mass_kg": 0.03, "enabled": True},
    {"id": "tissue_box", "name": "纸巾盒", "aliases": ["纸巾盒", "抽纸"], "color_name": "白色", "marker_id": 3,
     "pose": [2.20, 2.95, 0.665], "size": [0.22, 0.12, 0.09], "yaw_deg": 0.0, "round": False,
     "mass_kg": 0.25, "enabled": False},
]
# ArUco DICT_4X4_50 的 0–2 号(1=白), 世界文件里直接用小方块拼出, 不依赖贴图。
ARUCO_4X4 = {0: ["1011", "0101", "0011", "0010"], 1: ["0000", "1111", "1001", "1010"], 2: ["0011", "0011", "0010", "1101"]}
MARKER_SIZE = {"remote": 0.036, "cup": 0.030, "tissue_pack": 0.036}
DOC_REMOTE_POSE = [2.20, 2.76, 0.63]

# 机器人坐标系: x 向前, y 向左, z 向上; 原点在底盘中心地面投影。
ROBOT = {
    # TurtleBot3 Waffle 官方 URDF: 轮轴在原点, 车体中心在 x=-0.064, 万向轮只在车尾(x=-0.177)。
    "base": {"center": [-0.064, 0.0], "length": 0.266, "width": 0.306},
    # LDS 原装位置 x=-0.064 正好在立柱下方, 因此立柱后移、雷达前移, 雷达保留前方 ±134° 视野。
    "torso": {"center": [-0.13, 0.0], "size": [0.12, 0.12], "z": [0.14, 0.90], "mass": 1.2},
    "lidar": {"pose": [0.0, 0.0, 0.132], "half_fov_rad": 2.35},
    "head_height": 1.15,
    # 文档俯角 10–20° 在 P1 看不到茶几上的物体(见 check_home_geometry.py), 改为 40°。
    "camera": {"pose": [-0.06, 0.0, 1.10], "pitch_down_deg": 40, "hfov_deg": 66, "width": 640, "height": 480},
    "tray": {"center": [0.085, 0.045], "size_xy": [0.25, 0.30], "height": 0.65, "lip": 0.025, "mass": 0.25},
    # 文档写 0.80–0.90; 可达性核验不通过, 改为 0.66(侧挂支架)。
    "arm": {"mount": [0.14, -0.135, 0.66], "doc_mount_height_range": [0.80, 0.90], "bracket_half": 0.035,
            "stow_xy": [[0.152, -0.135], [0.13, -0.172], [0.13, -0.172], [0.179, -0.089]]},
    # 臂和托盘都在轮轴前方, 车头没有万向轮: 车尾低位配重(电池)防止前倾。
    "ballast": {"pose": [-0.15, 0.0, 0.07], "size": [0.08, 0.20, 0.06], "mass": 2.5},
    "nav_radius": 0.29,
    "max_speed": 0.22,
    "max_yaw_rate": 1.0,
    "max_accel": 0.5,
}


def furniture(fid: str) -> dict:
    return next(f for f in FURNITURE if f["id"] == fid)


def waypoint(wid: str) -> dict:
    return next(w for w in WAYPOINTS if w["id"] == wid)


def obstacle_boxes() -> list[list[float]]:
    """导航用障碍物矩形(含墙、家具、站立的圆柱占位老人)。可动 actor 和卧床老人不算: 前者在动, 后者已被床盒子覆盖。"""
    w, d, t = ROOM["width"], ROOM["depth"], ROOM["wall_thickness"]
    px, (dy0, dy1) = PARTITION["x"], PARTITION["door_y"]
    boxes = [
        [-t, w + t, -t, 0.0], [-t, w + t, d, d + t],
        [-t, 0.0, 0.0, d], [w, w + t, 0.0, d],
        [px - t / 2, px + t / 2, 0.0, dy0], [px - t / 2, px + t / 2, dy1, d],
    ]
    boxes += [f["box"] for f in FURNITURE]
    for e in ELDERS:
        if e["on_furniture"] is None and e.get("visual", "cylinder") == "cylinder":
            x, y, r = e["pose"][0], e["pose"][1], e["radius"]
            boxes.append([x - r, x + r, y - r, y + r])
    return boxes


def footprint_points() -> list[tuple[float, float]]:
    """底盘 + 托盘 + 臂座支架的角点(机器人坐标系)。"""
    pts: list[tuple[float, float]] = []

    def rect(cx, cy, lx, ly):
        for sx in (-1, 1):
            for sy in (-1, 1):
                pts.append((cx + sx * lx / 2, cy + sy * ly / 2))

    rect(*ROBOT["base"]["center"], ROBOT["base"]["length"], ROBOT["base"]["width"])
    tray = ROBOT["tray"]
    rect(tray["center"][0], tray["center"][1], *tray["size_xy"])
    m, h = ROBOT["arm"]["mount"], ROBOT["arm"]["bracket_half"]
    rect(m[0], m[1], 2 * h, 2 * h)
    for x, y in ROBOT["arm"]["stow_xy"]:  # 收臂时的肘部/腕部(含连杆半宽)
        pts.append((x, y - 0.022))
    return pts


def convex_hull(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    pts = sorted(set((round(x, 4), round(y, 4)) for x, y in points))

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper: list = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def to_yaml(obj, indent: int = 0) -> str:
    """极简 YAML 输出(避免依赖 PyYAML)。"""
    import json

    pad = "  " * indent
    if isinstance(obj, dict):
        out = []
        for k, v in obj.items():
            if isinstance(v, (dict, list)) and v and not _flat(v):
                out.append(f"{pad}{k}:\n{to_yaml(v, indent + 1)}")
            else:
                out.append(f"{pad}{k}: {json.dumps(v, ensure_ascii=False)}\n")
        return "".join(out)
    out = []
    for v in obj:
        if isinstance(v, dict):
            body = to_yaml(v, indent + 1)
            out.append(f"{pad}- {body[len(pad) + 2:]}")
        else:
            out.append(f"{pad}- {json.dumps(v, ensure_ascii=False)}\n")
    return "".join(out)


def _flat(v) -> bool:
    return isinstance(v, list) and all(not isinstance(i, (dict, list)) for i in v)
