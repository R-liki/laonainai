# home_care_vision — 视觉接口与占位（里程碑 M4）

把头部相机(`/head_camera/image_raw`)交给可插拔的检测器(假检测器 / YOLO 占位), 输出**人体存在 / 位置**与**目标物品**(遥控器 / 水杯 / 手帕纸)的框、方位与距离。
**只做接口与占位**: 没有训练任何模型, 没有实测任何指标; 所有精度 / 延迟数字都是"待测"。

**边界(与 `docs/项目计划.md` §4 一致, 写进代码与单测)**:
摄像头只做人体存在 / 位置与目标物品检测; **图像不落盘**(包里没有任何写图像 / 编码图像 / 开文件的代码, 有单测扫描源码);
**不识别人脸、不做人脸 / 姿态 / 跌倒检测**; 业务数据只带设备编号 `A01` / `A02`, 不携带姓名。

```
/head_camera/image_raw ─▶ vision_node ─▶ Detector.detect() ─▶ Detection(label, score, bbox) ─▶ geometry(方位 / 距离) ─▶ messages(JSON)
                              │                                                                      ├─ /home/detect/vision/items   (机器人系, 匿名无关)
                              │                                                                      └─ /home/detect/vision/persons(匿名: 无姓名 / 无人脸 / 不带设备编号)
                              └─ 可选: /home/detect/item_pose (与 bridge 的 ITEM_POSE 同一 JSON 形态, map 系; 默认关, 见下)
没有相机时: FakeDetector 按剧本出结果(无相机演示 / 单测), 不解码像素。
```

本机(云端沙箱)没有 ROS 2、相机、torch、ultralytics: **只能跑纯逻辑单测; 节点没有在 ROS 2 里运行过**, 目标机验证步骤见末尾。

## 包结构

| 路径 | 作用 |
|---|---|
| `home_care_vision/detector.py` | `Detector` 抽象接口、`Detection` dataclass; `FakeDetector`(剧本, 可配置 / 可复现); `YoloDetector` 占位(延迟导入 ultralytics) |
| `home_care_vision/geometry.py` | 像素框 + 内参 + 相机高度 / 俯仰 → 方位角 / 距离(支撑平面求交); `CameraModel`; `camera_from_camera_info` |
| `home_care_vision/privacy.py` | `ImagePolicy`: `allow_save()` 恒 False、`max_frames_in_memory`、`scrub_metadata()`、`audit_event()` |
| `home_care_vision/messages.py` | 话题 JSON 构造(ITEM_POSE 契约、物品 / 人体记录) |
| `home_care_vision/vision_node.py` | rclpy 节点(**包里唯一 import rclpy 的文件**) |
| `launch/vision.launch.py` | `ros2 launch home_care_vision vision.launch.py ...` |
| `scripts/install_vision_models.sh` | 权重清单 / 下载(默认 dry-run) |
| `models/` | 权重下载目录, 已被 `.gitignore` 忽略, 不入库 |
| `test/` | pytest 纯逻辑单测(不需要 ROS / numpy / torch / 相机) |
| `README.md` | 本文件 |

## 话题

| 话题 | 类型 | 方向 | 内容 |
|---|---|---|---|
| `/head_camera/image_raw` | `sensor_msgs/Image` | 订阅 | 头部相机。话题名来自 URDF 插件 `<camera_name>head_camera</camera_name>`(两个 URDF 都核对过) |
| `/head_camera/camera_info` | `sensor_msgs/CameraInfo` | 订阅 | 内参 K(与 ArUco 节点取法相同: k[0], k[4], k[2], k[5]); 没到之前用参数算的默认内参 |
| `/home/detect/vision/items` | `std_msgs/String` | 发布 | `{"stamp", "frame": "base_footprint", "items": [...]}`, 一帧一条; 每条 `{id, label, score, bbox, x, y, z, bearing_deg, range_m, depth_m, yaw_deg}`(机器人系) |
| `/home/detect/vision/persons` | `std_msgs/String` | 发布 | `{"stamp", "frame", "persons": [...]}`; 每条 `{track_id, score, bbox, x, y, z, bearing_deg, range_m, depth_m, facing, gesture}` —— **匿名**: 临时编号、框、距离、方位、朝向、手势; 没有姓名、没有人脸、不带设备编号 |
| `/home/detect/item_pose` | `std_msgs/String` | 发布(默认关) | `{"id", "x", "y", "z", "yaw_deg", "stamp"}`(map 系), 与 `home_care_bridge/topics.py` 的 `ITEM_POSE` 同一形态, 与 bridge 的 `item_detector`(ArUco)同话题 |

