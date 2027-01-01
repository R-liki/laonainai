"""手环接入节点(数据源 → /home/bracelet/health, 桥接节点再转发到 /api/bracelet/ingest)。

  假数据源(无需蓝牙):  ros2 launch home_care_band band.launch.py source:=fake device_id:=A01
  真机(需 pip install bleak):  ros2 launch home_care_band band.launch.py source:=bleak address:=XX:XX:XX:XX:XX:XX
参数: source(bleak|fake) address device_id(A01|A02) rate_hz stale_s profile(fake 用的剧本)
"""
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node

ARGS = {"source": "fake", "address": "", "device_id": "A01", "rate_hz": "1.0", "stale_s": "10.0", "profile": "normal"}


def generate_launch_description():
    return LaunchDescription([
        *[DeclareLaunchArgument(name, default_value=default) for name, default in ARGS.items()],
        # 参数走命令行(-p name:=value), 由 rcl 按 YAML 解析类型(rate_hz:=1.0 → double)
        Node(package="home_care_band", executable="band", name="home_care_band", output="screen",
             arguments=["--ros-args", *[arg for name in ARGS for arg in ("-p", [f"{name}:=", LaunchConfiguration(name)])]]),
    ])
