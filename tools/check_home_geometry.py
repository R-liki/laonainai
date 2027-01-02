"""几何校验: 门宽 / 航点净空 / 带朝向轮廓净空 / A* 连通(禁斜穿墙角) / 背景件离路线距离。"""
from __future__ import annotations

import heapq
import json
import math
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import generate_home_map as G
import home_layout as L

RES = 0.05
CONFIG_DIR = Path(__file__).resolve().parents[1] / "src/server/config"
PKG_DIR = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo"


def check_exported_configs(check) -> None:
    """纯校验: home_layout.py 真源导出的 home_layout.json 与 arm_presets.json 关键参数一致。"""
    layout_path, presets_path = CONFIG_DIR / "home_layout.json", CONFIG_DIR / "arm_presets.json"
    if not (layout_path.exists() and presets_path.exists()):
        check(False, "后端配置 home_layout.json / arm_presets.json 存在")
        return
    layout, presets = json.loads(layout_path.read_text(encoding="utf-8")), json.loads(presets_path.read_text(encoding="utf-8"))
    check(layout["robot"]["arm"]["mount"] == presets["arm_mount"], f"臂座安装点一致: {presets['arm_mount']}")
    gripper_max = presets["kinematics"]["gripper_max_m"]
    layout_items = {it["id"]: it for it in layout["items"]}
    for iid, p in presets["items"].items():
        src = layout_items.get(iid)
        ok = (src is not None
              and src["pose"] == p["table_pose_world"]
              and src["yaw_deg"] == p["item_yaw_deg"]
              and p["gripper_open_m"] == gripper_max
              and 0 < p["gripper_close_m"] <= gripper_max)
        check(ok, f"物品 {iid} 预设与真源位姿/朝向/夹爪行程一致")


