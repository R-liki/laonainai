# 来源与许可

## 代码

- 本仓库延续自 `R-liki/Elderly-Rehabilitation-public` 的 `home_care/`（居家版），上游 commit `dd47728`（2027-01-01 克隆），并带入克隆后的本机修复：OpenCV 4.5 ArUco 兼容垫片（`home_care_bridge/item_detector_node.py`）、重生成的 `worlds/home.world` 与 `maps/home.pgm`。
- 机械臂运动学参数：ROBOTIS-GIT/open_manipulator（humble 分支，Apache-2.0）。
- ROS 2 Humble、Gazebo Classic 11、Nav2、ros2_control：apt 安装的开源发行版。
- `bleak`（hbldh/bleak，MIT）：`home_care_band` 的 BLE 客户端，运行时延迟导入，仓库不包含其源码；未安装时节点给出中文提示并可用 `source:=fake`。
- `sherpa-onnx`（k2-fsa/sherpa-onnx，Apache-2.0）及其模型发布件（Apache-2.0 系，**各模型的许可以官方发布页为准**）：`home_care_voice` 的 ASR / TTS / 唤醒词包装按 v2.0.4 的 Python 绑定源码编写；**仓库不附带 sherpa-onnx、也不附带任何模型文件**，模型由包内 `scripts/install_models.sh --list` 列出的官方地址按需下载。
- `ultralytics` YOLO（Ultralytics，AGPL-3.0，**以官方为准**）：`home_care_vision` 只留占位接口，**未安装、未引入、不含权重**；实际采用前请自行评估 AGPL 对分发方式的影响。
- 其它运行依赖（Next.js、React、drizzle-orm、zod、vitest、embedded-postgres）以各自 npm 包的许可证为准。

## 3D 模型

| 模型 | 来源 | 许可 | 用途 |
|---|---|---|---|
| 官方骨骼动画（`walk / stand / sitting / sit_down / talk_a / talk_b .dae`） | Gazebo Classic 11 自带（`/usr/share/gazebo-11/media/models/`） | 随 gazebo11 软件包（Apache-2.0 / BSD 系） | A01 客厅可动老人（actor） |
| `ElderLadyPatient` → 本仓库 `models/elder_bed/` | Gazebo Fuel 模型，由医护工作区下载到 `~/.gazebo/models/`（原件只读，复制时去掉了网格碰撞、改名为 `elder_bed`）。描述注明：角色由 Autodesk Character Generator 生成，姿势来自 Mixamo | **`model.config` 没有许可字段、作者为空**。本地仿真演示可用；**公开仓库前请先确认许可**，或改为不提交模型、由脚本从 Fuel 下载 | A02 卧室卧床老人 |
| `MaleVisitorSit` / `FemaleVisitorSit` | 同上 | 同上 | 备用坐姿人物 |

- 导入任何第三方 3D 模型时，以下载页 / `model.config` 当时标注的许可为准，并在此登记。
- 本仓库**不包含** Grab3D / Sloyd 等写实角色模型；若日后实验导入，须先减面并在此登记许可。