- `id` 与 `home_care_gazebo/config/items.json` 一致: `remote` / `cup` / `tissue_pack`; `bbox` 是像素 `[x, y, w, h]`(左上角起)。
- 观测不到的可选字段是 `null`(`depth_m`: 本机器人是普通相机, 没深度; `yaw_deg`: 2D 框没有朝向; `gesture`: 没有手势模型), **不会替它们编造数值**。
- `facing`(人体朝向)/`gesture`(手势)字段只是接口占位: 现在只有假检测器的剧本会填 `facing`, 没有任何模型能产生它们。

### 为什么 `publish_item_pose` 默认是 false

`/home/detect/item_pose` 的位姿会被 **`nav2_executor`**(按 id 收最近 5 条, 停稳后两帧位置差 < 5 mm 才采信)与**后端**(`commands.ts` → `graspable()` 门控、IK)直接当真值用。本包的位姿来自"框底边 + 支撑平面假设", 精度未实测; 与 ArUco 的结果混进同一话题, 两帧一致判定会一直失败 → detect 超时。项目计划的融合规则是 **ArUco 位姿优先、YOLO 负责人体与兜底**, 所以默认只发本包自有话题。确需演示 ITEM_POSE 契约时:
`-p publish_item_pose:=true`(启动时会告警), 并停掉 ArUco `item_detector` 或改 `-p item_pose_topic:=/home/detect/vision/item_pose`; 还需要 TF `map → base_footprint` 可查、且检测带 `yaw_deg`(假检测器要开 `fake_yaw:=true` 才给剧本朝向; YOLO 占位给 `None`, 就不发)。

## 参数(全部有默认值; 数值请写成小数, 如 `publish_rate_hz:=2.0`)

| 参数 | 默认 | 说明 |
|---|---|---|
| `detector` | `fake` | `fake`(假检测器)/ `yolo`(占位, 需 ultralytics 与权重); 其它值直接退出 |
| `camera_topic` | `/head_camera/image_raw` | 图像话题 |
| `camera_info_topic` | `/head_camera/camera_info` | 内参话题 |
| `publish_rate_hz` | `2.0` | 处理 / 发布频率上限(相机标称 2 Hz); 更快的帧直接丢 |
| `min_score` | `0.5` | 低于此分数的检测丢弃 |
| `device_id` | `A01` | 当前服务的老人设备编号, 只允许 `A01` / `A02`(即后端的 `elder_id`); **只用于日志与审计事件的上下文**, 不把画面里的人绑到编号上 |
| `image_width` / `image_height` / `hfov_deg` | `1280` / `960` / `66.0` | 默认内参的来源(URDF 的相机参数); CameraInfo 到了以 K 为准 |
| `camera_x_m` / `camera_height_m` / `camera_pitch_deg` | `-0.06` / `1.10` / `40.0` | 相机在机器人系的安装位姿(URDF `head_camera_joint`); **改了 URDF 要同步**, 否则距离全错(单测会核对两个 URDF) |
| `item_plane_z` | `0.62` | 物品支撑面高度(茶几桌面); 估物品距离用 |
| `person_plane_z` | `0.0` | 人体: 脚踩的地面 |
| `max_range_m` | `5.0` | 更远的估计丢弃(户型 7 m × 5 m) |
| `items_topic` / `persons_topic` | 见上表 | 本包自有话题 |
| `publish_item_pose` | `false` | 是否往 ITEM_POSE 发(见上节) |
| `item_pose_topic` / `map_frame` / `base_frame` | `/home/detect/item_pose` / `map` / `base_footprint` | ITEM_POSE 契约与 TF 帧名 |
| `fake_profile` / `fake_seed` | `table` / `0` | 假检测器剧本 / 随机种子(剧本: `table` `table_far` `person` `handover` `noisy` `cycle` `empty`) |
| `fake_yaw` | `false` | `true` 时假检测器给物品一个**剧本朝向**(0 / 30 / 60°, 演示值); 默认不给, 与真实 2D 检测器一致。只有它开了, fake 模式才可能往 ITEM_POSE 发 |
| `yolo_weights` / `yolo_conf` / `yolo_imgsz` / `yolo_device` | `yolov8n.pt` / `0.25` / `320` / `cpu` | YOLO 占位的推理参数; **一切推理走 CPU** |
| `max_frames_in_memory` | `2` | 内存里最多留几帧(设计上只留最新一帧; 上限 4) |
| `log_every` | `30` | 每处理多少帧打一行审计事件(只有计数) |
| `warn_every_s` | `5.0` | 同一类告警最短间隔 |

