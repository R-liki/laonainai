"""家具的"精细视觉网格"生成管线: 只换 Gazebo 场景里家具的外观, 物理(碰撞盒)一律不动。

    python3 tools/sculta_models.py            # 生成 / 更新 models/home_furniture/ 下的 OBJ + model.config + model.sdf(幂等)
    python3 tools/sculta_models.py --check    # 只校验、不生成、不调 npx: 文件齐全、脚本未过期、包围盒、三角形预算

做法: 每件家具一段 Sculta-Pipe 脚本(声明式, Z-up, 米), 用 `npx -y sculta-3d eval --strict --scene` 一次性导出
该家具的全部部件到一个临时 OBJ(按 `o <部件名>` 分组), 再由本脚本后处理:
  - 多边形面全部三角化(Gazebo Classic 对 OBJ 的多边形面只做凸多边形扇形三角化, 这里事先拆好、不留歧义)
  - 绕向校验(有符号体积 > 0, 面法线与顶点法线同向)
  - 坐标统一成"米、Z-up、原点 = 碰撞盒中心"(sculta 原始导出实测已是 Z-up, 这里按实测把 z 平移 -H/2)
  - 每个部件写成一个 OBJ: models/home_furniture/meshes/<家具>_<部件>.obj, 一种颜色一个文件(对应 world 里一个 <visual>)
运行场景不需要 sculta: 工具只用于离线生成, 仓库里提交的是生成好的 OBJ。
"""
from __future__ import annotations

import argparse
import hashlib
import math
import random
import subprocess
import sys
import tempfile
from pathlib import Path

import home_layout as L

ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = ROOT / "home_care_ws/src/home_care_gazebo/models/home_furniture"
MESH_DIR = MODEL_DIR / "meshes"

SCULTA_VERSION = "0.6.0"  # npm 实测版本; 钉死保证可复现(npx 只下载这一个包, 它没有依赖)
SCULTA_LICENSE = "MIT"  # 实测: 该包的 package.json license 字段、LICENSE 文件与 GitHub main 的 LICENSE 都是 MIT(登记在 docs/CREDITS.md)
SCULTA_CMD = ["npx", "-y", f"sculta-3d@{SCULTA_VERSION}"]

# 硬约束: 三角形预算、视觉网格不得超出碰撞盒
TOTAL_TRI_BUDGET = 25_000
PER_FURNITURE_TRI_BUDGET = 4_000
XY_INSET_MAX = 0.01  # X/Y 向允许的内缩误差 <= 1 cm
EXCEED_TOL = 1e-5  # "不得超出"的数值容差(顶点写到 1 µm, 这里放宽到 0.01 mm)
FLOOR_TOL = 0.001  # 靠地的面保持平齐: <= 1 mm

# sculta 原始 OBJ 的坐标系(实测: 文件头 "# up: Z", box() 以原点为中心)。建模脚本里 z=0 是地面、x/y 以碰撞盒中心为原点,
# 后处理时 z 平移 -H/2 使"原点 = 碰撞盒中心"(与 home.world 里家具模型的 pose 一致, visual 不再加 pose)。
AXIS_MAP = ("x", "y", "z")  # 输出 (x, y, z) <- 原始的哪一轴; 恒等映射, 留作以后 sculta 改默认坐标时只改这里

FURNITURE_WITHOUT_MESH: set[str] = set()  # 所有家具(含家用床)均由 Sculta 生成精细网格


# ---------- 写 Sculta-Pipe 的小工具 ----------
def q(v: float) -> str:
    """脚本里的数字: 最多 6 位小数(1 µm)、去掉尾零; 位数不够会在 move 的中心坐标上引入偏差, 让部件超出碰撞盒。"""
    s = f"{v:.6f}".rstrip("0").rstrip(".")
    return "0" if s in ("", "-0", "-") else s


def box3(x0: float, x1: float, y0: float, y1: float, z0: float, z1: float, bev: str = "") -> str:
    """按范围给一个长方体。bev: 可选的 bevel 参数, 如 "top_rim, 0.006"(只倒顶边, 外轮廓不变)。"""
    s = f"box({q(x1 - x0)}, {q(y1 - y0)}, {q(z1 - z0)})"
    if bev:
        s += f" | bevel({bev})"
    return f"{s} | move({q((x0 + x1) / 2)}, {q((y0 + y1) / 2)}, {q((z0 + z1) / 2)})"


def cyl_z(r: float, z0: float, z1: float, x: float = 0.0, y: float = 0.0, segs: int = 12) -> str:
    return f"cyl({q(r)}, {q(z1 - z0)}, segs={segs}) | move({q(x)}, {q(y)}, {q((z0 + z1) / 2)})"


def cyl_x(r: float, x0: float, x1: float, y: float = 0.0, z: float = 0.0, segs: int = 8) -> str:
    """沿 x 轴的细圆柱(龙头出水管), (y, z) 是轴心。"""
    return f"cyl({q(r)}, {q(x1 - x0)}, segs={segs}, axis=\"x\") | move({q((x0 + x1) / 2)}, {q(y)}, {q(z)})"


def recessed_handle(panel: str, axis: str, face: float, center: dict[str, float], along: str, length: float = 0.10) -> tuple[str, str]:
    """在门板 / 抽屉面板的外侧面上挖一条凹槽, 并在槽里放一根金属条(拉手)。

    拉手不能突出碰撞盒, 所以做成"凹槽 + 槽内金属条": 金属条前脸比面板面缩进 1.5 mm。
    axis: 外法向轴('x' / 'y'); face: 外侧面的坐标(带符号); center: 拉手中心的 {x, y, z};
    along: 拉手长度方向('x' / 'y' / 'z')。返回 (带槽面板的表达式, 金属条的表达式)。
    """
    s = 1.0 if face > 0 else -1.0  # 外法向符号

    def make(depth_in: float, depth_out: float, cross: float, ln: float) -> str:
        def rng(a: str) -> tuple[float, float]:
            if a == along:
                return center[a] - ln / 2, center[a] + ln / 2
            if a == axis:
                return min(face - s * depth_in, face + s * depth_out), max(face - s * depth_in, face + s * depth_out)
            return center[a] - cross, center[a] + cross
        return box3(*rng("x"), *rng("y"), *rng("z"))

    groove = make(0.012, 0.0005, 0.006, length)  # 槽: 向内 12 mm, 向外多挖 0.5 mm 保证开口
    bar = make(0.0115, -0.0015, 0.004, length - 0.004)  # 条: 面板内 1.5–11.5 mm
    return f"{panel} | cut({groove})", bar


