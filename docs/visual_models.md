# 视觉模型精细化

本轮只升级 **visual 网格、UV、材质、贴图与蒙皮顶点**。家具/机器人碰撞体、世界坐标、户型、导航、关节原点/轴向/限位、惯性、传感器、ArUco 黑格集合和老人动画曲线不变。

## 资产与规模

| 范围 | 输出 | 实测规模 |
|---|---|---:|
| 家具、物品、机器人 | `models/home_visuals/meshes/`；36 个 OBJ + MTL + 木纹/织物/灰泥/地板贴图 | 74,210 三角面 |
| 卧床人物与护理床 | `ElderFemale_refined.obj`；保留原 `ElderFemale.obj` 作为源 | 3,967 → 15,588 顶点；7,666 → 30,664 三角面 |
| 可动老人 | 官方 `walk.dae` 的 Loop 细分与蒙皮插值结果 | 7,845 → 31,321 顶点；15,627 → 62,508 三角面；31 骨骼、31 动画 |

- 家具增加倒角、分体坐垫/靠背、桌腿/层板、柜门/拉手、书脊、厨房水槽/龙头/灶面等；遥控器有独立按钮，水杯有内外壁、杯底和杯口。
- 机器人增加倒角机身、托盘防滑面、雷达、镜头、胎纹/轮毂、机械臂外壳、关节盖和夹爪。网格只挂在原 link 的视觉原点；托盘多零件网格使用 tray link 原点。
- 卧床模型保留原对象/材质分组与 UV，细分后恢复源模型三轴 AABB；原 2048×2048 贴图只做克制的对比度/锐度恢复。
- 可动老人的新顶点权重按 Loop 几何系数插值，每顶点最多 4 个最强骨骼影响并归一化；`bind_shape_matrix`、31 个逆绑定矩阵、骨骼/场景节点层级和变换、动画 channel target 与曲线数组不变。

## 重新生成

依赖：`python3-numpy`、`python3-pil`；仅渲染预览另需 `python3-matplotlib`。

```bash
python3 tools/build_visual_assets.py
python3 tools/refine_bed_mesh.py
python3 tools/build_home_robot.py
python3 tools/build_home_world.py
python3 tools/check_home_geometry.py
python3 tools/check_visual_assets.py
```

`walk.dae` 是约 16 MB 的生成物，已被 `.gitignore` 排除，不提交仓库。`scripts/start_all.sh` 会从 `/usr/share/gazebo-11/media/models/walk.dae` 生成到源码模型目录及已存在的 install share 目录，并同步 `model.config`、`model.sdf` 与贴图；缓存文件每次启动仍执行绑定校验。也可手动执行：

```bash
python3 tools/refine_actor.py \
  /usr/share/gazebo-11/media/models/walk.dae \
  home_care_ws/src/home_care_gazebo/models/elder_actor/walk.dae
python3 tools/check_visual_assets.py --require-actor
```

## 回归与证据

```bash
python3 -m pytest -q home_care_ws/src/home_care_gazebo/test
python3 tools/check_visual_assets.py --baseline-ref <视觉修改前的提交>
python3 tools/render_visual_previews.py
```

- `test_visual_assets.py` 已接入 `home_care_gazebo/CMakeLists.txt`；无官方 DAE 的环境跳过老人动画项，Ubuntu 启动脚本强制生成并校验。
- `--baseline-ref` 在剔除 visual、光照和纯色材质覆盖后，对比 Git 基线中的碰撞、关节、位姿、惯性、传感器及控制结构；另逐 link 对比新旧视觉整体 AABB，防止网格错位。
- `docs/evidence/visual_models_preview.png` 是从真实 OBJ/DAE/URDF 生成的 CPU 网格预览，材质贴图仅以平均色表示，**不是 Gazebo 运行截图**。

## 尚需在 Ubuntu/Gazebo 验收

当前静态检查不替代运行时视觉验收。仍需在 ROS 2 Humble + Gazebo Classic 11 环境确认 OGRE 的 OBJ/MTL 与 COLLADA 贴图采样、光照/阴影、动画全程穿模情况、帧率及抓取视觉对齐；不能仅凭面数或 CPU 预览宣称这些项目已通过。

模型来源与许可见 [CREDITS](CREDITS.md)。其中卧床原模型许可仍需按原登记单独确认，本轮细分和贴图调整不改变该状态。
