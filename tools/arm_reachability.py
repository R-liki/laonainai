"""OpenMANIPULATOR-X(4DOF+夹爪) 可达性核验与关节预设生成。

运动学参数取自 ROBOTIS open_manipulator(humble) 官方 xacro。纯标准库。
输出:
  home_care_ws/src/home_care_gazebo/config/fetch_targets.yaml
  src/server/config/arm_presets.json
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import home_layout as L

J1 = (0.012, 0.0, 0.017)
J2_Z = 0.0595
J3 = (0.024, 0.128)  # (x, z)
J4_X = 0.124
EE_X = 0.126
LIMITS = [(-math.pi, math.pi), (-1.5, 1.5), (-1.5, 1.4), (-1.7, 1.97)]
GRIPPER_MAX = 0.075
PAYLOAD_KG = 0.5
# 指尖按盒体保守取半高 13 mm(STL 尖端 8 mm)。手指网格实测: 指尖超出 end_effector 20.7 mm。(沿接近方向距离, 半高)
FINGER = [(0.0207, 0.0130), (0.0107, 0.0131), (0.0007, 0.0142), (-0.0093, 0.0153), (-0.0193, 0.0165)]
FINGER_CLEARANCE = 0.006  # Gazebo 实测: 3 mm 时车身前倾 0.3° 就会让指尖蹭桌面并推歪底盘
LINK_HALF = 0.022
TCP_TIP = 0.0207
REACH = 0.380
L1, BETA, L2 = math.hypot(*J3), math.atan2(J3[1], J3[0]), J4_X

ROOT = Path(__file__).resolve().parents[1]


def to_robot(world, pose):
    """世界坐标 -> 机器人坐标(给定机器人位姿)。"""
    yaw = math.radians(pose[2])
    dx, dy = world[0] - pose[0], world[1] - pose[1]
    return (dx * math.cos(yaw) + dy * math.sin(yaw), -dx * math.sin(yaw) + dy * math.cos(yaw), world[2])


def fk(q, mount):
    """返回 [joint2, joint3, joint4, 末端] 在机器人坐标系的位置。"""
    q1, q2, q3, q4 = q
    ax, ay = mount[0] + J1[0], mount[1] + J1[1]
    z0 = mount[2] + J1[2] + J2_Z
    planar = [(0.0, z0)]
    th1 = BETA - q2
    r, z = L1 * math.cos(th1), z0 + L1 * math.sin(th1)
    planar.append((r, z))
    th2 = -(q2 + q3)
    r, z = r + L2 * math.cos(th2), z + L2 * math.sin(th2)
    planar.append((r, z))
    th3 = -(q2 + q3 + q4)
    planar.append((r + EE_X * math.cos(th3), z + EE_X * math.sin(th3)))
    return [(ax + pr * math.cos(q1), ay + pr * math.sin(q1), pz) for pr, pz in planar]


def ik(target, mount, pitch):
    """pitch: 末端俯角(弧度, 向下为正)。返回限位内的解。"""
    ax, ay = mount[0] + J1[0], mount[1] + J1[1]
    dx, dy = target[0] - ax, target[1] - ay
    q1 = math.atan2(dy, dx)
    r = math.hypot(dx, dy)
    h = target[2] - (mount[2] + J1[2] + J2_Z)
    wr, wh = r - EE_X * math.cos(pitch), h + EE_X * math.sin(pitch)
    c = (wr * wr + wh * wh - L1 * L1 - L2 * L2) / (2 * L1 * L2)
    if abs(c) > 1:
        return []
    sols = []
    for g in (math.acos(c), -math.acos(c)):
        th1 = math.atan2(wh, wr) - math.atan2(L2 * math.sin(g), L1 + L2 * math.cos(g))
        th2 = th1 + g
        q2 = BETA - th1
        q3 = -th2 - q2
        q4 = pitch - q2 - q3
        q = [math.atan2(math.sin(v), math.cos(v)) for v in (q1, q2, q3, q4)]
        if all(lo - 1e-9 <= v <= hi + 1e-9 for v, (lo, hi) in zip(q, LIMITS)):
            sols.append(q)
    return sols


def collides(q, mount, robot_pose) -> bool:
    """带粗细的连杆采样: 不得碰茶几面、托盘面和躯干立柱。"""
    pts = fk(q, mount)
    pitch = q[1] + q[2] + q[3]
    yaw = math.radians(robot_pose[2])
    table = L.furniture("coffee_table")
    tx0, tx1, ty0, ty1 = table["box"]
    torso, tray = L.ROBOT["torso"], L.ROBOT["tray"]
    samples = []
    for a, b in zip(pts, pts[1:]):
        last = b is pts[-1]
        for k in range(13):
            t = k / 12
            if last and t * EE_X > EE_X + FINGER[-1][0]:
                continue
            samples.append(([a[i] + (b[i] - a[i]) * t for i in range(3)], LINK_HALF))
    ee = pts[-1]
    for d, h in FINGER:
        c = [ee[0] + d * math.cos(pitch) * math.cos(q[0]), ee[1] + d * math.cos(pitch) * math.sin(q[0]), ee[2] - d * math.sin(pitch)]
        samples.append((c, h * abs(math.cos(pitch))))
    # 线性 AABB 粗筛: 先比较整条臂采样点包围盒与茶几/躯干/托盘包围盒, 不相交直接判无碰撞。
    # 保守(只用 >=/<= 包住详细判据的严格不等式), 不改变任何碰撞判定结果。
    xs = [p[0] for p, _ in samples]
    ys = [p[1] for p, _ in samples]
    zs = [p[2] for p, _ in samples]
    lows = [p[2] - half for p, half in samples]
    x0, x1, y0, y1, z0, z1 = min(xs), max(xs), min(ys), max(ys), min(zs), max(zs)
    low0 = min(lows)
    torso_hit = (x1 > torso["center"][0] - torso["size"][0] / 2 - LINK_HALF
                 and x0 < torso["center"][0] + torso["size"][0] / 2 + LINK_HALF
                 and y1 > torso["center"][1] - torso["size"][1] / 2 - LINK_HALF
                 and y0 < torso["center"][1] + torso["size"][1] / 2 + LINK_HALF
                 and z1 > torso["z"][0] and z0 < torso["z"][1])
    tray_hit = (low0 < tray["height"]
                and x1 > tray["center"][0] - tray["size_xy"][0] / 2
                and x0 < tray["center"][0] + tray["size_xy"][0] / 2
                and y1 > tray["center"][1] - tray["size_xy"][1] / 2
                and y0 < tray["center"][1] + tray["size_xy"][1] / 2)
    cy, sy = math.cos(yaw), math.sin(yaw)
    wx_b = [robot_pose[0] + px * cy - py * sy for px in (x0, x1) for py in (y0, y1)]
    wy_b = [robot_pose[1] + px * sy + py * cy for px in (x0, x1) for py in (y0, y1)]
    table_hit = (low0 < table["height"] and max(wx_b) >= tx0 and min(wx_b) <= tx1
                 and max(wy_b) >= ty0 and min(wy_b) <= ty1)
    if not (torso_hit or tray_hit or table_hit):
        return False
    for p, half in samples:
        low = p[2] - half
        wx = robot_pose[0] + p[0] * cy - p[1] * sy
        wy = robot_pose[1] + p[0] * sy + p[1] * cy
        if tx0 <= wx <= tx1 and ty0 <= wy <= ty1 and low < table["height"]:
            return True
        if (abs(p[0] - torso["center"][0]) < torso["size"][0] / 2 + LINK_HALF
                and abs(p[1] - torso["center"][1]) < torso["size"][1] / 2 + LINK_HALF and torso["z"][0] < p[2] < torso["z"][1]):
            return True
        if (abs(p[0] - tray["center"][0]) < tray["size_xy"][0] / 2
                and abs(p[1] - tray["center"][1]) < tray["size_xy"][1] / 2 and low < tray["height"]):
            return True
    return False


def tip_drop(pitch) -> float:
    """手指最低点比 end_effector 低多少。"""
    return max(d * math.sin(pitch) + h * math.cos(pitch) for d, h in FINGER)


def grasp_z(item_z, support_z, pitch) -> float:
    return max(item_z, support_z + FINGER_CLEARANCE + tip_drop(pitch))


PITCHES = [math.radians(d) for d in range(90, -1, -5)]


def solve_motion(target, mount, robot_pose, support=None, approach=0.05, lift=0.08, pitches=None, vertical=False, top=None):
    """target: 物体中心(机器人系); support: 支撑面高度。返回 预抓取/抓取/抬起 关节角。优先从上方。"""
    support = target[2] if support is None else support
    dx, dy = target[0] - mount[0] - J1[0], target[1] - mount[1] - J1[1]
    n = math.hypot(dx, dy) or 1.0
    ux, uy = dx / n, dy / n
    for p in pitches or PITCHES:
        z = grasp_z(target[2], support, p)
        dist = approach
        if top is not None and p > 0.3:  # 预抓取时指尖必须高过物体顶面 15 mm, 否则横移过来会碰倒高物体
            dist = max(approach, (top + 0.015 - (z - tip_drop(p))) / math.sin(p))
        back = 0.0 if vertical else dist * math.cos(p)
        rise = dist if vertical else dist * math.sin(p)
        points = [(target[0] - back * ux, target[1] - back * uy, z + rise), (target[0], target[1], z), (target[0], target[1], z + lift)]
        chosen = []
        for point in points:
            ok = [q for q in ik(point, mount, p) if not collides(q, mount, robot_pose)]
            if not ok:
                break
            chosen.append(ok[0])
        if len(chosen) == 3:
            return {"pitch_deg": round(math.degrees(p)), "ee_z": z, "pre": chosen[0], "grasp": chosen[1], "lift": chosen[2]}
    return None


def solve_place(item, motion, mount, robot_pose):
    """放托盘: 与抓取同俯角, 物体底面离托盘 5 mm 松手。"""
    tray = L.ROBOT["tray"]
    bottom = item["pose"][2] - item["size"][2] / 2
    z = tray["height"] + 0.005 + motion["ee_z"] - bottom
    return solve_motion((tray["center"][0], tray["center"][1], z), mount, robot_pose, support=-1.0,
                        approach=0.08, lift=0.08, pitches=[math.radians(motion["pitch_deg"])], vertical=True)


def path_clear(a, b, mount, robot_pose) -> bool:
    return not any(collides([x + (y - x) * k / 20 for x, y in zip(a, b)], mount, robot_pose) for k in range(21))


def axis_error_deg(item, robot_pose, mount) -> float:
    """长轴与"肩→物体"径向的夹角(0 = 最好抓)。圆形物体恒为 0。"""
    if item["round"]:
        return 0.0
    yaw = math.radians(robot_pose[2])
    sx = robot_pose[0] + (mount[0] + J1[0]) * math.cos(yaw) - mount[1] * math.sin(yaw)
    sy = robot_pose[1] + (mount[0] + J1[0]) * math.sin(yaw) + mount[1] * math.cos(yaw)
    radial = math.degrees(math.atan2(item["pose"][1] - sy, item["pose"][0] - sx))
    d = (item["yaw_deg"] - radial) % 180
    return min(d, 180 - d)


def max_axis_error_deg(item) -> float:
    """夹爪能容下的最大偏角: W·cos δ + Len·sin δ <= 夹爪行程。"""
    if item["round"]:
        return 90.0
    length, width = item["size"][0], item["size"][1]
    best = 0.0
    for tenth in range(0, 900):
        d = math.radians(tenth / 10)
        if width * math.cos(d) + length * math.sin(d) <= GRIPPER_MAX:
            best = tenth / 10
        else:
            break
    return best


def item_motion(item, robot_pose, mount):
    return solve_motion(to_robot(item["pose"], robot_pose), mount, robot_pose, support=item["pose"][2] - item["size"][2] / 2, top=item["pose"][2] + item["size"][2] / 2)


def find_safe_pose(mount, robot_pose, motions):
    """收臂姿态: 全臂在规划半径内、不挡相机看物体、到各预抓取/预放置位的关节直线路径无碰撞。"""
    cam = L.ROBOT["camera"]["pose"]

    def inside(x, y):
        return math.hypot(x, y) <= L.ROBOT["nav_radius"] - 0.005 and x <= 0.20

    sight = [to_robot(it["pose"], robot_pose) for it in L.ITEMS if it["enabled"]]

    def occlusion(points):
        best = 9.0
        for g in sight:
            v = [g[i] - cam[i] for i in range(3)]
            vv = sum(c * c for c in v)
            for p in points:
                t = max(0.0, min(1.0, sum((p[i] - cam[i]) * v[i] for i in range(3)) / vv))
                best = min(best, math.dist(p, [cam[i] + t * v[i] for i in range(3)]))
        return best

    best = None
    for q1 in range(-180, 181, 15):
        for q2 in range(-80, 61, 10):
            for q3 in range(-80, 81, 10):
                for q4 in range(-90, 111, 20):
                    q = [math.radians(v) for v in (q1, q2, q3, q4)]
                    pts = fk(q, mount)
                    pitch = q[1] + q[2] + q[3]
                    tip = [pts[-1][0] + TCP_TIP * math.cos(pitch) * math.cos(q[0]), pts[-1][1] + TCP_TIP * math.cos(pitch) * math.sin(q[0]), pts[-1][2] - TCP_TIP * math.sin(pitch)]
                    pts = pts + [tip]
                    if not all(inside(p[0], p[1]) for p in pts) or min(p[2] for p in pts) < 0.73:
                        continue
                    dense = [[a[i] + (b[i] - a[i]) * k / 5 for i in range(3)] for a, b in zip(pts, pts[1:]) for k in range(6)]
                    occ = occlusion(dense)
                    if occ < 0.06 or collides(q, mount, robot_pose):
                        continue
                    if not all(path_clear(q, m, mount, robot_pose) for m in motions):
                        continue
                    travel = sum(max(abs(a - b) for a, b in zip(q, m)) for m in motions)
                    if best is None or travel < best[0]:
                        best = (travel, q, occ)
    return best


def graspable(item, robot_pose, mount) -> tuple[bool, str]:
    if item["size"][1] > GRIPPER_MAX:
        return False, f"宽 {item['size'][1] * 100:.1f} cm 超过夹爪行程 7.5 cm"
    if item["mass_kg"] > PAYLOAD_KG:
        return False, "超过 500 g 负载"
    err = axis_error_deg(item, robot_pose, mount)
    if err > max_axis_error_deg(item):
        return False, f"长轴偏角 {err:.1f}° > 允许 {max_axis_error_deg(item):.1f}°"
    motion = item_motion(item, robot_pose, mount)
    if motion is None:
        return False, "IK 无解或碰撞"
    if solve_place(item, motion, mount, robot_pose) is None:
        return False, "托盘放置位不可达"
    return True, "ok"


def envelope(item, pose, mount, gate_m, gate_deg=3.0) -> float:
    """到位误差在门限圆内时, 仍可抓(有视觉修正、在线解 IK)的比例。"""
    total = good = 0
    for i in range(-4, 5):
        for j in range(-4, 5):
            ex, ey = gate_m * i / 4, gate_m * j / 4
            if math.hypot(ex, ey) > gate_m + 1e-9:
                continue
            for dth in (-gate_deg, 0.0, gate_deg):
                total += 1
                good += graspable(item, [pose[0] + ex, pose[1] + ey, pose[2] + dth], mount)[0]
    return good / total


# 与 home_care_bridge/arm_server_node.py 的 _move 节拍默认值对齐(V_MAX / SEGMENT_MIN_S / SEGMENT_SCALE)
ARM_V_MAX = 0.6


def min_jerk_duration(a, b, vmax=ARM_V_MAX, min_s=0.5, scale=1.5) -> float:
    """单段轨迹时间: 与 arm_server_node.py 逐段停顿时长 max(0.5, 1.5 * Δq / 0.6) 一致。"""
    return round(max(min_s, scale * max(abs(x - y) for x, y in zip(a, b)) / vmax), 2)


def rnd(q):
    return [round(v, 4) for v in q]


def main() -> int:
    remote = L.ITEMS[0]
    print("== A. 按文档 v1.0 尺寸(臂座 0.80–0.90 m, P1 y=2.30, 遥控器 y=2.76) ==")
    doc_pose = L.waypoint("P1")["doc_pose"]
    target = to_robot(L.DOC_REMOTE_POSE, doc_pose)
    any_ok, best_short = False, 9.0
    for z in (0.80, 0.85, 0.90):
        for i in range(0, 13):
            for j in range(6, 15):
                m = [i / 100, -j / 100, z]
                shoulder = (m[0] + J1[0], m[1], z + J1[2] + J2_Z)
                best_short = min(best_short, math.dist(shoulder, target) - REACH)
                any_ok |= solve_motion(target, m, doc_pose, support=0.62) is not None
    print(f"遍历臂座前后 0–12 cm / 右偏 6–14 cm: {'存在可行解' if any_ok else '无任何可行解'}; "
          f"最好情况下仍超出 380 mm 臂展 {best_short * 100:.1f} cm")

    pose = L.waypoint("P1")["pose"]
    mount = L.ROBOT["arm"]["mount"]
    print(f"\n== B. 采用方案(臂座 {mount[2]} m, P1 y={pose[1]}, 遥控器 y={remote['pose'][1]}) ==")
    targets, places = {}, {}
    for it in L.ITEMS:
        ok, why = graspable(it, pose, mount)
        print(f"{it['name']}: {'可抓' if ok else '不可抓'} ({why}); 允许长轴偏角 {max_axis_error_deg(it):.1f}°, "
              f"当前 {axis_error_deg(it, pose, mount):.1f}°")
        if ok:
            m = item_motion(it, pose, mount)
            pl = solve_place(it, m, mount, pose)
            clear = path_clear(m["lift"], pl["pre"], mount, pose)
            print(f"    俯角 {m['pitch_deg']}°, 末端高 {m['ee_z']:.3f} m, 抬起→托盘上方路径{'无碰撞' if clear else '有碰撞!'}")
            places[it["id"]] = pl
            targets[it["id"]] = {
                "table_pose_world": it["pose"], "item_yaw_deg": it["yaw_deg"], "approach_pitch_deg": m["pitch_deg"], "ee_z": round(m["ee_z"], 4),
                "pre_grasp": rnd(m["pre"]), "grasp": rnd(m["grasp"]), "lift": rnd(m["lift"]),
                "pre_place": rnd(pl["pre"]), "place": rnd(pl["grasp"]), "retreat": rnd(pl["lift"]),
                "gripper_open_m": GRIPPER_MAX, "gripper_close_m": round(max(0.022, min(it["size"][:2]) - 0.004), 3),
            }
    anchors = [t[k] for t in targets.values() for k in ("pre_grasp", "lift", "pre_place")]
    found = find_safe_pose(mount, pose, anchors) if anchors else None
    SAFE_POSE = rnd(found[1]) if found else [0.0, -1.05, 0.35, 0.70]
    print(f"\n收臂姿态: {'找到' if found else '未找到'} {SAFE_POSE}" + (f", 离相机视线 {found[2] * 100:.0f} cm" if found else ""))
    place = places.get("remote")
    if found:
        extent = [[round(p[0], 3), round(p[1], 3)] for p in fk(SAFE_POSE, mount)]
        known = L.ROBOT["arm"].get("stow_xy")
        print(f"收臂时各关节水平位置: {extent}" + ("" if known == extent else "  <- 需更新 home_layout.ROBOT['arm']['stow_xy']"))

    print("\n== C. 到位误差包络(在线解 IK + 视觉给出物体位姿, 朝向 ±3°) ==")
    env = {}
    for gate in (0.02, 0.04, 0.05, 0.08, 0.10):
        env[str(gate)] = round(envelope(remote, pose, mount, gate), 3)
        print(f"门限 {gate * 100:>4.0f} cm -> 遥控器仍可抓比例 {env[str(gate)] * 100:5.1f}%")
    lat = (GRIPPER_MAX - remote["size"][1]) / 2
    print(f"\n结论: 不带视觉修正的固定关节轨迹只能容忍横向误差约 ±{lat * 100:.2f} cm, 小于 Nav2 到位误差;\n"
          "      降级方案①必须用实测到位位姿/ArUco 在线修正 q1 等关节角, 不能直接回放固定轨迹。")

    ok = bool(place) and "remote" in targets and bool(found)
    result = {
        "kinematics": {"joint1_origin": J1, "joint2_z": J2_Z, "joint3_xz": J3, "joint4_x": J4_X, "ee_x": EE_X,
                       "limits": [rnd(l) for l in LIMITS], "reach_m": REACH, "gripper_max_m": GRIPPER_MAX, "finger_profile": FINGER, "finger_clearance_m": FINGER_CLEARANCE, "link_half_m": LINK_HALF,
                       "payload_kg": PAYLOAD_KG, "dof": "4 + 1 gripper"},
        "arm_mount": mount, "safe_pose": SAFE_POSE,
        "place_tray": None if not place else {"pitch_deg": place["pitch_deg"], "pre_place": rnd(place["pre"]),
                                             "place": rnd(place["grasp"]), "retreat": rnd(place["lift"])},
        "items": targets,
        "doc_nominal_feasible": any_ok, "doc_nominal_shortfall_m": round(best_short, 3),
        "arrival_envelope_remote": env,
    }
    (ROOT / "src/server/config").mkdir(parents=True, exist_ok=True)
    (ROOT / "src/server/config/arm_presets.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    out = ROOT / "home_care_ws/src/home_care_gazebo/config"
    out.mkdir(parents=True, exist_ok=True)
    yaml_doc = {"safe_pose": SAFE_POSE, "arm_mount_xyz": mount,
                "joint_names": ["joint1", "joint2", "joint3", "joint4"],
                "place_tray": result["place_tray"] or {}, **targets}
    (out / "fetch_targets.yaml").write_text(
        "# 由 tools/arm_reachability.py 生成, 请勿手改。角度单位 rad。未在 Gazebo 实跑。\n" + L.to_yaml(yaml_doc), encoding="utf-8", newline="\n")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
