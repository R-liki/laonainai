"""视觉节点: 头部相机 → 检测器(fake / yolo) → 人体 / 物品清单(/home/detect/vision/persons, /home/detect/vision/items, 机器人系, 匿名)
+ 可选的 /home/detect/item_pose(与 bridge 的 ITEM_POSE 同一 JSON 形态, map 系)。

  无相机演示(假检测器按剧本给结果):  ros2 run home_care_vision vision --ros-args -p detector:=fake -p fake_profile:=table
  目标机 YOLO(需 pip install ultralytics 与权重):  ros2 run home_care_vision vision --ros-args -p detector:=yolo
  ros2 launch home_care_vision vision.launch.py detector:=fake device_id:=A01 use_sim_time:=true

隐私: 图像只在内存里处理, 不落盘、不转发、不识别人脸、不做跌倒检测; 日志与话题里只有编号 / 框 / 距离 / 统计, 没有图像内容。
内存里最多留最新一帧(fake 模式根本不解码像素)。
publish_item_pose 默认 false: ITEM_POSE 的位姿会被 nav2_executor 与后端直接用于 detect 的"两帧一致"判定与 graspable 门控,
框 + 支撑平面估计的精度(未实测)不够, 与 ArUco item_detector 混入同一话题还会让 detect 超时 —— 项目计划: ArUco 位姿优先、YOLO 负责人体与兜底。
本文件是包里唯一 import rclpy 的文件; 其余模块可在没有 ROS 的机器上单测。
"""
from __future__ import annotations

import json
import math
import time as _time

try:
    import numpy as np
    import rclpy
    from rclpy.node import Node
    from rclpy.qos import qos_profile_sensor_data
    from rclpy.time import Time
    from sensor_msgs.msg import CameraInfo, Image
    from std_msgs.msg import String
    from tf2_ros import Buffer, TransformException, TransformListener
except ModuleNotFoundError as err:  # 云端沙箱 / 没装 ROS 2 的机器
    raise ModuleNotFoundError(
        f"home_care_vision.vision_node 需要在 ROS 2 环境(如 Humble)里运行, 缺少模块 {err.name!r}: "
        "请到目标机 source /opt/ros/humble/setup.bash 并 colcon build 后再 ros2 run; "
        "云端沙箱没有 ROS, 只能跑纯逻辑单测(python3 -m pytest -q home_care_ws/src/home_care_vision/test)") from err

from . import geometry as geo
from . import messages as ms
from .detector import DEVICE_IDS, build_detector, is_finite_number
from .privacy import ImagePolicy

DEFAULTS = {  # 参数名 → 默认值(先声明再读取; 类型由默认值决定, 命令行按 YAML 解析)
    "detector": "fake",  # fake(假检测器) | yolo(占位, 需 ultralytics 与权重)
    "camera_topic": "/head_camera/image_raw",  # URDF 插件 <camera_name>head_camera</camera_name> → /head_camera/image_raw
    "camera_info_topic": "/head_camera/camera_info",
    "publish_rate_hz": 2.0,  # 处理 / 发布频率上限(相机标称 2 Hz); 更快的帧直接丢弃
    "min_score": 0.5,
    "device_id": "A01",  # 当前服务的老人设备编号(只用于日志与审计事件的上下文; 不把画面里的人和编号绑定), 只允许 A01 / A02
    # 相机模型: 与 URDF(tools/home_layout.py ROBOT["camera"])一致; CameraInfo 到了以后内参以 K 为准
    "image_width": 1280, "image_height": 960, "hfov_deg": 66.0,
    "camera_x_m": -0.06, "camera_height_m": 1.10, "camera_pitch_deg": 40.0,
    "item_plane_z": geo.COFFEE_TABLE_Z,  # 物品支撑面高度(茶几桌面); 估距离用
    "person_plane_z": geo.FLOOR_Z,  # 人体: 脚踩的地面
    "max_range_m": 5.0,  # 更远的估计丢弃(户型 7 m × 5 m; 越远误差越大)
    "items_topic": ms.ITEMS_TOPIC, "persons_topic": ms.PERSONS_TOPIC,
    "publish_item_pose": False,  # true 才往 ITEM_POSE 发(需要 TF map→base_footprint 且检测带 yaw_deg)
    "item_pose_topic": ms.ITEM_POSE_TOPIC, "map_frame": "map", "base_frame": ms.ROBOT_FRAME,
    "fake_profile": "table", "fake_seed": 0, "fake_yaw": False,  # fake_yaw=true: 假检测器给物品一个剧本朝向, 才能演示 ITEM_POSE 契约
    "yolo_weights": "yolov8n.pt", "yolo_conf": 0.25, "yolo_imgsz": 320, "yolo_device": "cpu",  # 一切推理走 CPU(项目计划 §5)
    "max_frames_in_memory": 2,  # 内存里最多留几帧(设计上只留最新一帧; 上限 4)
    "log_every": 30,  # 每处理多少帧打一行审计事件(计数)
    "warn_every_s": 5.0,  # 同一类告警最短间隔
}
SUPPORTED_ENCODINGS = ("rgb8", "bgr8")  # Gazebo R8G8B8 → rgb8


