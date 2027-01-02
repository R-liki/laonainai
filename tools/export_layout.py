"""把布局唯一真源导出给后端与 ROS 侧配置。--check 只校验是否过期(不写盘)。

导出目标(全部由 tools/home_layout.py 真源 + tools/arm_reachability.py 预设推导):
  src/server/config/home_layout.json                    布局摘要(后端)
  src/server/config/items.json                         抓取物品摘要(后端)
  home_care_ws/src/home_care_gazebo/config/items.json  抓取物品摘要(机器人节点)
  home_care_ws/src/home_care_gazebo/config/elder_path.json   可动老人轨迹
  home_care_ws/src/home_care_gazebo/config/fetch_targets.yaml  机械臂抓取预设
  home_care_ws/src/home_care_gazebo/config/nav2_params.yaml    足迹 / 膨胀半径
  home_care_ws/src/home_care_gazebo/worlds/home.world          actor 皮肤 URI
  home_care_ws/src/home_care_gazebo/maps/home.yaml             Nav2 地图元数据
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import arm_reachability as A
import generate_home_map as G
import home_layout as L

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "src/server/config/home_layout.json"
ITEMS_BACKEND = ROOT / "src/server/config/items.json"
PKG = ROOT / "home_care_ws/src/home_care_gazebo"
ITEMS_ROS = PKG / "config/items.json"
ELDER_PATH = PKG / "config/elder_path.json"
FETCH_TARGETS = PKG / "config/fetch_targets.yaml"
NAV2_PARAMS = PKG / "config/nav2_params.yaml"
HOME_WORLD = PKG / "worlds/home.world"
HOME_YAML = PKG / "maps/home.yaml"

# nav2_params.yaml 两处 costmap 的膨胀半径(设计值, 与 footprint/nav_radius 配套)
NAV2_INFLATION_RADIUS = 0.30
_NAV2_FOOTPRINT_RE = re.compile(r'^(\s*footprint: )"\[\[.*\]\]"(.*)$', re.M)
_NAV2_INFLATION_RE = re.compile(r'^(\s*inflation_radius: )([0-9.]+)(.*)$', re.M)
_WORLD_SKIN_RE = re.compile(r"(<skin>\s*<filename>)[^<]*(</filename>\s*</skin>)")
_WORLD_ANIM_RE = re.compile(r"(<animation\b[^>]*>\s*<filename>)[^<]*(</filename>)")


def build() -> str:
    data = {
        "room": L.ROOM, "partition": L.PARTITION, "furniture": L.FURNITURE, "elders": L.ELDERS,
        "pillbox": L.PILLBOX, "waypoints": L.WAYPOINTS, "patrolRoute": L.PATROL_ROUTE,
        "items": [{**it, "maxAxisErrorDeg": A.max_axis_error_deg(it)} for it in L.ITEMS],
        "robot": {**L.ROBOT, "footprint": L.convex_hull(L.footprint_points())},
        "obstacles": [[round(v, 4) for v in b] for b in L.obstacle_boxes()],
    }
    return json.dumps(data, ensure_ascii=False, indent=1) + "\n"


def _read(path: Path) -> str:
    """按原样读取, 不做 CRLF->LF 转换, 以便写回时保持 LF 行尾。"""
    with path.open("r", encoding="utf-8", newline="") as f:
        return f.read()


def _write(path: Path, text: str) -> None:
    """按原样写入, 不做 LF->CRLF 转换(Windows 上也保持 LF 行尾)。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as f:
        f.write(text)


def load_presets() -> dict:
    return json.loads(_read(TARGET.parent / "arm_presets.json"))


def build_items(presets: dict) -> str:
    items = [{"id": i["id"], "marker_id": i["marker_id"], "marker_size": L.MARKER_SIZE[i["id"]], "top_z": round(i["pose"][2] + i["size"][2] / 2 + 0.002, 4),
              "center_z": i["pose"][2], "width": min(i["size"][:2])} for i in L.ITEMS if i["enabled"]]
    return json.dumps({"safe_pose": presets["safe_pose"], "items": items}, ensure_ascii=False, indent=1) + "\n"


def build_elder_path() -> str:
    # 可动老人轨迹: elder_pose_sim 节点按它算真值位姿(与 build_home_world.py 写进 world 的轨迹同源)
    return json.dumps(L.ACTORS, ensure_ascii=False, indent=1) + "\n"


