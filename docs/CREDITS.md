# 来源与许可

## 代码

- 本仓库延续自 `R-liki/Elderly-Rehabilitation-public` 的 `home_care/`（居家版），上游 commit `dd47728`（2027-01-01 克隆），并带入克隆后的本机修复：OpenCV 4.5 ArUco 兼容垫片（`home_care_bridge/item_detector_node.py`）、重生成的 `worlds/home.world` 与 `maps/home.pgm`。
- 机械臂运动学参数：ROBOTIS-GIT/open_manipulator（humble 分支，Apache-2.0）。
- ROS 2 Humble、Gazebo Classic 11、Nav2、ros2_control：apt 安装的开源发行版。

## 3D 模型

| 模型 | 来源 | 许可 | 用途 |
|---|---|---|---|
| 官方骨骼动画（`walk / stand / sitting / sit_down / talk_a / talk_b .dae`） | Gazebo Classic 11 自带（`/usr/share/gazebo-11/media/models/`）；**计划**把其中 `walk.dae` 复制进本仓库 `home_care_ws/src/home_care_gazebo/models/elder_actor/`，world 改引仓库内副本 | 随 gazebo11 软件包（Apache-2.0 / BSD 系）；复制进仓库不改变许可 | A01 客厅可动老人（actor） |
| `ElderLadyPatient` → 本仓库 `models/elder_bed/` | Gazebo Fuel 模型，由医护工作区下载到 `~/.gazebo/models/`（原件只读，复制时去掉了网格碰撞、改名为 `elder_bed`）。描述注明：角色由 Autodesk Character Generator 生成，姿势来自 Mixamo | 复制件的 `model.config` 现已包含 `<author>` / `<license>` 字段，明确注明**原件未标注作者与许可**（见 `models/elder_bed/model.config`）。本地仿真演示可用；**公开仓库前仍须确认许可**，或改为不提交模型、由脚本从 Fuel 下载 | A02 卧室卧床老人 |
| `MaleVisitorSit` / `FemaleVisitorSit` | 同上 | 同上 | 备用坐姿人物 |

- **计划中的资产变更（尚未在本检出生效）**：① `walk.dae` 复制到 `models/elder_actor/`（来源 `/usr/share/gazebo-11/media/models/`，官方包内文件，许可同上，仅改引用路径）；② `models/elder_bed/` 贴图压缩（重编码贴图以减小体积，**仅视觉**，网格几何与碰撞不变，来源与许可不变）。
- 导入任何第三方 3D 模型时，以下载页 / `model.config` 当时标注的许可为准，并在此登记。
- 本仓库**不包含** Grab3D / Sloyd 等写实角色模型；若日后实验导入，须先减面并在此登记许可。
