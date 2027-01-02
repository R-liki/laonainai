"""由唯一真源生成 Gazebo Classic 11 的 home.world。

老人:
  - visual=elder_sit   -> <include> models/elder_sit(复用医护 MaleVisitorSit, 去手机/灰发, 静态坐在沙发)
  - visual=actor_walk  -> Gazebo 官方骨骼动画 <actor>(walk.dae), 按航点轨迹走动, 无碰撞体(保留支持)
电视: <include> models/home_tv (65 英寸, 放在电视柜顶)

家具外观(默认): tools/sculta_models.py 离线生成的精细网格 models/home_furniture/meshes/<家具>_<部件>.obj,
每个部件(一种颜色)一个 <visual>, 网格坐标已含相对模型原点的位置, 所以 <visual> 不加 pose。
`--plain`: 旧的"方块 = 碰撞盒"外观(应急回退)。两种模式的 <collision> / <pose> / 物理参数逐字节相同,
tools/check_models.py 会核对这一点。改了网格或布局后需要重新 colcon build(install 时拷贝 models/ 与 worlds/)。
"""
from __future__ import annotations

import argparse
import math
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import home_layout as L
import sculta_models as M

OUT = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo/worlds/home.world"


def model(name: str, x: float, y: float, z: float, geom: str, color: str, yaw: float = 0.0, collide=True, visual=True,
         visuals: list[str] | None = None) -> str:
    """碰撞 + 视觉。visuals=None 时视觉是"同尺寸方块"(旧外观); 给了 visuals(已渲染好的 <visual> 串)就原样拼进去。"""
    col = f"<collision name='c'><geometry>{geom}</geometry></collision>" if collide else ""
    if visuals is None:
        vis = (f"<visual name='v'><geometry>{geom}</geometry>"
               f"<material><ambient>{color}</ambient><diffuse>{color}</diffuse></material></visual>") if visual else ""
    else:
        vis = "".join(visuals)
    return (f"    <model name='{name}'><static>true</static><pose>{x:.3f} {y:.3f} {z:.3f} 0 0 {yaw:.4f}</pose>"
            f"<link name='l'>{col}{vis}</link></model>\n")


def mesh_visuals(fid: str) -> list[str]:
    """家具的精细视觉: 每个部件(一种颜色)一个 <visual>, 引用 model://home_furniture/meshes/<家具>_<部件>.obj。"""
    d = M.designs()[fid]
    out = []
    for part in sorted(d.parts):
        rgb, spec, _ = d.parts[part]
        name = d.name(part)
        if not (M.MESH_DIR / f"{name}.obj").exists():
            raise SystemExit(f"缺少家具网格 {name}.obj: 先运行 python3 tools/sculta_models.py(或用 --plain 生成方块版)")
        out.append(M.mesh_visual_xml(name, rgb, spec))
    return out


def actor(e: dict, check_skin: bool = True) -> str:
    """可动老人: 皮肤和动画都用 Gazebo 自带的官方骨骼动画文件; 轨迹由唯一真源的航点表给出, 循环播放。

    check_skin: 默认检查官方动画文件是否存在(装了 gazebo11 的机器上才有); 云端沙箱离线生成时关掉它
    (world 里只写路径, 内容与文件是否存在无关, 目标机上运行 Gazebo 时才真正读它)。
    """
    a = L.ACTORS[e["id"]]
    skin = f"file://{L.ACTOR_SKIN}"
    if check_skin and not Path(L.ACTOR_SKIN).exists():
        raise SystemExit(f"官方骨骼动画文件不存在: {L.ACTOR_SKIN} (请确认 gazebo11 已安装)")
    t0, x0, y0, yaw0 = a["waypoints"][0]
    wps = "".join(f"<waypoint><time>{t:.3f}</time><pose>{x:.3f} {y:.3f} 0 0 0 {math.radians(yaw):.5f}</pose></waypoint>"
                  for t, x, y, yaw in a["waypoints"])
    # SDF 1.6: trajectory 的 id 必须是整数(每个 actor 自己的脚本内唯一), 不能用老人编号
    return (f"    <actor name='elder_{e['id']}'><pose>{x0:.3f} {y0:.3f} 0 0 0 {math.radians(yaw0):.5f}</pose>"
            f"<skin><filename>{skin}</filename></skin>"
            f"<animation name='{a['animation']}'><filename>{skin}</filename><interpolate_x>true</interpolate_x></animation>"
            f"<script><loop>true</loop><delay_start>0.000</delay_start><auto_start>true</auto_start>"
            f"<trajectory id='0' type='{a['animation']}'>{wps}</trajectory></script></actor>\n")


