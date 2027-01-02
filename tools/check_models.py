"""home.world 家具网格检查(硬约束: 视觉网格不得超出碰撞盒、三角形预算)+ 可选的静态预览图。

    python3 tools/check_models.py                        # 检查; markdown 表写到 docs/evidence/models_cloud.txt
    python3 tools/check_models.py --out -                # 只打到终端
    python3 tools/check_models.py --preview-dir docs/evidence/models_preview \\
        --scene-png docs/evidence/models_scene_cloud.png   # 另出每件家具的预览图和整体等轴测场景图

检查内容(全部是离线静态检查: 读 OBJ 顶点与 world 文本; 云端沙箱没有 Gazebo, 不代表 Gazebo 里的渲染效果):
  1. home.world 里每个 <mesh><uri> 都能解析到 models/ 下的现存文件; 每个网格 visual 不带 pose
  2. 三角形数: OBJ 只含三角面; 单件家具 <= 4000, 全场景 <= 25000
  3. 包围盒: 每件家具所有部件的包围盒并集 ⊆ 碰撞盒(不得超出); X/Y 内缩 <= 1 cm; 靠墙 / 靠地的面平齐; 高度不得更高
  4. 精细版 world 去掉 <visual> 后与 `--plain` 方块版逐字节相同(碰撞 / pose / 物理没动)
预览图用 numpy 软光栅(z-buffer)画: 三角形直接来自仓库里的 OBJ, 颜色取 world 里的 <material>。
"""
from __future__ import annotations

import argparse
import datetime as dt
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

import home_layout as L
import sculta_models as M

ROOT = Path(__file__).resolve().parents[1]
GAZEBO_PKG = ROOT / "home_care_ws/src/home_care_gazebo"
WORLD = GAZEBO_PKG / "worlds/home.world"
MODELS = GAZEBO_PKG / "models"
DEFAULT_OUT = ROOT / "docs/evidence/models_cloud.txt"

EXCEED_TOL = 1e-5  # 不得超出碰撞盒: 数值容差 0.01 mm
XY_INSET_MAX = 0.01  # X/Y 向内缩 <= 1 cm
FLUSH_TOL = 0.001  # 靠墙 / 靠地的面平齐: <= 1 mm
WALL_GAP = 0.03  # 碰撞盒某侧面离墙面 <= 3 cm 就算靠墙
PER_FURNITURE_TRI_BUDGET = 4_000
TOTAL_TRI_BUDGET = 25_000