- 参数非法(`detector` / `device_id` 取值、支撑面不低于相机、非数字…)时节点抛 `ValueError`(中文说明)并退出。
- `use_sim_time` 由 launch 参数透传(默认 `false`): Gazebo 里开 `true`。**无相机的 fake 演示不要开** —— 仿真时钟不走时定时器也不走。

## 几何:公式、假设与误差来源(全部未实测, 待测)

与 ArUco 节点同一思路: 不用 PnP, 把框**底边中点**的像素射线与已知高度的水平面求交。

1. 针孔模型: 像素 (u, v) 在光学系(x 右, y 下, z 前)的射线 `d_opt = ((u-cx)/fx, (v-cy)/fy, 1)`; 内参 `fx = fy = (W/2)/tan(hfov/2)`, 主点在图像中心(只是兜底, CameraInfo 到了以 K 为准)。
2. 光学系 → 相机连杆系 `d_link = (1, -dx, -dy)`; 相机只有向下俯仰 p(URDF `rpy='0 0.69813 0'`), 机器人系(x 前, y 左, z 上)射线 `d_base = (cos p - sin p·dy, -dx, -sin p - cos p·dy)`。
3. 相机光心在机器人系 `(x_m, y_m, h)`; 与平面 `z = plane_z` 的交点 `t = (h - plane_z) / (-d_base.z)`, `P = (x_m + t·d_base.x, y_m + t·d_base.y, plane_z)`。
4. 方位角一律**向左为正**: 相机系 `atan2(d_base.y, d_base.x)`(相对光轴的水平投影); 机器人系 `atan2(P.y, P.x)`(相对机器人原点)。`range_m` = 机器人原点到 P 的水平距离; `slant_m` = 相机沿射线的直线距离。
5. 有深度相机时(`Detection.depth_m`)不做平面假设: 用框中心像素的射线, 直线距离 = depth_m。

误差来源(待测, 不给数字):

- **支撑平面高度**: 估错 10 cm 桌面高度, 距离越远误差越大; 物品不在茶几上(如床头柜 0.55 m)就要改 `item_plane_z`。
- **框底边 ≠ 接触点**: 检测框把阴影 / 倒影框进来, 或物体悬空、被遮挡, 底边就不是接触处。
- **地面不平 / 机器人俯仰**: 假设地面水平、相机只有俯仰没有滚转 / 偏航; 机器人停在斜坡或被撞歪时全偏。
- **相机安装位姿是参数**: 与 URDF 写死的值一致, 但 base_footprint 离地 1 cm 等细节没有算进去。
- **人体不是站直的**: 坐着 / 躺着的老人(如卧床的 A02)框底边不在地面, 距离估计没有意义; 节点**不判断姿态**, 这也是不做跌倒检测的原因之一。
- **图像分辨率**: 1 个像素的框误差在远处放大(远处目标在图像里只占几行, 桌面上越远越靠上)。
- 内参: Gazebo 的 CameraInfo 与针孔公式一致; 真机镜头畸变未建模。