def elder_sit(e: dict) -> str:
    """静态坐姿老人(复用医护 MaleVisitorSit, 去手机/灰发/蓝灰上衣): 模型默认面向 -Y, 加 yaw_offset 对齐逻辑朝向。"""
    m = L.SIT_MODEL
    x, y, yaw = e["pose"]
    myaw = math.radians(yaw + e.get("model_yaw_offset_deg", 0.0))
    return (f"    <include><uri>model://{m['name']}</uri><name>elder_{e['id']}</name>"
            f"<pose>{x:.3f} {y:.3f} 0 0 0 {myaw:.5f}</pose></include>\n")


def tv_model() -> str:
    """65 英寸电视(放在电视柜顶上, 正面朝北 +Y 对沙发): 含底座/机身/亮屏风景画面。"""
    t = L.TV_MODEL
    x, y, z = t["pose"]
    return (f"    <include><uri>model://{t['name']}</uri><name>living_tv</name>"
            f"<pose>{x:.3f} {y:.3f} {z:.3f} 0 0 0</pose></include>\n")


def box(x: float, y: float, z: float) -> str:
    return f"<box><size>{x:.3f} {y:.3f} {z:.3f}</size></box>"


def movable(it: dict) -> str:
    """可抓取物体: 动力学刚体 + 顶面 ArUco(由小方块拼成)。"""
    x, y, z = it["pose"]
    lx, ly, h = it["size"]
    m = it["mass_kg"]
    rgb = {"黑色": "0.12 0.12 0.12 1", "蓝色": "0.1 0.3 0.8 1"}.get(it["color_name"], "0.8 0.85 0.95 1")
    geom = f"<cylinder><radius>{lx / 2:.4f}</radius><length>{h}</length></cylinder>" if it["round"] else box(lx, ly, h)
    i = [m / 12 * v for v in (ly * ly + h * h, lx * lx + h * h, lx * lx + ly * ly)]
    s = (f"    <model name='{it['id']}'><pose>{x:.4f} {y:.4f} {z + 0.001:.4f} 0 0 {math.radians(it['yaw_deg']):.5f}</pose><link name='l'>"
         f"<inertial><mass>{m}</mass><inertia><ixx>{i[0]:.3e}</ixx><iyy>{i[1]:.3e}</iyy><izz>{i[2]:.3e}</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial>"
         f"<collision name='c'><geometry>{geom}</geometry><surface><friction><ode><mu>1.0</mu><mu2>1.0</mu2></ode></friction>"
         f"<contact><ode><kp>100000</kp><kd>10</kd><min_depth>0.0002</min_depth><max_vel>0.05</max_vel></ode></contact></surface></collision>"
         f"<visual name='v'><geometry>{geom}</geometry>{mat(rgb)}</visual>")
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


