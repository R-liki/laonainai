"""机械臂服务: /home/arm/{pick,place_tray,safe_pose} (Trigger), /home/arm/stop (话题)。

关节角由后端在线解 IK 后经 /home/arm/target 下发; 这里负责时间参数化、执行、夹爪与夹取判断。
夹取成功与否看【实际开度】: 合拢后开度小于物体宽度 - 6 mm 说明夹空, 按失败上报。
"""
from __future__ import annotations

import json

import rclpy
from builtin_interfaces.msg import Duration
from control_msgs.action import FollowJointTrajectory
from rclpy.action import ActionClient
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, QoSProfile
from sensor_msgs.msg import JointState
from std_msgs.msg import Empty, String
from std_srvs.srv import Trigger
from trajectory_msgs.msg import JointTrajectory, JointTrajectoryPoint

from . import topics

ARM = ["joint1", "joint2", "joint3", "joint4"]
GRIP = ["gripper_left_joint", "gripper_right_joint"]
GRIP_OFFSET = 0.021  # 单指开度 = 关节值 + 0.021
V_MAX = 0.6  # rad/s


class Aborted(Exception):
    pass


class ArmServer(Node):
    def __init__(self):
        super().__init__("arm_server")
        self.declare_parameter("items_file", "")
        with open(self.get_parameter("items_file").value, encoding="utf-8") as f:
            self.home_pose = json.load(f)["safe_pose"]
        self.q: dict[str, float] = {}
        self.target: dict = {}
        self.active_goal = None
        self.epoch = 0
        # 服务里要 await 动作结果: 默认互斥回调组会自己锁死自己, 必须可重入
        cg = ReentrantCallbackGroup()
        self.arm = ActionClient(self, FollowJointTrajectory, "/arm_controller/follow_joint_trajectory", callback_group=cg)
        self.grip = ActionClient(self, FollowJointTrajectory, "/gripper_controller/follow_joint_trajectory", callback_group=cg)
        self.state = self.create_publisher(String, topics.ARM_STATE, 10)
        latched = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL)
        self.create_subscription(JointState, "/joint_states", lambda m: self.q.update(zip(m.name, m.position)), 10)
        self.create_subscription(String, topics.ARM_TARGET, lambda m: setattr(self, "target", json.loads(m.data)), latched)
        self.create_subscription(Empty, topics.ARM_STOP, self._on_stop, 10)
        for kind, fn in (("grasp", self._pick), ("place_tray", self._place), ("safe_pose", self._safe)):
            self.create_service(Trigger, topics.ARM_SERVICES[kind], self._wrap(kind, fn), callback_group=cg)

        self.homing = self.create_timer(0.5, self._home, callback_group=cg)

    async def _home(self):
        """控制器就绪后先归位一次(上电时机械臂位置不确定)。"""
        if not all(j in self.q for j in ARM + GRIP) or not self.arm.server_is_ready() or not self.grip.server_is_ready():
            return
        self.homing.cancel()
        if self.epoch:
            return  # 已有正式动作
        try:
            await self._gripper(0.060, 0)
            await self._move(0, self.home_pose)
            self.get_logger().info("机械臂已归位")
        except (Aborted, RuntimeError) as err:
            self.get_logger().warning(f"归位未完成: {err}")

    def _on_stop(self, _):
        self.epoch += 1
        if self.active_goal:
            self.active_goal.cancel_goal_async()

    def _wrap(self, kind, fn):
        async def call(_req, res):
            self.epoch += 1
            epoch = self.epoch
            self.state.publish(String(data=json.dumps({"state": "moving", "kind": kind})))
            try:
                if self.target.get("kind") != kind or not self.target.get("joints"):
                    raise RuntimeError("没有对应的关节目标")
                if not all(j in self.q for j in ARM + GRIP):
                    raise RuntimeError("未收到关节状态")
                res.message = await fn(self.target["joints"], self.target, epoch)
                res.success = True
            except (Aborted, RuntimeError) as err:
                res.success, res.message = False, str(err) or "已中止"
            self.get_logger().info(f"{kind}: {'ok' if res.success else 'FAIL'} {res.message}")
            self.state.publish(String(data=json.dumps({"state": "idle", "kind": kind, "success": res.success})))
            return res
        return call

    async def _run(self, client, names, points, epoch, check=True):
        if epoch != self.epoch:
            raise Aborted("动作已被取代")
        if not client.server_is_ready():
            raise RuntimeError("控制器未就绪")
        goal = FollowJointTrajectory.Goal()
        goal.trajectory = JointTrajectory(joint_names=names)
        for t, pos in points:
            goal.trajectory.points.append(JointTrajectoryPoint(positions=[float(p) for p in pos], velocities=[0.0] * len(names),
                                                               time_from_start=Duration(sec=int(t), nanosec=int((t % 1) * 1e9))))
        handle = await client.send_goal_async(goal)
        if not handle.accepted:
            raise RuntimeError("控制器拒绝轨迹")
        self.active_goal = handle
        result = await handle.get_result_async()
        self.active_goal = None
        if epoch != self.epoch:
            raise Aborted("动作已被取消")
        if check and result.result.error_code != 0:
            raise RuntimeError(f"轨迹执行失败 {result.result.error_code} {result.result.error_string}")

    async def _move(self, epoch, *waypoints):
        """逐段停顿的三次样条(端点速度 0)。"""
        t, prev, points = 0.0, [self.q[j] for j in ARM], []
        for w in waypoints:
            t += max(0.5, 1.5 * max(abs(a - b) for a, b in zip(w, prev)) / V_MAX)
            points.append((t, w))
            prev = w
        await self._run(self.arm, ARM, points, epoch)

    def gap(self) -> float:
        return sum(self.q[j] + GRIP_OFFSET for j in GRIP)

    async def _gripper(self, gap, epoch, seconds=1.0):
        pos = max(-0.010, min(0.019, gap / 2 - GRIP_OFFSET))
        now = [self.q[j] for j in GRIP]
        # 末尾保持 0.5 s, 让接触稳定后再读开度
        await self._run(self.grip, GRIP, [(0.05, now), (seconds, [pos, pos]), (seconds + 0.5, [pos, pos])], epoch, check=False)

    async def _pick(self, j, target, epoch):
        width = float(target["width"])
        await self._gripper(0.080, epoch)
        await self._move(epoch, j["pre"], j["grasp"])
        await self._gripper(width - 0.010, epoch)
        closed = self.gap()
        if closed < width - 0.006:
            await self._gripper(0.080, epoch)
            await self._move(epoch, j["lift"])
            raise RuntimeError(f"夹空, 合拢后开度 {closed * 1000:.1f} mm")
        await self._move(epoch, j["lift"])
        if self.gap() < width - 0.006:
            raise RuntimeError("抬起时滑落")
        return f"夹住, 开度 {self.gap() * 1000:.1f} mm"

    async def _place(self, j, _target, epoch):
        await self._move(epoch, j["pre"], j["grasp"])
        await self._gripper(0.080, epoch)
        await self._move(epoch, j["lift"])
        return "已放入托盘"

    async def _safe(self, j, _target, epoch):
        await self._move(epoch, j["safe"])
        return "已收臂"


def main():
    rclpy.init()
    node = ArmServer()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
