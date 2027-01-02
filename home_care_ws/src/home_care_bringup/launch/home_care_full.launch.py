"""一键启动: Gazebo 场景 + Nav2 + 机械臂 + 后端桥 + 手环数据源 + 语音节点(M7 联调 / 演示日用)。

  ros2 launch home_care_bringup home_care_full.launch.py                         # 仿真 + 桥 + 假手环 + 语音(注入 + 假 TTS)
  ros2 launch home_care_bringup home_care_full.launch.py gui:=true rviz:=true
  ros2 launch home_care_bringup home_care_full.launch.py voice:=false           # 不要语音节点
  ros2 launch home_care_bringup home_care_full.launch.py band:=none               # 不要手环节点
  ros2 launch home_care_bringup home_care_full.launch.py band:=bleak address:=XX:XX:XX:XX:XX:XX device_id:=A01   # 真手环
  export HOME_CARE_VOICE_MODELS=<...>/home_care_voice/models
  ros2 launch home_care_bringup home_care_full.launch.py asr_source:=sherpa tts_engine:=sherpa wake:=kws     # 完整档

参数原样透传给 home_care_gazebo/home_sim.launch.py、home_care_band/band.launch.py、home_care_voice/voice.launch.py
(含义见各包 README 与 launch 文件头)。手环与语音节点延后 22 s 启动, 等 Gazebo、桥(20 s)与后端就绪。
语音节点的 api_base 与仿真桥共用同一个后端地址: 节点直接 POST /api/voice, 不再发布 /home/voice/in(避免与桥重复转发);
配置了访问令牌时它只认环境变量 HOME_CARE_API_TOKEN(管理员)。
本文件只做组合, 不含任何 ROS 逻辑; 没有 ROS 的机器上用桩模块做结构单测(test/test_full_launch.py)。
"""
import os

from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, GroupAction, IncludeLaunchDescription, TimerAction
from launch.conditions import IfCondition, LaunchConfigurationNotEquals
from launch.launch_description_sources import AnyLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration

# 透传的参数名; band 的 source 参数由本文件的 band 参数换算
SIM_ARGS = ("body_type", "gui", "rviz", "bridge", "api_base", "elder_pose")
BAND_ARGS = ("address", "device_id", "rate_hz", "stale_s", "profile")
VOICE_ARGS = ("asr_source", "tts_engine", "wake", "asr_model", "tts_model", "kws_model", "num_threads", "max_audio_bytes", "api_base", "audio_out")

SIM_DEFAULTS = {"body_type": "single_arm", "gui": "false", "rviz": "false", "bridge": "true", "api_base": "http://127.0.0.1:3000", "elder_pose": "true"}
BAND_DEFAULTS = {"address": "", "device_id": "A01", "rate_hz": "1.0", "stale_s": "10.0", "profile": "normal"}
VOICE_DEFAULTS = {"asr_source": "none", "tts_engine": "fake", "wake": "none", "num_threads": "2", "max_audio_bytes": "256000", "audio_out": "auto"}
BAND_MODES = ("fake", "bleak", "none")
NODE_DELAY_S = 22.0  # 桥在 home_sim.launch.py 里 20 s 后才起


def model_arg(name: str, kind: str, models_dir: str = "") -> DeclareLaunchArgument:
    """模型目录默认取 $HOME_CARE_VOICE_MODELS/{asr,tts,kws}(与 voice.launch.py 相同)。"""
    default = f"{models_dir}/{kind}" if models_dir else ""
    return DeclareLaunchArgument(name, default_value=default, description=f"{kind} 模型目录(缺省 $HOME_CARE_VOICE_MODELS/{kind})")


def sim_arguments() -> dict:
    return {name: LaunchConfiguration(name) for name in SIM_ARGS}


def band_arguments() -> dict:
    """band:=fake|bleak 换算成 band.launch.py 的 source; 其余参数透传。"""
    return {"source": LaunchConfiguration("band"), **{name: LaunchConfiguration(name) for name in BAND_ARGS}}


def voice_arguments() -> dict:
    return {name: LaunchConfiguration(name) for name in VOICE_ARGS}


def include(pkg: str, filename: str, arguments: dict) -> IncludeLaunchDescription:
    path = os.path.join(get_package_share_directory(pkg), "launch", filename)
    return IncludeLaunchDescription(AnyLaunchDescriptionSource(path), launch_arguments=list(arguments.items()))


def delayed(action, condition=None):
    """延后启动; 带 condition 时包一层 GroupAction。

    TimerAction 到点才把 actions 交回 launch 机制, 条件在那时才求值(不是 launch 开始时)。
    condition 必须是 launch.conditions 里的 Condition(IfCondition / UnlessCondition / LaunchConfigurationEquals / LaunchConfigurationNotEquals):
    launch 到点调的是 condition.evaluate(context); 传 Substitution(如 PythonExpression)构造时不报错, 到点才
    AttributeError: 'PythonExpression' object has no attribute 'evaluate', 整个 launch 随之退出(所有节点一起没)。
    IncludeLaunchDescription 的 **kwargs 其实会转给 Action, 直接写 condition= 也能用; 包一层 GroupAction 让"到点再判断"的意图一目了然。"""
    grouped = GroupAction(condition=condition, actions=[action]) if condition is not None else action
    return TimerAction(period=NODE_DELAY_S, actions=[grouped])


def generate_launch_description() -> LaunchDescription:
    models_dir = os.environ.get("HOME_CARE_VOICE_MODELS", "")
    args = [
        *[DeclareLaunchArgument(name, default_value=default) for name, default in SIM_DEFAULTS.items()],
        DeclareLaunchArgument("band", default_value="fake", choices=list(BAND_MODES), description="手环数据源: fake 假数据 | bleak 真手环(需 address) | none 不启"),
        DeclareLaunchArgument("voice", default_value="true", description="是否启动语音节点"),
        *[DeclareLaunchArgument(name, default_value=default) for name, default in BAND_DEFAULTS.items()],
        *[DeclareLaunchArgument(name, default_value=default) for name, default in VOICE_DEFAULTS.items()],
        *[model_arg(name, kind, models_dir) for name, kind in (("asr_model", "asr"), ("tts_model", "tts"), ("kws_model", "kws"))],
    ]
    # band:=none 时不启手环节点。第一个参数是参数名的字符串, 不是 LaunchConfiguration("band"): Humble 的实现直接拿它查
    # context.launch_configurations, 查不到按"不相等"处理 —— 传了替换对象条件就永远为真, band:=none 也会启手环节点。
    band_condition = LaunchConfigurationNotEquals("band", "none")
    # IfCondition 只认 true / 1 / false / 0(不区分大小写), 别的值(如 voice:=yes)到点(22 s)求值时报错, launch 退出
    voice_condition = IfCondition(LaunchConfiguration("voice"))
    return LaunchDescription(args + [
        include("home_care_gazebo", "home_sim.launch.py", sim_arguments()),
        delayed(include("home_care_band", "band.launch.py", band_arguments()), band_condition),
        delayed(include("home_care_voice", "voice.launch.py", voice_arguments()), voice_condition),
    ])