def build(plain: bool = False, check_assets: bool = True) -> str:
    """生成 world 文本。plain=True 为旧方块外观; 两种模式只差家具的 <visual>, 其余逐字节相同。"""
    parts = []
    h = L.ROOM["wall_height"]
    for i, b in enumerate(L.obstacle_boxes()[:6]):
        parts.append(model(f"wall_{i}", (b[0] + b[1]) / 2, (b[2] + b[3]) / 2, h / 2,
                           box(b[1] - b[0], b[3] - b[2], h), "0.92 0.90 0.86 1"))
    for f in L.FURNITURE:
        b = f["box"]
        geom = box(b[1] - b[0], b[3] - b[2], f["height"])
        if plain:
            # 方块外观: 碰撞与视觉都是同尺寸盒子
            parts.append(model(f["id"], (b[0] + b[1]) / 2, (b[2] + b[3]) / 2, f["height"] / 2, geom, f["color"]))
        else:
            # 精细外观: 碰撞原样, 视觉换成 home_furniture 网格(含家用床)
            parts.append(model(f["id"], (b[0] + b[1]) / 2, (b[2] + b[3]) / 2, f["height"] / 2, geom, f["color"],
                               visuals=[] if f["id"] in M.FURNITURE_WITHOUT_MESH else mesh_visuals(f["id"])))
    parts.append(tv_model())
    parts += [movable(it) for it in L.ITEMS if it["enabled"]]
    px, py, pz = L.PILLBOX["pose"]
    parts.append(model("pillbox", px, py, pz, box(*L.PILLBOX["size"]), "0.1 0.4 0.9 1"))
    for e in L.ELDERS:
        visual = e.get("visual", "cylinder")
        if visual == "actor_walk":
            parts.append(actor(e, check_assets))
            continue
        if visual == "elder_sit":
            parts.append(elder_sit(e))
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
             "    <scene><ambient>0.7 0.7 0.7 1</ambient><shadows>false</shadows></scene>\n"
             # 打开 GUI 时的初始机位: 从南侧上方俯瞰整套 8.4m×6.0m 一室一厅
             "    <gui fullscreen='0'><camera name='user_camera'><pose>4.20 -5.00 9.50 0 0.855 1.5708</pose>"
             "<view_controller>orbit</view_controller><projection_type>perspective</projection_type></camera></gui>\n"
             "    <light type='directional' name='sun'><pose>0 0 10 0 0 0</pose><diffuse>0.7 0.7 0.7 1</diffuse><specular>0 0 0 1</specular><direction>-0.2 0.2 -1</direction><cast_shadows>false</cast_shadows></light>\n"
             "    <model name='ground'><static>true</static><link name='l'><collision name='c'><geometry><plane><normal>0 0 1</normal><size>20 20</size></plane></geometry>"
             "<surface><friction><ode><mu>100</mu><mu2>50</mu2></ode></friction></surface></collision>"
             "<visual name='v'><geometry><plane><normal>0 0 1</normal><size>20 20</size></plane></geometry><material><ambient>0.6 0.55 0.5 1</ambient><diffuse>0.6 0.55 0.5 1</diffuse></material></visual></link></model>\n"
             "    <plugin name='state' filename='libgazebo_ros_state.so'><ros><namespace>/sim</namespace></ros><update_rate>10</update_rate></plugin>\n"
             + "".join(parts) + "  </world>\n</sdf>\n")
    ET.fromstring(world)  # XML 合法性
    return world


def main() -> None:
    ap = argparse.ArgumentParser(description="生成 home.world")
    ap.add_argument("--plain", action="store_true", help="旧的方块外观(应急回退); 碰撞与物理不变")
    ap.add_argument("--skip-asset-check", action="store_true",
                    help="离线生成(云端沙箱没装 Gazebo): 不检查官方骨骼动画文件是否存在; 目标机上不要用")
    args = ap.parse_args()
    if args.skip_asset_check:
        print("[WARN] 跳过官方骨骼动画文件检查(--skip-asset-check): 只是离线生成 world, 不代表目标机上能播放", file=sys.stderr)
    world = build(plain=args.plain, check_assets=not args.skip_asset_check)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(world)
    print(f"world with {len(L.FURNITURE)} furniture ({'方块' if args.plain else '精细网格'}外观) -> {OUT}")


if __name__ == "__main__":
    sys.exit(main())