def _rotate(q, v):
    """四元数 (x, y, z, w) 旋转向量(与 bridge marker_math.rotate 相同)。"""
    x, y, z, w = q
    tx, ty, tz = 2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])
    return (v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx)


def _yaw_deg(q) -> float:
    """四元数 → 偏航角(度, 逆时针正)。"""
    x, y, z, w = q
    return math.degrees(math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)))


class _Shape:
    """只有 shape 的占位"图像": 假检测器只需要帧尺寸, 不需要像素(fake 模式不解码图像)。"""

    __slots__ = ("shape",)

    def __init__(self, height: int, width: int):
        self.shape = (height, width, 3)


class VisionNode(Node):
    def __init__(self):
        super().__init__("home_care_vision")
        for name, default in DEFAULTS.items():
            self.declare_parameter(name, default)
        kind = str(self.get_parameter("detector").value)
        if kind not in ("fake", "yolo"):
            raise ValueError("参数 detector 只能是 fake(假检测器) 或 yolo(需 ultralytics 与权重)")
        self.device_id = str(self.get_parameter("device_id").value).strip()
        if self.device_id not in DEVICE_IDS:
            raise ValueError(f"参数 device_id 只能是 {DEVICE_IDS} 之一(后端只接受这两个设备编号), 收到 {self.device_id!r}")
        self.rate = self._number("publish_rate_hz")
        self.min_score = self._number("min_score")
        frames = int(self._number("max_frames_in_memory"))
        if not 0 < self.rate <= 30:
            raise ValueError("参数 publish_rate_hz 必须在 (0, 30]")
        if not 0 <= self.min_score <= 1:
            raise ValueError("参数 min_score 必须在 0–1")
        self.log_every = int(self._number("log_every"))
        self.warn_every_s = self._number("warn_every_s")
        if self.log_every < 1 or self.warn_every_s <= 0:
            raise ValueError("参数 log_every 必须 ≥ 1, warn_every_s 必须为正数")
        self._warn_at: dict = {}  # 各类告警上次时间(_warn 用)
        self.policy = ImagePolicy(frames)
        self.item_plane_z, self.person_plane_z = self._number("item_plane_z"), self._number("person_plane_z")
        self.max_range = self._number("max_range_m")
        self.publish_item_pose = self._bool("publish_item_pose")
        self._fake_yaw = self._bool("fake_yaw")
        self.camera_topic = str(self.get_parameter("camera_topic").value)
        self.item_pose_topic = str(self.get_parameter("item_pose_topic").value)
        self.map_frame, self.base_frame = str(self.get_parameter("map_frame").value), str(self.get_parameter("base_frame").value)
        self.cam = self._camera(self._number("camera_x_m"))
        if self.max_range <= 0:
            raise ValueError("参数 max_range_m 必须为正数")
        if not (self.item_plane_z < self.cam.height_m and self.person_plane_z < self.cam.height_m):
            raise ValueError("参数 item_plane_z / person_plane_z(支撑面高度)必须低于相机高度 camera_height_m")
        self.get_logger().info(
            f"检测器 {kind}, 设备编号 {self.device_id}, 图像 {self.camera_topic}, {self.rate:g} Hz, min_score {self.min_score:g}; "
            f"图像只在内存处理, 不落盘 / 不识别 / 不检测跌倒")
        if kind == "fake":
            self.detector = build_detector("fake", profile=str(self.get_parameter("fake_profile").value),
                                           width=int(self._number("image_width")), height=int(self._number("image_height")),
                                           seed=int(self._number("fake_seed")), scripted_yaw=self._fake_yaw)
        else:
            self.detector = build_detector("yolo", weights=str(self.get_parameter("yolo_weights").value), conf=self._number("yolo_conf"),
                                           imgsz=int(self._number("yolo_imgsz")), device=str(self.get_parameter("yolo_device").value))
        self.tf = Buffer()
        self.listener = TransformListener(self.tf, self)
        self.pub_items = self.create_publisher(String, str(self.get_parameter("items_topic").value), 10)
        self.pub_persons = self.create_publisher(String, str(self.get_parameter("persons_topic").value), 10)
        self.pub_item_pose = self.create_publisher(String, self.item_pose_topic, 10) if self.publish_item_pose else None
        if self.publish_item_pose:
            self.get_logger().warning(f"publish_item_pose=true: 会往 {self.item_pose_topic} 发 bbox 估计位姿(map 系, 精度未实测); "
                                      "确认 ArUco item_detector 没有在发同一话题(否则 detect 两帧一致判定会超时), 或改 item_pose_topic")
        self.create_subscription(Image, self.camera_topic, self._on_image, qos_profile_sensor_data)
        self.create_subscription(CameraInfo, str(self.get_parameter("camera_info_topic").value), self._on_info, qos_profile_sensor_data)
        self.latest = None  # 最新一帧(未处理); 处理时立即取走 → 内存里最多一帧
        self.frames = self.received = self.items_total = self.persons_total = self.others_total = self.invalid_total = 0
        self.create_timer(1.0 / self.rate, self._on_tick)

    # ---------- 参数读取 ----------
    def _number(self, name: str) -> float:
        value = self.get_parameter(name).value
        if not is_finite_number(value):
            raise ValueError(f"参数 {name} 必须是数字, 收到 {value!r}")
        return float(value)

    def _bool(self, name: str) -> bool:
        value = self.get_parameter(name).value
        if isinstance(value, bool):
            return value
        if str(value).strip().lower() in ("true", "false"):
            return str(value).strip().lower() == "true"
        raise ValueError(f"参数 {name} 必须是 true / false, 收到 {value!r}")

    def _camera(self, x_m: float) -> geo.CameraModel:
        fx, fy, cx, cy = geo.intrinsics_from_fov(int(self._number("image_width")), int(self._number("image_height")), self._number("hfov_deg"))
        pitch = self._number("camera_pitch_deg")
        if not 0 <= pitch < 90:
            raise ValueError("参数 camera_pitch_deg 必须在 [0, 90)")
        return geo.CameraModel(fx=fx, fy=fy, cx=cx, cy=cy, height_m=self._number("camera_height_m"), pitch_down_deg=pitch,
                               width=int(self._number("image_width")), height=int(self._number("image_height")), x_m=x_m)

    # ---------- 回调 ----------
    def _on_image(self, msg: Image) -> None:
        self.received += 1
        self.latest = msg  # 只留最新一帧, 旧的丢掉

    def _on_info(self, msg: CameraInfo) -> None:
        """相机内参以 CameraInfo 的 K 为准(与 ArUco 节点相同取 k[0], k[4], k[2], k[5])。"""
        try:
            self.cam = geo.camera_from_camera_info(list(msg.k), msg.width, msg.height, self.cam.height_m, self.cam.pitch_down_deg, self.cam.x_m)
        except (TypeError, ValueError) as err:
            self._warn("camera_info", f"CameraInfo 内参无效, 继续用默认内参: {err}")

    def _to_bgr(self, msg: Image):
        """Image → BGR 数组(内存里, 不落盘)。不支持的编码返回 None。"""
        if msg.encoding not in SUPPORTED_ENCODINGS:
            return None
        img = np.frombuffer(msg.data, np.uint8).reshape(msg.height, msg.step)[:, : msg.width * 3].reshape(msg.height, msg.width, 3)
        return np.ascontiguousarray(img[:, :, ::-1]) if msg.encoding == "rgb8" else np.ascontiguousarray(img)

    def _on_tick(self) -> None:
        msg, self.latest = self.latest, None  # 取走最新一帧; 处理期间内存里只有这一帧
        if msg is None and self.detector.name != "fake":
            self._warn("no_image", f"未收到图像 {self.camera_topic}")
            return
        stamp_msg = msg.header.stamp if msg is not None else self.get_clock().now().to_msg()
        stamp = stamp_msg.sec + stamp_msg.nanosec * 1e-9  # ROS 时钟(与 ITEM_POSE 消费方的判定同一时基)
        frame = None
        if msg is not None:
            if self.detector.name == "fake":
                frame = _Shape(msg.height, msg.width)  # fake 模式不解码像素: 只告诉它帧尺寸
            else:
                frame = self._to_bgr(msg)
                if frame is None:
                    self._warn("encoding", f"不支持的图像编码 {msg.encoding!r}, 只支持 {SUPPORTED_ENCODINGS}")
                    return
        t0 = _time.monotonic()
        try:
            dets = self.detector.detect(frame, stamp)
        except Exception as err:  # noqa: BLE001  检测器出错只告警, 不拖垮节点
            self._warn("detect_error", f"检测器出错: {type(err).__name__}: {err}")
            return
        finally:
            frame = None  # 用完立即释放, 不留历史帧
        items, persons, others, invalid = [], [], 0, 0
        for d in sorted(dets, key=lambda d: -d.score):
            if d.score < self.min_score:
                continue
            if d.is_person():
                est = geo.estimate_position(d.bbox, self.cam, self.person_plane_z, d.depth_m)
                rec = ms.person_record(d, est, self.policy)
                bucket = persons
            elif d.is_item():
                est = geo.estimate_position(d.bbox, self.cam, self.item_plane_z, d.depth_m)
                rec = ms.item_record(d, est, self.policy)
                bucket = items
            else:
                others += 1  # 既不是目标物品也不是人体(COCO 的其它类): 不进任何话题
                continue
            if rec is None or est.range_m > self.max_range:
                invalid += 1
                continue
            bucket.append(rec)
        # 发布前整帧再过一遍隐私白名单(记录构造时已清洗, 这里是第二道)
        self.pub_items.publish(String(data=json.dumps(ms.frame_json("items", items, stamp, self.policy), ensure_ascii=False)))
        self.pub_persons.publish(String(data=json.dumps(ms.frame_json("persons", persons, stamp, self.policy), ensure_ascii=False)))
        if self.pub_item_pose is not None and items:
            self._publish_item_pose(items, stamp_msg, stamp)
        self.frames += 1
        self.items_total += len(items)
        self.persons_total += len(persons)
        self.others_total += others
        self.invalid_total += invalid
        if self.frames % self.log_every == 1:
            event = self.policy.audit_event("vision.frame", self.device_id, frames=self.frames, items=len(items), persons=len(persons),
                                            others=others, invalid=invalid)
            self.get_logger().info(f"{json.dumps(event, ensure_ascii=False)} 本帧 {_time.monotonic() - t0:.3f} s")

    def _publish_item_pose(self, items: list, stamp_msg, stamp: float) -> None:
        """机器人系估计 → map 系, 按 ITEM_POSE 契约逐条发布。需要 TF 且检测带朝向; 二者缺一就不发, 不编造位姿。"""
        try:
            tf = self.tf.lookup_transform(self.map_frame, self.base_frame, Time.from_msg(stamp_msg)).transform
        except TransformException:
            self._warn("tf", f"查不到 TF {self.map_frame} → {self.base_frame}, 本帧不发布 {self.item_pose_topic}")
            return
        q = (tf.rotation.x, tf.rotation.y, tf.rotation.z, tf.rotation.w)
        yaw_base = _yaw_deg(q)
        t = tf.translation
        for it in items:
            if it["yaw_deg"] is None:
                self._warn("yaw", "检测没有朝向观测(yaw_deg = None), 不发布 ITEM_POSE")
                continue
            x, y, z = _rotate(q, (it["x"], it["y"], it["z"]))
            body = ms.item_pose_json(it["id"], (x + t.x, y + t.y, z + t.z), yaw_base + it["yaw_deg"], stamp)
            self.pub_item_pose.publish(String(data=json.dumps(body)))

    def _warn(self, key: str, msg: str) -> None:
        """同一类告警最短间隔 warn_every_s, 避免刷屏。"""
        now = _time.monotonic()
        if now - self._warn_at.get(key, float("-inf")) >= self.warn_every_s:
            self.get_logger().warning(msg)
            self._warn_at[key] = now

    def close(self) -> None:
        self.detector.close()


def main():
    rclpy.init()
    node = None
    try:
        node = VisionNode()  # 参数非法时抛 ValueError(中文说明), 进程直接退出, 便于排查
        try:
            rclpy.spin(node)
        except KeyboardInterrupt:
            pass
        finally:
            node.close()
            node.destroy_node()
    finally:
        rclpy.shutdown()


if __name__ == "__main__":
    main()
