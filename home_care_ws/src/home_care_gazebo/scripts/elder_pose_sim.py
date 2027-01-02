#!/usr/bin/env python3
"""可动老人(Gazebo actor)的真值位姿发布。

Gazebo 的 <actor> 没有碰撞体, 也不会出现在 /sim/model_states 里。这里按与 world 文件同源的航点表
(config/elder_path.json, 由 tools/export_layout.py 从 tools/home_layout.py 生成) 做时间上的
匀速直线插值, 发布:
  /home/sim/elder/<id>/pose   geometry_msgs/PoseStamped (map 系, 时间戳为仿真时间)
  TF  map -> elder_<id>
用途: 人体检测的对照真值、手环"运动状态"模拟、老人身边减速(P1)。
与画面中实际位置的差异来自 Gazebo 自身的样条插值, 量级为厘米级。
"""
from __future__ import annotations

import json
import math

import rclpy
from ament_index_python.packages import get_package_share_directory
from geometry_msgs.msg import PoseStamped, TransformStamped
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, HistoryPolicy, QoSProfile, ReliabilityPolicy
from rosgraph_msgs.msg import Clock
from tf2_ros import TransformBroadcaster

RAD = math.pi / 180.0


def _lerp_yaw(a: float, b: float, f: float) -> float:
    """朝向按最短弧插值(输入输出都是弧度)。"""
    d = (b - a + math.pi) % (2 * math.pi) - math.pi
    return a + d * f


class ActorPath:
    def __init__(self, spec: dict):
        self.loop_s = float(spec["loop_s"])
        self.wps = [(float(t), float(x), float(y), float(yaw) * RAD) for t, x, y, yaw in spec["waypoints"]]
        if len(self.wps) < 2 or not math.isfinite(self.loop_s) or self.loop_s <= 0:
            raise ValueError("actor 轨迹至少两个航点且 loop_s > 0")
        for (t0, *_), (t1, *_) in zip(self.wps, self.wps[1:]):
            dt = t1 - t0
            if not math.isfinite(dt) or dt <= 0:  # 防止 dt=0 除零 / 逆序时间
                raise ValueError("actor 航点时间必须严格递增")
        self.speed = [math.hypot(self.wps[i + 1][1] - self.wps[i][1], self.wps[i + 1][2] - self.wps[i][2]) / (self.wps[i + 1][0] - self.wps[i][0])
                      for i in range(len(self.wps) - 1)]

    def pose(self, t: float):
        """返回 (x, y, yaw_rad, speed_m_s); t 为仿真时间(秒)。"""
        u = t % self.loop_s
        for i in range(len(self.wps) - 1):
            t0, x0, y0, a0 = self.wps[i]
            t1, x1, y1, a1 = self.wps[i + 1]
            if t0 <= u < t1 and t1 > t0:
                f = (u - t0) / (t1 - t0)
                return x0 + (x1 - x0) * f, y0 + (y1 - y0) * f, _lerp_yaw(a0, a1, f), self.speed[i]
        return self.wps[-1][1], self.wps[-1][2], self.wps[-1][3], 0.0


class ElderPoseSim(Node):
    def __init__(self):
        super().__init__("elder_pose_sim")
        default = get_package_share_directory("home_care_gazebo") + "/config/elder_path.json"
        self.declare_parameter("path_file", default)
        self.declare_parameter("publish_hz", 10.0)
        path_file = self.get_parameter("path_file").value
        hz = float(self.get_parameter("publish_hz").value)
        if not math.isfinite(hz) or hz <= 0:
            self.get_logger().warning(f"publish_hz={hz} 无效, 回退到 10.0 Hz")
            hz = 10.0
        self.period = 1.0 / hz
        with open(path_file, encoding="utf-8") as f:
            spec = json.load(f)
        self.paths = {eid: ActorPath(s) for eid, s in spec.items()}
        if not self.paths:
            self.get_logger().warning(f"{path_file} 里没有可动老人轨迹, 节点空转")
        # 真值是慢变的"静态样"数据: 瞬态本地 + 可靠, 让晚启动的订阅者也能立刻拿到
        qos = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL, reliability=ReliabilityPolicy.RELIABLE)
        self.pubs = {eid: self.create_publisher(PoseStamped, f"/home/sim/elder/{eid}/pose", qos) for eid in self.paths}
        self.tf = TransformBroadcaster(self)
        self.last_pub = -1.0
        # gazebo_ros 发布的 /clock 是 BEST_EFFORT: 订阅端也必须是 BEST_EFFORT, 否则 QoS 不兼容收不到
        clock_qos = QoSProfile(depth=1, history=HistoryPolicy.KEEP_LAST, durability=DurabilityPolicy.VOLATILE, reliability=ReliabilityPolicy.BEST_EFFORT)
        self.create_subscription(Clock, "/clock", self.on_clock, clock_qos)
        self.get_logger().info(f"elder_pose_sim: {list(self.paths)} 轨迹来自 {path_file}")

    def on_clock(self, msg: Clock):
        t = msg.clock.sec + msg.clock.nanosec * 1e-9
        if t - self.last_pub < self.period:
            return
        self.last_pub = t
        for eid, path in self.paths.items():
            x, y, yaw, speed = path.pose(t)
            qz, qw = math.sin(yaw / 2), math.cos(yaw / 2)
            ps = PoseStamped()
            ps.header.frame_id = "map"
            ps.header.stamp = msg.clock
            ps.pose.position.x, ps.pose.position.y, ps.pose.orientation.z, ps.pose.orientation.w = x, y, qz, qw
            self.pubs[eid].publish(ps)
            tf = TransformStamped()
            tf.header = ps.header
            tf.child_frame_id = f"elder_{eid}"
            tf.transform.translation.x, tf.transform.translation.y = x, y
            tf.transform.rotation.z, tf.transform.rotation.w = qz, qw
            self.tf.sendTransform(tf)


def main():
    rclpy.init()
    node = ElderPoseSim()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
