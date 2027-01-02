"""由唯一真源生成 Gazebo Classic 11 的 home.world。

老人不再用圆柱占位:
  - visual=actor_walk  -> Gazebo 官方骨骼动画 <actor>(walk.dae), 按航点轨迹走动, 无碰撞体
  - visual=bed_patient -> <include> models/elder_bed(医护的 ElderLadyPatient 复制件, 仅视觉), 碰撞由床盒子负责
"""
from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from pathlib import Path

import home_layout as L

OUT = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo/worlds/home.world"
VISUAL_ROOT = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo/models/home_visuals/meshes"
VISUAL_MODELS = {f["id"] for f in L.FURNITURE if f["id"] != "bed"} | {f"wall_{i}" for i in range(6)} | {"pillbox"}


def mesh_geometry(name: str) -> str:
    if not (VISUAL_ROOT / f"{name}.obj").is_file():
        raise SystemExit(f"视觉网格缺失: {VISUAL_ROOT / (name + '.obj')} (先运行 tools/build_visual_assets.py)")
    return f"<mesh><uri>model://home_visuals/meshes/{name}.obj</uri></mesh>"


def model(name: str, x: float, y: float, z: float, geom: str, color: str, yaw: float = 0.0, collide=True, visual=True) -> str:
    col = f"<collision name='c'><geometry>{geom}</geometry></collision>" if collide else ""
    visual_geom = mesh_geometry(name) if name in VISUAL_MODELS else geom
    vis = (f"<visual name='v'><geometry>{visual_geom}</geometry>"
           + ("" if name in VISUAL_MODELS else f"<material><ambient>{color}</ambient><diffuse>{color}</diffuse></material>")
           + "</visual>") if visual else ""
    return (f"    <model name='{name}'><static>true</static><pose>{x:.3f} {y:.3f} {z:.3f} 0 0 {yaw:.4f}</pose>"
            f"<link name='l'>{col}{vis}</link></model>\n")


def actor(e: dict) -> str:
    """可动老人: 皮肤和动画都用 Gazebo 自带的官方骨骼动画文件; 轨迹由唯一真源的航点表给出, 循环播放。"""
    a = L.ACTORS[e["id"]]
    skin = L.ACTOR_SKIN if "://" in L.ACTOR_SKIN else f"file://{L.ACTOR_SKIN}"
    if skin.startswith("file://") and not Path(skin[len("file://"):]).exists():
        raise SystemExit(f"骨骼动画文件不存在: {skin} (请确认 walk.dae 已打包)")
    t0, x0, y0, yaw0 = a["waypoints"][0]
    wps = "".join(f"<waypoint><time>{t:.3f}</time><pose>{x:.3f} {y:.3f} 0 0 0 {math.radians(yaw):.5f}</pose></waypoint>"
                  for t, x, y, yaw in a["waypoints"])
    # SDF 1.6: trajectory 的 id 必须是整数(每个 actor 自己的脚本内唯一), 不能用老人编号
    return (f"    <actor name='elder_{e['id']}'><pose>{x0:.3f} {y0:.3f} 0 0 0 {math.radians(yaw0):.5f}</pose>"
            f"<skin><filename>{skin}</filename></skin>"
            f"<animation name='{a['animation']}'><filename>{skin}</filename><interpolate_x>true</interpolate_x></animation>"
            f"<script><loop>true</loop><delay_start>0.000</delay_start><auto_start>true</auto_start>"
            f"<trajectory id='0' type='{a['animation']}'>{wps}</trajectory></script></actor>\n")


def bed_patient(e: dict) -> str:
    """卧床老人: 模型长轴在模型 x 方向, 按 BED_MODEL 的 yaw 转到与床盒子(长轴朝北)一致。"""
    x, y, _ = e["pose"]
    b = L.BED_MODEL
    return (f"    <include><uri>model://{b['name']}</uri><name>elder_{e['id']}_bed</name>"
            f"<pose>{x:.3f} {y:.3f} 0 0 0 {math.radians(b['yaw_deg']):.5f}</pose></include>\n")


def box(x: float, y: float, z: float) -> str:
    return f"<box><size>{x:.3f} {y:.3f} {z:.3f}</size></box>"


def movable(it: dict) -> str:
    """可抓取物体: 动力学刚体 + 顶面 ArUco(由小方块拼成)。"""
    x, y, z = it["pose"]
    lx, ly, h = it["size"]
    m = it["mass_kg"]
    geom = f"<cylinder><radius>{lx / 2:.4f}</radius><length>{h}</length></cylinder>" if it["round"] else box(lx, ly, h)
    i = [m / 12 * v for v in (ly * ly + h * h, lx * lx + h * h, lx * lx + ly * ly)]
    s = (f"    <model name='{it['id']}'><pose>{x:.4f} {y:.4f} {z + 0.001:.4f} 0 0 {math.radians(it['yaw_deg']):.5f}</pose><link name='l'>"
         f"<inertial><mass>{m}</mass><inertia><ixx>{i[0]:.3e}</ixx><iyy>{i[1]:.3e}</iyy><izz>{i[2]:.3e}</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial>"
         f"<collision name='c'><geometry>{geom}</geometry><surface><friction><ode><mu>1.0</mu><mu2>1.0</mu2></ode></friction>"
         f"<contact><ode><kp>100000</kp><kd>10</kd><min_depth>0.0002</min_depth><max_vel>0.05</max_vel></ode></contact></surface></collision>"
         f"<visual name='v'><geometry>{mesh_geometry(it['id'])}</geometry></visual>")
    size = L.MARKER_SIZE.get(it["id"])
    if size:
        cell = size / 6
        s += f"<visual name='plate'><pose>0 0 {h / 2 + 0.0005:.5f} 0 0 0</pose><geometry>{box(size * 1.3, size * 1.3, 0.001)}</geometry>{mat('1 1 1 1')}</visual>"
        bits = L.ARUCO_4X4[it["marker_id"]]
        for r in range(6):
            for c in range(6):
                if 0 < r < 5 and 0 < c < 5 and bits[r - 1][c - 1] == "1":
                    continue
                s += (f"<visual name='m{r}{c}'><pose>{(c - 2.5) * cell:.5f} {(2.5 - r) * cell:.5f} {h / 2 + 0.0015:.5f} 0 0 0</pose>"
                      f"<geometry>{box(cell, cell, 0.001)}</geometry>{mat('0 0 0 1')}</visual>")
    return s + "</link></model>\n"


