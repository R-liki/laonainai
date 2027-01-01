"""视觉节点(头部相机 → 检测器 → 人体 / 物品清单, 可选 /home/detect/item_pose)。

  无相机演示(假检测器):  ros2 launch home_care_vision vision.launch.py detector:=fake device_id:=A01
  Gazebo 里:            ros2 launch home_care_vision vision.launch.py use_sim_time:=true fake_profile:=table
  目标机 YOLO(需 ultralytics 与权重):  ros2 launch home_care_vision vision.launch.py detector:=yolo use_sim_time:=true
参数: detector(fake|yolo) camera_topic device_id(A01|A02) publish_rate_hz min_score fake_profile
      publish_item_pose(默认 false, 见节点说明) item_pose_topic use_sim_time
"""
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node

ARGS = {"detector": "fake", "camera_topic": "/head_camera/image_raw", "device_id": "A01", "publish_rate_hz": "2.0",
        "min_score": "0.5", "fake_profile": "table", "publish_item_pose": "false", "item_pose_topic": "/home/detect/item_pose",
        "fake_yaw": "false", "use_sim_time": "false"}


def generate_launch_description():
    return LaunchDescription([
        *[DeclareLaunchArgument(name, default_value=default) for name, default in ARGS.items()],
        # 参数走命令行(-p name:=value), 由 rcl 按 YAML 解析类型(publish_rate_hz:=2.0 → double, publish_item_pose:=false → bool)
        Node(package="home_care_vision", executable="vision", name="home_care_vision", output="screen",
             arguments=["--ros-args", *[arg for name in ARGS for arg in ("-p", [f"{name}:=", LaunchConfiguration(name)])]]),
    ])
