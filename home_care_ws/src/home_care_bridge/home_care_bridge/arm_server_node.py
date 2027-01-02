"""机械臂服务: /home/arm/{pick,place_tray,safe_pose} (Trigger), /home/arm/stop (话题)。

关节角由后端在线解 IK 后经 /home/arm/target 下发; 这里负责时间参数化、执行、夹爪与夹取判断。
夹取成功与否看【实际开度】: 合拢后开度小于物体宽度 - 6 mm 说明夹空, 按失败上报。
节拍参数(默认值与原行为一致, 不改变 arm_presets.json 的 ETA): v_max / segment_min_s / segment_scale /
gripper_move_s / gripper_hold_s; controller_goal_time_s 默认 2.0, 与 config/controllers.yaml 的 goal_time 对齐。
注意: Ubuntu/Gazebo 下的机械臂实测节奏待复测。
"""
from __future__ import annotations

import json
import math
import threading
from pathlib import Path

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
V_MAX = 0.6  # rad/s; 默认值, 运行时可用参数 v_max 覆盖
SEGMENT_MIN_S = 0.5  # 每段最短时间(逐段停顿)
SEGMENT_SCALE = 1.5  # 角速度安全系数(时间 = scale * 最大关节差 / v_max)
GRIPPER_MOVE_S = 1.0  # 夹爪合拢/张开时间
GRIPPER_HOLD_S = 0.5  # 夹爪末尾保持, 让接触稳定后再读开度
CONTROLLER_GOAL_TIME_S = 2.0  # 与 config/controllers.yaml 的 goal_time: 2.0 对齐
JOINT_KEYS = {"grasp": ("pre", "grasp", "lift"), "place_tray": ("pre", "grasp", "lift"), "safe_pose": ("safe",)}


def _default_items_file() -> Path:
    """优先取 home_care_gazebo 安装 share 下的 config/items.json(兼容非 symlink colcon build 与裸 ros2 run), 回退源码布局。"""
    try:
        from ament_index_python.packages import get_package_share_directory
        p = Path(get_package_share_directory("home_care_gazebo")) / "config" / "items.json"
        if p.is_file():
            return p
    except Exception:  # noqa: BLE001 - 未 source install/setup.bash 时回退源码路径
        pass
    return Path(__file__).resolve().parents[2] / "home_care_gazebo" / "config" / "items.json"


DEFAULT_ITEMS_FILE = _default_items_file()


class Aborted(Exception):
    pass


