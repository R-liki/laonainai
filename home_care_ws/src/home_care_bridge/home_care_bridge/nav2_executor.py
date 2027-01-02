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
from rclpy.qos import DurabilityPolicy, QoSProfile, qos_profile_sensor_data
from rclpy.time import Time
from sensor_msgs.msg import Image
from std_msgs.msg import Empty, String
from std_srvs.srv import Trigger
from tf2_ros import Buffer, TransformException, TransformListener

from . import topics

DETECT_TIMEOUT_S = 12.0  # 墙钟下限; 无 GPU 仿真时相机帧率低
DETECT_TIMEOUT_MAX_S = 30.0
FRAME_INTERVAL_ALPHA = 0.3  # 相机帧间隔 EWMA 平滑系数
CAMERA_TOPIC = "/head_camera/image_raw"


def detect_timeout_for(frame_interval: float | None) -> float:
    """按实测相机帧间隔放宽识别超时: max(12.0, 0.3 + 3*interval + 2.0), 上限 30 s; 无测量时保持 12 s 下限。"""
    if frame_interval is None or frame_interval <= 0:
        return DETECT_TIMEOUT_S
    return min(DETECT_TIMEOUT_MAX_S, max(DETECT_TIMEOUT_S, 0.3 + 3.0 * frame_interval + 2.0))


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
        # 订阅相机帧只测帧间隔(不处理图像), 用于把识别超时适配到实际帧率
        self.frame_interval: float | None = None
        self._last_frame_at: float | None = None
        node.create_subscription(Image, CAMERA_TOPIC, self._on_image, qos_profile_sensor_data)
        self.items = {}
        self.started_sim = 0.0
        self.action = None
        self.goal_handle = None
        self.result = None
        self.started = 0.0
        self.nav_goal_pending = None
        self.seq = 0  # 用于丢弃过期回调

    def _on_item(self, msg: String):
        try:
            d = json.loads(msg.data)
            item_id = d["id"]
            stamp = float(d["stamp"])
            pose = [float(d["x"]), float(d["y"]), float(d["z"]), float(d["yaw_deg"])]
        except (ValueError, TypeError, KeyError) as err:
            self.node.get_logger().warning(f"忽略非法 item_pose JSON: {err}")
            return
        self.items.setdefault(item_id, []).append((stamp, pose))
        del self.items[item_id][:-5]

    def _on_image(self, _msg):
        now = time.monotonic()
        if self._last_frame_at is not None:
            dt = now - self._last_frame_at
            if 0.0 < dt < DETECT_TIMEOUT_MAX_S:
                self.frame_interval = dt if self.frame_interval is None else (
                    (1.0 - FRAME_INTERVAL_ALPHA) * self.frame_interval + FRAME_INTERVAL_ALPHA * dt)
        self._last_frame_at = now

    def detect_timeout(self) -> float:
        return detect_timeout_for(self.frame_interval)

    def _now(self) -> float:
        return self.node.get_clock().now().nanoseconds * 1e-9

    def _robot_pose(self):
        try:
            t = self.tf.lookup_transform("map", "base_footprint", Time())  # Time() = 最新一帧
        except TransformException:
            return None
        v = t.transform.translation
        return [v.x, v.y, yaw_of(t.transform.rotation)]

    def _nav_fail(self, message: str):
        """导航失败也带 pose=[x,y,yawDeg](TF 可用时), 与后端契约一致。"""
        pose = self._robot_pose()
        self.result = {"success": False, "message": message, **({"pose": pose} if pose else {})}

    def _send_nav_goal(self, g: dict, seq: int):
        if not isinstance(g, dict) or not {"x", "y", "yawDeg"}.issubset(g):
            self._nav_fail("导航目标缺少 x/y/yawDeg")
            return
        try:
            goal = NavigateToPose.Goal()
            goal.pose.header.frame_id = "map"
            goal.pose.header.stamp = self.node.get_clock().now().to_msg()
            goal.pose.pose.position.x, goal.pose.pose.position.y = float(g["x"]), float(g["y"])
            half = math.radians(g["yawDeg"]) / 2
            goal.pose.pose.orientation.z, goal.pose.pose.orientation.w = math.sin(half), math.cos(half)
            self.nav.send_goal_async(goal).add_done_callback(lambda f: self._accepted(seq, f))
        except Exception as err:  # noqa: BLE001 - 目标序列化/发送异常也落到失败结果
            self.node.get_logger().warning(f"构造或发送导航目标失败: {err}")
            self._nav_fail(f"构造或发送导航目标失败: {err}")

    def start(self, action: dict):
        self.seq += 1
        seq = self.seq
        self.action, self.result, self.goal_handle, self.started = action, None, None, time.monotonic()
        self.nav_goal_pending = None
        self.started_sim = self._now()
        kind = action["kind"]
        if kind == "navigate":
            # 非阻塞等待 Nav2 就绪: start_all.sh 在 bridge 出现即切 external, 此时 Nav2 lifecycle 可能还在激活;
            # 未就绪的目标挂起到 poll() 中轮询下发, 避免把启动期竞态变成任务失败与重试次数消耗。
            self.nav_goal_pending = action.get("goal")
        elif kind in self.arm:
            if not self.arm[kind].service_is_ready():  # 非阻塞: 不在回调里等服务器
                self.result = {"success": False, "message": f"机械臂服务未就绪: {kind}"}
                return
            payload = {"kind": kind, "joints": action.get("joints"), "width": action.get("width"),
                       "actionId": action.get("actionId"), "seq": seq}
            self.arm_target.publish(String(data=json.dumps(payload)))
            self.arm[kind].call_async(Trigger.Request()).add_done_callback(lambda f: self._arm_done(seq, f))

    def _accepted(self, seq, future):
        try:
            handle = future.result()
        except Exception as err:  # noqa: BLE001 - 回调异常也要落到失败结果
            if seq == self.seq:
                self.node.get_logger().warning(f"发送导航目标失败: {err}")
                self._nav_fail(f"发送导航目标失败: {err}")
            return
        if seq != self.seq:
            if handle.accepted:
                handle.cancel_goal_async()  # 过期目标立即取消
            return
        if not handle.accepted:
            self._nav_fail("目标被拒绝")
            return
        self.goal_handle = handle
        handle.get_result_async().add_done_callback(lambda f: self._nav_done(seq, f))

    def _nav_done(self, seq, future):
        if seq != self.seq:
            return
        pose = self._robot_pose()
        try:
            status = future.result().status
        except Exception as err:  # noqa: BLE001 - 回调异常也要落到失败结果
            self.node.get_logger().warning(f"导航结果异常: {err}")
            self._nav_fail(f"导航结果异常: {err}")
            return
        if status != 4 or pose is None:  # 4 = SUCCEEDED
            self._nav_fail("导航失败或无法获取位姿")
            return
        g = self.action["goal"]
        err_deg = abs((pose[2] - g["yawDeg"] + 540) % 360 - 180)
        self.result = {"success": True, "pose": pose, "arrival_error_deg": err_deg,
                       "arrival_error_m": math.hypot(pose[0] - g["x"], pose[1] - g["y"])}

    def _arm_done(self, seq, future):
        if seq != self.seq:
            return
        try:
            res = future.result()
            self.result = {"success": bool(res.success), "message": str(res.message or "")[:200]}
        except Exception as err:  # noqa: BLE001 - 服务调用失败也必须给出终态
            self.result = {"success": False, "message": f"机械臂调用失败: {err}"[:200]}

    def cancel(self):
        self.seq += 1
        self.nav_goal_pending = None
        if self.goal_handle:
            self.goal_handle.cancel_goal_async()
        if self.action and self.action["kind"] in self.arm:
            self.arm_stop.publish(Empty())
        self.cmd.publish(Twist())
        self.action = self.goal_handle = self.result = None

    def poll(self):
        if self.action and self.action["kind"] == "navigate" and self.nav_goal_pending is not None:
            if self.nav.server_is_ready():
                g, seq = self.nav_goal_pending, self.seq
                self.nav_goal_pending = None
                self._send_nav_goal(g, seq)
            elif time.monotonic() - self.started > min(float(self.action.get("timeoutS") or 180.0), 30.0):
                self.nav_goal_pending = None
                self._nav_fail("Nav2 在 30 s 内未就绪")
            else:
                return None
            return self.result
        if self.action and self.action["kind"] == "detect":
            # 停稳后的新帧(留 0.3 s), 取两帧一致才采信
            seen = [p for t, p in self.items.get(self.action["itemId"], []) if t >= self.started_sim + 0.3]
            if len(seen) >= 2 and math.dist(seen[-1][:2], seen[-2][:2]) < 0.005:
                # 同时上报此刻机器人位姿: AMCL 在到位后可能又修正过, 混用两个时刻会让抓取点偏移
                pose = self._robot_pose()
                return {"success": True, "item_pose": seen[-1], **({"pose": pose} if pose else {})}
            if time.monotonic() - self.started > self.detect_timeout():
                return {"success": False, "message": "超时未识别到目标"}
            return None
        return self.result
