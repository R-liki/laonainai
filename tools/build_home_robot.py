"""生成机器人 URDF(base_only / single_arm) 并做质心-防倾倒校验。仅标准库。

- 底盘: TurtleBot3 Waffle 官方轮径/轮距/车体尺寸; 雷达前移, 立柱后移, 车尾配重。
- 机械臂: 关节原点/限位与 arm_reachability.py 共用同一组常量(OpenMANIPULATOR-X 官方值);
  外形用盒体近似(官方 STL 每个连杆约 2 万面, 接触计算又慢又不稳)。
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

import arm_reachability as A
import home_layout as L

OUT = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo/urdf"
VISUAL_MESHES = {name: f"robot_{name}.obj" for name in (
    "base_link", "ballast_link", "torso_link", "head_link", "base_scan", "head_camera_link",
    "tray_link", "arm_mount_link", "link1", "link2", "link3", "link4", "link5",
    "gripper_left_link", "gripper_right_link")}
WHEEL_R, WHEEL_SEP = 0.033, 0.287
CASTER_X = -0.177
# 官方 xacro 质量(kg); 夹爪两指各约 0.018, 仿真取 0.03 以保证接触稳定
ARM_MASS = {"link1": 0.079, "link2": 0.098, "link3": 0.139, "link4": 0.133, "link5": 0.144}
R = L.ROBOT


def inertia(m, size):
    x, y, z = size
    i = [max(1e-4 if m < 0.5 else 1e-5, m / 12 * v) for v in (y * y + z * z, x * x + z * z, x * x + y * y)]
    return f"<inertia ixx='{i[0]:.3e}' ixy='0' ixz='0' iyy='{i[1]:.3e}' iyz='0' izz='{i[2]:.3e}'/>"


def box_link(name, size, mass, color, origin=(0, 0, 0), collide=True, extra=()):
    o = f"<origin xyz='{origin[0]:.4f} {origin[1]:.4f} {origin[2]:.4f}'/>"
    shapes = [(origin, size), *extra]
    s = f"  <link name='{name}'>\n"
    for index, (c, sz) in enumerate(shapes):
        origin_xml = f"<origin xyz='{c[0]:.4f} {c[1]:.4f} {c[2]:.4f}'/>"
        g = f"{origin_xml}<geometry><box size='{sz[0]:.4f} {sz[1]:.4f} {sz[2]:.4f}'/></geometry>"
        if index == 0 and name in VISUAL_MESHES:
            # 托盘 OBJ 已包含底板与四壁，坐标直接在 link 系；其他单件沿用原视觉原点。
            mesh_origin = "<origin xyz='0.0000 0.0000 0.0000'/>" if name == "tray_link" else origin_xml
            mesh = f"{mesh_origin}<geometry><mesh filename='model://home_visuals/meshes/{VISUAL_MESHES[name]}'/></geometry>"
            s += f"    <visual>{mesh}</visual>\n"
        elif name != "tray_link":
            s += f"    <visual>{g}<material name='{name}_m'><color rgba='{color}'/></material></visual>\n"
        if collide:
            s += f"    <collision>{g}</collision>\n"
    return s + f"    <inertial>{o}<mass value='{mass}'/>{inertia(mass, size)}</inertial>\n  </link>\n"


def joint(name, kind, parent, child, xyz, rpy="0 0 0", axis=None, limit=None):
    s = f"  <joint name='{name}' type='{kind}'><parent link='{parent}'/><child link='{child}'/><origin xyz='{' '.join(f'{v:.4f}' for v in xyz)}' rpy='{rpy}'/>"
    if axis:
        s += f"<axis xyz='{axis}'/>"
    if limit:
        s += f"<limit lower='{limit[0]:.4f}' upper='{limit[1]:.4f}' effort='{limit[2]}' velocity='4.8'/><dynamics damping='2.0' friction='0.05'/>"
    return s + "</joint>\n"


def color(link, name):
    return f"  <gazebo reference='{link}'><material>Gazebo/{name}</material></gazebo>\n"


def base() -> str:
    b, t, bl = R["base"], R["torso"], R["ballast"]
    s = "  <link name='base_footprint'/>\n"
    s += box_link("base_link", (b["length"], b["width"] - 0.04, 0.094), 1.373, "0.2 0.2 0.22 1", (b["center"][0], 0, 0.047))
    s += joint("base_joint", "fixed", "base_footprint", "base_link", (0, 0, 0.010))
    for side, y in (("left", WHEEL_SEP / 2), ("right", -WHEEL_SEP / 2)):
        g = "<geometry><mesh filename='model://home_visuals/meshes/robot_wheel.obj'/></geometry>"
        # 接触参数逐项实测(静止漂移): 原参数 odom 空转 0.38°/s, 会带偏 AMCL; 现为 0.00 mm/s、0.000°/s。
        # 关键: 球形接触面、不设随轮转动的 fdir1、minDepth 0、万向轮保留 0.3 摩擦。
        s += (f"  <link name='wheel_{side}_link'><visual>{g}</visual><collision><geometry><sphere radius='{WHEEL_R}'/></geometry></collision>"
              f"<inertial><mass value='0.06'/><inertia ixx='2e-5' ixy='0' ixz='0' iyy='2e-5' iyz='0' izz='3.5e-5'/></inertial></link>\n")
        s += joint(f"wheel_{side}_joint", "continuous", "base_link", f"wheel_{side}_link", (0, y, 0.023), "-1.5708 0 0", "0 0 1")
        s += f"  <gazebo reference='wheel_{side}_link'><mu1>10000</mu1><mu2>10000</mu2><kp>10000000</kp><kd>1000</kd><minDepth>0.0</minDepth><maxVel>0.1</maxVel></gazebo>\n"
        r = 0.008
        s += (f"  <link name='caster_{side}_link'><collision><geometry><sphere radius='{r}'/></geometry></collision>"
              f"<inertial><mass value='0.01'/><inertia ixx='1e-5' ixy='0' ixz='0' iyy='1e-5' iyz='0' izz='1e-5'/></inertial></link>\n")
        s += joint(f"caster_{side}_joint", "fixed", "base_link", f"caster_{side}_link", (CASTER_X, 0.064 if side == "left" else -0.064, r - 0.010))
        s += f"  <gazebo reference='caster_{side}_link'><mu1>0.3</mu1><mu2>0.3</mu2><kp>10000000</kp><kd>1000</kd><minDepth>0.0</minDepth><maxVel>1.0</maxVel></gazebo>\n"
    s += box_link("ballast_link", bl["size"], bl["mass"], "0.1 0.1 0.1 1")
    s += joint("ballast_joint", "fixed", "base_footprint", "ballast_link", bl["pose"])
    h = t["z"][1] - t["z"][0]
    s += box_link("torso_link", (*t["size"], h), t["mass"], "0.95 0.93 0.88 1")
    s += joint("torso_joint", "fixed", "base_footprint", "torso_link", (*t["center"], t["z"][0] + h / 2))
    s += box_link("head_link", (0.05, 0.22, R["head_height"] - t["z"][1]), 0.4, "0.8 0.8 0.82 1")
    s += joint("head_joint", "fixed", "base_footprint", "head_link", (t["center"][0], 0, (R["head_height"] + t["z"][1]) / 2))
    s += box_link("base_scan", (0.07, 0.07, 0.03), 0.114, "0.1 0.1 0.1 1", collide=False)
    s += joint("scan_joint", "fixed", "base_footprint", "base_scan", R["lidar"]["pose"])
    s += "  <link name='imu_link'/>\n" + joint("imu_joint", "fixed", "base_footprint", "imu_link", (0, 0, 0.078))
    c = R["camera"]
    s += box_link("head_camera_link", (0.02, 0.06, 0.02), 0.03, "0.1 0.1 0.1 1", (-0.015, 0, 0), collide=False)
    s += joint("head_camera_joint", "fixed", "base_footprint", "head_camera_link", c["pose"], f"0 {math.radians(c['pitch_down_deg']):.5f} 0")
    s += "  <link name='head_camera_optical_frame'/>\n" + joint("head_camera_optical_joint", "fixed", "head_camera_link", "head_camera_optical_frame", (0, 0, 0), "-1.570796 0 -1.570796")
    return s


def arm_and_tray() -> str:
    tray, m, br = R["tray"], R["arm"]["mount"], R["arm"]["bracket_half"]
    lx, ly = tray["size_xy"]
    lip, t = tray["lip"], 0.004
    walls = [((sx * (lx - t) / 2, 0, lip / 2), (t, ly, lip)) for sx in (-1, 1)] + [((0, sy * (ly - t) / 2, lip / 2), (lx, t, lip)) for sy in (-1, 1)]
    s = box_link("tray_link", (lx, ly, 0.008), tray["mass"], "0.55 0.6 0.65 1", (0, 0, -0.004), extra=walls)
    s += joint("tray_joint", "fixed", "base_footprint", "tray_link", (*tray["center"], tray["height"]))
    s += "  <gazebo reference='tray_link'><mu1>1.5</mu1><mu2>1.5</mu2></gazebo>\n"
    s += box_link("arm_mount_link", (2 * br, 2 * br, 0.02), 0.15, "0.3 0.3 0.3 1", (0, 0, -0.01))
    s += joint("arm_mount_joint", "fixed", "base_footprint", "arm_mount_link", m)
    dark = "0.25 0.25 0.28 1"
    s += box_link("link1", (0.046, 0.028, 0.040), ARM_MASS["link1"], dark, (0, 0, 0.020), collide=False)
    s += joint("arm_base_joint", "fixed", "arm_mount_link", "link1", (0, 0, 0))
    s += box_link("link2", (0.046, 0.040, 0.063), ARM_MASS["link2"], dark, (0, 0, 0.032), collide=False)
    lim = [(*v, 4.1) for v in A.LIMITS]
    s += joint("joint1", "revolute", "link1", "link2", A.J1, axis="0 0 1", limit=lim[0])
    s += box_link("link3", (0.034, 0.040, 0.140), ARM_MASS["link3"], dark, (0.008, 0, 0.066), collide=False)
    s += joint("joint2", "revolute", "link2", "link3", (0, 0, A.J2_Z), axis="0 1 0", limit=lim[1])
    s += box_link("link4", (0.124, 0.040, 0.034), ARM_MASS["link4"], dark, (0.062, 0, 0))
    s += joint("joint3", "revolute", "link3", "link4", (A.J3[0], 0, A.J3[1]), axis="0 1 0", limit=lim[2])
    s += box_link("link5", (0.070, 0.100, 0.034), ARM_MASS["link5"], dark, (0.033, 0, 0))
    s += joint("joint4", "revolute", "link4", "link5", (A.J4_X, 0, 0), axis="0 1 0", limit=lim[3])
    # 手指: 内侧面在关节坐标 y=0, 尖端超出 end_effector 20.7 mm(STL 实测)
    for side, sg in (("left", 1), ("right", -1)):
        n = f"gripper_{side}_link"
        s += box_link(n, (0.045, 0.010, 0.026), 0.05, "0.15 0.15 0.15 1", (0.0425, sg * 0.005, 0))
        s += joint(f"gripper_{side}_joint", "prismatic", "link5", n, (0.0817, sg * 0.021, 0), axis=f"0 {sg} 0", limit=(-0.010, 0.019, 20)).replace("damping='2.0' friction='0.05'", "damping='8.0' friction='0.2'")
        s += f"  <gazebo reference='{n}'><mu1>2.0</mu1><mu2>2.0</mu2><kp>100000</kp><kd>10</kd><minDepth>0.0002</minDepth><maxVel>0.05</maxVel></gazebo>\n"
    s += "  <link name='end_effector_link'/>\n" + joint("end_effector_joint", "fixed", "link5", "end_effector_link", (A.EE_X, 0, 0))
    # 关节阻尼默认显式积分, 对几十克的连杆会数值发散(整机被弹飞), 必须改隐式
    for j in ("joint1", "joint2", "joint3", "joint4", "gripper_left_joint", "gripper_right_joint"):
        s += f"  <gazebo reference='{j}'><implicitSpringDamper>true</implicitSpringDamper></gazebo>\n"
    names = ["joint1", "joint2", "joint3", "joint4", "gripper_left_joint", "gripper_right_joint"]
    # gazebo_ros2_control 的位置接口是"瞬移"关节: 合拢会把物体挤飞, 抬臂时摩擦力看不到速度、物体留在原地。
    # 因此臂和夹爪都用力矩/力接口 + PID(见 controllers.yaml), 也更接近真实舵机。
    ctl = "".join(f"    <joint name='{j}'><command_interface name='effort'/><state_interface name='position'><param name='initial_value'>{v}</param></state_interface><state_interface name='velocity'/></joint>\n"
                  for j, v in zip(names, [*safe_pose(), 0.0, 0.0]))
    s += ("  <ros2_control name='HomeArm' type='system'>\n    <hardware><plugin>gazebo_ros2_control/GazeboSystem</plugin></hardware>\n" + ctl + "  </ros2_control>\n"
          "  <gazebo><plugin name='gazebo_ros2_control' filename='libgazebo_ros2_control.so'><parameters>__CONTROLLERS__</parameters></plugin></gazebo>\n")
    return s


def safe_pose():
    import json
    return json.loads((Path(__file__).resolve().parents[1] / "src/server/config/arm_presets.json").read_text())["safe_pose"]


def plugins() -> str:
    fov, c = R["lidar"]["half_fov_rad"], R["camera"]
    return f"""  <gazebo><plugin name='diff_drive' filename='libgazebo_ros_diff_drive.so'>
    <update_rate>50</update_rate><left_joint>wheel_left_joint</left_joint><right_joint>wheel_right_joint</right_joint>
    <wheel_separation>{WHEEL_SEP}</wheel_separation><wheel_diameter>{2 * WHEEL_R}</wheel_diameter>
    <max_wheel_torque>5</max_wheel_torque><max_wheel_acceleration>0</max_wheel_acceleration>
    <command_topic>cmd_vel</command_topic><odometry_topic>odom</odometry_topic><odometry_frame>odom</odometry_frame>
    <robot_base_frame>base_footprint</robot_base_frame><publish_odom>true</publish_odom><publish_odom_tf>true</publish_odom_tf>
    <publish_wheel_tf>false</publish_wheel_tf><odometry_source>0</odometry_source>
  </plugin></gazebo>
  <gazebo><plugin name='wheel_states' filename='libgazebo_ros_joint_state_publisher.so'><update_rate>20</update_rate>
    <joint_name>wheel_left_joint</joint_name><joint_name>wheel_right_joint</joint_name></plugin></gazebo>
  <gazebo><plugin name='ground_truth' filename='libgazebo_ros_p3d.so'><ros><remapping>odom:=/sim/ground_truth</remapping></ros>
    <body_name>base_footprint</body_name><frame_name>world</frame_name><update_rate>20</update_rate></plugin></gazebo>
  <gazebo reference='base_scan'><sensor name='lds' type='ray'><always_on>true</always_on><update_rate>8</update_rate>
    <ray><scan><horizontal><samples>270</samples><min_angle>{-fov}</min_angle><max_angle>{fov}</max_angle></horizontal></scan>
      <range><min>0.12</min><max>8.0</max><resolution>0.01</resolution></range><noise><type>gaussian</type><mean>0</mean><stddev>0.01</stddev></noise></ray>
    <plugin name='lds_plugin' filename='libgazebo_ros_ray_sensor.so'><ros><remapping>~/out:=/scan</remapping></ros>
      <output_type>sensor_msgs/LaserScan</output_type><frame_name>base_scan</frame_name></plugin></sensor></gazebo>
  <gazebo reference='imu_link'><sensor name='imu' type='imu'><always_on>true</always_on><update_rate>50</update_rate>
    <plugin name='imu_plugin' filename='libgazebo_ros_imu_sensor.so'><ros><remapping>~/out:=/imu</remapping></ros></plugin></sensor></gazebo>
  <gazebo reference='head_camera_link'><sensor name='head_camera' type='camera'><always_on>true</always_on><update_rate>2</update_rate>
    <camera><horizontal_fov>{math.radians(c['hfov_deg']):.5f}</horizontal_fov><image><width>{c['width']}</width><height>{c['height']}</height><format>R8G8B8</format></image>
      <clip><near>0.05</near><far>10</far></clip></camera>
    <plugin name='head_camera_plugin' filename='libgazebo_ros_camera.so'><camera_name>head_camera</camera_name><frame_name>head_camera_optical_frame</frame_name></plugin></sensor></gazebo>
