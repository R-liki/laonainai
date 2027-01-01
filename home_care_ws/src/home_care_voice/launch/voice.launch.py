"""启动语音闭环节点(无模型也能起: 文本 / WAV 注入 + 假 TTS)。

    ros2 launch home_care_voice voice.launch.py                                   # 最小档: 注入 + 假 TTS
    export HOME_CARE_VOICE_MODELS=<...>/home_care_voice/models                 # install_models.sh 下载后
    ros2 launch home_care_voice voice.launch.py asr_source:=sherpa tts_engine:=sherpa wake:=kws   # 完整档

模型目录默认取 $HOME_CARE_VOICE_MODELS/{asr,tts,kws}(或用 asr_model / tts_model / kws_model 参数直接指定)。
"""
import os

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node

ASR_SOURCES = "none|mic|wav|text|sherpa"
TTS_ENGINES = "fake|sherpa|none"
WAKE_MODES = "none|kws|button"


def generate_launch_description():
    models = os.environ.get("HOME_CARE_VOICE_MODELS", "")

    def model_arg(name: str, kind: str) -> DeclareLaunchArgument:
        default = f"{models}/{kind}" if models else ""
        return DeclareLaunchArgument(name, default_value=default, description=f"{kind} 模型目录(缺省 $HOME_CARE_VOICE_MODELS/{kind})")

    args = [
        DeclareLaunchArgument("asr_source", default_value="none", description=f"音频来源: {ASR_SOURCES}"),
        DeclareLaunchArgument("tts_engine", default_value="fake", description=f"TTS 引擎: {TTS_ENGINES}"),
        DeclareLaunchArgument("wake", default_value="none", description=f"唤醒方式: {WAKE_MODES}"),
        model_arg("asr_model", "asr"),
        model_arg("tts_model", "tts"),
        model_arg("kws_model", "kws"),
        DeclareLaunchArgument("num_threads", default_value="2", description="ASR / TTS / 唤醒词的 CPU 线程数"),
        DeclareLaunchArgument("max_audio_bytes", default_value="256000", description="一次聆听最多收多少音频(256000 = 8 s)"),
        DeclareLaunchArgument("api_base", default_value="", description="可选: 不经 bridge 直接 POST 到后端(如 http://127.0.0.1:3000)"),
        DeclareLaunchArgument("audio_out", default_value="auto", description="播放方式: auto|none|sounddevice|aplay"),
    ]
    names = ["asr_source", "tts_engine", "wake", "asr_model", "tts_model", "kws_model", "num_threads", "max_audio_bytes",
             "api_base", "audio_out"]
    node = Node(package="home_care_voice", executable="voice", name="home_care_voice", output="screen",
                parameters=[{name: LaunchConfiguration(name) for name in names}])
    return LaunchDescription(args + [node])
