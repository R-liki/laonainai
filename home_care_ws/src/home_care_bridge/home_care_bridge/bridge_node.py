"""桥接节点: ros2 run home_care_bridge bridge --ros-args -p api_base:=http://127.0.0.1:3000
"""
from __future__ import annotations

import json

import rclpy
from rclpy.node import Node
from std_msgs.msg import String

from . import topics
from .api_client import ApiClient
from .executor_loop import BridgeLoop
from .nav2_executor import Nav2Executor


class HomeCareBridge(Node):
    def __init__(self):
        super().__init__("home_care_bridge")
        self.declare_parameter("api_base", "http://127.0.0.1:3000")  # 先声明再读取
        self.api = ApiClient(self.get_parameter("api_base").value)
        self.loop = BridgeLoop(self.api, Nav2Executor(self))
        self.pubs = {k: self.create_publisher(String, v, 10) for k, v in topics.EVENT_TOPICS.items()}
        self.after = 0
        self.create_subscription(String, topics.VOICE_IN, lambda m: self._post("voice", {"text": m.data}), 10)
        self.create_subscription(String, topics.BRACELET_HEALTH, lambda m: self._post_json("bracelet/ingest", m), 10)
        self.create_subscription(String, topics.PERSON_STATE, lambda m: self._post_json("person", m), 10)
        self.create_subscription(String, topics.BAND_COMMAND, lambda m: self._post("sim/band", {"mode": m.data}), 10)
        self.create_subscription(String, topics.HEALTH_ACK, lambda m: self._post_json("health/ack", m), 10)
        self.create_timer(0.2, self.loop.tick)
        self.create_timer(0.5, self._forward_events)

    def _post(self, path: str, body: dict):
        try:
            res = self.api.post(path, body)
            if not res.get("ok"):
                self.get_logger().warning(f"{path}: {res.get('message')}")
        except (OSError, ValueError) as err:
            self.get_logger().error(f"{path}: {err}")

    def _post_json(self, path: str, msg: String):
        try:
            self._post(path, json.loads(msg.data))
        except json.JSONDecodeError:
            self.get_logger().warning(f"{path}: 非法 JSON")

    def _forward_events(self):
        try:
            data = self.api.get(f"events?after={self.after}")
        except (OSError, ValueError):
            return
        for ev in data.get("items", []):
            pub = self.pubs.get(ev["type"])
            if pub:
                pub.publish(String(data=json.dumps(ev["payload"], ensure_ascii=False)))
        self.after = data.get("next", self.after)


def main():
    rclpy.init()
    node = HomeCareBridge()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.loop.executor.cancel()
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
