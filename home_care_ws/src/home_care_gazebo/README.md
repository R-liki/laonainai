# home_care_gazebo — Gazebo Classic 11 场景 / 机器人 URDF / Nav2 配置 / 老人真值节点

`worlds/home.world`、`urdf/`、`config/`、`maps/`、`launch/home_sim.launch.py`、`scripts/elder_pose_sim.py`。
启动方式与参数见仓库根 README 与 `home_care_bringup/README.md`（`home_sim.launch.py` 的 `body_type` `gui` `rviz` `bridge` `elder_pose`）。

## 场景建模（家具精细网格）

- `worlds/home.world` 由 `tools/build_home_world.py` 从 `tools/home_layout.py`（唯一真源）生成。默认是**精细版**：
  10 件家具（沙发 / 茶几 / 电视柜 / 充电座 / 普通家用床 / 床头柜 / 书架 / 餐边柜 / 厨房台面 / 餐桌）的 `<visual>` 换成
  `model://home_furniture/meshes/<家具>_<部件>.obj`（每件 2–7 个部件，一种颜色一个 `<visual>`，颜色写在 world 的
  `<material>` 里，没有贴图）；`<collision>` 仍是原来的 `<box>`，坐标 / 尺寸 / 物理参数与方块版**逐字节相同**
  （`tools/check_models.py` 会核对"去掉 `<visual>` 后两版相同"）。普通家用床 1.5×2.0 m 也由 sculta 网格生成；
  65 寸电视为独立模型 `models/home_tv`（仅视觉，放在电视柜上）；唯一老人 A01 为 `models/elder_sit`（医护官方 `MaleVisitorSit` 去手机/灰发重上色，坐客厅沙发）。
- 网格坐标：米、Z-up、原点 = 碰撞盒中心（与家具模型的 pose 一致），所以 `<visual>` 不加 pose；Gazebo Classic 读 OBJ
  不做坐标转换。视觉包围盒不超出碰撞盒（外凸 0.00 mm），靠墙 / 靠地的面平齐；茶几桌面仍在 0.62 m、床头柜顶面仍在
  0.55 m（物品和药盒是按碰撞盒顶面摆的）。
- 电视柜碰撞盒仍高 0.50 m，电视是纯视觉模型（高 0.83 m）放在柜顶，不参与碰撞；厨房龙头做在 0.9 m 碰撞盒以内（台面降到 0.78 m）。
- 三角形预算与实际：家具合计 3 756 个三角形 / 40 个网格 visual（约束：合计 ≤ 25 000，单件 ≤ 4 000），`home.world` 约 39 KB。
- 重新生成（只在改了家具设计或布局时需要；要联网用 `npx` 下载一次 npm 包 `sculta-3d@0.6.0`，只下载这一个包；
  **运行场景不需要 sculta**，仓库里提交的是生成好的 OBJ）：

  ```bash
  python3 tools/sculta_models.py          # Sculta-Pipe 脚本 -> OBJ + models/home_furniture/model.config + model.sdf（幂等）
  python3 tools/build_home_world.py        # 精细版 home.world（没装 gazebo11 的机器加 --skip-asset-check：只跳过骨骼动画文件检查）
  python3 tools/check_models.py            # 检查：网格存在、不超碰撞盒、三角形预算、绕向、与方块版只差 <visual>
  (cd home_care_ws && colcon build --symlink-install)   # install 时拷贝 models/ 与 worlds/，改完必须重新 build
  ```

  - 尺寸取自 `tools/home_layout.py` 的家具盒子，布局改了网格会跟着变；`python3 tools/sculta_models.py --check` 不调 npx，
    只校验现有网格是否过期 / 越界。
  - 预览图（可选）：`python3 tools/check_models.py --preview-dir docs/evidence/models_preview --scene-png docs/evidence/models_scene_cloud.png`
    （numpy 软光栅画仓库里的 OBJ，不是 Gazebo 渲染）。
- **回退**：`python3 tools/build_home_world.py --plain` 生成旧的"方块 = 碰撞盒"外观（碰撞与物理完全相同），再 `colcon build`。
- 验证情况（如实）：离线静态检查 `python3 tools/check_models.py` 215 项全过，`python3 tools/check_home_geometry.py` 全过；并在 VMware Ubuntu 22.04 + Gazebo Classic 11 里启动新场景与 Nav2/桥接实测（见 `docs/evidence/` 与交付报告截图）。
  1. `colcon build` 后 `GUI=true bash scripts/start_all.sh`，在 GUI 里看：家具没有破面（有洞 = 某个面被背面剔除，说明绕向或法线有问题）、
     没有穿模 / 抖动（共面闪烁），沙发靠背贴着碰撞盒后沿，茶几面上的遥控器 / 水杯 / 手帕纸不悬空也不陷下去，床头柜上的药盒贴着顶面。
  2. Gazebo 状态栏的实时率不低于换网格之前（之前约 0.89）；明显下降就用 `--plain` 回退再比较。
  3. `python3 tools/gazebo_acceptance.py --laps 1` 通过（导航、识别、抓取不应受影响：碰撞盒、物品、ArUco 板都没动）。
  4. 可选：`gz model -m home_furniture`（或 Gazebo GUI 的 Insert 面板）把 `models/home_furniture/model.sdf` 里的"展厅"模型
     单独摆出来看（各家具排成一行，只有视觉没有碰撞）。
