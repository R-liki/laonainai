# 来源与许可

## 代码

- 本仓库延续自 `R-liki/Elderly-Rehabilitation-public` 的 `home_care/`（居家版），上游 commit `dd47728`（2027-01-01 克隆），并带入克隆后的本机修复：OpenCV 4.5 ArUco 兼容垫片（`home_care_bridge/item_detector_node.py`）、重生成的 `worlds/home.world` 与 `maps/home.pgm`。
- 机械臂运动学参数：ROBOTIS-GIT/open_manipulator（humble 分支，Apache-2.0）。
- ROS 2 Humble、Gazebo Classic 11、Nav2、ros2_control：apt 安装的开源发行版。
- `bleak`（hbldh/bleak，MIT）：`home_care_band` 的 BLE 客户端，运行时延迟导入，仓库不包含其源码；未安装时节点给出中文提示并可用 `source:=fake`。
- `sherpa-onnx`（k2-fsa/sherpa-onnx，Apache-2.0）及其模型发布件（Apache-2.0 系，**各模型的许可以官方发布页为准**）：`home_care_voice` 的 ASR / TTS / 唤醒词包装按 v2.0.4 的 Python 绑定源码编写；**仓库不附带 sherpa-onnx、也不附带任何模型文件**，模型由包内 `scripts/install_models.sh --list` 列出的官方地址按需下载。
- `ultralytics` YOLO（Ultralytics，AGPL-3.0，**以官方为准**）：`home_care_vision` 只留占位接口，**未安装、未引入、不含权重**；实际采用前请自行评估 AGPL 对分发方式的影响。
- `sculta`（wrong-nebula/sculta，npm 包 `sculta-3d`，实测版本 0.6.0，**MIT**——以该包的 `package.json` `license` 字段与 `LICENSE` 文件、GitHub main 分支的 `LICENSE` 为准，三处一致；以实际下载到的版本为准）：纯 Rust/WASM 的无头多面体建模引擎（给 AI agent 用的 Blender 轻量替代），**只用于离线生成**家具视觉网格 `home_care_gazebo/models/home_furniture/meshes/*.obj`（见 `home_care_gazebo/README.md` 的“场景建模”）。说明：网格是本仓库自己的 `tools/sculta_models.py` 里的 Sculta-Pipe 脚本定义、再由同一脚本后处理（三角化 / 统一坐标系）后的输出；**仓库不包含 sculta 的源码或二进制，运行场景也不需要 sculta**，只在重新生成网格时由 `npx -y sculta-3d@0.6.0` 临时下载这一个 npm 包（无依赖）。
- 其它运行依赖（Next.js、React、drizzle-orm、zod、vitest、embedded-postgres）以各自 npm 包的许可证为准。

## 3D 模型

| 模型 | 来源 | 许可 | 用途 |
|---|---|---|---|
| 家具视觉网格 `models/home_furniture/meshes/*.obj`（+ `model.config` / `model.sdf`） | 本仓库脚本生成：`tools/sculta_models.py`（Sculta-Pipe 脚本 + 后处理，离线调用 `sculta-3d` 0.6.0） | 本项目自己的输出，随本项目许可；生成工具 sculta 为 MIT，仓库不含该工具（见上） | home.world 里 10 件家具的 `<visual>`（含普通家用床；碰撞仍由 world 里的 `<box>` 负责） |
| 官方骨骼动画（`walk / stand / sitting / sit_down / talk_a / talk_b .dae`） | Gazebo Classic 11 自带（`/usr/share/gazebo-11/media/models/`） | 随 gazebo11 软件包（Apache-2.0 / BSD 系） | A01 客厅可动老人（actor） |
| `MaleVisitorSit` → 本仓库 `models/elder_sit/` | Gazebo Fuel / 医护工作区官方模型只读复制；删除 `Phone.001` 手机网格（28 面），材质改名 `elder_surface`，纹理重上色为灰白头发/眉毛 + 蓝灰上衣；描述注明：角色由 Autodesk Character Generator 生成，姿势来自 Mixamo | **`model.config` 没有许可字段、作者为空**。本地仿真演示可用；**公开仓库前请先确认许可**，或改为不提交模型、由脚本从 Fuel 下载 | 唯一老人 A01（客厅沙发坐姿看电视，仅视觉） |
| `home_tv` | 本仓库自建纯 SDF primitive 模型（底座、颈部、黑色边框、亮屏风景） | 本项目自己的输出，随本项目许可 | 客厅电视柜上的 65 英寸电视机（仅视觉） |
| `FemaleVisitorSit` | 同上 | 同上 | 备用坐姿人物（本版未使用） |

- 导入任何第三方 3D 模型时，以下载页 / `model.config` 当时标注的许可为准，并在此登记。
- 本仓库**不包含** Grab3D / Sloyd 等写实角色模型；若日后实验导入，须先减面并在此登记许可。
