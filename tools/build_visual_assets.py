#!/usr/bin/env python3
"""生成高细节视觉网格与贴图；不改变 world/URDF 的碰撞、关节和布局真源。

运行: python3 tools/build_visual_assets.py
依赖: numpy + Pillow（仅重新生成资产时需要，Gazebo 运行时不依赖）。
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from home_layout import FURNITURE, ITEMS, PILLBOX, ROBOT, ROOM, obstacle_boxes  # noqa: E402
from visual_models.mesh_builder import Mesh, box, cylinder, lathe, rod_between, rotation_x, rotation_y, rotation_z  # noqa: E402

OUT = ROOT / "home_care_ws/src/home_care_gazebo/models/home_visuals"
MESHES = OUT / "meshes"


def noise(rng, n=512, frequency=24):
    raw = rng.normal(size=(n, n))
    spectrum = np.fft.fft2(raw)
    k = np.fft.fftfreq(n)[:, None]
    l = np.fft.fftfreq(n)[None, :]
    filt = np.exp(-(k * k + l * l) * frequency * frequency)
    value = np.fft.ifft2(spectrum * filt).real
    value -= value.mean()
    value /= value.std() + 1e-9
    return value


def texture(name, base, kind, n=512, seed=7, output_dir=None):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:n, 0:n] / n
    broad = noise(rng, n, 12)
    fine = noise(rng, n, 90)
    if kind == "wood":
        warp = noise(rng, n, 7)
        grain = np.sin(2 * np.pi * (24 * y + 0.8 * warp + 0.12 * np.sin(2 * np.pi * x)))
        value = 7 * broad + 3 * grain + 1.8 * fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
    elif kind == "fabric":
        weave = np.sin(2 * np.pi * 96 * x) * np.sin(2 * np.pi * 96 * y)
        value = 2.8 * broad + 3.2 * weave + 1.2 * fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
    elif kind == "skin":
        value = 1.1 * broad + 1.4 * fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
    elif kind == "denim":
        weave = np.sin(2 * np.pi * 72 * (x + y)) * 0.7 + np.sin(2 * np.pi * 96 * x) * 0.3
        value = 3.0 * broad + 3.0 * weave + 1.2 * fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
    elif kind == "plaster":
        value = 1.7 * broad + 0.8 * fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
    elif kind == "floor":
        warp = noise(rng, n, 9)
        grain = np.sin(2 * np.pi * (36 * y + warp))
        value = 4.5 * broad + 2.4 * grain + fine
        colors = np.asarray(base)[None, None, :] + value[:, :, None]
        # 一块贴图含 2×4 块木地板；灰缝细而低对比，避免远景闪烁。
        grout = ((x * 2) % 1 < 0.006) | ((y * 4) % 1 < 0.004)
        colors[grout] *= 0.62
    else:
        colors = np.asarray(base)[None, None, :] + (2 * broad + fine)[:, :, None]
    image = Image.fromarray(np.uint8(np.clip(colors, 0, 255)), "RGB")
    image.save((output_dir or MESHES) / name, optimize=True)


MTL = """# Gazebo Classic / OGRE compatible visual materials
newmtl oak
Ka 0.25 0.25 0.25
Kd 0.90 0.90 0.90
Ks 0.12 0.12 0.12
Ns 36
illum 2
map_Kd wood.png

newmtl walnut
Ka 0.20 0.20 0.20
Kd 0.52 0.43 0.36
Ks 0.10 0.10 0.10
Ns 32
illum 2
map_Kd wood.png

newmtl fabric
Ka 0.28 0.28 0.28
Kd 0.92 0.92 0.92
Ks 0.025 0.025 0.025
Ns 10
illum 2
map_Kd fabric.png

newmtl plaster
Ka 0.35 0.35 0.35
Kd 0.96 0.96 0.96
Ks 0.015 0.015 0.015
Ns 8
illum 2
map_Kd plaster.png

newmtl floor
Ka 0.30 0.30 0.30
Kd 0.95 0.95 0.95
Ks 0.10 0.10 0.10
Ns 28
illum 2
map_Kd floor.png

newmtl ceramic
Ka 0.30 0.30 0.30
Kd 0.86 0.88 0.87
Ks 0.28 0.28 0.28
Ns 90
illum 2

newmtl white_plastic
Ka 0.25 0.25 0.25
Kd 0.78 0.80 0.79
Ks 0.16 0.16 0.16
Ns 48
illum 2