def build_fetch_targets(presets: dict) -> str:
    # 与 tools/arm_reachability.py main() 写出的 fetch_targets.yaml 同源同格式
    yaml_doc = {"safe_pose": presets["safe_pose"], "arm_mount_xyz": presets["arm_mount"],
                "joint_names": ["joint1", "joint2", "joint3", "joint4"],
                "place_tray": presets["place_tray"] or {}, **presets["items"]}
    return "# 由 tools/arm_reachability.py 生成, 请勿手改。角度单位 rad。未在 Gazebo 实跑。\n" + L.to_yaml(yaml_doc)


def build_home_yaml() -> str:
    # 与 tools/generate_home_map.py 写出的 maps/home.yaml 同源同格式
    return (f"image: home.pgm\nmode: trinary\nresolution: {G.RES}\norigin: [{-G.MARGIN}, {-G.MARGIN}, 0.0]\n"
            "negate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.25\n")


def actor_skin_uri() -> str:
    # 真源 ACTOR_SKIN 为 model://elder_actor/walk.dae: 由 start_all.sh 首次启动前复制进 models/
    return L.ACTOR_SKIN


def expected_nav2(text: str) -> tuple[str, bool]:
    """把当前 nav2_params.yaml 的 footprint/膨胀半径改写为期望值, 返回 (期望文本, 是否两处都匹配到)。"""
    hull = [[round(x, 3), round(y, 3)] for x, y in L.convex_hull(L.footprint_points())]
    text, n_fp = _NAV2_FOOTPRINT_RE.subn(lambda m: f'{m.group(1)}"{hull}"{m.group(2)}', text)
    text, n_inf = _NAV2_INFLATION_RE.subn(lambda m: f"{m.group(1)}{NAV2_INFLATION_RADIUS:.2f}{m.group(3)}", text)
    return text, n_fp == 2 and n_inf == 2


def expected_world(text: str) -> tuple[str, bool]:
    """把当前 home.world 的 actor 皮肤/动画 URI 改写为真源 URI(model://...), 返回 (期望文本, 是否合格)。"""
    uri = actor_skin_uri()
    text, n_skin = _WORLD_SKIN_RE.subn(lambda m: f"{m.group(1)}{uri}{m.group(2)}", text)
    text, n_anim = _WORLD_ANIM_RE.subn(lambda m: f"{m.group(1)}{uri}{m.group(2)}", text)
    actors = sum(1 for e in L.ELDERS if e.get("visual") == "actor_walk")
    ok = n_skin >= actors and n_anim >= actors and f"<skin><filename>{uri}</filename></skin>" in text
    return text, ok


def compute_ros_configs() -> dict[Path, tuple[str, bool]]:
    """纯计算: 所有导出目标的期望内容 {路径: (期望文本, 规则是否成立)}, 不写盘。

    全量生成的文件直接由真源算出; nav2_params.yaml / home.world 是局部改写型, 基于当前
    文件内容计算期望值(两者不存在时无法构造期望内容, 由调用方视为过期)。
    """
    presets = load_presets()
    items = build_items(presets)
    out: dict[Path, tuple[str, bool]] = {
        TARGET: (build(), True),
        ITEMS_BACKEND: (items, True),
        ITEMS_ROS: (items, True),
        ELDER_PATH: (build_elder_path(), True),
        FETCH_TARGETS: (build_fetch_targets(presets), True),
        HOME_YAML: (build_home_yaml(), True),
    }
    for path, transform in ((NAV2_PARAMS, expected_nav2), (HOME_WORLD, expected_world)):
        if path.exists():
            out[path] = transform(_read(path))
        else:
            out[path] = ("", False)  # 缺失即视为过期(SKIP/STALE)
    return out


def _rel(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def write_if_changed(path: Path, text: str) -> bool:
    if path.exists() and _read(path) == text:
        return False
    _write(path, text)
    return True


def write_ros_configs() -> None:
    """只在内容确实变化时写盘; 无法匹配的局部改写文件跳过并提示。"""
    changed = 0
    for path, (expected, ok) in compute_ros_configs().items():
        if not ok:
            print(f"SKIP (missing or pattern not found): {_rel(path)}")
            continue
        if write_if_changed(path, expected):
            print(f"written {_rel(path)}")
            changed += 1
    if not changed:
        print("all artifacts up to date")


def check_all() -> int:
    stale = 0
    for path, (expected, ok) in compute_ros_configs().items():
        same = ok and path.exists() and _read(path) == expected
        if same:
            print(f"up to date: {_rel(path)}")
        else:
            print(f"STALE: {_rel(path)}")
            stale += 1
    return 1 if stale else 0


if __name__ == "__main__":
    if "--check" in sys.argv:
        sys.exit(check_all())
    write_ros_configs()
