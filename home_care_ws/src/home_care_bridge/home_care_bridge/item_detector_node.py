"""ArUco 物体识别: 头部相机 → /home/detect/item_pose (JSON: id, x, y, z, yaw_deg; map 系)。

图像只在内存中处理, 不落盘、不转发。
"""
from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np
import rclpy
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from rclpy.time import Time
from sensor_msgs.msg import CameraInfo, Image
from std_msgs.msg import String
from tf2_ros import Buffer, TransformException, TransformListener

from . import topics
from .marker_math import item_pose

DEFAULT_ITEMS_FILE_PATH = Path(__file__).resolve().parents[2] / "home_care_gazebo" / "config" / "items.json"


def _default_items_file() -> Path:
    """优先取 home_care_gazebo 安装 share 下的 config/items.json(兼容非 symlink colcon build 与裸 ros2 run), 回退源码布局。"""
    try:
        from ament_index_python.packages import get_package_share_directory
        p = Path(get_package_share_directory("home_care_gazebo")) / "config" / "items.json"
        if p.is_file():
            return p
    except Exception:  # noqa: BLE001 - 未 source install/setup.bash 时回退源码路径
        pass
    return DEFAULT_ITEMS_FILE_PATH


DEFAULT_ITEMS_FILE = _default_items_file()
_ENCODINGS = {
    "rgb8": (3, cv2.COLOR_RGB2GRAY),
    "bgr8": (3, cv2.COLOR_BGR2GRAY),
    "rgba8": (4, cv2.COLOR_RGBA2GRAY),
    "bgra8": (4, cv2.COLOR_BGRA2GRAY),
    "mono8": (1, None),
}


def image_to_gray(msg) -> "np.ndarray | None":
    """按实际 encoding / 通道数 / 行跨度 step 解码成 uint8 灰度图; 不支持或数据不足返回 None。"""
    spec = _ENCODINGS.get(str(msg.encoding).lower())
    if spec is None or msg.width <= 0 or msg.height <= 0:
        return None
    channels, code = spec
    row_bytes = msg.width * channels
    if msg.step < row_bytes:
        return None
    buf = np.frombuffer(msg.data, dtype=np.uint8)
    if buf.size < msg.step * msg.height:
        return None
    rows = buf[: msg.height * msg.step].reshape(msg.height, msg.step)
    if channels == 1:
        return np.ascontiguousarray(rows[:, :row_bytes])
    pixels = np.ascontiguousarray(rows[:, :row_bytes].reshape(msg.height, msg.width, channels))
    return cv2.cvtColor(pixels, code)


class _ArucoCompat:
    """兼容两套 ArUco 接口: OpenCV 4.5(Ubuntu 22.04 自带 python3-opencv) 与 4.7+ ArucoDetector。"""

    def __init__(self, dict_id: int):
        if hasattr(cv2.aruco, "ArucoDetector"):
            self._detector = cv2.aruco.ArucoDetector(cv2.aruco.getPredefinedDictionary(dict_id), cv2.aruco.DetectorParameters())
            self._dict = None
        else:
            self._detector = None
            self._dict = cv2.aruco.Dictionary_get(dict_id)
            self._params = cv2.aruco.DetectorParameters_create()

    def detect(self, gray):
        if self._detector is not None:
            return self._detector.detectMarkers(gray)
        return cv2.aruco.detectMarkers(gray, self._dict, parameters=self._params)


class ItemDetector(Node):
    def __init__(self):
        super().__init__("item_detector")
        self.declare_parameter("items_file", str(DEFAULT_ITEMS_FILE))
        items_file = Path(self.get_parameter("items_file").value)
        if not items_file.is_file():
            raise FileNotFoundError(f"items_file 不存在: {items_file} (请通过 items_file 参数指定 config/items.json)")
        with open(items_file, encoding="utf-8") as f:
            self.items = {i["marker_id"]: i for i in json.load(f)["items"]}
        self.detector = _ArucoCompat(cv2.aruco.DICT_4X4_50)
        self.k = None
        self.tf = Buffer()
        self.listener = TransformListener(self.tf, self)
        self.pub = self.create_publisher(String, topics.ITEM_POSE, 10)
        self.create_subscription(CameraInfo, "/head_camera/camera_info", self._on_info, qos_profile_sensor_data)
        self.create_subscription(Image, "/head_camera/image_raw", self._on_image, qos_profile_sensor_data)

    def _on_info(self, msg):
        self.k = list(msg.k)

    def _on_image(self, msg):
        if self.k is None:
            return
        try:
            t = self.tf.lookup_transform("map", msg.header.frame_id, Time.from_msg(msg.header.stamp)).transform
        except TransformException:
            return
        gray = image_to_gray(msg)
        if gray is None:
            return
        corners, ids, _ = self.detector.detect(gray)
        if ids is None:
            return
        pos = (t.translation.x, t.translation.y, t.translation.z)
        quat = (t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w)
        for c, mid in zip(corners, np.ravel(ids)):
            it = self.items.get(int(mid))
            pose = it and item_pose([tuple(map(float, p)) for p in c.reshape(4, 2)], self.k, pos, quat, it["top_z"], it["marker_size"])
            if pose:
                # item_pose 返回 (x, y, yaw_deg); z 用物品中心高度, 与后端 detectedItem / fake_executor / arm_presets 一致
                self.pub.publish(String(data=json.dumps({"id": it["id"], "x": pose[0], "y": pose[1], "z": it["center_z"], "yaw_deg": pose[2],
                                                         "stamp": msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9})))


def main():
    rclpy.init()
    node = ItemDetector()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
