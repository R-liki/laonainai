"""手环接入节点: 数据源(真机 BLE 或假数据源) → SampleMerger → 以 rate_hz 定时发布 std_msgs/String(JSON)
到 /home/bracelet/health; 桥接节点(home_care_bridge)把该话题原样 POST 到 /api/bracelet/ingest。

  ros2 run home_care_band band --ros-args -p source:=fake -p device_id:=A01
  ros2 run home_care_band band --ros-args -p source:=bleak -p address:=XX:XX:XX:XX:XX:XX -p device_id:=A01
读不到数据 / 断连时发 offline 样本(hr / spo2 = null), 不会停止发布(后端靠"持续有数据"判断手环在线)。
隐私: 消息只带设备编号(A01 / A02), 不携带姓名。本文件是包里唯一 import rclpy 的文件。
"""
from __future__ import annotations

import json

import rclpy
from rclpy.node import Node
from std_msgs.msg import String

from .band_source import DEVICE_IDS
from .ble_adapter import BleakBandSource
from .fake_source import FakeBandSource

TOPIC = "/home/bracelet/health"  # 与 home_care_bridge/topics.py 的 BRACELET_HEALTH 一致(不跨包 import, 保持本包独立)
BAND_COMMAND = "/home/sim/band_command"  # 页面"手环模式"按钮 → 桥接转发; 假数据源据此切剧本


class BandNode(Node):
    def __init__(self):
        super().__init__("home_care_band")
        for name, default in (("source", "fake"), ("address", ""), ("device_id", "A01"), ("rate_hz", 1.0), ("stale_s", 10.0), ("profile", "normal")):
            self.declare_parameter(name, default)  # 先声明再读取
        source = str(self.get_parameter("source").value)
        device_id = str(self.get_parameter("device_id").value)
        address = str(self.get_parameter("address").value).strip()
        profile = str(self.get_parameter("profile").value)
        rate_hz, stale_s = self._number("rate_hz"), self._number("stale_s")
        if source not in ("bleak", "fake"):
            raise ValueError("参数 source 只能是 bleak(真机) 或 fake(假数据源)")
        if device_id not in DEVICE_IDS:
            raise ValueError(f"参数 device_id 只能是 {DEVICE_IDS} 之一(后端只接受这两个设备编号), 收到 {device_id!r}")
        if rate_hz <= 0 or stale_s <= 0:
            raise ValueError("参数 rate_hz / stale_s 必须为正数")
        self.get_logger().info(f"数据源 {source}, 设备编号 {device_id}, 发布 {rate_hz:g} Hz")
        if source == "bleak":
            if not address:
                raise ValueError("source:=bleak 时必须提供参数 address(手环蓝牙 MAC 地址)")
            self.source = BleakBandSource(address, device_id, stale_s=stale_s, log=self._log)
        else:
            self.fake = self.source = FakeBandSource(device_id, profile, rate_hz, stale_s=stale_s)
            self.create_subscription(String, BAND_COMMAND, self._on_band_command, 10)
        self.pub = self.create_publisher(String, TOPIC, 10)
        self.count = 0
        self.source.start()
        self.create_timer(1.0 / rate_hz, self._publish)

    def _number(self, name: str) -> float:
        try:
            return float(self.get_parameter(name).value)
        except (TypeError, ValueError):
            raise ValueError(f"参数 {name} 必须是数字") from None

    def _log(self, msg: str) -> None:
        """数据源日志 → ROS 日志: "错误/异常退出"记 error, "失败/中断/未提供"记 warning, 其余 info。"""
        if "错误" in msg or "异常退出" in msg:
            self.get_logger().error(msg)
        elif any(k in msg for k in ("失败", "中断", "未提供")):
            self.get_logger().warning(msg)
        else:
            self.get_logger().info(msg)

    def _publish(self) -> None:
        sample = self.source.sample()
        self.pub.publish(String(data=json.dumps(sample.to_ingest_json())))
        self.count += 1
        if self.count % 60 == 1:  # 每分钟打一行, 避免刷屏
            # 原始读数只在 debug 级别(ROS 日志没有保留期限策略; 默认级别只报在线状态)
            self.get_logger().info(f"发布 #{self.count}: {sample.link_state}")
            self.get_logger().debug(f"读数 hr={sample.hr} spo2={sample.spo2} 电量={sample.battery} 佩戴={sample.wearing}")

    def _on_band_command(self, msg: String) -> None:
        """/home/sim/band_command: 消息体是剧本名(与后端 sim/band 模式同名); 非法剧本只告警, 不影响发布。"""
        try:
            self.fake.set_profile(msg.data)
        except ValueError as err:
            self.get_logger().warning(f"切换剧本失败: {err}")
        else:
            self.get_logger().info(f"假手环剧本: {msg.data}")

    def close(self) -> None:
        self.source.stop()


def main():
    rclpy.init()
    node = None
    try:
        node = BandNode()  # 参数非法时抛 ValueError(中文说明), 进程直接退出, 便于排查
        try:
            rclpy.spin(node)
        except KeyboardInterrupt:
            pass
        finally:
            node.close()  # 停数据源线程; 之后发布的都是 offline 样本
            node.destroy_node()
    finally:
        rclpy.shutdown()


if __name__ == "__main__":
    main()