"""


def com(q=None, payload=0.0):
    """整机质心(机器人系)。q 为关节角; payload 放在末端。"""
    t, bl, tray, m = R["torso"], R["ballast"], R["tray"], R["arm"]["mount"]
    parts = [(1.373, (R["base"]["center"][0], 0, 0.057)), (0.12, (0, 0, 0.033)), (bl["mass"], bl["pose"]),
             (t["mass"], (*t["center"], 0.52)), (0.4, (t["center"][0], 0, 1.02)), (0.114, R["lidar"]["pose"])]
    if q is not None:
        p = A.fk(q, m)
        mid = lambda a, b: tuple((x + y) / 2 for x, y in zip(a, b))  # noqa: E731
        parts += [(tray["mass"], (*tray["center"], tray["height"])), (0.15, m), (0.177, (m[0], m[1], m[2] + 0.04)),
                  (ARM_MASS["link3"], mid(p[0], p[1])), (ARM_MASS["link4"], mid(p[1], p[2])), (ARM_MASS["link5"] + 0.06, mid(p[2], p[3])), (payload, p[3])]
    total = sum(w for w, _ in parts)
    return total, tuple(sum(w * c[i] for w, c in parts) / total for i in range(3))


def stability() -> bool:
    import json
    presets = json.loads((Path(__file__).resolve().parents[1] / "src/server/config/arm_presets.json").read_text())
    ok = True
    poses = [("收臂", presets["safe_pose"], 0.0)]
    for iid, it in presets["items"].items():
        mass = next(i["mass_kg"] for i in L.ITEMS if i["id"] == iid)
        poses += [(f"{iid} {k}", it[k], mass) for k in ("grasp", "lift", "pre_place")]
    saved = R["ballast"]["mass"]
    R["ballast"]["mass"] = 0.0
    _, (bx, _, bz) = com(presets["items"]["remote"]["lift"], 0.12)
    print(f"[INFO] 无配重时抬起遥控器: 质心 x={bx * 100:+.1f} cm(轮轴 x=0 之前即前倾), 可承受减速度 {max(0.0, -bx * 9.81 / bz):.2f} m/s²")
    R["ballast"]["mass"] = saved
    for name, q, load in poses:
        total, (x, _, z) = com(q, load)
        brake, accel = -x * 9.81 / z, (x - CASTER_X) * 9.81 / z
        good = min(brake, accel) >= 1.5 * R["max_accel"]
        ok &= good
        print(f"[{'PASS' if good else 'FAIL'}] {name}: 总重 {total:.1f} kg, 质心 x={x * 100:+.1f} cm z={z * 100:.0f} cm, 前倾临界减速度 {brake:.2f} m/s²(需 ≥ {1.5 * R['max_accel']:.2f})")
    return ok


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    for body, parts in (("base_only", base() + plugins()), ("single_arm", base() + arm_and_tray() + plugins())):
        (OUT / f"home_robot_{body}.urdf").write_text("<?xml version='1.0'?>\n<robot name='home_robot'>\n" + parts + "</robot>\n", encoding="utf-8", newline="\n")
    print(f"urdf -> {OUT}")
    return 0 if stability() else 1


if __name__ == "__main__":
    sys.exit(main())
