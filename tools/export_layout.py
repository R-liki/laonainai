"""把布局唯一真源导出给后端(src/server/config/home_layout.json)。--check 只校验是否过期。"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import arm_reachability as A
import home_layout as L

TARGET = Path(__file__).resolve().parents[1] / "src/server/config/home_layout.json"


def build() -> str:
    data = {
        "room": L.ROOM, "partition": L.PARTITION, "furniture": L.FURNITURE, "elders": L.ELDERS,
        "pillbox": L.PILLBOX, "waypoints": L.WAYPOINTS, "patrolRoute": L.PATROL_ROUTE,
        "items": [{**it, "maxAxisErrorDeg": A.max_axis_error_deg(it)} for it in L.ITEMS],
        "robot": {**L.ROBOT, "footprint": L.convex_hull(L.footprint_points())},
        "obstacles": [[round(v, 4) for v in b] for b in L.obstacle_boxes()],
    }
    return json.dumps(data, ensure_ascii=False, indent=1) + "\n"


def write_ros_configs() -> None:
    """机器人节点读取的布局摘要 + nav2_params.yaml 里的足迹。"""
    pkg = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo"
    items = [{"id": i["id"], "marker_id": i["marker_id"], "marker_size": L.MARKER_SIZE[i["id"]], "top_z": round(i["pose"][2] + i["size"][2] / 2 + 0.002, 4),
              "center_z": i["pose"][2], "width": min(i["size"][:2])} for i in L.ITEMS if i["enabled"]]
    presets = json.loads((TARGET.parent / "arm_presets.json").read_text())
    (pkg / "config").mkdir(parents=True, exist_ok=True)
    (pkg / "config/items.json").write_text(json.dumps({"safe_pose": presets["safe_pose"], "items": items}, ensure_ascii=False, indent=1) + "\n")
    # 可动老人轨迹: elder_pose_sim 节点按它算真值位姿(与 build_home_world.py 写进 world 的轨迹同源)
    (pkg / "config/elder_path.json").write_text(json.dumps(L.ACTORS, ensure_ascii=False, indent=1) + "\n")
    nav = pkg / "config/nav2_params.yaml"
    if nav.exists():
        hull = [[round(x, 3), round(y, 3)] for x, y in L.convex_hull(L.footprint_points())]
        nav.write_text(re.sub(r'footprint: "\[\[.*', f'footprint: "{hull}"', nav.read_text()))


if __name__ == "__main__":
    text = build()
    if "--check" in sys.argv:
        same = TARGET.exists() and TARGET.read_text() == text
        print("layout json up to date" if same else "layout json STALE: run python3 tools/export_layout.py")
        sys.exit(0 if same else 1)
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    TARGET.write_text(text)
    write_ros_configs()
    print(f"written {TARGET}")