# ---------- 读文件 ----------
def load_obj(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """numpy 读 OBJ: 顶点 V (N,3)、法线 N (M,3)、三角面的顶点下标 F (F,3)、法线下标 FN (F,3); 面不是三角形就报错。"""
    vs, ns, faces, fnorms = [], [], [], []
    for line in path.read_text().splitlines():
        if line.startswith("v "):
            vs.append(line.split()[1:4])
        elif line.startswith("vn "):
            ns.append(line.split()[1:4])
        elif line.startswith("f "):
            toks = line.split()[1:]
            if len(toks) != 3 or any("/" not in t or t.split("/")[2] == "" for t in toks):
                raise SystemExit(f"[FAIL] {path.name}: 面不是带法线的三角形: {line}")
            faces.append([int(t.split("/")[0]) for t in toks])
            fnorms.append([int(t.split("/")[2]) for t in toks])
    if not faces:
        raise SystemExit(f"[FAIL] {path.name}: 没有三角面")
    if not ns:
        raise SystemExit(f"[FAIL] {path.name}: 没有法线")
    return (np.asarray(vs, dtype=float), np.asarray(ns, dtype=float),
            np.asarray(faces, dtype=int) - 1, np.asarray(fnorms, dtype=int) - 1)


def winding_ok(V: np.ndarray, N: np.ndarray, F: np.ndarray, FN: np.ndarray) -> tuple[bool, int]:
    """每个三角形的几何法线(按顶点顺序算)都要与它的顶点法线同向(= 外法线、逆时针), 且没有零面积三角形;
    否则 Gazebo(OGRE)的背面剔除会把那一面剔掉, 看起来是洞。返回 (是否全部合格, 零面积三角形数)。"""
    tri = V[F]
    g = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    degenerate = int(np.sum(np.linalg.norm(g, axis=1) < 1e-12))
    return bool(np.all(np.einsum("ij,ij->i", g, N[FN].sum(axis=1)) > 0)) and degenerate == 0, degenerate


def resolve_uri(uri: str) -> Path:
    """model://<模型>/<相对路径> -> models/<模型>/<相对路径>(launch 把本包 models/ 加进 GAZEBO_MODEL_PATH)。"""
    if not uri.startswith("model://"):
        raise SystemExit(f"[FAIL] 不认识的 mesh uri: {uri}")
    return MODELS / uri[len("model://"):]


def pose6(text: str | None) -> tuple[np.ndarray, float]:
    """SDF <pose>: x y z roll pitch yaw(6 个数)。返回 (位置, yaw); 家具没有 roll/pitch, 有就报错。"""
    p = np.array([float(v) for v in (text or "0 0 0 0 0 0").split()])
    if len(p) != 6 or abs(p[3]) > 1e-9 or abs(p[4]) > 1e-9:
        raise SystemExit(f"[FAIL] pose 只支持绕 z 的 yaw(roll/pitch 必须为 0): {text}")
    return p[:3], p[5]


def rot_z(points: np.ndarray, yaw: float) -> np.ndarray:
    c, s = np.cos(yaw), np.sin(yaw)
    return points @ np.array([[c, s, 0.0], [-s, c, 0.0], [0.0, 0.0, 1.0]])


def corners_of(lo: np.ndarray, hi: np.ndarray) -> np.ndarray:
    return np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])


def wall_flush_sides(box_world: np.ndarray) -> list[tuple[str, int]]:
    """碰撞盒的哪几个侧面靠墙(离墙内面 <= WALL_GAP): 返回 (说明, 侧面在 inset 列表里的下标)。这些面网格必须与碰撞盒平齐。"""
    w, d, t = L.ROOM["width"], L.ROOM["depth"], L.ROOM["wall_thickness"]
    px, (dy0, dy1) = L.PARTITION["x"], L.PARTITION["door_y"]
    x0, x1, y0, y1 = box_world
    beside_door = y1 <= dy0 + 1e-9 or y0 >= dy1 - 1e-9  # 只在隔墙实体段(不在门洞)旁边才算靠墙
    sides = []
    if abs(x0) <= WALL_GAP:
        sides.append(("x0 西墙", 0))
    if abs(x1 - w) <= WALL_GAP:
        sides.append(("x1 东墙", 1))
    if abs(y0) <= WALL_GAP:
        sides.append(("y0 南墙", 2))
    if abs(y1 - d) <= WALL_GAP:
        sides.append(("y1 北墙", 3))
    if beside_door and abs(x1 - (px - t / 2)) <= WALL_GAP:
        sides.append(("x1 隔墙西面", 1))
    if beside_door and abs(x0 - (px + t / 2)) <= WALL_GAP:
        sides.append(("x0 隔墙东面", 0))
    return sides


