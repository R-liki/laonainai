"""桥接节点: ros2 run home_care_bridge bridge --ros-args -p api_base:=http://127.0.0.1:3000

F7: HTTP 全部在后台线程里做(worker.py), rclpy 的执行器线程只做订阅 / 定时器 / 发布:
  - 订阅到的消息 → Poster 的 FIFO 队列, 由 Poster 线程按序 POST;
  - GET robot/action → ActionFeed 线程每 0.2 s 轮询, tick 只读快照;
  - GET events → EventFeed 线程, 事件进收件箱, 由定时器发布(发布仍在执行器线程)。
"""
from __future__ import annotations

import json
from queue import Empty

import rclpy
from rclpy.node import Node
from std_msgs.msg import String

from . import topics
from .api_client import ApiClient
from .executor_loop import BridgeLoop
from .nav2_executor import Nav2Executor
from .worker import ActionFeed, EventFeed, Poster


class HomeCareBridge(Node):
    def __init__(self):
        super().__init__("home_care_bridge")
        self.declare_parameter("api_base", "http://127.0.0.1:3000")  # 先声明再读取
        self.api = ApiClient(self.get_parameter("api_base").value)
        self.poster = Poster(self.api, self.get_logger())
        self.feed = ActionFeed(self.api)
        self.feed.start()
        self.events = EventFeed(self.api)
        self.events.start()
        self.loop = BridgeLoop(self.api, Nav2Executor(self), feed=self.feed, poster=self.poster)
        self.pubs = {k: self.create_publisher(String, v, 10) for k, v in topics.EVENT_TOPICS.items()}
        self.create_subscription(String, topics.VOICE_IN, lambda m: self._post("voice", {"text": m.data}), 10)
        self.create_subscription(String, topics.BRACELET_HEALTH, lambda m: self._post_json("bracelet/ingest", m), 10)
        self.create_subscription(String, topics.PERSON_STATE, lambda m: self._post_json("person", m), 10)
        self.create_subscription(String, topics.BAND_COMMAND, lambda m: self._post("sim/band", {"mode": m.data}), 10)
        self.create_subscription(String, topics.HEALTH_ACK, lambda m: self._post_json("health/ack", m), 10)
        self.create_timer(0.2, self.loop.tick)
        self.create_timer(0.2, self._forward_events)

    def _post(self, path: str, body: dict):
        """只入队(队列满 = 后端长时间不通): 发送与日志都在 Poster 线程里, 订阅回调不阻塞。"""
        if not self.poster.post(path, body):
            self.get_logger().warning(f"{path}: 发送队列已满, 丢弃一条")

    def _post_json(self, path: str, msg: String):
        try:
            self._post(path, json.loads(msg.data))
        except json.JSONDecodeError:
            self.get_logger().warning(f"{path}: 非法 JSON")

    def _forward_events(self):
        """发布收件箱里的事件(HTTP 由 EventFeed 线程做, 发布仍在执行器线程)。"""
        for _ in range(200):
            try:
                kind, payload = self.events.inbox.get_nowait()
            except Empty:
                return
            pub = self.pubs.get(kind)
            if pub:
                pub.publish(String(data=payload))

    def close(self):
        """节点退出前: 停后台线程(Poster 排空待发队列后再退出)。"""
        self.feed.stop()
        self.events.stop()
        self.poster.close()


def main():
    rclpy.init()
    node = HomeCareBridge()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.loop.executor.cancel()
        node.close()
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
