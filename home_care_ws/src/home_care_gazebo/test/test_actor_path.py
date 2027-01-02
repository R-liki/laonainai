#!/usr/bin/env python3
"""elder_pose_sim 的纯逻辑单测(不需要 ROS 环境): 航点插值、循环、朝向最短弧、步速。

    python3 -m pytest -q home_care_ws/src/home_care_gazebo/test/test_actor_path.py
"""
import importlib.util
import math
import sys
from pathlib import Path

import pytest

NODE = Path(__file__).resolve().parents[1] / "scripts" / "elder_pose_sim.py"

# 被测文件名带 .py 后缀且位于 scripts/, 直接按路径加载; 顶部的 rclpy 导入在测试里跳过
spec = importlib.util.spec_from_file_location("elder_pose_sim", NODE)
mod = importlib.util.module_from_spec(spec)
try:
    spec.loader.exec_module(mod)
except ModuleNotFoundError as e:  # 没有 ROS 环境时只测试纯逻辑部分
    if "rclpy" not in str(e):
        raise
    # 纯逻辑段包含 RAD、_lerp_yaw 与 ActorPath, 仅依赖 math; 一起注入回退命名空间
    logic = "RAD = " + NODE.read_text(encoding="utf-8").split("RAD = ", 1)[1].split("class ElderPoseSim", 1)[0]
    ns = {"math": math}
    exec(logic, ns)
    mod.ActorPath = ns["ActorPath"]
ActorPath = mod.ActorPath

PATH = {"loop_s": 10.0, "waypoints": [[0, 1.0, 1.0, 0.0], [5, 3.0, 1.0, 170.0], [10, 3.0, 1.0, -170.0]]}


def test_position_interpolates_linearly():
    p = ActorPath(PATH)
    assert p.pose(2.5)[:2] == pytest.approx((2.0, 1.0))
    assert p.pose(0.0)[:2] == pytest.approx((1.0, 1.0))
    assert p.pose(5.0)[:2] == pytest.approx((3.0, 1.0))


def test_loop_wraps():
    p = ActorPath(PATH)
    assert p.pose(12.5)[:2] == pytest.approx(p.pose(2.5)[:2])


def test_yaw_takes_shortest_arc():
    p = ActorPath(PATH)
    # 170° -> -170° 应经过 180°, 而不是绕远路经过 0°
    mid = math.degrees(p.pose(7.5)[2])
    assert abs(abs(mid) - 180.0) < 1.0


def test_speed_is_segment_length_over_time():
    p = ActorPath(PATH)
    assert p.pose(2.5)[3] == pytest.approx(0.4)
    assert p.pose(7.5)[3] == pytest.approx(0.0)


def test_y_is_position_not_yaw():
    """回归: 曾把朝向弧度当成 y 发布。y 必须等于航点表的 y。"""
    p = ActorPath({"loop_s": 4.0, "waypoints": [[0, 1.0, 3.60, 20.0], [4, 2.0, 3.80, -9.0]]})
    x, y, yaw, _ = p.pose(1.8)
    assert (x, y) == pytest.approx((1.45, 3.69))
    assert math.degrees(yaw) == pytest.approx(20.0 + (-29.0) * 0.45)


def test_rejects_bad_spec():
    with pytest.raises(ValueError):
        ActorPath({"loop_s": 0, "waypoints": [[0, 0, 0, 0]]})
