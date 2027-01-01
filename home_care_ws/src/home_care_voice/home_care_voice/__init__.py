"""颐护智伴 home_care_voice: 语音闭环(唤醒 / ASR / TTS / 回声防线, 里程碑 M2)。

模块划分(除 voice_node 外都不依赖 ROS):
- wav_utils   WAV 读写 / 16 kHz 单声道 PCM16 / 线性插值重采样(仅标准库)
- echo_gate   半双工静音 + 看门狗 + 文本回声过滤(规则同后端 voice.ts)
- voice_loop  纯逻辑状态机 idle → listening → asr → emit
- asr / tts / wake  引擎接口 + 假引擎 + sherpa-onnx 包装(延迟导入)
- voice_node  rclpy 节点(包内唯一 import rclpy 的文件)
"""

__version__ = "1.0.0"
