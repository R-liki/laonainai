"""Gazebo + Nav2 + 机械臂 + 识别 + 后端桥。

  ros2 launch home_care_gazebo home_sim.launch.py body_type:=single_arm gui:=false api_base:=http://127.0.0.1:3000
无显示器时需要虚拟屏幕(相机渲染): xvfb-run -a ros2 launch ...
"""
import os

from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, ExecuteProcess, IncludeLaunchDescription, OpaqueFunction, TimerAction
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def setup(context):
    pkg = get_package_share_directory("home_care_gazebo")
    nav = get_package_share_directory("nav2_bringup")
    body = LaunchConfiguration("body_type").perform(context)
    bridge = LaunchConfiguration("bridge").perform(context) == "true"
    params = os.path.join(pkg, "config", "nav2_params.yaml")
    urdf = open(os.path.join(pkg, "urdf", f"home_robot_{body}.urdf"), encoding="utf-8").read()
    urdf = urdf.replace("__CONTROLLERS__", os.path.join(pkg, "config", "controllers.yaml"))
    sim = {"use_sim_time": True}
    # world 里的 model://elder_sit / home_tv / home_furniture 等模型放在本包的 models/ 下
    os.environ["GAZEBO_MODEL_PATH"] = os.path.join(pkg, "models") + ":" + os.environ.get("GAZEBO_MODEL_PATH", "")

    def include(name, **args):
        return IncludeLaunchDescription(PythonLaunchDescriptionSource(os.path.join(nav, "launch", name)),
                                        launch_arguments={"use_sim_time": "true", "params_file": params, "autostart": "true", "use_composition": "False", **args}.items())

    actions = [
        ExecuteProcess(cmd=["gzserver", "--verbose", "-s", "libgazebo_ros_init.so", "-s", "libgazebo_ros_factory.so", os.path.join(pkg, "worlds", "home.world")], output="screen"),
        ExecuteProcess(cmd=["gzclient"], condition=IfCondition(LaunchConfiguration("gui"))),
        Node(package="robot_state_publisher", executable="robot_state_publisher", parameters=[sim, {"robot_description": urdf}]),
        Node(package="gazebo_ros", executable="spawn_entity.py", arguments=["-topic", "robot_description", "-entity", "home_robot", "-x", "0.70", "-y", "0.80", "-z", "0.01", "-timeout", "90"], output="screen"),
        TimerAction(period=12.0, actions=[include("localization_launch.py", map=os.path.join(pkg, "maps", "home.yaml")), include("navigation_launch.py")]),
    ]
    # 可动老人(actor)的真值位姿: 按与 world 同源的航点表插值, 发布 /home/sim/elder/<id>/pose 和 TF
    if LaunchConfiguration("elder_pose").perform(context) == "true":
        actions.append(Node(package="home_care_gazebo", executable="elder_pose_sim", parameters=[sim], output="screen"))
    # 可视化界面: 地图 / 代价地图 / 路径 / 雷达 / 相机画面 / 老人真值位姿
    if LaunchConfiguration("rviz").perform(context) == "true":
        actions.append(Node(package="rviz2", executable="rviz2", arguments=["-d", os.path.join(pkg, "rviz", "home.rviz")], parameters=[sim], output="screen"))
    if body == "single_arm":
        actions += [
            TimerAction(period=4.0, actions=[Node(package="controller_manager", executable="spawner", output="screen",
                                                  arguments=["joint_state_broadcaster", "arm_controller", "gripper_controller", "-c", "/controller_manager", "--controller-manager-timeout", "60"])]),
            Node(package="home_care_bridge", executable="arm_server", parameters=[sim, {"items_file": os.path.join(pkg, "config", "items.json")}], output="screen"),
            Node(package="home_care_bridge", executable="item_detector", output="screen",
                 parameters=[sim, {"items_file": os.path.join(pkg, "config", "items.json")}]),
        ]
    if bridge:
        actions.append(TimerAction(period=20.0, actions=[Node(package="home_care_bridge", executable="bridge", output="screen",
                                                              parameters=[sim, {"api_base": LaunchConfiguration("api_base")}])]))
    return actions


def generate_launch_description():
    return LaunchDescription([
        DeclareLaunchArgument("body_type", default_value="single_arm", choices=["base_only", "single_arm"]),
        DeclareLaunchArgument("gui", default_value="false"),
        DeclareLaunchArgument("rviz", default_value="false"),
        DeclareLaunchArgument("bridge", default_value="true"),
        DeclareLaunchArgument("api_base", default_value="http://127.0.0.1:3000"),
        DeclareLaunchArgument("elder_pose", default_value="true"),
        OpaqueFunction(function=setup),
    ])