def tint(rgb, k: float) -> tuple[float, float, float]:
    """向白色(k > 0)或黑色(k < 0)混一点, 给同一家具配色用。"""
    t = (1.0, 1.0, 1.0) if k >= 0 else (0.0, 0.0, 0.0)
    a = abs(k)
    return tuple(round(c * (1 - a) + t[i] * a, 3) for i, c in enumerate(rgb))


WOOD_DARK = (0.33, 0.22, 0.13)
METAL = ((0.72, 0.73, 0.75), 0.35)  # 金属色 + 高光强度


class Design:
    """一件家具: Sculta 脚本 + 部件表(部件名 -> (rgb, specular, 导出组名)) + 预览用的"正面"方向。"""

    def __init__(self, fid: str, front: str):
        f = L.furniture(fid)
        x0, x1, y0, y1 = f["box"]
        self.id = fid
        self.Lx, self.Ly, self.H = x1 - x0, y1 - y0, f["height"]
        self.base_rgb = tuple(float(v) for v in f["color"].split()[:3])
        self.front = front  # 预览时相机所在的一侧, 如 'py' = +y 侧
        self.lines: list[str] = []
        self.parts: dict[str, tuple[tuple[float, float, float], float, list[str]]] = {}  # 部件 -> (rgb, specular, 导出组名)

    def raw(self, stmt: str) -> None:
        """一条中间语句(名字以 _ 开头的辅助体不会被导出)。"""
        self.lines.append(stmt)

    def emit(self, part: str, exprs, rgb, specular: float = 0.0) -> None:
        """登记一个部件: exprs 是一个表达式, 或几个表达式(各成为一个导出组, 导出后合并成一个部件 / 一个 OBJ)。"""
        if isinstance(exprs, str):
            exprs = [exprs]
        raw_names = []
        for k, expr in enumerate(exprs):
            raw_name = part if len(exprs) == 1 else f"{part}_{k}"
            self.lines.append(f"{raw_name} = {expr}")
            raw_names.append(raw_name)
        self.parts[part] = (rgb, specular, raw_names)

    def name(self, part: str) -> str:
        return f"{self.id}_{part}"

    def script(self) -> str:
        head = f"# laonainai {self.id}: Lx={q(self.Lx)} Ly={q(self.Ly)} H={q(self.H)} (z=0 地面, x/y 以碰撞盒中心为原点)"
        return "\n".join([head] + self.lines) + "\n"