## 隐私边界(写进代码与单测)

- **图像不落盘**: 包里没有任何 `imwrite / imencode / base64 / open(...) / shutil` 等写图像或写文件的调用(`test_privacy.py` 用 AST 扫描全部模块); `ImagePolicy.allow_save()` 恒为 `False`, 没有参数能改它; 内存里最多留最新一帧(fake 模式根本不解码像素); 日志只有计数 / 标签 / 编码名, 不碰像素数据。
- **不识别**: 没有人脸检测 / 识别 / 嵌入向量代码; 人体消息只有临时编号 `P1` 这种只在本进程内有意义的跟踪号; `scrub_metadata(..., anonymous=True)` 会在人体记录里连 `device_id` / `id` 也丢掉 —— 不把画面里的人绑到任何编号上。
- **不检测跌倒**: 没有姿态 / 躺倒 / 跌倒判断, 健康类功能(提醒 / 确认 / 通知)与本包无关。
- **白名单清洗**: `scrub_metadata()` 只放行编号 / 标签 / 位置 / 几何 / 时间戳字段, 其它键(姓名、人脸、嵌入、路径、URL、base64、原始字节、超长字符串)一律丢弃, 列表里混进非记录元素时整个键丢弃。
- **审计事件**: `audit_event()` 只有 `kind / device_id / 计数 / images_saved(恒 0)`, 每 `log_every` 帧打一行。

## 降级路径

| 情况 | 行为 |
|---|---|
| 没有相机 / 没有图像 | `detector:=fake` 按剧本定时出结果(不解码像素); `yolo` 没有图像只告警、不伪造结果 |
| 没有 ultralytics / torch | `YoloDetector` 构造时抛带中文说明的 `ModuleNotFoundError`(说明要目标机 `pip install ultralytics` 与权重, 本仓库不附带, 并提示改用 `fake`); 不影响其它模块导入 |
| 没有 TF `map → base_footprint` / 检测没有 `yaw_deg` | 不往 ITEM_POSE 发(节流告警), 不编造位姿 |
| 查不到 TF 时(还没定位) | 人体 / 物品清单照常发(机器人系不需要 TF), 只有 ITEM_POSE 需要 TF |
| CameraInfo 没到 | 用参数算的默认内参(URDF 相机参数) |
| 不支持的图像编码 | 只支持 `rgb8` / `bgr8`(Gazebo 是 `rgb8`); 其它编码节流告警并跳过 |
| 检测器抛异常 | 只告警, 节点不退出 |
| 物品位姿 | **仍然以 ArUco 为准**(bridge `item_detector`); 本包默认不碰 ITEM_POSE |

权重清单与下载: `bash home_care_ws/src/home_care_vision/scripts/install_vision_models.sh --list`(默认只打印; `--download <资产名>` 才下载, 超 300 MB 或体积未知拒绝、只给地址; 体积是 2027-01-01 对官方 release 资产 HEAD 核对的值)。**自训的遥控器 / 水杯 / 手帕纸小模型尚未训练, 没有下载地址, 体积待测。**

## 测试

```bash
cd laonainai && python3 -m pytest -q home_care_ws/src/home_care_vision/test     # 56 个, 不需要 ROS / numpy / torch / 相机
```

`test_detector.py`(剧本、可复现、YOLO 占位用假的 ultralytics 验证结果映射)、`test_geometry.py`(与独立公式对照, 并核对两个真实 URDF 的相机参数)、
`test_privacy.py`(清洗 / 审计 / 源码级不落盘扫描)、`test_messages.py`(ITEM_POSE 恰好 6 个字段、人体记录匿名)、
`test_vision_node_import.py`(没有 rclpy 时的中文报错、只有它 import ROS 2、launch 参数 ⊂ 节点参数、节点相机默认值与话题名跟 URDF 一致)。