# ---------- 检查 ----------
def run_checks(world: str, plain: str) -> tuple[list[tuple[bool, str]], list[dict]]:
    log: list[tuple[bool, str]] = []

    def check(ok: bool, msg: str) -> None:
        log.append((bool(ok), msg))

    root = ET.fromstring(world)
    by_id = {f["id"]: f for f in L.FURNITURE}
    designs = M.designs()
    rows: list[dict] = []
    total_tris = 0
    mesh_visuals = 0
    obj_cache: dict[Path, tuple] = {}
    for mdl in root.iter("model"):
        visuals = [v for v in mdl.iter("visual") if v.find("geometry/mesh/uri") is not None]
        if not visuals:
            continue
        fid = mdl.get("name")
        if fid not in by_id or fid not in designs:
            raise SystemExit(f"[FAIL] 带网格 visual 的模型 {fid} 不是有精细网格的家具")
        start = len(log)
        link = mdl.find("link")
        mpos, myaw = pose6(mdl.findtext("pose"))
        lpos, lyaw = pose6(link.findtext("pose")) if link is not None and link.findtext("pose") else (np.zeros(3), 0.0)
        collisions = list(mdl.iter("collision"))
        if len(collisions) != 1 or collisions[0].find("geometry/box/size") is None:
            raise SystemExit(f"[FAIL] {fid}: 碰撞应为唯一的 <box>")
        cpos, cyaw = pose6(collisions[0].findtext("pose"))
        size = np.array([float(v) for v in collisions[0].findtext("geometry/box/size").split()])
        cc = mpos + rot_z(corners_of(-size / 2, size / 2) + cpos + lpos, myaw)
        cbox = np.array([cc[:, 0].min(), cc[:, 0].max(), cc[:, 1].min(), cc[:, 1].max(), cc[:, 2].min(), cc[:, 2].max()])
        f = by_id[fid]
        want = np.array([f["box"][0], f["box"][1], f["box"][2], f["box"][3], 0.0, f["height"]])
        check(np.all(np.abs(cbox - want) < 1e-6), f"{fid}: 碰撞盒 == home_layout 的 {np.round(want, 3).tolist()}(碰撞没动)")
        check(set(designs[fid].parts) == {v.get("name")[len(fid) + 1:] for v in visuals if v.get("name", "").startswith(fid + "_")},
              f"{fid}: world 里的网格部件与设计表一致({len(visuals)} 个)")
        lo = np.full(3, np.inf)
        hi = np.full(3, -np.inf)
        tris = 0
        parts: list[dict] = []
        for v in visuals:
            name = v.get("name")
            path = resolve_uri(v.findtext("geometry/mesh/uri"))
            if not path.exists():
                check(False, f"{name}: 网格文件存在 {v.findtext('geometry/mesh/uri')} -> {path.relative_to(ROOT)}")
                continue
            check(True, f"{name}: 网格文件存在 {v.findtext('geometry/mesh/uri')}")
            vpose = v.findtext("pose")
            check(vpose is None or np.all(np.abs(np.array([float(x) for x in vpose.split()])) < 1e-12),
                  f"{name}: 网格 visual 不带 pose(坐标已含相对模型原点的位置)")
            if path not in obj_cache:
                obj_cache[path] = load_obj(path)
            V, N, F, FN = obj_cache[path]
            ok_wind, degenerate = winding_ok(V, N, F, FN)
            check(ok_wind, f"{name}: 绕向与法线一致(外法线逆时针, 零面积三角形 {degenerate} 个)")
            tris += len(F)
            mesh_visuals += 1
            wc = mpos + rot_z(corners_of(V.min(axis=0), V.max(axis=0)), myaw)
            wlo, whi = wc.min(axis=0), wc.max(axis=0)
            lo, hi = np.minimum(lo, wlo), np.maximum(hi, whi)
            parts.append({"name": name, "tris": len(F), "lo": wlo, "hi": whi, "diffuse": v.findtext("material/diffuse") or "?"})
        if not parts:
            continue
        total_tris += tris
        x0, x1, y0, y1, z0, z1 = cbox
        exceed = max(x0 - lo[0], hi[0] - x1, y0 - lo[1], hi[1] - y1, z0 - lo[2], hi[2] - z1)
        inset = [lo[0] - x0, x1 - hi[0], lo[1] - y0, y1 - hi[1]]  # 四个侧面各自的内缩(>= 0 表示网格比碰撞盒小)
        flush = wall_flush_sides(cbox[:4])
        flush_bad = max([inset[k] for _, k in flush] or [0.0])
        check(exceed <= EXCEED_TOL, f"{fid}: 部件并集包围盒不超出碰撞盒(最大外凸 {max(exceed, 0) * 1000:.2f} mm <= 0.01 mm)")
        check(max(inset) <= XY_INSET_MAX, f"{fid}: X/Y 内缩最大 {max(inset) * 1000:.1f} mm <= 10 mm")
        check(not flush or flush_bad <= FLUSH_TOL,
              f"{fid}: 靠墙的面平齐({', '.join(s for s, _ in flush) or '无靠墙面'}; 内缩 {flush_bad * 1000:.1f} mm <= 1 mm)")
        check(z0 <= lo[2] <= z0 + FLUSH_TOL, f"{fid}: 靠地面平齐(底面离地 {(lo[2] - z0) * 1000:.1f} mm <= 1 mm)")
        check(hi[2] <= z1 + EXCEED_TOL, f"{fid}: 高度不超碰撞盒(顶面 {hi[2]:.3f} <= {z1:.3f} m)")
        check(tris <= PER_FURNITURE_TRI_BUDGET, f"{fid}: 三角形 {tris} <= {PER_FURNITURE_TRI_BUDGET}")
        centre = np.array([(x0 + x1) / 2, (y0 + y1) / 2, z0])  # 地面、碰撞盒中心正上方: 便于读模型系包围盒
        rows.append({"id": fid, "name": f["name"], "parts": len(parts), "tris": tris, "cbox": cbox, "lo": lo, "hi": hi,
                     "exceed": max(exceed, 0.0), "inset": max(inset), "parts_detail": parts, "centre": centre,
                     "ok": all(ok for ok, _ in log[start:])})
    ids = {r["id"] for r in rows}
    for fid in designs:
        check(fid in ids, f"{fid}: world 里有精细网格 visual")
    check(total_tris <= TOTAL_TRI_BUDGET, f"全场景网格三角形合计 {total_tris}(mesh visual {mesh_visuals} 个) <= {TOTAL_TRI_BUDGET}")
    size_b = len(world.encode())
    check(size_b < 60 * 1024, f"home.world 大小 {size_b / 1024:.1f} KB < 60 KB")
    # 精细版与方块版只差 <visual>: 去掉后逐字节相同, 证明碰撞 / pose / 物理参数没动
    strip = lambda s: re.sub(r"<visual\b[^>]*>.*?</visual>", "", s, flags=re.S)
    check(strip(world) == strip(plain), "精细版 world 去掉 <visual> 后与 --plain 方块版逐字节相同(碰撞 / pose / 物理没动)")
    check(world == WORLD.read_text(), "磁盘上的 home.world 就是当前脚本生成的精细版(未过期)")
    sdf = MODELS / "home_furniture/model.sdf"
    uris = [e.text for e in ET.fromstring(sdf.read_text()).iter("uri") if e.text]
    missing = [u for u in uris if not resolve_uri(u).exists()]
    check(not missing, f"models/home_furniture/model.sdf 里的 {len(uris)} 个网格都存在({len(missing)} 个缺失)")
    return log, rows


