#!/usr/bin/env python3
"""测量相机话题的实际发布帧率(以及可选的其它话题), 用于"换场景前后帧率不低于"这类验收。

    source scripts/env.sh
    python3 tools/measure_camera_rate.py --seconds 20                  # 默认测 /head_camera/image_raw
    python3 tools/measure_camera_rate.py --topic /head_camera/image_raw --seconds 10 --elder-pose

注意: 要在 ROS 2 环境里运行; 结果是这台机器当前负载下的实测值, 写进指标表时注明是否带 gzclient。
"""
from __future__ import annotations

import argparse
import time

import rclpy
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, HistoryPolicy, QoSProfile, ReliabilityPolicy
from rosgraph_msgs.msg import Clock
from sensor_msgs.msg import Image

BEST_EFFORT = QoSProfile(depth=1, history=HistoryPolicy.KEEP_LAST, durability=DurabilityPolicy.VOLATILE, reliability=ReliabilityPolicy.BEST_EFFORT)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--topic", default="/head_camera/image_raw")
    ap.add_argument("--seconds", type=float, default=15.0)
    ap.add_argument("--elder-pose", action="store_true", help="同时打印可动老人真值位姿话题的首末样本")
    args = ap.parse_args()
    rclpy.init()
    n = rclpy.create_node("measure_camera_rate")
    stamps, sizes, clocks, elders = [], [], [], []
    n.create_subscription(Image, args.topic, lambda m: (stamps.append(time.time()), sizes.append((m.width, m.height))), BEST_EFFORT)
    n.create_subscription(Clock, "/clock", lambda m: clocks.append(m.clock.sec + m.clock.nanosec * 1e-9), BEST_EFFORT)
    if args.elder_pose:
        from geometry_msgs.msg import PoseStamped
        reliable_latched = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL, reliability=ReliabilityPolicy.RELIABLE)
        try:
            from ament_index_python.packages import get_package_share_directory
            import json
            path_file = get_package_share_directory("home_care_gazebo") + "/config/elder_path.json"
            with open(path_file, encoding="utf-8") as f:
                eids = list(json.load(f))
            for eid in eids:
                n.create_subscription(PoseStamped, f"/home/sim/elder/{eid}/pose", lambda m, eid=eid: elders.append((eid, m.pose.position.x, m.pose.position.y, m.header.stamp.sec + m.header.stamp.nanosec * 1e-9)), reliable_latched)
        except Exception as e:  # noqa: BLE001
            print(f"[warn] elder pose 订阅失败: {e}")
    t0 = time.time()
    while time.time() - t0 < args.seconds:
        rclpy.spin_once(n, timeout_sec=0.1)
    wall = time.time() - t0
    sim = (clocks[-1] - clocks[0]) if len(clocks) >= 2 else float("nan")
    print(f"topic {args.topic}: {len(stamps)} 帧 / {wall:.1f} s = {len(stamps) / wall:.2f} Hz (墙钟), 分辨率 {sizes[0] if sizes else '-'}")
    if len(clocks) >= 2:
        print(f"仿真时间推进 {sim:.1f} s / 墙钟 {wall:.1f} s -> 实时率 {sim / wall:.2f}; 按仿真时间帧率 {len(stamps) / sim if sim > 0 else float('nan'):.2f} Hz")
    if args.elder_pose:
        if elders:
            print(f"老人真值: {len(elders)} 条; 首样本 {elders[0]}, 末样本 {elders[-1]}")
        else:
            print("老人真值: 未收到 /home/sim/elder/*/pose")
    n.destroy_node()
    rclpy.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