def check_static_artifacts(check) -> None:
    """纯静态校验: world actor 皮肤 URI / URDF 相机分辨率 / safe_pose / nav2 footprint / home.pgm P5 头。"""
    world_path = PKG_DIR / "worlds/home.world"
    urdf_path = PKG_DIR / "urdf/home_robot_single_arm.urdf"
    nav_path = PKG_DIR / "config/nav2_params.yaml"
    items_path = PKG_DIR / "config/items.json"
    pgm_path = PKG_DIR / "maps/home.pgm"
    presets_path = CONFIG_DIR / "arm_presets.json"
    expected_uri = L.ACTOR_SKIN  # 真源 model://elder_actor/walk.dae (start_all.sh 首次启动前从 gazebo media 复制)
    nav_inflation = 0.30

    # 1) Gazebo actor 皮肤/动画 URI 必须是 model://elder_actor/walk.dae(不用 file://)
    if world_path.exists():
        root = ET.fromstring(world_path.read_text(encoding="utf-8"))
        skin_files = [(el.text or "") for el in root.findall(".//actor/skin/filename")]
        anim_files = [(el.text or "") for el in root.findall(".//actor/animation/filename")]
        check(bool(skin_files) and all(f == expected_uri for f in skin_files), f"world actor skin URI 为 {expected_uri}")
        check(bool(anim_files) and all(f == expected_uri for f in anim_files), f"world actor animation URI 为 {expected_uri}")
        check(bool(skin_files) and all(f.startswith("model://") for f in skin_files + anim_files) and not any(f.startswith("file://") for f in skin_files + anim_files),
              "world actor skin/animation 使用 model:// URI(未使用 file://)")
    else:
        check(False, "worlds/home.world 存在")

    # 2) URDF 相机图像宽高与真源一致
    if urdf_path.exists():
        root = ET.fromstring(urdf_path.read_text(encoding="utf-8"))
        img = root.find(".//sensor[@type='camera']/camera/image")
        w = img.findtext("width") if img is not None else None
        h = img.findtext("height") if img is not None else None
        cam = L.ROBOT["camera"]
        check(w == str(cam["width"]) and h == str(cam["height"]), f"URDF 相机分辨率 {w}x{h} == 真源 {cam['width']}x{cam['height']}")
    else:
        check(False, "URDF home_robot_single_arm.urdf 存在")

    # 3) safe_pose 存在且 ROS items.json 与 arm_presets.json 一致
    presets = json.loads(presets_path.read_text(encoding="utf-8")) if presets_path.exists() else {}
    safe = presets.get("safe_pose")
    ok_safe = isinstance(safe, list) and len(safe) == 4 and all(isinstance(v, (int, float)) for v in safe)
    check(ok_safe, "arm_presets.json 含 4 关节 safe_pose")
    if items_path.exists():
        ros_items = json.loads(items_path.read_text(encoding="utf-8"))
        check(ok_safe and ros_items.get("safe_pose") == safe, "ROS config/items.json safe_pose 与 arm_presets.json 一致")
    else:
        check(False, "ROS config/items.json 存在")

    # 4) nav2 两处 costmap footprint 与真源凸包一致, 两处膨胀半径为 0.30
    if nav_path.exists():
        nav_text = nav_path.read_text(encoding="utf-8")
        hull = [[round(x, 3), round(y, 3)] for x, y in L.convex_hull(L.footprint_points())]
        expected_line = f'footprint: "{hull}"'
        lines = [ln.strip() for ln in nav_text.splitlines() if ln.strip().startswith("footprint:")]
        check(len(lines) == 2 and all(ln == expected_line for ln in lines), f"nav2_params.yaml 两处 footprint 与真源凸包一致: {hull}")
        infl = [ln.strip().split()[-1] for ln in nav_text.splitlines() if ln.strip().startswith("inflation_radius:")]
        check(len(infl) == 2 and all(v == f"{nav_inflation:.2f}" for v in infl), f"nav2_params.yaml 两处 inflation_radius == {nav_inflation:.2f} (实际 {infl})")
    else:
        check(False, "nav2_params.yaml 存在")

    # 5) home.pgm 必须是 P5 二进制头, 尺寸/像素数与真源地图一致
    if pgm_path.exists():
        raw = pgm_path.read_bytes()
        hdr = raw[:64].split(b"\n", 3)
        nx, ny = round((L.ROOM["width"] + 2 * G.MARGIN) / G.RES), round((L.ROOM["depth"] + 2 * G.MARGIN) / G.RES)
        header_len = len(b"\n".join(hdr[:3])) + 1 if len(hdr) == 4 else 0
        body_len = len(raw) - header_len
        ok = (len(hdr) == 4 and hdr[0] == b"P5" and hdr[2] == b"255"
              and hdr[1].split() == [str(nx).encode(), str(ny).encode()]
              and body_len == nx * ny)
        hdr_repr = b"\n".join(hdr[:3]).decode("ascii", "replace").replace("\n", "\\n") if len(hdr) == 4 else "?"
        check(ok, f"home.pgm P5 头 ({hdr_repr}) 尺寸 {nx}x{ny}, 像素字节 {body_len}")
    else:
        check(False, "maps/home.pgm 存在")


def rect_dist(x: float, y: float, box) -> float:
    x0, x1, y0, y1 = box
    return math.hypot(max(x0 - x, 0, x - x1), max(y0 - y, 0, y - y1))


def clearance(x: float, y: float) -> float:
    return min(rect_dist(x, y, b) for b in L.obstacle_boxes())


def build_grid(radius: float):
    nx, ny = round(L.ROOM["width"] / RES), round(L.ROOM["depth"] / RES)
    boxes = L.obstacle_boxes()
    free = [[all(rect_dist((i + 0.5) * RES, (j + 0.5) * RES, b) > radius for b in boxes) for j in range(ny)] for i in range(nx)]
    return free, nx, ny


def astar(free, nx, ny, start, goal):
    s = (int(start[0] / RES), int(start[1] / RES))
    g = (int(goal[0] / RES), int(goal[1] / RES))
    if not (free[s[0]][s[1]] and free[g[0]][g[1]]):
        return None
    openq = [(0.0, s)]
    cost = {s: 0.0}
    came = {}
    while openq:
        _, cur = heapq.heappop(openq)
        if cur == g:
            path = [cur]
            while cur in came:
                cur = came[cur]
                path.append(cur)
            return [((i + 0.5) * RES, (j + 0.5) * RES) for i, j in reversed(path)], cost[g] * RES
        for di in (-1, 0, 1):
            for dj in (-1, 0, 1):
                if di == dj == 0:
                    continue
                a, b = cur[0] + di, cur[1] + dj
                if not (0 <= a < nx and 0 <= b < ny) or not free[a][b]:
                    continue
                # 禁止贴着障碍物角斜穿
                if di and dj and not (free[cur[0] + di][cur[1]] and free[cur[0]][cur[1] + dj]):
                    continue
                nc = cost[cur] + math.hypot(di, dj)
                if nc < cost.get((a, b), 1e18):
                    cost[(a, b)] = nc
                    came[(a, b)] = cur
                    heapq.heappush(openq, (nc + math.hypot(a - g[0], b - g[1]), (a, b)))
    return None


