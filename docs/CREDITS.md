# 来源与许可

## 代码

- 本仓库延续自 `R-liki/Elderly-Rehabilitation-public` 的 `home_care/`（居家版），上游 commit `dd47728`（2027-01-01 克隆），并带入克隆后的本机修复：OpenCV 4.5 ArUco 兼容垫片（`home_care_bridge/item_detector_node.py`）、重生成的 `worlds/home.world` 与 `maps/home.pgm`。
- 机械臂运动学参数：ROBOTIS-GIT/open_manipulator（humble 分支，Apache-2.0）。
- ROS 2 Humble、Gazebo Classic 11、Nav2、ros2_control：apt 安装的开源发行版。

## 3D 模型

| 模型 | 来源 | 许可 | 用途 |
|---|---|---|---|
| 官方骨骼动画（`walk / stand / sitting / sit_down / talk_a / talk_b .dae`） | Gazebo Classic 11 自带（`/usr/share/gazebo-11/media/models/`） | 随 gazebo11 软件包（Apache-2.0 / BSD 系） | A01 客厅可动老人（actor） |
| `ElderLadyPatient` | Gazebo Fuel 官方模型库，由医护工作区下载（`~/.gazebo/models/`，只读复制到 `home_care_gazebo/models/elder_bed/`） | 以 `model.config` 中登记的作者与许可为准（导入时在此补登） | A02 卧室卧床老人 |
| `MaleVisitorSit` / `FemaleVisitorSit` | 同上 | 同上 | 备用坐姿人物 |

- 导入任何第三方 3D 模型时，以下载页 / `model.config` 当时标注的许可为准，并在此登记。
- 本仓库**不包含** Grab3D / Sloyd 等写实角色模型；若日后实验导入，须先减面并在此登记许可。
