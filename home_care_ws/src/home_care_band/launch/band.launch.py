"""手环接入节点(数据源 → /home/bracelet/health, 桥接节点再转发到 /api/bracelet/ingest)。

  假数据源(无需蓝牙):  ros2 launch home_care_band band.launch.py source:=fake device_id:=A01
  真机(需 pip install bleak):  ros2 launch home_care_band band.launch.py source:=bleak address:=XX:XX:XX:XX:XX:XX
参数: source(bleak|fake) address device_id(A01|A02) rate_hz stale_s profile(fake 用的剧本)
"""
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, OpaqueFunction
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node

ARGS = {"source": "fake", "address": "", "device_id": "A01", "rate_hz": "1.0", "stale_s": "10.0", "profile": "normal"}


def launch_setup(context):
    """执行时才按配置值拼 -p 参数: 空值(address 默认空串)不传, 节点用自己的同名默认值。

    不能把 LaunchConfiguration 直接写进 arguments: address 默认空串会拼出 `-p` `address:=` 两条 argv, rcl 解析参数覆盖规则时报
    "Couldn't parse parameter override rule: '-p address:='" 退出(空值不合法)。rcl 只认 `-p`(或 --param)后跟一条 `name:=value`,
    由 rcl 按 YAML 解析类型(rate_hz:=1.0 → double), 所以每个参数固定两条 argv: "-p" 与 "name:=value"。"""
    arguments = ["--ros-args"]
    for name in ARGS:
        value = LaunchConfiguration(name).perform(context)
        if value != "":
            arguments += ["-p", f"{name}:={value}"]
    return [Node(package="home_care_band", executable="band", name="home_care_band", output="screen", arguments=arguments)]


def generate_launch_description():
    return LaunchDescription([
        *[DeclareLaunchArgument(name, default_value=default) for name, default in ARGS.items()],
        OpaqueFunction(function=launch_setup),
    ])