## 未运行 / 待测清单

**本机没有 ROS 2, 以下全部未运行:**

1. `vision_node` 与 `vision.launch.py`: 只做了语法编译 + 无 ROS 导入报错测试; 没在 ROS 2 里运行过。rclpy 对数值参数有类型检查, 请写成小数。
2. `YoloDetector.detect()` 的推理代码: 只用假的 ultralytics 验证了 xyxy → bbox / 类名映射; 真实的 predict 调用、权重加载未运行。
3. Gazebo 图像编码是否确为 `rgb8`、CameraInfo 的 K 值: 待目标机 `ros2 topic echo` 确认。
4. TF `map → base_footprint` 查询与 ITEM_POSE 的 map 系位姿: 未验证。
5. 几何精度(距离 / 方位角误差)、检测耗时、CPU 占用、帧率: **待测**, 不写数字。验收口径见 `docs/项目计划.md` M4(人体检测 100 帧准确率、物品模型 50 帧 ≥ 90%)。
6. 假检测器剧本里的距离(桌面约 0.9 m 等)只是演示值, 由剧本的像素行按几何反推, 不是实测。

## 目标机验证步骤(待做)

```bash
# 1. 构建 + 单测
cd home_care_ws && colcon build --packages-select home_care_vision && source install/setup.bash
cd .. && python3 -m pytest -q home_care_ws/src/home_care_vision/test
# 2. 无相机: 假检测器 2 Hz 出剧本(不要开 use_sim_time)
ros2 run home_care_vision vision --ros-args -p detector:=fake -p fake_profile:=table
ros2 topic echo /home/detect/vision/items      # 期望 3 件物品, id = remote / cup / tissue_pack
ros2 topic echo /home/detect/vision/persons    # table 剧本没有人体 → persons: []
# 3. 切剧本 / 参数校验
ros2 run home_care_vision vision --ros-args -p detector:=fake -p fake_profile:=person -p device_id:=A02
ros2 run home_care_vision vision --ros-args -p device_id:=A03          # 期望: 中文 ValueError 退出
ros2 run home_care_vision vision --ros-args -p detector:=yolo          # 没装 ultralytics: 期望中文 ModuleNotFoundError
# 4. Gazebo 里(需要 home_sim 在跑): use_sim_time 必须开
ros2 launch home_care_vision vision.launch.py use_sim_time:=true fake_profile:=table
ros2 topic echo /head_camera/image_raw --field encoding --once          # 确认编码(期望 rgb8)
# 5. ITEM_POSE 契约演示(与 ArUco 同话题会互相干扰: 先确认 item_detector 没在发, 或改话题)
ros2 run home_care_vision vision --ros-args -p detector:=fake -p publish_item_pose:=true -p fake_yaw:=true -p item_pose_topic:=/home/detect/vision/item_pose -p use_sim_time:=true
ros2 topic echo /home/detect/vision/item_pose                             # 期望恰好 6 个键: id x y z yaw_deg stamp(map 系; 不开 fake_yaw 则只告警不发)
# 6. YOLO 占位(先 pip install ultralytics, 再下载权重)
bash home_care_ws/src/home_care_vision/scripts/install_vision_models.sh --list
bash home_care_ws/src/home_care_vision/scripts/install_vision_models.sh --download yolov8n.pt
ros2 run home_care_vision vision --ros-args -p detector:=yolo -p yolo_weights:=<绝对路径>/yolov8n.pt -p use_sim_time:=true
# 7. 记录实测: ros2 topic hz /home/detect/vision/items, 节点日志里的"本帧耗时"; 准确率对照 /home/sim/elder/A01/pose 真值 → 写进 docs/metrics.md(没测就写待测)
```
