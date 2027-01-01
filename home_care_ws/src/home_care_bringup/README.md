# home_care_bringup — 一键组合启动(M7 联调 / 演示日)

把已有的三个 launch 文件组合成一条命令: Gazebo 场景 + Nav2 + 机械臂 + 后端桥(`home_care_gazebo/home_sim.launch.py`)、
手环数据源(`home_care_band/band.launch.py`)、语音节点(`home_care_voice/voice.launch.py`)。本包只有一个 launch 文件,
没有可执行的 Python 逻辑, 不依赖新东西。

## 用法

```bash
cd home_care_ws && colcon build --symlink-install          # 新增了本包, 需要重新 build
source scripts/env.sh && bash scripts/start_all.sh           # 数据库 + 后端(必须先起, 见根 README)
# 另开终端:
ros2 launch home_care_bringup home_care_full.launch.py                               # 仿真 + 桥 + 假手环 + 语音(文本注入 + 假 TTS)
ros2 launch home_care_bringup home_care_full.launch.py gui:=true rviz:=true           # 要看 Gazebo / RViz 画面
ros2 launch home_care_bringup home_care_full.launch.py voice:=false                    # 不要语音节点
ros2 launch home_care_bringup home_care_full.launch.py band:=none                      # 不要手环节点
ros2 launch home_care_bringup home_care_full.launch.py band:=bleak address:=XX:XX:XX:XX:XX:XX   # 真手环(目标机 pip install bleak)
export HOME_CARE_VOICE_MODELS=$PWD/home_care_voice/models
ros2 launch home_care_bringup home_care_full.launch.py asr_source:=sherpa tts_engine:=sherpa wake:=kws   # 完整档(先装 sherpa-onnx 与模型)
```

无显示器的机器需要虚拟屏幕(相机渲染): `xvfb-run -a ros2 launch ...`。

## 参数(全部原样透传, 含义见各包 README)

| 参数 | 默认 | 去向 |
|---|---|---|
| `body_type` `gui` `rviz` `bridge` `api_base` `elder_pose` | 同 `home_sim.launch.py` | 仿真 + 桥 |
| `band` | `fake`(`bleak` / `none`) | 换算成 band.launch.py 的 `source`; `none` = 不启手环节点 |
| `address` `device_id` `rate_hz` `stale_s` `profile` | 同 `band.launch.py` | 手环节点 |
| `voice` | `true` | 是否启动语音节点 |
| `asr_source` `tts_engine` `wake` `asr_model` `tts_model` `kws_model` `num_threads` `max_audio_bytes` `audio_out` | 同 `voice.launch.py` | 语音节点 |
| `api_base` | `http://127.0.0.1:3000` | 仿真桥**与语音节点共用** |

- 手环与语音节点在 launch 后 **22 s** 才启动(桥在 `home_sim.launch.py` 里 20 s 后才起)。
- 语音节点的 `api_base` 取同一个后端地址: 节点直接 `POST /api/voice`, 不再发布 `/home/voice/in`(避免与桥重复转发)。
  配置了访问令牌时, 语音节点只认环境变量 `HOME_CARE_API_TOKEN`(等价管理员)。
- 页面"手环模式"按钮(`/home/sim/band_command`)只对 `band:=fake` 有效: 假数据源按剧本切换; `bleak` 真手环忽略它。

## 验证情况(如实)

- **未在 ROS 2 里运行**(云端沙箱没有 ROS 2 / Gazebo): 只做了结构单测 `test/test_full_launch.py`(用桩模块替代 launch,
  检查参数声明、透传到三个 launch 文件的参数名都真实存在且被读取、各参数默认值与目标文件一致、`band:=none` 与 `voice:=false` 的启停条件、延后启动),
  以及 Python 3.10 语法检查: `python3 -m pytest -q home_care_ws/src/home_care_bringup/test`。
  桩模块的导出面按 Humble 的 `launch` 源码(各 `__init__.py` 的 `__all__`)造: 首版 `from launch.conditions import PythonExpression` 在 Humble 上会 ImportError
  (它在 `launch.substitutions`), 单测当时没抓住, 审查时按源码核对后已改正并加了 import 面的用例。
- 按源码核对的 Humble 语义(未实机验证): `IncludeLaunchDescription` 没声明的参数名不报错、只是被静默忽略(所以上面的参数名检查有必要);
  `TimerAction` 到点才把动作交回 launch 机制, `GroupAction(condition=)` 在那时求值; `PythonExpression` 把各段拼接后 `eval`, `IfCondition` 按 `true / false` 判断。
- 目标机验证步骤: `colcon build` → 起后端 → `ros2 launch home_care_bringup home_care_full.launch.py` →
  `ros2 node list` 应看到 `home_care_bridge` `home_care_band` `home_care_voice` → `ros2 topic echo /home/bracelet/health --once` 有样本 →
  `ros2 topic pub -1 /home/voice/text std_msgs/msg/String "{data: 帮我拿遥控器}"` 后页面出现取物任务。