def d_sofa(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 正面 -y(朝南), 靠背 +y
    leg_w, leg_h = 0.05, 0.08
    base_z0, base_z1 = 0.06, 0.38  # 底座: 上表面 0.38, 座垫坐在上面
    back_t, arm_w, arm_top = 0.14, 0.14, 0.62
    lx, ly = hl - 0.07, hw - 0.07
    d.emit("legs", [box3(x - leg_w / 2, x + leg_w / 2, y - leg_w / 2, y + leg_w / 2, 0, leg_h)
                    for x, y in ((-lx, -ly), (lx, -ly), (-lx, ly), (lx, ly), (0, -ly), (0, ly))], WOOD_DARK)
    d.raw(f"_base = {box3(-hl, hl, -hw, hw, base_z0, base_z1)}")
    d.raw(f"_back = {box3(-hl, hl, hw - back_t, hw, base_z1 - 0.01, h, 'top_rim, 0.03, segs=2')}")
    d.raw(f"_arm0 = {box3(-hl, -hl + arm_w, -hw, hw, base_z1 - 0.01, arm_top, 'top_rim, 0.03, segs=2')}")
    d.raw(f"_arm1 = {box3(hl - arm_w, hl, -hw, hw, base_z1 - 0.01, arm_top, 'top_rim, 0.03, segs=2')}")
    d.emit("frame", "_base | add(_back) | add(_arm0) | add(_arm1)", d.base_rgb)
    inner = d.Lx - 2 * arm_w
    gap, edge = 0.012, 0.015  # 座垫之间 1.2 cm, 座垫到扶手 1.5 cm
    w = (inner - 2 * edge - 2 * gap) / 3
    cush_x = [-hl + arm_w + edge + w / 2 + k * (w + gap) for k in range(3)]
    y_front, y_back = -hw + 0.03, hw - back_t - 0.02
    d.emit("cushions", [box3(x - w / 2, x + w / 2, y_front, y_back, base_z1 - 0.02, base_z1 + 0.10, "all, 0.03, segs=2") for x in cush_x],
           tint(d.base_rgb, 0.2))
    d.emit("back_cushions", [box3(x - w / 2, x + w / 2, hw - back_t - 0.095, hw - back_t + 0.005, 0.46, 0.72, "all, 0.025, segs=2") for x in cush_x],
           tint(d.base_rgb, 0.2))


def d_coffee_table(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H
    top_t, apron_h, leg = 0.04, 0.075, 0.05
    d.raw(f"_top = {box3(-hl, hl, -hw, hw, h - top_t, h, 'top_rim, 0.008')}")  # 桌面顶 = 碰撞盒顶(物品放在 0.62 m)
    d.raw(f"_apron = {box3(-hl + 0.06, hl - 0.06, -hw + 0.06, hw - 0.06, h - top_t - apron_h + 0.005, h - top_t + 0.005)}")
    d.emit("top", "_top | add(_apron)", d.base_rgb)
    d.emit("legs", [box3(x - leg / 2, x + leg / 2, y - leg / 2, y + leg / 2, 0, h - top_t - apron_h + 0.03)
                    for x in (-(hl - 0.075), hl - 0.075) for y in (-(hw - 0.075), hw - 0.075)], tint(d.base_rgb, -0.2))


def d_dining_table(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H
    top_t, apron_h, leg = 0.035, 0.07, 0.045
    d.raw(f"_top = {box3(-hl, hl, -hw, hw, h - top_t, h, 'top_rim, 0.008')}")
    d.raw(f"_apron = {box3(-hl + 0.07, hl - 0.07, -hw + 0.07, hw - 0.07, h - top_t - apron_h, h - top_t + 0.005)}")
    d.emit("top", "_top | add(_apron)", d.base_rgb)
    d.emit("legs", [box3(x - leg / 2, x + leg / 2, y - leg / 2, y + leg / 2, 0, h - top_t - apron_h + 0.03)
                    for x in (-(hl - 0.06), hl - 0.06) for y in (-(hw - 0.06), hw - 0.06)], tint(d.base_rgb, -0.25))


def d_tv_cabinet(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 正面 +y(朝北, 对着沙发), 背面朝南墙; 碰撞盒只有 0.5 m 高, 不放电视
    plinth_z, top_t, door_t = 0.05, 0.03, 0.018
    d.raw(f"_plinth = {box3(-hl + 0.04, hl - 0.04, -hw + 0.02, hw - 0.02, 0, plinth_z)}")
    d.raw(f"_carcass = {box3(-hl, hl, -hw, hw - door_t + 0.0005, plinth_z - 0.005, h - top_t + 0.005)}")
    d.emit("body", "_plinth | add(_carcass)", d.base_rgb)
    d.emit("top", box3(-hl, hl, -hw, hw, h - top_t, h, "top_rim, 0.006"), tint(d.base_rgb, -0.25))
    dw, gap, dz0, dz1 = 0.875, 0.006, 0.08, 0.44
    doors, handles = [], []
    for sx in (-1, 1):
        cx = sx * (gap / 2 + dw / 2)
        panel, bar = recessed_handle(box3(cx - dw / 2, cx + dw / 2, hw - door_t, hw, dz0, dz1),
                                    "y", hw, {"x": sx * 0.063, "y": hw, "z": 0.40}, "x")
        doors.append(panel)
        handles.append(bar)
    d.emit("doors", doors, tint(d.base_rgb, 0.18))
    d.emit("handles", handles, METAL[0], METAL[1])


def d_nightstand(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 抽屉面 -y(朝南, P3 的相机看得到), 顶面 = 0.55(药盒放在上面)
    leg, door_t = 0.04, 0.018
    d.emit("legs", [box3(x - leg / 2, x + leg / 2, y - leg / 2, y + leg / 2, 0, 0.07)
                    for x in (-(hl - 0.055), hl - 0.055) for y in (-(hw - 0.055), hw - 0.055)], WOOD_DARK)
    d.emit("body", box3(-hl, hl, -hw + door_t - 0.0005, hw, 0.06, h), d.base_rgb)
    drawers, handles = [], []
    for z0, z1 in ((0.09, 0.29), (0.31, 0.51)):
        panel, bar = recessed_handle(box3(-0.195, 0.195, -hw, -hw + door_t, z0, z1),
                                    "y", -hw, {"x": 0.0, "y": -hw, "z": (z0 + z1) / 2}, "x")
        drawers.append(panel)
        handles.append(bar)
    d.emit("drawers", drawers, tint(d.base_rgb, 0.12))
    d.emit("handles", handles, METAL[0], METAL[1])


def d_sideboard(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 正面 +y, 背面朝南墙
    plinth_z, top_t, door_t = 0.06, 0.035, 0.018
    d.raw(f"_plinth = {box3(-hl + 0.04, hl - 0.04, -hw + 0.02, hw - 0.02, 0, plinth_z)}")
    d.raw(f"_carcass = {box3(-hl, hl, -hw, hw - door_t + 0.0005, plinth_z - 0.005, h - top_t + 0.005)}")
    d.emit("body", "_plinth | add(_carcass)", d.base_rgb)
    d.emit("top", box3(-hl, hl, -hw, hw, h - top_t, h, "top_rim, 0.006"), tint(d.base_rgb, -0.25))
    dw, gap, dz0, dz1 = 0.38, 0.008, 0.10, 0.70
    doors, handles = [], []
    for sx in (-1, 1):
        cx = sx * (gap / 2 + dw / 2)
        panel, bar = recessed_handle(box3(cx - dw / 2, cx + dw / 2, hw - door_t, hw, dz0, dz1),
                                    "y", hw, {"x": sx * 0.03, "y": hw, "z": 0.52}, "z")
        doors.append(panel)
        handles.append(bar)
    d.emit("doors", doors, tint(d.base_rgb, 0.18))
    d.emit("handles", handles, METAL[0], METAL[1])


def d_kitchen_counter(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 沿西墙, 正面 +x, 靠墙 -x; 碰撞盒只有 0.9 m 高, 龙头做矮的、不超轮廓
    toe_h, top_z0, door_t, sink_wall, sink_depth = 0.10, 0.72, 0.015, 0.003, 0.045
    top_z1 = h - 0.12  # 台面板顶 0.78 m(比碰撞盒顶低 12 cm, 留给龙头)
    sink_z0 = top_z1 - sink_depth  # 水槽开口的底
    d.emit("toe", box3(-hl, hl - 0.08, -hw + 0.02, hw - 0.02, 0, toe_h), (0.22, 0.22, 0.23))
    d.emit("body", box3(-hl, hl - door_t + 0.0005, -hw, hw, toe_h - 0.005, top_z0 + 0.005), d.base_rgb)
    door_pitch, door_w, dz0, dz1 = 0.45, 0.44, 0.13, 0.69
    doors, handles = [], []
    for k in range(4):
        cy = -hw + door_pitch / 2 + k * door_pitch
        panel, bar = recessed_handle(box3(hl - door_t, hl, cy - door_w / 2, cy + door_w / 2, dz0, dz1),
                                    "x", hl, {"x": hl, "y": cy - 0.19, "z": 0.60}, "z", 0.14)
        doors.append(panel)
        handles.append(bar)
    d.emit("doors", doors, (0.90, 0.90, 0.88))
    d.emit("handles", handles, METAL[0], METAL[1])
    sx0, sx1, sy0, sy1 = -0.18, 0.22, -0.18, 0.18  # 水槽开口(从台面上 boolean 挖出)
    d.emit("top", f"{box3(-hl, hl, -hw, hw, top_z0, top_z1, 'top_rim, 0.005')} | cut({box3(sx0, sx1, sy0, sy1, sink_z0, top_z1 + 0.001)})",
           (0.80, 0.80, 0.78))
    # 水槽: 薄壁开口盒(壁 3 mm), 外廓比开口小 0.2 mm 避免与开口的面重合
    basin = (f"box({q(sx1 - sx0 - 0.0004)}, {q(sy1 - sy0 - 0.0004)}, {q(sink_depth)}) | "
             f"cut(box({q(sx1 - sx0 - 2 * sink_wall - 0.0004)}, {q(sy1 - sy0 - 2 * sink_wall - 0.0004)}, 0.05, z0={q(sink_wall)}))")
    d.emit("basin", f"{basin} | move({q((sx0 + sx1) / 2)}, {q((sy0 + sy1) / 2)}, {q((sink_z0 + top_z1) / 2)})",
           (0.70, 0.72, 0.74), 0.35)
    # 龙头: 立柱 + 出水横管 + 出水口, 三段细圆柱互相穿插, 不做实体并(避免曲面布尔), 导出后合并成一个部件
    d.emit("faucet", [cyl_z(0.014, top_z1 - 0.003, h - 0.005, -0.25, 0.0, 12),
                      cyl_x(0.010, -0.25, -0.09, 0.0, 0.875, 8),
                      cyl_z(0.009, 0.853, 0.883, -0.09, 0.0, 8)], METAL[0], METAL[1])


def d_bookshelf(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 背板 -y(朝南墙), 开口 +y
    t, back_t, shelf_t = 0.02, 0.01, 0.018
    inner_x0, inner_x1 = -hl + t - 0.002, hl - t + 0.002
    back_y1 = -hw + back_t
    d.raw(f"_b0 = {box3(-hl, hl, -hw, hw, 0, t)}")  # 底板(落地)
    d.raw(f"_b1 = {box3(-hl, hl, -hw, hw, h - t, h)}")  # 顶板
    d.raw(f"_b2 = {box3(-hl, -hl + t, -hw, hw, t - 0.001, h - t + 0.001)}")  # 侧板
    d.raw(f"_b3 = {box3(hl - t, hl, -hw, hw, t - 0.001, h - t + 0.001)}")
    d.raw(f"_b4 = {box3(inner_x0, inner_x1, -hw, back_y1, t - 0.001, h - t + 0.001)}")  # 背板
    shelf_z = (0.31, 0.60, 0.89)
    for i, z in enumerate(shelf_z):
        d.raw(f"_b{5 + i} = {box3(inner_x0, inner_x1, back_y1 - 0.002, hw - 0.01, z - shelf_t / 2, z + shelf_t / 2)}")
    d.emit("frame", "_b0" + "".join(f" | add(_b{i})" for i in range(1, 5 + len(shelf_z))), d.base_rgb)
    # 书: 每层一排, 宽度 / 高度 / 间隙用固定种子生成(可复现), 4 种封面色各并成一个部件
    rng = random.Random(20270102)
    colors = {"books_a": (0.72, 0.20, 0.17), "books_b": (0.20, 0.34, 0.62), "books_c": (0.82, 0.62, 0.24), "books_d": (0.24, 0.48, 0.33)}
    books: dict[str, list[str]] = {k: [] for k in colors}
    compartments = [(t, shelf_z[0] - shelf_t / 2), (shelf_z[0] + shelf_t / 2, shelf_z[1] - shelf_t / 2),
                    (shelf_z[1] + shelf_t / 2, shelf_z[2] - shelf_t / 2), (shelf_z[2] + shelf_t / 2, h - t)]
    for zf, zc in compartments:
        x = inner_x0 + 0.012
        limit = inner_x1 - (0.30 if len(compartments) else 0.0)  # 右侧留一段空格
        while True:
            w = rng.uniform(0.024, 0.045)
            if x + w > limit:
                break
            bh = min(rng.uniform(0.19, 0.26), zc - zf - 0.025)
            dep = rng.uniform(0.15, 0.18)
            books[rng.choice(list(colors))].append(box3(x, x + w, back_y1 + 0.005, back_y1 + 0.005 + dep, zf, zf + bh))
            x += w + rng.choice([0.0, 0.0, 0.003, 0.006])
    # 右侧空位: 第 2、4 层各放一小摞平放的书(3 本, 稍微错开)
    for (zf, zc), n in zip(compartments[1::2], (3, 3)):
        z = zf
        for j in range(n):
            th = rng.uniform(0.022, 0.032)
            x0 = limit + rng.uniform(0.02, 0.05)
            k = rng.choice(list(colors))
            books[k].append(box3(x0, x0 + 0.21, back_y1 + 0.02, back_y1 + 0.17, z, z + th))
            z += th
    for k, items in books.items():
        if items:
            d.emit(k, items, colors[k])


def d_charger(d: Design) -> None:
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H  # 正面 +x(机器人 P0 车尾朝它), 斜面朝 +x
    d.emit("base", f"extrude2d([({q(-hl)}, 0), ({q(hl)}, 0), ({q(hl)}, 0.04), ({q(-hl)}, {q(h)})], {q(-hw)}, {q(hw)}, plane=\"xz\")",
           (0.16, 0.42, 0.30))
    low = 0.04
    ang = math.degrees(math.atan2(h - low, d.Lx))  # 斜面倾角(绕 y 轴, +x 端低)
    zc = (h + low) / 2 + 0.004 - 0.006  # 指示条顶面比斜面高 4 mm, 底面嵌进斜面
    d.emit("strip", f"box(0.035, 0.20, 0.012) | rot(0, {q(ang)}, 0) | move(0, 0, {q(zc)})", (0.25, 0.95, 0.45), 0.3)


def d_bed(d: Design) -> None:
    """普通家用双人床 1.5×2.0 m: 木质床架 + 软包床头 + 厚床垫 + 被子 + 双枕 + 床尾搭毯.
    床头在 +y(北), 床尾 -y; 睡眠面约 0.45 m, 碰撞盒高 0.60 m(含低床头板)."""
    hl, hw, h = d.Lx / 2, d.Ly / 2, d.H
    wood = (0.55, 0.38, 0.24)
    d.emit("legs", [box3(x - 0.04, x + 0.04, y - 0.04, y + 0.04, 0, 0.10)
                    for x in (-(hl - 0.08), hl - 0.08) for y in (-(hw - 0.08), hw - 0.08)], WOOD_DARK)
    d.raw(f"_rail0 = {box3(-hl, -hl + 0.07, -hw + 0.05, hw - 0.05, 0.06, 0.30)}")
    d.raw(f"_rail1 = {box3(hl - 0.07, hl, -hw + 0.05, hw - 0.05, 0.06, 0.30)}")
    d.raw(f"_foot = {box3(-hl, hl, -hw, -hw + 0.06, 0.06, 0.34, 'top_rim, 0.015, segs=2')}")
    d.raw(f"_head = {box3(-hl, hl, hw - 0.07, hw, 0.06, h, 'top_rim, 0.03, segs=2')}")
    d.emit("frame", "_rail0 | add(_rail1) | add(_foot) | add(_head)", wood)
    d.emit("mattress", box3(-hl + 0.06, hl - 0.06, -hw + 0.05, hw - 0.07, 0.27, 0.44, "all, 0.035, segs=2"),
           (0.93, 0.92, 0.88))
    d.emit("duvet", box3(-hl + 0.04, hl - 0.04, -hw + 0.03, 0.38, 0.40, 0.50, "all, 0.025, segs=2"), d.base_rgb)
    d.emit("pillows", [box3(-0.58, -0.09, 0.52, 0.88, 0.43, 0.54, "all, 0.035, segs=2"),
                       box3(0.09, 0.58, 0.52, 0.88, 0.43, 0.54, "all, 0.035, segs=2")],
           (0.95, 0.94, 0.91))
    d.emit("blanket", box3(-hl + 0.06, hl - 0.06, -hw + 0.10, -hw + 0.62, 0.495, 0.545, "all, 0.015, segs=2"),
           (0.80, 0.72, 0.62))


# 家具 -> (设计函数, 正面方向)。正面只用于预览图选机位。
DESIGNS = {
    "sofa": (d_sofa, "ny"), "coffee_table": (d_coffee_table, "ny"), "tv_cabinet": (d_tv_cabinet, "py"),
    "charger": (d_charger, "px"), "nightstand": (d_nightstand, "ny"), "bookshelf": (d_bookshelf, "py"),
    "sideboard": (d_sideboard, "py"), "kitchen_counter": (d_kitchen_counter, "px"), "dining_table": (d_dining_table, "ny"),
    "bed": (d_bed, "ny"),
}


def designs() -> dict[str, Design]:
    """按 home_layout.FURNITURE 的顺序给出每件家具的设计。"""
    out: dict[str, Design] = {}
    for f in L.FURNITURE:
        if f["id"] in FURNITURE_WITHOUT_MESH:
            continue
        fn, front = DESIGNS[f["id"]]
        d = Design(f["id"], front)
        fn(d)
        out[f["id"]] = d
    return out


# ---------- OBJ 后处理(纯标准库) ----------
class RawPart:
    def __init__(self, name: str):
        self.name = name
        self.faces: list[list[tuple[int, int]]] = []  # 每个面: [(顶点下标, 法线下标)]


def parse_raw_obj(text: str) -> tuple[list[tuple[float, float, float]], list[tuple[float, float, float]], dict[str, RawPart]]:
    verts: list[tuple[float, float, float]] = []
    norms: list[tuple[float, float, float]] = []
    parts: dict[str, RawPart] = {}
    cur: RawPart | None = None
    for line in text.splitlines():
        if line.startswith("v "):
            x, y, z = line.split()[1:4]
            verts.append((float(x), float(y), float(z)))
        elif line.startswith("vn "):
            x, y, z = line.split()[1:4]
            norms.append((float(x), float(y), float(z)))
        elif line.startswith("o "):
            cur = parts.setdefault(line[2:].strip(), RawPart(line[2:].strip()))
        elif line.startswith("f "):
            if cur is None:
                cur = parts.setdefault("_default", RawPart("_default"))
            face = []
            for tok in line.split()[1:]:  # 形如 "v//vn"(sculta), 也兼容 "v" / "v/vt" / "v/vt/vn"; 下标从 1 起, 负数相对
                bits = tok.split("/")
                v = int(bits[0])
                v = v - 1 if v > 0 else len(verts) + v
                n = -1
                if len(bits) == 3 and bits[2]:
                    n = int(bits[2])
                    n = n - 1 if n > 0 else len(norms) + n
                elif len(bits) == 2 and bits[1] and norms:
                    n = int(bits[1])
                    n = n - 1 if n > 0 else len(norms) + n
                face.append((v, n))
            cur.faces.append(face)
    return verts, norms, parts


def _sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _newell(pts) -> tuple[float, float, float]:
    n = [0.0, 0.0, 0.0]
    for i in range(len(pts)):
        a, b = pts[i], pts[(i + 1) % len(pts)]
        n[0] += (a[1] - b[1]) * (a[2] + b[2])
        n[1] += (a[2] - b[2]) * (a[0] + b[0])
        n[2] += (a[0] - b[0]) * (a[1] + b[1])
    return (n[0], n[1], n[2])


def _tri_area2(a, b, c) -> float:
    """三角形叉积的模(面积的两倍); 共线的三个点为 0。"""
    g = _cross(_sub(b, a), _sub(c, a))
    return math.sqrt(_dot(g, g))


def triangulate(pts) -> list[tuple[int, int, int]]:
    """多边形 -> 三角形下标(保持原绕向)。凸多边形直接扇形拆分, 否则在自身平面内做耳切。

    sculta 的布尔结果里有"带共线顶点"的面(T 形接缝处补的顶点), 扇形拆分会产生面积为 0 的三角形, 这里直接丢掉。
    """
    n = len(pts)
    if n < 3:
        return []
    nrm = _newell(pts)
    ln = math.sqrt(_dot(nrm, nrm))
    if ln < 1e-15:
        return []
    nrm = tuple(c / ln for c in nrm)
    eps = 1e-9
    if all(_dot(_cross(_sub(pts[(i + 1) % n], pts[i]), _sub(pts[(i + 2) % n], pts[(i + 1) % n])), nrm) >= -eps for i in range(n)):
        return [(0, i, i + 1) for i in range(1, n - 1) if _tri_area2(pts[0], pts[i], pts[i + 1]) > 1e-12]
    # 耳切: 投影到与法线垂直的平面(右手系, 多边形在投影里是逆时针)
    ref = (1.0, 0.0, 0.0) if abs(nrm[0]) < 0.9 else (0.0, 1.0, 0.0)
    e1 = _cross(nrm, ref)
    e2 = _cross(nrm, e1)
    e1 = tuple(c / math.sqrt(_dot(e1, e1)) for c in e1)
    e2 = tuple(c / math.sqrt(_dot(e2, e2)) for c in e2)
    p2 = [(_dot(p, e1), _dot(p, e2)) for p in pts]

    def area2(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    def inside(a, b, c, p):
        return area2(a, b, p) >= -1e-12 and area2(b, c, p) >= -1e-12 and area2(c, a, p) >= -1e-12

    idx = list(range(n))
    tris: list[tuple[int, int, int]] = []
    guard = 0
    while len(idx) > 3 and guard < 10 * n:
        guard += 1
        ear = None
        for k in range(len(idx)):
            a, b, c = idx[k - 1], idx[k], idx[(k + 1) % len(idx)]
            if area2(p2[a], p2[b], p2[c]) <= 1e-14:
                continue
            if any(inside(p2[a], p2[b], p2[c], p2[j]) for j in idx if j not in (a, b, c)):
                continue
            ear = k
            break
        if ear is None:  # 退化多边形: 兜底扇形
            return [(idx[0], idx[i], idx[i + 1]) for i in range(1, len(idx) - 1)]
        k = ear
        tris.append((idx[k - 1], idx[k], idx[(k + 1) % len(idx)]))
        idx.pop(k)
    if len(idx) == 3 and _tri_area2(pts[idx[0]], pts[idx[1]], pts[idx[2]]) > 1e-12:
        tris.append(tuple(idx))
    return tris


def fmt(v: float) -> str:
    return "0.000000" if abs(v) < 5e-7 else f"{v:.6f}"


def finalize_part(name: str, verts, norms, raw: list[RawPart], dz: float, script_sha: str, sculta_version: str) -> tuple[str, int]:
    """后处理 + 写出文本: 坐标重排 -> 三角化 -> 绕向校验 -> 平移到"原点 = 碰撞盒中心"。返回 (OBJ 文本, 三角形数)。

    raw 可以含几个导出组(互相穿插、不做实体并的细圆柱等), 这里只是把面拼在一起。
    """
    pick = {"x": 0, "y": 1, "z": 2}
    faces = [face for r in raw for face in r.faces]
    used = sorted({vi for face in faces for vi, _ in face})
    remap = {vi: k for k, vi in enumerate(used)}
    v_out = []
    for vi in used:
        v = verts[vi]
        v_out.append((v[pick[AXIS_MAP[0]]], v[pick[AXIS_MAP[1]]], v[pick[AXIS_MAP[2]]] + dz))
    n_index: dict[tuple[float, float, float], int] = {}
    n_out: list[tuple[float, float, float]] = []
    tris: list[tuple[tuple[int, int], tuple[int, int], tuple[int, int]]] = []
    for face in faces:
        if len(face) < 3:
            continue
        pts = [v_out[remap[vi]] for vi, _ in face]
        for a, b, c in triangulate(pts):
            tri = []
            for k in (a, b, c):
                vi, ni = face[k]
                if ni >= 0:
                    n = norms[ni]
                    n = (n[pick[AXIS_MAP[0]]], n[pick[AXIS_MAP[1]]], n[pick[AXIS_MAP[2]]])
                else:
                    n = _newell([pts[a], pts[b], pts[c]])  # 没给法线就用几何法线
                key = tuple(round(c, 6) + 0.0 for c in n)
                if key not in n_index:
                    n_index[key] = len(n_out)
                    n_out.append(key)
                tri.append((remap[vi], n_index[key]))
            tris.append(tuple(tri))
    # 绕向: 有符号体积必须为正(外法线朝外), 且几何法线与顶点法线同向
    vol = 0.0
    for tri in tris:
        vol += _dot(v_out[tri[0][0]], _cross(v_out[tri[1][0]], v_out[tri[2][0]]))
    flip = vol < 0
    bad = 0
    for tri in tris:
        a, b, c = (v_out[tri[0][0]], v_out[tri[1][0]], v_out[tri[2][0]])
        g = _cross(_sub(b, a), _sub(c, a)) if not flip else _cross(_sub(c, a), _sub(b, a))
        m = tuple(sum(n_out[tri[k][1]][i] for k in range(3)) for i in range(3))
        if _dot(g, m) <= 0:
            bad += 1
    if bad or vol <= 0:
        raise SystemExit(f"{name}: 绕向不一致({bad}/{len(tris)} 个三角形与法线反向, 有符号体积 {vol:.3e}), 拒绝输出")
    lines = [f"# laonainai home_furniture visual mesh - generated by tools/sculta_models.py, do not edit",
             f"# furniture_part={name} sculta-3d={sculta_version} script_sha256={script_sha} triangles={len(tris)}",
             "# units=m up=Z origin=center of collision box (x,y,z); visual has no pose in home.world",
             f"o {name}"]
    lines += [f"v {fmt(v[0])} {fmt(v[1])} {fmt(v[2])}" for v in v_out]
    lines += [f"vn {n[0]:.6f} {n[1]:.6f} {n[2]:.6f}" for n in n_out]
    for tri in tris:
        corners = list(tri)[::-1] if flip else list(tri)
        lines.append("f " + " ".join(f"{vi + 1}//{ni + 1}" for vi, ni in corners))
    return "\n".join(lines) + "\n", len(tris)


def script_sha(script: str) -> str:
    return hashlib.sha256(script.encode()).hexdigest()[:16]


# ---------- model.config / model.sdf ----------
def material_xml(rgb, specular: float) -> str:
    return (f"<material><ambient>{rgb[0]:.2f} {rgb[1]:.2f} {rgb[2]:.2f} 1</ambient><diffuse>{rgb[0]:.2f} {rgb[1]:.2f} {rgb[2]:.2f} 1</diffuse>"
            f"<specular>{specular:.2f} {specular:.2f} {specular:.2f} 1</specular></material>")


def mesh_visual_xml(name: str, rgb, specular: float) -> str:
    return (f"<visual name='{name}'><geometry><mesh><uri>model://home_furniture/meshes/{name}.obj</uri></mesh></geometry>"
            f"{material_xml(rgb, specular)}</visual>")


def model_config_xml() -> str:
    return ("<?xml version='1.0'?>\n<model>\n  <name>home_furniture</name>\n  <version>1.0</version>\n  <sdf version='1.6'>model.sdf</sdf>\n"
            "  <author><name>laonainai</name><email></email></author>\n  <description>\n"
            "Visual meshes of the furniture in home.world (sofa, coffee table, tv cabinet, ...), generated offline by\n"
            "tools/sculta_models.py (sculta-3d " + SCULTA_VERSION + ", " + SCULTA_LICENSE + " licence). Each OBJ is in metres, Z-up, with its\n"
            "origin at the centre of the furniture collision box; home.world references them one <visual> per mesh and keeps\n"
            "its own <collision> boxes. Running the simulation does not need sculta. License notes: docs/CREDITS.md\n"
            "  </description>\n</model>\n")


def model_sdf_xml(designs: dict[str, Design]) -> str:
    """极简模型: 让 GAZEBO_MODEL_PATH 下的 model://home_furniture/meshes/... 可解析。各家具沿 x 排成一行只便于单独查看(无碰撞)。"""
    links = []
    x = 0.0
    for d in designs.values():
        vis = "".join(mesh_visual_xml(d.name(part), rgb, spec) for part, (rgb, spec, _) in sorted(d.parts.items()))
        links.append(f"    <link name='{d.id}'><pose>{x + d.Lx / 2:.3f} 0 {d.H / 2:.3f} 0 0 0</pose>{vis}</link>")
        x += d.Lx + 0.4
    return ("<?xml version='1.0'?>\n<!-- 极简模型: 只为 model://home_furniture/meshes/*.obj 可解析; 家具排成一行仅便于单独查看, 无碰撞。"
            "由 tools/sculta_models.py 生成, 不要手改 -->\n<sdf version='1.6'>\n  <model name='home_furniture'>\n    <static>true</static>\n"
            + "\n".join(links) + "\n  </model>\n</sdf>\n")


# ---------- 读 OBJ(给 --check 用) ----------
def read_obj(path: Path) -> tuple[list[tuple[float, float, float]], int, dict[str, str]]:
    verts, ntri, header = [], 0, {}
    for line in path.read_text().splitlines():
        if line.startswith("v "):
            x, y, z = line.split()[1:4]
            verts.append((float(x), float(y), float(z)))
        elif line.startswith("f "):
            if len(line.split()) != 4:
                raise SystemExit(f"{path.name}: 面不是三角形: {line}")
            ntri += 1
        elif line.startswith("# "):
            for tok in line[2:].split():
                if "=" in tok:
                    k, _, v = tok.partition("=")
                    header[k] = v
    return verts, ntri, header


def bbox(verts) -> tuple[list[float], list[float]]:
    return [min(v[i] for v in verts) for i in range(3)], [max(v[i] for v in verts) for i in range(3)]


def check(designs: dict[str, Design]) -> int:
    """只校验: 每个部件的包围盒落在允许范围、三角形预算、脚本未过期、model.config / model.sdf 为最新。"""
    failures: list[str] = []

    def report(ok: bool, msg: str) -> None:
        print(f"[{'PASS' if ok else 'FAIL'}] {msg}")
        if not ok:
            failures.append(msg)

    total = 0
    for d in designs.values():
        sha = script_sha(d.script())
        n_furniture = 0
        union_lo = [1e9] * 3
        union_hi = [-1e9] * 3
        n_parts = 0
        for part in sorted(d.parts):
            name = d.name(part)
            path = MESH_DIR / f"{name}.obj"
            if not path.exists():
                report(False, f"{name}: 文件不存在")
                continue
            verts, ntri, header = read_obj(path)
            lo, hi = bbox(verts)
            report(header.get("script_sha256") == sha, f"{name}: 脚本未过期(sha {header.get('script_sha256', '?')} vs {sha})")
            report(header.get("triangles") == str(ntri), f"{name}: 头部三角形数 {header.get('triangles')} == 实际 {ntri}")
            hl, hw, h = d.Lx / 2, d.Ly / 2, d.H
            ok = (lo[0] >= -hl - EXCEED_TOL and hi[0] <= hl + EXCEED_TOL and lo[1] >= -hw - EXCEED_TOL and hi[1] <= hw + EXCEED_TOL
                  and lo[2] >= -h - EXCEED_TOL and hi[2] <= h + EXCEED_TOL)
            report(ok, f"{name}: 包围盒 [{lo[0]:.3f},{hi[0]:.3f}]x[{lo[1]:.3f},{hi[1]:.3f}]x[{lo[2]:.3f},{hi[2]:.3f}] 在碰撞盒 [-{hl:.3f},{hl:.3f}]x[-{hw:.3f},{hw:.3f}]x[-{h:.3f},{h:.3f}] 内")
            union_lo = [min(a, b) for a, b in zip(union_lo, lo)]
            union_hi = [max(a, b) for a, b in zip(union_hi, hi)]
            total += ntri
            n_furniture += ntri
            n_parts += 1
        if n_parts:
            hl, hw = d.Lx / 2, d.Ly / 2
            report(n_furniture <= PER_FURNITURE_TRI_BUDGET, f"{d.id}: 三角形 {n_furniture} <= {PER_FURNITURE_TRI_BUDGET}")
            inset = [hl - union_hi[0], union_lo[0] + hl, hw - union_hi[1], union_lo[1] + hw]
            report(max(inset) <= XY_INSET_MAX, f"{d.id}: 部件并集 X/Y 内缩最大 {max(inset) * 1000:.1f} mm <= 10 mm")
            report(abs(union_lo[2] + d.H / 2) <= FLOOR_TOL, f"{d.id}: 靠地面平齐(底面离碰撞盒底 {abs(union_lo[2] + d.H / 2) * 1000:.1f} mm <= 1 mm)")
    report(total <= TOTAL_TRI_BUDGET, f"全部家具三角形合计 {total} <= {TOTAL_TRI_BUDGET}")
    for p, want in ((MODEL_DIR / "model.config", model_config_xml()), (MODEL_DIR / "model.sdf", model_sdf_xml(designs))):
        report(p.exists() and p.read_text() == want, f"{p.relative_to(ROOT)} 为最新")
    print(f"\n结果: {'全部通过' if not failures else f'{len(failures)} 项失败'}")
    return 1 if failures else 0


# ---------- 生成 ----------
def write_if_changed(path: Path, text: str) -> bool:
    if path.exists() and path.read_text() == text:
        return False
    path.write_text(text)
    return True


def generate(designs: dict[str, Design], sculta_cmd: list[str]) -> None:
    MESH_DIR.mkdir(parents=True, exist_ok=True)
    expected_files: set[str] = set()
    total = 0
    with tempfile.TemporaryDirectory(prefix="sculta_") as tmp:
        for d in designs.values():
            script = d.script()
            sha = script_sha(script)
            raw = Path(tmp) / f"{d.id}.obj"
            proc = subprocess.run(sculta_cmd + ["eval", "--strict", "--scene", "--out", str(raw), "-"],
                                  input=script, text=True, capture_output=True, check=False)
            if proc.returncode != 0 or not raw.exists():
                raise SystemExit(f"sculta 处理 {d.id} 失败(exit {proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
            if "WARN" in proc.stdout or "WARN" in proc.stderr:
                raise SystemExit(f"sculta 对 {d.id} 有警告, 先修脚本:\n{proc.stdout}")
            verts, norms, parts = parse_raw_obj(raw.read_text())
            got = set(parts)
            want = {raw_name for _, _, raw_names in d.parts.values() for raw_name in raw_names}
            if got != want:
                raise SystemExit(f"{d.id}: 导出部件 {sorted(got)} != 设计部件 {sorted(want)}")
            n_tris = 0
            for part in sorted(d.parts):
                name = d.name(part)
                text, n = finalize_part(name, verts, norms, [parts[r] for r in d.parts[part][2]], -d.H / 2, sha, SCULTA_VERSION)
                write_if_changed(MESH_DIR / f"{name}.obj", text)
                expected_files.add(f"{name}.obj")
                n_tris += n
            total += n_tris
            print(f"[GEN] {d.id}: {len(d.parts)} 个部件, {n_tris} 三角形, 原始顶点 {len(verts)}")
    for stale in sorted(MESH_DIR.glob("*.obj")):
        if stale.name not in expected_files:
            stale.unlink()
            print(f"[GEN] 删除过期网格 {stale.name}")
    write_if_changed(MODEL_DIR / "model.config", model_config_xml())
    write_if_changed(MODEL_DIR / "model.sdf", model_sdf_xml(designs))
    print(f"[GEN] 合计 {total} 三角形(预算 {TOTAL_TRI_BUDGET}), 每件预算 {PER_FURNITURE_TRI_BUDGET}; -> {MESH_DIR.relative_to(ROOT)}/")


def main() -> int:
    ap = argparse.ArgumentParser(description="生成 / 校验家具视觉网格(OBJ)")
    ap.add_argument("--check", action="store_true", help="只校验、不生成、不调 npx")
    ap.add_argument("--sculta", default=" ".join(SCULTA_CMD), help="sculta 命令(默认 npx -y sculta-3d@版本)")
    args = ap.parse_args()
    designs_ = designs()
    for d in designs_.values():
        if len(d.lines) > 4_000:  # sculta 上限 4096 条语句
            raise SystemExit(f"{d.id}: 脚本语句过多({len(d.lines)} 条)")
    if args.check:
        return check(designs_)
    generate(designs_, args.sculta.split())
    return check(designs_)


if __name__ == "__main__":
    sys.exit(main())
