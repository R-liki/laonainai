# 架构

```
 语音文本 / 页面按钮 / 手环数据
              │ HTTP (JSON)
   src/app/api/[...path]  →  src/server/api      校验、鉴权、查询
              │
   src/server/store.ts     事务 + 行锁; 状态与事件落 PostgreSQL、JSONL
              │
   src/server/core         确定性引擎(无 IO): 健康状态机 / 调度 / 取物 / 吃药 / 巡检 / 导航 / IK
              │ robot.action
      ┌───────┴────────┐
   仿真执行器(默认)   外部执行器: bridge ⇄ Nav2 · arm_server ⇄ ros2_control · item_detector ⇄ 头部相机 (Gazebo)
```

- **时间**:引擎按 0.5 s 步进。实时模式由 `instrumentation.ts` 驱动;手动模式由 `/api/sim/step` 驱动(测试用)。
- **优先级**:emergency 0 > med_remind 1 > fetch 2 > return_home 3 > patrol 4。抢占顺序:取消导航 → 停车 → 收臂 → 处理;按断点恢复。
- **告警**:每位老人独立监测,按 `alert_id` 管理;`pending_confirm → confirmed / escalated → handled / recovered / closed`。
- **取物**:nav_p1 → arrive_check(门限 + IK 可抓性)→ detect → confirm → grasp → place_tray → stow → nav_p2 → handover。
- **布局唯一真源**:`tools/home_layout.py` → 后端 JSON / world / 地图 / Nav2 足迹 / 机器人 URDF。
- **数据**:业务表在 `public`,只存编号;称呼与家属映射在 `identity` schema。原始读数与事件流保留 24 h。

## 外部执行器协议
1. `POST /api/robot/mode {"mode":"external"}`
2. 轮询 `GET /api/robot/action`(含 `goal` 或在线解出的 `joints`);`actionId` 变化或为空时,先取消旧目标。
3. `POST /api/robot/action-result`。导航成功必须带 `pose=[x,y,yawDeg]`;识别可带 `item_pose=[x,y,z,yawDeg]`(应同时带 `pose`, 保证同一时刻);过期 id 返回 `stale`。

## ROS 节点
| 节点 | 作用 |
|---|---|
| `bridge` | 轮询后端动作, 执行 Nav2 目标 / 机械臂服务, 转发话题; 后端失联 2 s 即停车 |
| `arm_server` | 执行后端解出的关节角; 力控夹爪; 用**实际开度**判断是否夹住、是否滑落 |
| `item_detector` | ArUco → 物体位姿(已知高度平面求交, 不用 PnP 深度); 图像只在内存, 不落盘 |
| `elder_pose_sim` | 可动老人(Gazebo actor)的真值位姿: 按 `config/elder_path.json`(与 world 同源)做时间插值, 发布 `/home/sim/elder/<id>/pose` 与 TF `map → elder_<id>`; 供人体检测对照、手环运动状态、老人身边减速(P1) |

机械臂目前用**自带的碰撞检查 IK + 关节轨迹**, 没有用 MoveIt 2(环境里可装; 4 自由度臂用通用规划器收益不大)。

## 仿真场景里的人
| 老人 | 实现 | 碰撞 / 导航 |
|---|---|---|
| A01(客厅, 可动) | Gazebo `<actor>` + 官方骨骼动画 `walk.dae`(`/usr/share/gazebo-11/media/models/`), 航点轨迹在 `tools/home_layout.py` 的 `ACTORS`, 循环行走 | actor **无碰撞体、雷达看不见**, 不进地图与代价地图; 真值靠 `elder_pose_sim` |
| A02(卧室, 卧床) | `models/elder_bed`(医护 `ElderLadyPatient` 的只读复制件, 仅视觉) | 碰撞由 world 里的"床盒子"负责(只留碰撞、不显示), 雷达/地图/物理一致 |

`tools/check_home_geometry.py` 会校验老人轨迹不穿墙穿家具、步速 ≤ 0.35 m/s、床模型外接框在房间内。