def oriented_footprint_clearance(pose) -> float:
    x, y, yaw = pose[0], pose[1], math.radians(pose[2])
    hull = L.convex_hull(L.footprint_points())
    best = 1e9
    for i, a in enumerate(hull):
        b = hull[(i + 1) % len(hull)]
        for k in range(11):
            lx, ly = a[0] + (b[0] - a[0]) * k / 10, a[1] + (b[1] - a[1]) * k / 10
            wx = x + lx * math.cos(yaw) - ly * math.sin(yaw)
            wy = y + lx * math.sin(yaw) + ly * math.cos(yaw)
            best = min(best, clearance(wx, wy))
    return best


def main() -> int:
    failures: list[str] = []

    def check(ok: bool, msg: str):
        print(f"[{'PASS' if ok else 'FAIL'}] {msg}")
        if not ok:
            failures.append(msg)

    radius = L.ROBOT["nav_radius"]
    circ = max(math.hypot(x, y) for x, y in L.footprint_points())
    check(circ <= radius, f"轮廓外接半径 {circ:.3f} m <= 规划半径 {radius} m (含托盘外伸)")

    door = L.PARTITION["door_y"][1] - L.PARTITION["door_y"][0]
    check(door >= 0.9 - 1e-9 and door - 2 * radius >= 0.25, f"门洞 {door:.2f} m, 扣除两倍半径后余量 {door - 2 * radius:.2f} m")

    for w in L.WAYPOINTS:
        c = clearance(w["pose"][0], w["pose"][1])
        check(c >= 0.30 - 1e-9, f"{w['id']} {w['name']} 中心净空 {c:.3f} m >= 0.30 m")
        fc = oriented_footprint_clearance(w["pose"])
        check(fc >= 0.05, f"{w['id']} 带朝向轮廓净空 {fc:.3f} m >= 0.05 m")

    free, nx, ny = build_grid(radius)
    loop = ["P0"] + L.PATROL_ROUTE
    total = 0.0
    routes = []
    for a, b in list(zip(loop, loop[1:])) + [("P0", "P3")]:
        res = astar(free, nx, ny, L.waypoint(a)["pose"], L.waypoint(b)["pose"])
        check(res is not None, f"A* {a}->{b} 可达" + (f" (栅格长度 {res[1]:.2f} m)" if res else ""))
        if res:
            routes += res[0]
            if (a, b) != ("P0", "P3"):
                total += res[1]
    est = total / L.ROBOT["max_speed"] + 4 * 3 + 4 * 3.5
    check(est <= 150, f"巡检一圈估算 {est:.0f} s <= 150 s (路程 {total:.1f} m, 仅估算, 非实测)")

    for did in L.DECOR_IDS:
        box = L.furniture(did)["box"]
        d = min(rect_dist(px, py, box) for px, py in routes)
        check(d >= 0.3, f"背景件 {did} 离路线 {d:.2f} m >= 0.3 m")

    # 可动老人(actor 无碰撞体, 只能靠几何校验防止"穿墙穿家具"): 轨迹每 0.1 m 采样, 离墙/家具 >= 0.25 m; 步速 <= 0.35 m/s
    for eid, a in L.ACTORS.items():
        wps = a["waypoints"]
        worst, speeds = 1e9, []
        for (t0, x0, y0, _), (t1, x1, y1, _) in zip(wps, wps[1:]):
            seg = math.hypot(x1 - x0, y1 - y0)
            speeds.append(seg / (t1 - t0))
            n = max(2, int(seg / 0.1) + 2)
            for k in range(n):
                f = k / (n - 1)
                worst = min(worst, clearance(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f))
        check(worst >= 0.25, f"老人 {eid} 步行轨迹离墙/家具 {worst:.2f} m >= 0.25 m")
        check(max(speeds) <= 0.35, f"老人 {eid} 步速 {min(speeds):.2f}–{max(speeds):.2f} m/s <= 0.35 m/s")

    # 卧床老人模型: 旋转后的外接框要在房间内, 且相对床盒子的外伸 <= 0.15 m(碰撞仍由床盒子负责)
    for e in L.ELDERS:
        if e.get("visual") != "bed_patient":
            continue
        bm, yaw = L.BED_MODEL, math.radians(L.BED_MODEL["yaw_deg"])
        hx, hy, ox = bm["size_xyz"][0] / 2, bm["size_xyz"][1] / 2, bm["center_offset_x"]
        corners = [(ox + sx * hx, sy * hy) for sx in (-1, 1) for sy in (-1, 1)]
        pts = [(e["pose"][0] + lx * math.cos(yaw) - ly * math.sin(yaw), e["pose"][1] + lx * math.sin(yaw) + ly * math.cos(yaw)) for lx, ly in corners]
        aabb = [min(p[0] for p in pts), max(p[0] for p in pts), min(p[1] for p in pts), max(p[1] for p in pts)]
        inside = 0 <= aabb[0] and aabb[1] <= L.ROOM["width"] and 0 <= aabb[2] and aabb[3] <= L.ROOM["depth"]
        bed = L.furniture(e["on_furniture"])["box"]
        over = max(bed[0] - aabb[0], aabb[1] - bed[1], bed[2] - aabb[2], aabb[3] - bed[3])
        check(inside, f"老人 {e['id']} 床模型外接框 {aabb[0]:.2f}–{aabb[1]:.2f} × {aabb[2]:.2f}–{aabb[3]:.2f} 在房间内")
        check(over <= 0.15, f"老人 {e['id']} 床模型相对床盒子外伸 {max(over, 0):.2f} m <= 0.15 m")

    table = L.furniture("coffee_table")["box"]
    for it in L.ITEMS:
        x, y = it["pose"][0], it["pose"][1]
        lx, ly, a = it["size"][0] / 2, it["size"][1] / 2, math.radians(it["yaw_deg"])
        half_x = lx if it["round"] else abs(lx * math.cos(a)) + abs(ly * math.sin(a))
        half = lx if it["round"] else abs(lx * math.sin(a)) + abs(ly * math.cos(a))
        inside = table[0] + half_x <= x <= table[1] - half_x and table[2] + half <= y <= table[3] - half
        check(inside, f"物品 {it['name']} 位于茶几面内(含朝向, 不悬空)")

    cam = L.ROBOT["camera"]
    vfov = 2 * math.degrees(math.atan(math.tan(math.radians(cam["hfov_deg"]) / 2) * cam["height"] / cam["width"]))
    p1 = L.waypoint("P1")["pose"]
    for it in L.ITEMS:
        if it["enabled"]:
            fwd = it["pose"][1] - p1[1] - cam["pose"][0]  # P1 朝 +Y
            down = math.degrees(math.atan2(cam["pose"][2] - it["pose"][2], fwd))
            check(abs(down - cam["pitch_down_deg"]) <= vfov / 2 - 5, f"相机看得到 {it['name']}: 俯视角 {down:.0f}°, 视场 {cam['pitch_down_deg'] - vfov / 2:.0f}–{cam['pitch_down_deg'] + vfov / 2:.0f}°")
            if it["id"] == "remote":
                print(f"[INFO] 按文档俯角 20° 时视场下沿仅 {20 + vfov / 2:.0f}°, {'看得到' if down <= 20 + vfov / 2 - 5 else '看不到'}遥控器")

    p1, remote = L.waypoint("P1")["pose"], L.ITEMS[0]["pose"]
    print(f"[INFO] P1→遥控器水平距离 {math.hypot(remote[0] - p1[0], remote[1] - p1[1]):.3f} m")

    check_exported_configs(check)
    check_static_artifacts(check)

    print(f"\n结果: {'全部通过' if not failures else f'{len(failures)} 项失败'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
