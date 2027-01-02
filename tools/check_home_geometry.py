"""几何校验: 门宽 / 航点净空 / 带朝向轮廓净空 / A* 连通(禁斜穿墙角) / 背景件离路线距离。"""
from __future__ import annotations

import heapq
import math
import sys

import home_layout as L

RES = 0.05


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

    # 老人真值轨迹: 静坐(所有航点重合)时只检查位姿在房间内; 可动轨迹每 0.1 m 采样, 离墙/家具 >= 0.25 m, 步速 <= 0.35 m/s
    for eid, a in L.ACTORS.items():
        wps = a["waypoints"]
        static = max(math.hypot(x - wps[0][1], y - wps[0][2]) for _, x, y, _ in wps) < 1e-6
        if static:
            x, y = wps[0][1], wps[0][2]
            check(0 <= x <= L.ROOM["width"] and 0 <= y <= L.ROOM["depth"], f"老人 {eid} 静态位姿 ({x:.2f}, {y:.2f}) 在房间内")
            continue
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

    # 唯一老人: 只有一个 A01(李爷爷), 坐在客厅沙发左座, 静态模型外接框在房间内
    check(len(L.ELDERS) == 1 and L.ELDERS[0]["id"] == "A01", f"老人数量 {len(L.ELDERS)} (唯一 A01)")
    for e in L.ELDERS:
        if e.get("visual") != "elder_sit":
            continue
        sm = L.SIT_MODEL
        yaw = math.radians(e["pose"][2] + e.get("model_yaw_offset_deg", 0.0))
        # 模型网格包围盒近似: x[-0.20,0.26], y[-0.60,0.18], 绕原点旋转后检查在房间内
        locals_ = [(-0.20, -0.60), (0.26, -0.60), (0.26, 0.18), (-0.20, 0.18)]
        pts = [(e["pose"][0] + lx * math.cos(yaw) - ly * math.sin(yaw), e["pose"][1] + lx * math.sin(yaw) + ly * math.cos(yaw)) for lx, ly in locals_]
        aabb = [min(p[0] for p in pts), max(p[0] for p in pts), min(p[1] for p in pts), max(p[1] for p in pts)]
        inside = 0 <= aabb[0] and aabb[1] <= L.ROOM["width"] and 0 <= aabb[2] and aabb[3] <= L.ROOM["depth"]
        check(inside, f"老人 {e['id']} 坐姿模型外接框 {aabb[0]:.2f}–{aabb[1]:.2f} × {aabb[2]:.2f}–{aabb[3]:.2f} 在房间内")
        sofa = L.furniture(e["on_furniture"])["box"]
        # 大腿/臀部位于沙发座面范围(模型原点在座面中心附近), 腿部前伸不穿出房间即可
        ax, ay = e["pose"][0], e["pose"][1]
        check(sofa[0] <= ax <= sofa[1] and sofa[2] <= ay <= sofa[3], f"老人 {e['id']} 位于沙发 {e['on_furniture']} 座位范围")
        check(sm["size_xyz"][2] < L.ROOM["wall_height"], f"老人 {e['id']} 坐高 {sm['size_xyz'][2]:.2f} m < 墙高 {L.ROOM['wall_height']:.2f} m")

    tv = L.TV_MODEL
    tx, ty, tz = tv["pose"]
    sx, sy, sz = tv["size_xyz"]
    cab = L.furniture("tv_cabinet")["box"]
    on_cab = cab[0] <= tx - sx / 2 and tx + sx / 2 <= cab[1] and cab[2] <= ty - sy / 2 and ty + sy / 2 <= cab[3]
    check(on_cab, f"电视 {sx:.2f}×{sz:.2f} m 位于电视柜顶面内")
    check(abs(tz - L.furniture("tv_cabinet")["height"]) < 1e-6 and tz + sz <= L.ROOM["wall_height"] + 0.05,
          f"电视底高 {tz:.2f} m 落于柜顶, 顶高 {tz + sz:.2f} m")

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
    print(f"\n结果: {'全部通过' if not failures else f'{len(failures)} 项失败'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