class ArmServer(Node):
    def __init__(self):
        super().__init__("arm_server")
        self.declare_parameter("items_file", str(DEFAULT_ITEMS_FILE))
        self.declare_parameter("v_max", V_MAX)
        self.declare_parameter("segment_min_s", SEGMENT_MIN_S)
        self.declare_parameter("segment_scale", SEGMENT_SCALE)
        self.declare_parameter("gripper_move_s", GRIPPER_MOVE_S)
        self.declare_parameter("gripper_hold_s", GRIPPER_HOLD_S)
        self.declare_parameter("controller_goal_time_s", CONTROLLER_GOAL_TIME_S)
        items_file = Path(self.get_parameter("items_file").value)
        if not items_file.is_file():
            raise FileNotFoundError(f"items_file 不存在: {items_file} (请通过 items_file 参数指定 config/items.json)")
        with open(items_file, encoding="utf-8") as f:
            self.home_pose = json.load(f)["safe_pose"]
        self.v_max = self._pos_param("v_max", V_MAX)
        self.segment_min_s = self._pos_param("segment_min_s", SEGMENT_MIN_S)
        self.segment_scale = self._pos_param("segment_scale", SEGMENT_SCALE)
        self.gripper_move_s = self._pos_param("gripper_move_s", GRIPPER_MOVE_S)
        self.gripper_hold_s = self._pos_param("gripper_hold_s", GRIPPER_HOLD_S)
        self.controller_goal_time_s = self._pos_param("controller_goal_time_s", CONTROLLER_GOAL_TIME_S)
        if self.controller_goal_time_s < self.segment_min_s:
            self.get_logger().warning("controller_goal_time_s 小于 segment_min_s, 控制器可能在到位前判超时; 请与 config/controllers.yaml 的 goal_time 对齐")
        self.get_logger().info(
            f"机械臂节拍: v_max={self.v_max:.3f} rad/s, segment_min_s={self.segment_min_s:.2f}, segment_scale={self.segment_scale:.2f}, "
            f"gripper_move_s={self.gripper_move_s:.2f}, gripper_hold_s={self.gripper_hold_s:.2f}, "
            f"controller_goal_time_s={self.controller_goal_time_s:.2f}")
        self.q: dict[str, float] = {}
        self.target: dict = {}
        self._lock = threading.RLock()  # 订阅回调与可重入服务回调可能并发: 读写 q/target 都取快照
        self.active_goal = None
        self.epoch = 0
        # 服务里要 await 动作结果: 默认互斥回调组会自己锁死自己, 必须可重入
        cg = ReentrantCallbackGroup()
        self.arm = ActionClient(self, FollowJointTrajectory, "/arm_controller/follow_joint_trajectory", callback_group=cg)
        self.grip = ActionClient(self, FollowJointTrajectory, "/gripper_controller/follow_joint_trajectory", callback_group=cg)
        self.state = self.create_publisher(String, topics.ARM_STATE, 10)
        latched = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL)
        self.create_subscription(JointState, "/joint_states", self._on_joint_state, 10)
        self.create_subscription(String, topics.ARM_TARGET, self._on_target, latched)
        self.create_subscription(Empty, topics.ARM_STOP, self._on_stop, 10)
        for kind, fn in (("grasp", self._pick), ("place_tray", self._place), ("safe_pose", self._safe)):
            self.create_service(Trigger, topics.ARM_SERVICES[kind], self._wrap(kind, fn), callback_group=cg)

        self.homing = self.create_timer(0.5, self._home, callback_group=cg)

    def _pos_param(self, name: str, default: float) -> float:
        try:
            value = float(self.get_parameter(name).value)
        except (TypeError, ValueError):
            value = float("nan")
        if not math.isfinite(value) or value <= 0:
            self.get_logger().warning(f"参数 {name} 无效, 回退到 {default}")
            return default
        return value

    def _on_joint_state(self, msg: JointState):
        with self._lock:
            self.q.update(zip(msg.name, msg.position))

    def _on_target(self, msg: String):
        try:
            target = json.loads(msg.data)
        except (TypeError, ValueError) as err:
            self.get_logger().warning(f"忽略非法 arm target JSON: {err}")
            return
        if not isinstance(target, dict):
            self.get_logger().warning("忽略非对象 arm target")
            return
        with self._lock:
            self.target = target

    def _joints_ready(self) -> bool:
        with self._lock:
            return all(j in self.q for j in ARM + GRIP)

    def _validated_target(self, kind: str) -> dict:
        with self._lock:
            target = dict(self.target) if isinstance(self.target, dict) else None
        if target is None or target.get("kind") != kind:
            raise RuntimeError("没有对应的关节目标")
        action_id = target.get("actionId")
        if not isinstance(action_id, str) or not action_id.strip():
            raise RuntimeError("关节目标缺少有效 actionId")
        seq = target.get("seq")
        if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
            raise RuntimeError("关节目标缺少有效 seq")
        return target

    async def _home(self):
        """控制器就绪后先归位一次(上电时机械臂位置不确定)。"""
        if not self._joints_ready() or not self.arm.server_is_ready() or not self.grip.server_is_ready():
            return
        self.homing.cancel()
        if self.epoch:
            return  # 已有正式动作
        try:
            await self._gripper(0.060, 0)
            await self._move(0, self.home_pose)
            self.get_logger().info("机械臂已归位")
        except Exception as err:  # noqa: BLE001 - 归位失败不能让定时器回调崩掉
            self.get_logger().warning(f"归位未完成: {err}")

    def _on_stop(self, _):
        self.epoch += 1
        if self.active_goal:
            self.active_goal.cancel_goal_async()

    def _wrap(self, kind, fn):
        async def call(_req, res):
            self.epoch += 1
            epoch = self.epoch
            try:
                self.state.publish(String(data=json.dumps({"state": "moving", "kind": kind})))
                target = self._validated_target(kind)
                joints = target.get("joints")
                if not isinstance(joints, dict):
                    raise RuntimeError("关节目标格式错误")
                missing = [k for k in JOINT_KEYS[kind] if k not in joints]
                if missing:
                    raise RuntimeError(f"关节目标缺少字段: {', '.join(missing)}")
                for k in JOINT_KEYS[kind]:
                    if not isinstance(joints[k], (list, tuple)) or len(joints[k]) != len(ARM):
                        raise RuntimeError(f"关节目标 {k} 需要 {len(ARM)} 个关节角")
                if kind == "grasp":
                    try:
                        float(target["width"])
                    except (KeyError, TypeError, ValueError) as err:
                        raise RuntimeError(f"缺少有效的 width: {err}") from err
                if not self._joints_ready():
                    raise RuntimeError("未收到关节状态")
                res.message = await fn(joints, target, epoch)
                res.success = True
            except Exception as err:  # noqa: BLE001 - 失败分支也必须回复服务
                res.success, res.message = False, str(err) or type(err).__name__
            self.get_logger().info(f"{kind}: {'ok' if res.success else 'FAIL'} {res.message}")
            try:
                self.state.publish(String(data=json.dumps({"state": "idle", "kind": kind, "success": res.success})))
            except Exception as err:  # noqa: BLE001 - 状态发布失败不影响服务回复
                self.get_logger().warning(f"发布 {kind} 状态失败: {err}")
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
        """逐段停顿的三次样条(端点速度 0)。时间参数化由 v_max / segment_min_s / segment_scale 决定。"""
        with self._lock:
            prev = [self.q[j] for j in ARM]
        t, points = 0.0, []
        for w in waypoints:
            t += max(self.segment_min_s, self.segment_scale * max(abs(a - b) for a, b in zip(w, prev)) / self.v_max)
            points.append((t, w))
            prev = w
        await self._run(self.arm, ARM, points, epoch)

    def gap(self) -> float:
        with self._lock:
            return sum(self.q[j] + GRIP_OFFSET for j in GRIP)

    async def _gripper(self, gap, epoch, seconds=None):
        seconds = self.gripper_move_s if seconds is None else seconds
        pos = max(-0.010, min(0.019, gap / 2 - GRIP_OFFSET))
        with self._lock:
            now = [self.q[j] for j in GRIP]
        # 末尾保持 gripper_hold_s, 让接触稳定后再读开度
        await self._run(self.grip, GRIP, [(0.05, now), (seconds, [pos, pos]), (seconds + self.gripper_hold_s, [pos, pos])], epoch, check=False)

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
