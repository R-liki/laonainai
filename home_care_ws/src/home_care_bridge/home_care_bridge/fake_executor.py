"""无 ROS 时的假执行器: 用于验证桥接协议本身(不代表任何运动/抓取能力)。"""
from __future__ import annotations

import math


class FakeExecutor:
    def __init__(self, items: dict, polls: int = 2):
        self.items = items
        self.polls = polls
        self.action: dict | None = None
        self.left = 0
        self.log: list[str] = []

    def start(self, action: dict):
        self.action, self.left = action, self.polls
        self.log.append(f"start {action['kind']} {action.get('waypointId') or action.get('itemId') or ''}".strip())

    def cancel(self):
        if self.action:
            self.log.append(f"cancel {self.action['kind']}")
        self.action = None

    def poll(self):
        if not self.action:
            return None
        self.left -= 1
        if self.left > 0:
            return None
        action, self.action = self.action, None
        if action["kind"] == "navigate":
            g = action["goal"]
            pose = [g["x"] + 0.012, g["y"] - 0.008, g["yawDeg"] + 0.6]
            return {"success": True, "pose": pose, "arrival_error_m": round(math.hypot(0.012, 0.008), 4), "arrival_error_deg": 0.6}
        if action["kind"] == "detect":
            it = self.items[action["itemId"]]
            return {"success": True, "item_pose": [*it["pose"], it["yaw_deg"]]}
        return {"success": True}