newmtl dark_plastic
Ka 0.12 0.12 0.12
Kd 0.075 0.085 0.10
Ks 0.14 0.14 0.14
Ns 42
illum 2

newmtl black_rubber
Ka 0.08 0.08 0.08
Kd 0.025 0.029 0.034
Ks 0.025 0.025 0.025
Ns 8
illum 2

newmtl metal
Ka 0.24 0.24 0.24
Kd 0.46 0.50 0.54
Ks 0.52 0.52 0.52
Ns 120
illum 2

newmtl brushed_dark
Ka 0.15 0.15 0.15
Kd 0.16 0.18 0.21
Ks 0.30 0.30 0.30
Ns 80
illum 2

newmtl screen
Ka 0.05 0.05 0.05
Kd 0.012 0.035 0.045
Ks 0.42 0.42 0.42
Ns 110
illum 2

newmtl blue
Ka 0.18 0.18 0.18
Kd 0.10 0.31 0.58
Ks 0.12 0.12 0.12
Ns 42
illum 2

newmtl teal
Ka 0.18 0.18 0.18
Kd 0.10 0.42 0.38
Ks 0.10 0.10 0.10
Ns 36
illum 2

newmtl red
Ka 0.18 0.18 0.18
Kd 0.55 0.16 0.12
Ks 0.08 0.08 0.08
Ns 30
illum 2

newmtl ochre
Ka 0.18 0.18 0.18
Kd 0.62 0.43 0.12
Ks 0.07 0.07 0.07
Ns 26
illum 2

newmtl green_led
Ka 0.05 0.12 0.06
Kd 0.08 0.55 0.24
Ks 0.18 0.18 0.18
Ns 55
illum 2

