"""ROS 2 执行器: Nav2 NavigateToPose + 机械臂 Trigger 服务。

配套节点: arm_server(关节轨迹执行) 与 item_detector(ArUco)。没有收到识别结果就按失败上报, 不伪造识别。
"""
from __future__ import annotations

import json
import math
import time

from geometry_msgs.msg import Twist
from nav2_msgs.action import NavigateToPose
from rclpy.action import ActionClient
from rclpy.qos import DurabilityPolicy, QoSProfile
from rclpy.time import Time
from std_msgs.msg import Empty, String
from std_srvs.srv import Trigger
from tf2_ros import Buffer, TransformException, TransformListener

from . import topics

DETECT_TIMEOUT_S = 12.0  # 墙钟; 无 GPU 仿真时相机帧率低


def yaw_of(q) -> float:
    return math.degrees(math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)))


class Nav2Executor:
    def __init__(self, node):
        self.node = node
        self.nav = ActionClient(node, NavigateToPose, "navigate_to_pose")
        self.cmd = node.create_publisher(Twist, "/cmd_vel", 10)
        self.arm_target = node.create_publisher(String, topics.ARM_TARGET, QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL))
        self.arm_stop = node.create_publisher(Empty, topics.ARM_STOP, 10)
        self.arm = {k: node.create_client(Trigger, v) for k, v in topics.ARM_SERVICES.items()}
        self.tf = Buffer()
        self.listener = TransformListener(self.tf, node)
        node.create_subscription(String, topics.ITEM_POSE, self._on_item, 10)
        self.items = {}
        self.started_sim = 0.0
        self.action = None
        self.goal_handle = None
        self.result = None
        self.started = 0.0
        self.seq = 0  # 用于丢弃过期回调

    def _on_item(self, msg: String):
        d = json.loads(msg.data)
        self.items.setdefault(d["id"], []).append((d["stamp"], [d["x"], d["y"], d["z"], d["yaw_deg"]]))
        del self.items[d["id"]][:-5]

    def _now(self) -> float:
        return self.node.get_clock().now().nanoseconds * 1e-9

    def _robot_pose(self):
        try:
            t = self.tf.lookup_transform("map", "base_footprint", Time())  # Time() = 最新一帧
        except TransformException:
            return None
        v = t.transform.translation
        return [v.x, v.y, yaw_of(t.transform.rotation)]

    def start(self, action: dict):
        self.seq += 1
        seq = self.seq
        self.action, self.result, self.goal_handle, self.started = action, None, None, time.monotonic()
        self.started_sim = self._now()
        kind = action["kind"]
        if kind == "navigate":
            if not self.nav.wait_for_server(timeout_sec=1.0):
                self.result = {"success": False, "message": "Nav2 未就绪"}
                return
            goal = NavigateToPose.Goal()
            g = action["goal"]
            goal.pose.header.frame_id = "map"
            goal.pose.header.stamp = self.node.get_clock().now().to_msg()
            goal.pose.pose.position.x, goal.pose.pose.position.y = float(g["x"]), float(g["y"])
            half = math.radians(g["yawDeg"]) / 2
            goal.pose.pose.orientation.z, goal.pose.pose.orientation.w = math.sin(half), math.cos(half)
            self.nav.send_goal_async(goal).add_done_callback(lambda f: self._accepted(seq, f))
        elif kind in self.arm:
            self.arm_target.publish(String(data=json.dumps({"kind": kind, "joints": action.get("joints"), "width": action.get("width")})))
            if not self.arm[kind].wait_for_service(timeout_sec=1.0):
                self.result = {"success": False, "message": f"机械臂服务未就绪: {kind}"}
                return
            self.arm[kind].call_async(Trigger.Request()).add_done_callback(lambda f: self._arm_done(seq, f))

    def _accepted(self, seq, future):
        handle = future.result()
        if seq != self.seq:
            if handle.accepted:
                handle.cancel_goal_async()  # 过期目标立即取消
            return
        if not handle.accepted:
            self.result = {"success": False, "message": "目标被拒绝"}
            return
        self.goal_handle = handle
        handle.get_result_async().add_done_callback(lambda f: self._nav_done(seq, f))

    def _nav_done(self, seq, future):
        if seq != self.seq:
            return
        pose = self._robot_pose()
        if future.result().status != 4 or pose is None:  # 4 = SUCCEEDED
            self.result = {"success": False, "message": "导航失败或无法获取位姿"}
            return
        g = self.action["goal"]
        err_deg = abs((pose[2] - g["yawDeg"] + 540) % 360 - 180)
        self.result = {"success": True, "pose": pose, "arrival_error_deg": err_deg,
                       "arrival_error_m": math.hypot(pose[0] - g["x"], pose[1] - g["y"])}

    def _arm_done(self, seq, future):
        if seq == self.seq:
            res = future.result()
            self.result = {"success": bool(res.success), "message": res.message[:200]}

    def cancel(self):
        self.seq += 1
        if self.goal_handle:
            self.goal_handle.cancel_goal_async()
        if self.action and self.action["kind"] in self.arm:
            self.arm_stop.publish(Empty())
        self.cmd.publish(Twist())
        self.action = self.goal_handle = self.result = None

    def poll(self):
        if self.action and self.action["kind"] == "detect":
            # 停稳后的新帧(留 0.3 s), 取两帧一致才采信
            seen = [p for t, p in self.items.get(self.action["itemId"], []) if t >= self.started_sim + 0.3]
            if len(seen) >= 2 and math.dist(seen[-1][:2], seen[-2][:2]) < 0.005:
                # 同时上报此刻机器人位姿: AMCL 在到位后可能又修正过, 混用两个时刻会让抓取点偏移
                pose = self._robot_pose()
                return {"success": True, "item_pose": seen[-1], **({"pose": pose} if pose else {})}
            if time.monotonic() - self.started > DETECT_TIMEOUT_S:
                return {"success": False, "message": "超时未识别到目标"}
            return None
        return self.result