# ---------- 软光栅预览(numpy z-buffer, 正交等轴测) ----------
def camera_basis(az_deg: float, el_deg: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """相机在南侧上方, 方位角 az 向东转、仰角 el 抬起。返回 (右 r, 上 u, 朝向相机的方向 c)。"""
    a, e = np.radians(az_deg), np.radians(el_deg)
    c = np.array([np.cos(e) * np.sin(a), -np.cos(e) * np.cos(a), np.sin(e)])
    r = np.array([np.cos(a), np.sin(a), 0.0])
    return r, np.cross(c, r), c


def fit(points: np.ndarray, r, u, c, W: int, H: int, margin: int) -> dict:
    """按一组点的投影范围定取景(正交), 之后几次 raster 共用同一投影。"""
    X, Y = points @ r, points @ u
    scale = min((W - 2 * margin) / max(np.ptp(X), 1e-9), (H - 2 * margin) / max(np.ptp(Y), 1e-9))
    cx, cy = (X.min() + X.max()) / 2, (Y.min() + Y.max()) / 2
    return {"scale": scale, "cx": cx, "cy": cy, "c": c, "W": W, "H": H, "img": np.ones((H, W, 3)), "zbuf": np.full((H, W), -np.inf)}


def to_screen(points: np.ndarray, state: dict, r, u, c) -> np.ndarray:
    """points (...,3) 世界坐标 -> (...,3) 屏幕坐标 [px, py, depth](py 向下, depth 越大越靠近相机)。"""
    X, Y, D = points @ r, points @ u, points @ c
    s = state["scale"]
    return np.stack([(X - state["cx"]) * s + state["W"] / 2, state["H"] / 2 - (Y - state["cy"]) * s, D], axis=-1)


def raster(T: np.ndarray, P: np.ndarray, colors: np.ndarray, state: dict, light=(-0.40, -0.55, 0.73), alpha=1.0, flat=False) -> None:
    """把三角形画进 state: T (N,3,3) 世界坐标(算朝向与光照), P (N,3,3) 对应的屏幕坐标; flat=True 时不做光照(地板 / 墙)。
    光从西南上方来(与相机同侧, 正面被照亮)。"""
    img, zbuf = state["img"], state["zbuf"]
    if not flat:
        light_v = np.array(light) / np.linalg.norm(light)
        n = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
        n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        n[np.sum(n * state["c"], axis=1) < 0] *= -1  # 背面也照亮(两侧着色)
        shade = 0.42 + 0.58 * np.clip(n @ light_v, 0.0, 1.0)
    W, H = state["W"], state["H"]
    for i in range(len(P)):
        x, y, d = P[i, :, 0], P[i, :, 1], P[i, :, 2]
        ia, ib = int(max(np.floor(x.min()), 0)), int(min(np.ceil(x.max()) + 1, W))
        ja, jb = int(max(np.floor(y.min()), 0)), int(min(np.ceil(y.max()) + 1, H))
        if ib <= ia or jb <= ja:
            continue
        Xg, Yg = np.meshgrid(np.arange(ia, ib) + 0.5, np.arange(ja, jb) + 0.5)
        det = (y[1] - y[2]) * (x[0] - x[2]) + (x[2] - x[1]) * (y[0] - y[2])
        if abs(det) < 1e-12:
            continue
        w0 = ((y[1] - y[2]) * (Xg - x[2]) + (x[2] - x[1]) * (Yg - y[2])) / det
        w1 = ((y[2] - y[0]) * (Xg - x[2]) + (x[0] - x[2]) * (Yg - y[2])) / det
        Di = w0 * d[0] + w1 * d[1] + (1 - w0 - w1) * d[2]
        mask = (w0 >= -1e-9) & (w1 >= -1e-9) & (w0 + w1 <= 1 + 1e-9) & (Di > zbuf[ja:jb, ia:ib])
        if not mask.any():
            continue
        sub = img[ja:jb, ia:ib]
        color = colors[i] if flat else np.clip(colors[i] * shade[i], 0, 1)
        sub[mask] = alpha * color + (1 - alpha) * sub[mask]
        if alpha >= 1:
            zbuf[ja:jb, ia:ib][mask] = Di[mask]


def wire(state: dict, p0, p1, color, dashed=True, tol=0.006) -> None:
    """画一条线段(屏幕坐标 + 深度), 只在没被更靠前的面挡住的像素落笔(虚线), 用来画"没被遮挡的"碰撞盒棱。"""
    n = int(max(abs(p1[0] - p0[0]), abs(p1[1] - p0[1])) * 2) + 1
    for i in range(n + 1):
        if dashed and (i // 3) % 2:
            continue
        t = i / n
        x, y, d = (p0[k] + t * (p1[k] - p0[k]) for k in range(3))
        ix, iy = int(x), int(y)
        if 0 <= ix < state["W"] and 0 <= iy < state["H"] and d >= state["zbuf"][iy, ix] - tol:
            state["img"][iy, ix] = color


def box_edges(lo, hi) -> tuple[np.ndarray, list[tuple[int, int]]]:
    c = corners_of(np.asarray(lo, dtype=float), np.asarray(hi, dtype=float))
    return c, [(i, j) for i in range(8) for j in range(i + 1, 8) if bin(i ^ j).count("1") == 1]


def save_png(path: Path, img: np.ndarray, texts: list[tuple[float, float, str, int, str]]) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    H, W = img.shape[:2]
    fig = plt.figure(figsize=(W / 100, H / 100), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.imshow(np.clip(img, 0, 1), interpolation="nearest")
    ax.set_xlim(0, W)
    ax.set_ylim(H, 0)
    ax.axis("off")
    for x, y, s, size, color in texts:
        ax.text(x, y, s, fontsize=size, color=color, ha="left", va="top", family="DejaVu Sans")
    fig.savefig(path, dpi=100)
    plt.close(fig)


def diffuse_rgb(text: str) -> np.ndarray:
    return np.array([float(v) for v in text.split()[:3]])


def scene_triangles(only: str | None = None) -> tuple[list[tuple[str, np.ndarray, np.ndarray]], dict]:
    """world 里每个网格 visual -> (部件名, 世界系三角形 (F,3,3), 颜色 (F,3)); only 给出家具 id 时只取这一件。"""
    root = ET.fromstring(WORLD.read_text())
    cache: dict[Path, tuple] = {}
    out = []
    for mdl in root.iter("model"):
        if only and mdl.get("name") != only:
            continue
        mpos, myaw = pose6(mdl.findtext("pose"))
        for v in mdl.iter("visual"):
            uri = v.findtext("geometry/mesh/uri")
            if not uri:
                continue
            p = resolve_uri(uri)
            if p not in cache:
                cache[p] = load_obj(p)
            V, _, F, _ = cache[p]
            t = (mpos + rot_z(V, myaw))[F]
            out.append((v.get("name"), t, np.repeat(diffuse_rgb(v.findtext("material/diffuse"))[None, :], len(t), axis=0)))
    return out, cache


def preview_furniture(rows: list[dict], out_dir: Path, W=1000, H=800) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    for row in rows:
        fid = row["id"]
        d = M.designs()[fid]
        tris, _ = scene_triangles(only=fid)  # 世界系里 pose 就是 home.world 的; 相机按家具的"正面"选机位
        r, u, c = camera_basis({"ny": 0.0, "py": 180.0, "px": 90.0, "nx": -90.0}[d.front] + 35.0, 28.0)
        lo, hi = row["cbox"][[0, 2, 4]], row["cbox"][[1, 3, 5]]
        state = fit(corners_of(lo, hi), r, u, c, W, H, 60)
        state["img"][:] = (0.97, 0.975, 0.985)
        P = np.concatenate([to_screen(t, state, r, u, c) for _, t, _ in tris])
        raster(np.concatenate([t for _, t, _ in tris]), P, np.concatenate([c_ for _, _, c_ in tris]), state)
        # 碰撞盒虚线: 只画没被网格挡住的棱(网格与碰撞盒平齐, 所以看得见的棱就是"贴着"的证明)
        bc, edges = box_edges(lo, hi)
        bp = to_screen(bc, state, r, u, c)
        for i, j in edges:
            wire(state, bp[i], bp[j], (0.15, 0.15, 0.15))
        side = ("+" if d.front[0] == "p" else "-") + d.front[1]
        texts = [(18, 12, f"{fid}  LxLyH={d.Lx:.2f}x{d.Ly:.2f}x{d.H:.2f} m", 13, "black"),
                 (18, 32, f"{row['parts']} parts, {row['tris']} triangles; origin = collision-box centre, Z up; camera from the {side} side;"
                          " dashed = collision box (mesh flush with it)", 10, "#333333"),
                 (18, 48, "static preview of the shipped OBJ files with home.world materials (numpy z-buffer); not a Gazebo render", 10, "#777777")]
        save_png(out_dir / f"{fid}.png", state["img"], texts)
        print(f"[INFO] 预览图 -> {out_dir / f'{fid}.png'}")


def preview_scene(rows: list[dict], path: Path, W=1400, H=1000) -> None:
    tris, _ = scene_triangles()
    r, u, c = camera_basis(-38.0, 50.0)  # 相机在西南上方: 客厅在前, 卧室在隔墙后面
    w, d, h = L.ROOM["width"], L.ROOM["depth"], L.ROOM["wall_height"]
    state = fit(corners_of(np.array([-0.3, -0.3, 0.0]), np.array([w + 0.3, d + 0.3, h])), r, u, c, W, H, 30)
    floor_w = np.array([[[0, 0, 0], [w, 0, 0], [w, d, 0]], [[0, 0, 0], [w, d, 0], [0, d, 0]]], dtype=float)
    raster(floor_w, to_screen(floor_w, state, r, u, c), np.tile([0.93, 0.91, 0.86], (2, 1)), state, flat=True)
    world = np.concatenate([t for _, t, _ in tris])
    raster(world, to_screen(world, state, r, u, c), np.concatenate([c_ for _, _, c_ in tris]), state)
    # 墙: 剖切视图。离相机远的外墙(北 / 东)不透明地画上; 近处的墙(南 / 西)不画; 隔墙半透明(它总是挡着某一侧的家具)
    quads = [(0, 1, 3, 2), (4, 5, 7, 6), (0, 1, 5, 4), (2, 3, 7, 6), (0, 2, 6, 4), (1, 3, 7, 5)]
    mid = c @ np.array([w / 2, d / 2, 0.0])
    for i, b in enumerate(L.obstacle_boxes()[:6]):
        cs, _ = box_edges(np.array([b[0], b[2], 0.0]), np.array([b[1], b[3], h]))
        walls = np.array([[cs[a], cs[bb], cs[d]] for a, bb, cc, d in quads] + [[cs[bb], cs[cc], cs[d]] for a, bb, cc, d in quads])  # 每面拆两个三角形
        near = c @ cs.mean(axis=0) > mid  # 离相机比户型中心近 = 挡在前面
        if near and i < 4:
            continue  # 近处的外墙(相机在户型外面, 南 / 西墙)不画
        col = np.tile([0.78, 0.77, 0.74], (len(walls), 1))
        raster(walls, to_screen(walls, state, r, u, c), col, state, flat=True, alpha=0.25 if i >= 4 else 1.0)  # 隔墙总是半透明
    texts = [(16, 12, "home.world furniture meshes, orthographic iso view from the south-west (numpy z-buffer; static preview, not a Gazebo render);"
                      " walls translucent", 11, "black"),
             (16, 30, "dashed boxes = unchanged collision boxes; label: id triangles", 10, "#333333")]
    for row in rows:
        lo, hi = row["cbox"][[0, 2, 4]], row["cbox"][[1, 3, 5]]
        bc, edges = box_edges(lo, hi)
        bp = to_screen(bc, state, r, u, c)
        for i, j in edges:
            wire(state, bp[i], bp[j], (0.1, 0.1, 0.1))
        top = to_screen(np.array([[(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, hi[2]]]), state, r, u, c)[0]
        texts.append((float(top[0]) + 4, float(top[1]) - 4, f"{row['id']} {row['tris']}", 10, "black"))
    path.parent.mkdir(parents=True, exist_ok=True)
    save_png(path, state["img"], texts)
    print(f"[INFO] 场景预览图 -> {path}")


# ---------- 输出 ----------
def rng3(lo, hi) -> str:
    return f"[{lo[0]:.3f}, {hi[0]:.3f}] × [{lo[1]:.3f}, {hi[1]:.3f}] × [{lo[2]:.3f}, {hi[2]:.3f}]"


def markdown(log, rows, world_bytes: int) -> str:
    now = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    n_fail = sum(1 for ok, _ in log if not ok)
    out = ["# 家具网格检查 · cloud", "",
           "- 检查时间: " + now + "(ISO 8601)",
           "- 环境: z.ai 云端沙箱(无 ROS 2 / Gazebo): 离线静态检查 world 文本与 OBJ 顶点, **未在 Gazebo 里运行过**",
           f"- 输入: worlds/home.world(精细版, {world_bytes / 1024:.1f} KB), models/home_furniture/meshes/*.obj(sculta-3d {M.SCULTA_VERSION} 离线生成)",
           "- 命令: `python3 tools/sculta_models.py && python3 tools/build_home_world.py --skip-asset-check && python3 tools/check_models.py`",
           "- 约束: 部件并集包围盒 ⊆ 碰撞盒(外凸 ≤ 0.01 mm); X/Y 内缩 ≤ 10 mm; 靠墙 / 靠地面平齐 ≤ 1 mm; 高度不超碰撞盒; "
           f"单件 ≤ {PER_FURNITURE_TRI_BUDGET} 三角形, 合计 ≤ {TOTAL_TRI_BUDGET}", ""]
    out += [f"[{'PASS' if ok else 'FAIL'}] {msg}" for ok, msg in log]
    out += ["", f"结果: {'全部通过' if not n_fail else f'{n_fail} 项失败'}({len(log)} 项)", "", "## 每件家具", "",
            "| 家具 | 部件数 | 三角形数 | 碰撞盒(世界系, m) | 网格包围盒并集(世界系, m) | 最大外凸 (mm) | 最大内缩 X/Y (mm) | 结果 |",
            "|---|---|---|---|---|---|---|---|"]
    for r in rows:
        out.append(f"| {r['id']} {r['name']} | {r['parts']} | {r['tris']} | {rng3(r['cbox'][[0, 2, 4]], r['cbox'][[1, 3, 5]])} | {rng3(r['lo'], r['hi'])} | "
                   f"{r['exceed'] * 1000:.2f} | {r['inset'] * 1000:.1f} | {'PASS' if r['ok'] else 'FAIL'} |")
    total = sum(r["tris"] for r in rows)
    out += ["", f"合计: {len(rows)} 件家具, {sum(r['parts'] for r in rows)} 个网格 visual, {total} 个三角形; "
           "普通家用床视觉来自 home_furniture 网格, 可抓取物 / ArUco 板 / 老人模型 / 墙 / 地面未动", "",
           "## 每个部件(包围盒相对“地面上的碰撞盒中心”, m)", "",
            "| 网格 | 三角形数 | 包围盒(模型系, m) | 颜色 diffuse |", "|---|---|---|---|"]
    for r in rows:
        for p in r["parts_detail"]:
            out.append(f"| {p['name']} | {p['tris']} | {rng3(p['lo'] - r['centre'], p['hi'] - r['centre'])} | {p['diffuse']} |")
    out.append("")
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser(description="检查 home.world 家具网格(包围盒 / 三角形预算)")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="markdown 表写到哪(默认 docs/evidence/models_cloud.txt; - 为只打到终端)")
    ap.add_argument("--preview-dir", help="另外给每件家具出一张预览 PNG")
    ap.add_argument("--scene-png", help="另外出一张整体等轴测场景 PNG")
    args = ap.parse_args()
    import build_home_world as B
    # 方块版对照文本只含路径、不依赖资产; 没装 Gazebo 的机器上关掉骨骼动画文件检查
    log, rows = run_checks(WORLD.read_text(), B.build(plain=True, check_assets=Path(L.ACTOR_SKIN).exists()))
    for ok, msg in log:
        print(f"[{'PASS' if ok else 'FAIL'}] {msg}")
    n_fail = sum(1 for ok, _ in log if not ok)
    print(f"\n结果: {'全部通过' if not n_fail else f'{n_fail} 项失败'}({len(log)} 项); 合计 {sum(r['tris'] for r in rows)} 三角形")
    if n_fail == 0 and (args.preview_dir or args.scene_png):
        if args.preview_dir:
            preview_furniture(rows, Path(args.preview_dir))
        if args.scene_png:
            preview_scene(rows, Path(args.scene_png))
    if args.out != "-":
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(markdown(log, rows, len(WORLD.read_bytes())))
        print(f"markdown 表 -> {out}")
    return 1 if n_fail else 0


if __name__ == "__main__":
    sys.exit(main())