newmtl tissue
Ka 0.32 0.32 0.32
Kd 0.90 0.92 0.94
Ks 0.03 0.03 0.03
Ns 14
illum 2
"""


def assembly(name, uv_scale=2.0):
    return Mesh(name, uv_scale)


def add(mesh, part, pos=(0, 0, 0), rz=0):
    mesh.add(part, rotation_z(rz), pos)


def sofa():
    m = assembly("sofa")
    for x in (-0.72, 0.72):
        for y in (-0.25, 0.25):
            add(m, box((0.07, 0.07, 0.08), "walnut", 0.009), (x, y, -0.335))
    add(m, box((1.72, 0.69, 0.22), "fabric", 0.055, 8), (0, 0, -0.20))
    for x in (-0.37, 0.37):
        add(m, box((0.72, 0.58, 0.17), "fabric", 0.06, 8), (x, -0.04, -0.015))
    add(m, box((1.56, 0.15, 0.45), "fabric", 0.055, 8), (0, 0.30, 0.15))
    for x in (-0.82, 0.82):
        add(m, box((0.16, 0.75, 0.50), "fabric", 0.055, 8), (x, 0, -0.03))
    # 坐垫分缝与靠背包边，均收在原包围盒内。
    add(m, box((0.006, 0.50, 0.003), "brushed_dark", 0.001), (0, -0.04, 0.069))
    return m


def table(name, lx, ly, h, material="oak"):
    m = assembly(name)
    top = min(0.08, h * 0.14)
    leg = min(0.065, lx * 0.09, ly * 0.12)
    add(m, box((lx, ly, top), material, min(0.022, top * 0.3), 8), (0, 0, h / 2 - top / 2))
    for x in (-lx / 2 + leg * 0.8, lx / 2 - leg * 0.8):
        for y in (-ly / 2 + leg * 0.8, ly / 2 - leg * 0.8):
            add(m, box((leg, leg, h - top), "walnut", 0.008), (x, y, -top / 2))
    if name == "coffee_table":
        add(m, box((lx - 0.16, ly - 0.12, 0.035), material, 0.008), (0, 0, -0.12))
    return m


def cabinet(name, lx, ly, h, drawers=3):
    m = assembly(name)
    leg_h = min(0.07, h * 0.16)
    add(m, box((lx - 0.035, ly - 0.025, h - leg_h - 0.025), "walnut", 0.018), (0, 0.005, leg_h / 2 - 0.0125))
    add(m, box((lx, ly, 0.035), "oak", 0.009), (0, 0, h / 2 - 0.0175))
    for x in (-lx / 2 + 0.055, lx / 2 - 0.055):
        for y in (-ly / 2 + 0.05, ly / 2 - 0.05):
            add(m, box((0.045, 0.045, leg_h), "brushed_dark", 0.006), (x, y, -h / 2 + leg_h / 2))
    usable_h = h - leg_h - 0.07
    for i in range(drawers):
        pw = (lx - 0.07) / min(drawers, 3)
        if drawers <= 3:
            x = -lx / 2 + 0.035 + pw * (i + 0.5)
            z = 0.005
            size = (pw - 0.012, 0.018, usable_h)
        else:
            x, z = 0, -usable_h / 2 + usable_h * (i + 0.5) / drawers + 0.005
            size = (lx - 0.07, 0.018, usable_h / drawers - 0.012)
        add(m, box(size, "oak", 0.006), (x, -ly / 2 + 0.009, z))
        if drawers <= 3:
            add(m, rod_between((x - 0.045, -ly / 2 + 0.004, z), (x + 0.045, -ly / 2 + 0.004, z), 0.004, "metal", 16))
        else:
            add(m, rod_between((-0.04, -ly / 2 + 0.004, z), (0.04, -ly / 2 + 0.004, z), 0.0035, "metal", 16))
    return m


def bookshelf():
    lx, ly, h = 1.2, 0.28, 1.2
    m = assembly("bookshelf")
    add(m, box((lx, 0.025, h), "walnut", 0.004), (0, ly / 2 - 0.0125, 0))
    for x in (-lx / 2 + 0.025, lx / 2 - 0.025):
        add(m, box((0.05, ly, h), "oak", 0.007), (x, 0, 0))
    levels = [-0.575, -0.29, 0.0, 0.29, 0.575]
    for z in levels:
        add(m, box((lx, ly, 0.05), "oak", 0.007), (0, 0, z))
    rng = np.random.default_rng(21)
    colors = ["blue", "teal", "red", "ochre", "white_plastic"]
    for low, high in zip(levels, levels[1:]):
        x = -0.52
        while x < 0.47:
            w = float(rng.uniform(0.035, 0.075))
            bh = float(rng.uniform(0.16, min(0.245, high - low - 0.04)))
            add(m, box((w, 0.17, bh), str(rng.choice(colors))), (x + w / 2, -0.025, low + 0.025 + bh / 2))
            # 远景书脊保留烫印细条，不为几厘米的书本消耗倒角面数。
            add(m, box((w * 0.65, 0.003, 0.006), "metal"), (x + w / 2, -0.112, low + 0.05))
            x += w + 0.012
    return m


def kitchen():
    lx, ly, h = 0.6, 1.8, 0.9
    m = assembly("kitchen")
    add(m, box((lx - 0.035, ly - 0.03, h - 0.12), "white_plastic", 0.015), (0, 0, -0.03))
    add(m, box((lx - 0.08, ly - 0.08, 0.06), "brushed_dark", 0.008), (0, 0, -0.42))
    add(m, box((lx, ly, 0.08), "ceramic", 0.015), (0, 0, h / 2 - 0.04))
    for y in (-0.60, 0.0, 0.60):
        add(m, box((0.025, 0.53, 0.64), "oak", 0.008), (lx / 2 - 0.0125, y, -0.05))
        add(m, rod_between((lx / 2 - 0.004, y - 0.06, 0.12), (lx / 2 - 0.004, y + 0.06, 0.12), 0.004, "metal", 16))
    # 水槽与龙头；全部限制在原台面高度内。
    add(m, box((0.38, 0.50, 0.003), "brushed_dark", 0.045, 8), (0, 0.46, 0.4485))
    add(m, box((0.32, 0.43, 0.002), "metal", 0.04, 8), (0, 0.46, 0.449))
    add(m, rod_between((-0.18, 0.68, 0.39), (-0.18, 0.68, 0.445), 0.012, "metal"))
    add(m, rod_between((-0.18, 0.68, 0.440), (-0.08, 0.60, 0.440), 0.010, "metal"))
    add(m, box((0.43, 0.58, 0.003), "screen", 0.025), (0, -0.46, 0.4485))
    for x in (-0.105, 0.105):
        for y in (-0.60, -0.32):
            add(m, cylinder(0.075, 0.002, "brushed_dark", 40), (x, y, 0.449))
    return m


def charger():
    m = assembly("charger")
    add(m, box((0.20, 0.30, 0.15), "white_plastic", 0.035, 8))
    add(m, box((0.15, 0.20, 0.012), "brushed_dark", 0.02), (0, 0, 0.069))
    for x in (-0.035, 0.035):
        add(m, box((0.018, 0.08, 0.004), "metal", 0.003), (x, 0, 0.073))
    add(m, box((0.045, 0.008, 0.008), "green_led", 0.003), (0, -0.146, 0.015))
    return m


def remote():
    m = assembly("remote", 12)
    add(m, box((0.16, 0.05, 0.02), "dark_plastic", 0.007, 8))
    # 中央区域留给原 ArUco 标记，按钮只放两端。
    for side in (-1, 1):
        for col in range(2):
            for row in range(4):
                x = side * (0.034 + col * 0.014)
                y = -0.016 + row * 0.0105
                add(m, box((0.009, 0.0065, 0.001), "black_rubber", 0.002, 4), (x, y, 0.0095))
    add(m, cylinder(0.006, 0.001, "red", 24), (-0.066, 0.014, 0.0095))
    add(m, box((0.008, 0.032, 0.012), "screen", 0.003), (-0.075, 0, 0))
    return m


def cup():
    # 无柄小水杯，外壁/内壁/杯底均为真实几何；外径与碰撞圆柱完全一致。
    profile = [(0, -0.045), (0.022, -0.045), (0.0265, -0.041), (0.0275, 0.041),
               (0.027, 0.045), (0.0245, 0.045), (0.024, 0.040), (0.021, -0.039), (0, -0.039)]
    return lathe(profile, "blue", 72, "cup", 10)


def tissue_pack():
    m = assembly("tissue_pack", 10)
    add(m, box((0.105, 0.055, 0.03), "tissue", 0.010, 8))
    for x in (-0.044, 0.044):
        add(m, box((0.008, 0.052, 0.002), "blue", 0.003), (x, 0, 0.014))
    add(m, box((0.028, 0.010, 0.002), "brushed_dark", 0.004), (0, 0, 0.014))
    return m


def pillbox():
    lx, ly, h = PILLBOX["size"]
    m = assembly("pillbox", 12)
    add(m, box((lx, ly, h), "blue", 0.009, 8))
    add(m, box((lx - 0.008, ly - 0.008, 0.004), "white_plastic", 0.006), (0, 0, h / 2 - 0.002))
    add(m, box((0.002, ly - 0.012, 0.004), "brushed_dark", 0.0005), (0, 0, h / 2 - 0.002))
    add(m, box((0.030, 0.009, 0.001), "teal", 0.002), (-0.030, 0, h / 2 - 0.0005))
    add(m, box((0.009, 0.030, 0.001), "teal", 0.002), (-0.030, 0, h / 2 - 0.0005))
    return m


def robot_base():
    size = (ROBOT["base"]["length"], ROBOT["base"]["width"] - 0.04, 0.094)
    m = assembly("robot_base_link", 8)
    add(m, box(size, "dark_plastic", 0.025, 8))
    add(m, box((0.22, 0.21, 0.012), "brushed_dark", 0.018, 8), (0, 0, 0.041))
    for x in (-0.085, 0.085):
        for y in (-0.075, 0.075):
            add(m, cylinder(0.0035, 0.001, "metal", 20), (x, y, 0.0465))
    add(m, box((0.035, 0.006, 0.008), "green_led", 0.002), (0.105, -0.06, 0.005))
    return m


def simple_bevel(name, size, material="dark_plastic", bevel=0.006, detail=False):
    m = assembly(name, 10)
    add(m, box(size, material, min(bevel, min(size) * 0.35), 8))
    if detail:
        lx, ly, lz = size
        add(m, box((min(lx * 0.65, 0.05), 0.002, min(lz * 0.42, 0.06)), "brushed_dark", 0.002), (0, -ly / 2 + 0.001, 0))
    return m


def wheel():
    m = assembly("robot_wheel", 12)
    profile = [(0.019, -0.009), (0.029, -0.009), (0.0327, -0.007), (0.0327, 0.007),
               (0.029, 0.009), (0.019, 0.009)]
    add(m, lathe(profile, "black_rubber", 64, close=True))
    add(m, cylinder(0.019, 0.018, "metal", 48))
    add(m, cylinder(0.007, 0.018, "brushed_dark", 32))
    for i in range(24):
        angle = 2 * math.pi * i / 24
        tread = box((0.001, 0.006, 0.014), "black_rubber", 0.0003, 3)
        add(m, tread, (0.0325 * math.cos(angle), 0.0325 * math.sin(angle), 0), angle)
    return m


def tray():
    tray = ROBOT["tray"]
    lx, ly = tray["size_xy"]
    lip, t = tray["lip"], 0.004
    m = assembly("robot_tray", 8)
    add(m, box((lx, ly, 0.008), "metal", 0.002), (0, 0, -0.004))
    add(m, box((lx - 0.016, ly - 0.016, 0.001), "black_rubber", 0.002), (0, 0, -0.0005))
    for sx in (-1, 1):
        add(m, box((t, ly, lip), "metal", 0.001), (sx * (lx - t) / 2, 0, lip / 2))
    for sy in (-1, 1):
        add(m, box((lx, t, lip), "metal", 0.001), (0, sy * (ly - t) / 2, lip / 2))
    return m


def build_models():
    models = {}
    models["sofa"] = (sofa(), (1.8, 0.75, 0.75))
    models["coffee_table"] = (table("coffee_table", 1.2, 0.6, 0.62), (1.2, 0.6, 0.62))
    models["dining_table"] = (table("dining_table", 0.8, 0.7, 0.75), (0.8, 0.7, 0.75))
    models["tv_cabinet"] = (cabinet("tv_cabinet", 1.8, 0.4, 0.5, 3), (1.8, 0.4, 0.5))
    models["nightstand"] = (cabinet("nightstand", 0.45, 0.4, 0.55, 3), (0.45, 0.4, 0.55))
    models["sideboard"] = (cabinet("sideboard", 0.8, 0.38, 0.8, 4), (0.8, 0.38, 0.8))
    models["bookshelf"] = (bookshelf(), (1.2, 0.28, 1.2))
    models["kitchen_counter"] = (kitchen(), (0.6, 1.8, 0.9))
    models["charger"] = (charger(), (0.2, 0.3, 0.15))
    models["remote"] = (remote(), (0.16, 0.05, 0.02))
    models["cup"] = (cup(), (0.055, 0.055, 0.09))
    models["tissue_pack"] = (tissue_pack(), (0.105, 0.055, 0.03))
    models["pillbox"] = (pillbox(), tuple(PILLBOX["size"]))
    h = ROOM["wall_height"]
    for i, b in enumerate(obstacle_boxes()[:6]):
        size = (b[1] - b[0], b[3] - b[2], h)
        models[f"wall_{i}"] = (box(size, "plaster", 0.008, 6, f"wall_{i}", 1.5), size)
    ground = Mesh("ground", 0.5)
    ids = [ground.vertex(p) for p in ((-10, -10, 0), (10, -10, 0), (10, 10, 0), (-10, 10, 0))]
    ground.face(ids, "floor", False)
    models["ground"] = (ground, (20, 20, 0))

    models["robot_base_link"] = (robot_base(), (ROBOT["base"]["length"], ROBOT["base"]["width"] - 0.04, 0.094))
    models["robot_ballast_link"] = (simple_bevel("robot_ballast_link", ROBOT["ballast"]["size"], "brushed_dark", 0.008), tuple(ROBOT["ballast"]["size"]))
    torso_size = (*ROBOT["torso"]["size"], ROBOT["torso"]["z"][1] - ROBOT["torso"]["z"][0])
    torso = simple_bevel("robot_torso_link", torso_size, "white_plastic", 0.018)
    add(torso, box((0.002, 0.082, 0.30), "brushed_dark", 0.001), (torso_size[0] / 2 - 0.001, 0, 0.06))
    models["robot_torso_link"] = (torso, torso_size)
    head_size = (0.05, 0.22, ROBOT["head_height"] - ROBOT["torso"]["z"][1])
    head = simple_bevel("robot_head_link", head_size, "white_plastic", 0.018)
    add(head, box((0.001, 0.16, 0.11), "screen", 0.0004), (0.0245, 0, 0.025))
    for y in (-0.065, 0.065):
        add(head, cylinder(0.008, 0.001, "brushed_dark", 24).transformed(rotation_x(math.pi / 2)), (0.0, y, -0.065))
    models["robot_head_link"] = (head, head_size)
    lidar = assembly("robot_base_scan", 10)
    add(lidar, cylinder(0.035, 0.03, "dark_plastic", 64))
    add(lidar, cylinder(0.030, 0.002, "brushed_dark", 64), (0, 0, 0.014))
    models["robot_base_scan"] = (lidar, (0.07, 0.07, 0.03))
    camera = simple_bevel("robot_head_camera_link", (0.02, 0.06, 0.02), "dark_plastic", 0.004)
    add(camera, cylinder(0.006, 0.002, "screen", 32).transformed(rotation_y(math.pi / 2), (0.009, 0, 0)))
    models["robot_head_camera_link"] = (camera, (0.02, 0.06, 0.02))
    models["robot_wheel"] = (wheel(), (0.066, 0.066, 0.018))
    models["robot_tray_link"] = (tray(), (0.25, 0.30, 0.033))
    models["robot_arm_mount_link"] = (simple_bevel("robot_arm_mount_link", (0.07, 0.07, 0.02), "brushed_dark", 0.005), (0.07, 0.07, 0.02))
    arm_sizes = {
        "link1": (0.046, 0.028, 0.040), "link2": (0.046, 0.040, 0.063),
        "link3": (0.034, 0.040, 0.140), "link4": (0.124, 0.040, 0.034),
        "link5": (0.070, 0.100, 0.034), "gripper_left_link": (0.045, 0.010, 0.026),
        "gripper_right_link": (0.045, 0.010, 0.026),
    }
    for name, size in arm_sizes.items():
        material = "brushed_dark" if name.startswith("gripper") else "dark_plastic"
        part = simple_bevel("robot_" + name, size, material, 0.005, True)
        if not name.startswith("gripper"):
            radius = min(size[1] * 0.32, size[2] * 0.28, 0.014)
            for sign in (-1, 1):
                cap = cylinder(radius, 0.002, "metal", 32).transformed(rotation_x(math.pi / 2))
                add(part, cap, (0, sign * (size[1] / 2 - 0.001), 0))
        models["robot_" + name] = (part, size)
    return models


def main():
    MESHES.mkdir(parents=True, exist_ok=True)
    texture("wood.png", (157, 112, 72), "wood", seed=11)
    texture("fabric.png", (105, 128, 151), "fabric", seed=12)
    texture("plaster.png", (225, 221, 211), "plaster", seed=13)
    texture("floor.png", (157, 126, 93), "floor", n=1024, seed=14)
    actor_textures = ROOT / "home_care_ws/src/home_care_gazebo/models/elder_actor/materials/textures"
    actor_textures.mkdir(parents=True, exist_ok=True)
    texture("walk_skin.png", (204, 154, 117), "skin", seed=31, output_dir=actor_textures)
    texture("walk_fabric.png", (94, 128, 91), "fabric", seed=32, output_dir=actor_textures)
    texture("walk_denim.png", (62, 81, 116), "denim", seed=33, output_dir=actor_textures)
    (MESHES / "home.mtl").write_text(MTL, encoding="utf-8", newline="\n")
    models = build_models()
    manifest = {}
    for name, (mesh, expected) in models.items():
        mesh.weld()
        low, high = mesh.bounds()
        actual = high - low
        if not np.allclose(actual, expected, atol=2e-5, rtol=0):
            raise SystemExit(f"{name} 包围盒改变: expected={expected}, actual={actual.tolist()}, bounds={low},{high}")
        mesh.write_obj(MESHES / f"{name}.obj")
        manifest[name] = {
            "expected_size": list(expected), "actual_size": [round(float(v), 8) for v in actual],
            "bounds": [[round(float(v), 8) for v in low], [round(float(v), 8) for v in high]],
            "vertices": len(mesh.vertices), "triangles": sum(len(f.indices) - 2 for f in mesh.faces),
        }
        print(f"{name:28s} {len(mesh.vertices):5d} verts {manifest[name]['triangles']:5d} tris size={manifest[name]['actual_size']}")
    (MESHES / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (OUT / "model.config").write_text("""<?xml version="1.0"?>
<model>
  <name>home_visuals</name><version>1.0</version><sdf version="1.6">model.sdf</sdf>
  <author><name>laonainai visual asset generator</name><email></email></author>
  <license>Apache-2.0</license>
  <description>Procedural visual-only meshes. Original collision boxes, joint frames and scene poses remain authoritative.</description>
</model>
""", encoding="utf-8")
    (OUT / "model.sdf").write_text("""<?xml version="1.0"?>
<sdf version="1.6"><model name="home_visuals"><static>true</static><link name="library"/></model></sdf>
""", encoding="utf-8")
    print(f"generated {len(models)} visual meshes -> {MESHES}")


if __name__ == "__main__":
    main()