def mat(rgb: str) -> str:
    return f"<material><ambient>{rgb}</ambient><diffuse>{rgb}</diffuse><specular>0 0 0 1</specular></material>"


def main() -> None:
    parts = []
    h = L.ROOM["wall_height"]
    for i, b in enumerate(L.obstacle_boxes()[:6]):
        parts.append(model(f"wall_{i}", (b[0] + b[1]) / 2, (b[2] + b[3]) / 2, h / 2,
                           box(b[1] - b[0], b[3] - b[2], h), "0.92 0.90 0.86 1"))
    bed_has_patient = any(e.get("visual") == "bed_patient" and e["on_furniture"] == "bed" for e in L.ELDERS)
    for f in L.FURNITURE:
        b = f["box"]
        # 有卧床老人模型时, 床盒子只留碰撞(雷达/地图/物理一致), 显示交给模型
        parts.append(model(f["id"], (b[0] + b[1]) / 2, (b[2] + b[3]) / 2, f["height"] / 2,
                           box(b[1] - b[0], b[3] - b[2], f["height"]), f["color"], visual=not (f["id"] == "bed" and bed_has_patient)))
    parts += [movable(it) for it in L.ITEMS if it["enabled"]]
    px, py, pz = L.PILLBOX["pose"]
    parts.append(model("pillbox", px, py, pz, box(*L.PILLBOX["size"]), "0.1 0.4 0.9 1"))
    for e in L.ELDERS:
        visual = e.get("visual", "cylinder")
        if visual == "actor_walk":
            parts.append(actor(e))
            continue
        if visual == "bed_patient":
            parts.append(bed_patient(e))
            continue
        x, y, yaw = e["pose"]
        seated = e["on_furniture"] is not None
        height = 0.9 if seated else 1.6
        z = (0.75 + height / 2) if seated else height / 2
        parts.append(model(f"elder_{e['id']}", x, y, z,
                           f"<cylinder><radius>{e['radius']}</radius><length>{height}</length></cylinder>",
                           "0.75 0.60 0.50 1", math.radians(yaw)))
    world = ("<?xml version='1.0'?>\n<!-- 由 tools/build_home_world.py 生成; Gazebo Classic 11 -->\n"
             "<sdf version='1.6'>\n  <world name='home'>\n"
             "    <physics type='ode'><max_step_size>0.001</max_step_size><real_time_update_rate>1000</real_time_update_rate>"
             "<ode><solver><type>quick</type><iters>60</iters><sor>1.3</sor></solver></ode></physics>\n"
             "    <scene><ambient>0.38 0.38 0.38 1</ambient><shadows>true</shadows></scene>\n"
             # 打开 GUI 时的初始机位: 从南侧上方俯瞰整套 7m×5m 户型(默认机位会贴在墙边什么也看不到)
             "    <gui fullscreen='0'><camera name='user_camera'><pose>3.5 -2.0 4.2 0 0.72 1.5708</pose>"
             "<view_controller>orbit</view_controller><projection_type>perspective</projection_type></camera></gui>\n"
             "    <light type='directional' name='sun'><pose>0 0 10 0 0 0</pose><diffuse>0.86 0.84 0.80 1</diffuse><specular>0.22 0.22 0.22 1</specular><direction>-0.35 0.25 -1</direction><cast_shadows>true</cast_shadows></light>\n"
             "    <model name='ground'><static>true</static><link name='l'><collision name='c'><geometry><plane><normal>0 0 1</normal><size>20 20</size></plane></geometry>"
             "<surface><friction><ode><mu>100</mu><mu2>50</mu2></ode></friction></surface></collision>"
             "<visual name='v'><geometry><mesh><uri>model://home_visuals/meshes/ground.obj</uri></mesh></geometry></visual></link></model>\n"
             "    <plugin name='state' filename='libgazebo_ros_state.so'><ros><namespace>/sim</namespace></ros><update_rate>10</update_rate></plugin>\n"
             + "".join(parts) + "  </world>\n</sdf>\n")
    ET.fromstring(world)  # XML 合法性
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(world, encoding="utf-8", newline="\n")
    print(f"world with {len(parts)} models -> {OUT}")


if __name__ == "__main__":
    main()
