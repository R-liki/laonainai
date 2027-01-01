"""ArUco 物体识别: 头部相机 → /home/detect/item_pose (JSON: id, x, y, z, yaw_deg; map 系)。

图像只在内存中处理, 不落盘、不转发。
"""
from __future__ import annotations

import json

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
        self.declare_parameter("items_file", "")
        with open(self.get_parameter("items_file").value, encoding="utf-8") as f:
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
        img = np.frombuffer(msg.data, np.uint8).reshape(msg.height, msg.step)[:, : msg.width * 3].reshape(msg.height, msg.width, 3)
        corners, ids, _ = self.detector.detect(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY))
        if ids is None:
            return
        pos = (t.translation.x, t.translation.y, t.translation.z)
        quat = (t.rotation.x, t.rotation.y, t.rotation.z, t.rotation.w)
        for c, mid in zip(corners, np.ravel(ids)):
            it = self.items.get(int(mid))
            pose = it and item_pose([tuple(map(float, p)) for p in c.reshape(4, 2)], self.k, pos, quat, it["top_z"], it["marker_size"])
            if pose:
                self.pub.publish(String(data=json.dumps({"id": it["id"], "x": pose[0], "y": pose[1], "z": it["center_z"], "yaw_deg": pose[2],
                                                         "stamp": msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9})))


def main():
    rclpy.init()
    node = ItemDetector()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
