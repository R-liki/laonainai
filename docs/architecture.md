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
- **告警**:每位老人独立监测,按 `alert_id` 管理;`pending_confirm → confirmed / declined / escalated → handled / recovered / closed`(见下"紧急联系先问老人")。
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

## 紧急联系先问老人(规则见项目计划 §4)

手环连续异常 → 机器人停车收臂询问;老人的回答决定走向,所有改动都走 `alertChanged` 落 events 表。

```
pending_confirm (helpPhase=ask, ackTimeoutS 15 s, 过半再问一次)
   ├─ "需要" / 屏幕按需要 ──────────────► escalated  呼叫 trigger=accepted(家属 + 120)
   ├─ "不需要" / 屏幕按不需要 ──────────► declined   不通知不呼叫,机器人继续原任务;
   │                                                 仍异常则每 120 s 再问一次(≤ 2 次),不回应仍回 declined
   ├─ "我没事" ─────────────────────────► confirmed  不升级
   └─ 沉默 ──► pending_confirm (helpPhase=countdown, helpCountdownS 10 s, 屏幕/页面显示剩余秒数)
                 ├─ 说"不需要" ─────────► declined
                 └─ 仍沉默 ─────────────► escalated  呼叫 trigger=silent(家属 + 120, call120OnSilence 可关)
escalated ─ 家属"停止呼叫"──► 呼叫 cancelled(告警仍待处理) ─ "标记已处理"/护理端 ack ──► handled
```

- **意图**:`voice.ts` 先判"不需要"类否定(别打 120 / 不用麻烦)再判"需要";两位老人同时询问时语音回答判为 `ambiguous`, 只能按编号在屏幕 / 页面回答。
- **回声防线**:机器人自己说的句子(`say`)不能被解析成关键意图(需要 / 不需要 / 我没事 / 呼叫帮助 / 取消 / 急停),播报文案按此改写并有单测。
- **呼叫记录**:表 `emergency_calls`(迁移 `0001_emergency_calls.sql`),状态 `triggered / cancelled / handled`;真实电话线路走 `EmergencyCallProvider` 接口,当前为模拟实现。页面上的"拨打 120"是 `tel:120` 链接,由手机浏览器发起。
- **参数**(`PATCH /api/config`):`ackTimeoutS` 15 · `helpCountdownS` 10 · `helpReaskAfterDeclineS` 120 · `helpMaxReasks` 2 · `call120OnSilence` true。

## 家属端页面

`src/app/family/page.tsx`(路由 `/family`,纯客户端):`GET /api/state` 每 1 s 轮询兜底 + `GET /api/events/stream`(服务端每 0.8 s 读事件表)事件到达立即刷新,告警 → 横幅本机实测 ≤ 0.5 s。红色横幅 = 有 `triggered` 呼叫(拨打 120 / 停止呼叫 / 我已处理);琥珀色横幅 = 机器人正在询问(带拨号倒计时);老人卡片带"标记已处理";底部可折叠演示控制台(手环模式 / 老人回答)。局域网访问时口令填在页面右上角,经 `POST /api/auth` 下发 HttpOnly cookie `home_care_token`(SameSite=Lax; Path=/),同源 fetch 与 EventSource 自动携带,不再使用 localStorage。

## 仿真场景里的人
| 老人 | 实现 | 碰撞 / 导航 |
|---|---|---|
| A01(客厅, 可动) | Gazebo `<actor>` + 官方骨骼动画 `walk.dae` 的蒙皮细分结果(world 引用 `model://elder_actor/walk.dae`，运行时由 `tools/refine_actor.py` 生成，见下), 航点轨迹在 `tools/home_layout.py` 的 `ACTORS`, 循环行走 | actor **无碰撞体、雷达看不见**, 不进地图与代价地图; 真值靠 `elder_pose_sim` |
| A02(卧室, 卧床) | `models/elder_bed`(医护 `ElderLadyPatient` 的只读复制件, 仅视觉) | 碰撞由 world 里的"床盒子"负责(只留碰撞、不显示), 雷达/地图/物理一致 |

`tools/check_home_geometry.py` 会校验老人轨迹不穿墙穿家具、步速 ≤ 0.35 m/s、床模型外接框在房间内。

## 资产来源与打包

- **`models/home_visuals/`（已生效）**：36 个程序化生成的精细 OBJ（74,210 三角面）及材质/贴图，供 world 与两份 URDF 的 visual 使用；碰撞、惯性、关节与布局保持原值，生成和审计见 [视觉模型精细化](visual_models.md)。
- **`models/elder_actor/walk.dae`（生成物）**：`start_all.sh` 调用 `tools/refine_actor.py`，从 `/usr/share/gazebo-11/media/models/walk.dae` 生成 31,321 顶点、62,508 三角面的蒙皮网格到源码与已存在的 install share 目录，并同步材质。31 骨骼、31 动画、逆绑定矩阵、场景节点和动画曲线逐项校验不变；DAE 不入库，来源与许可见 [CREDITS](CREDITS.md)。
- **`models/elder_bed/`（已生效）**：`model.sdf` 引用保留 UV/材质分组的 `ElderFemale_refined.obj`（30,664 三角面），源 OBJ 保留，细分后恢复原 AABB；贴图仅做轻度对比度/锐度恢复。碰撞仍由 world 的“床盒子”负责，来源与许可状态不变。
- 相机 640×480、Nav2 `inflation_radius` 0.40→0.30 属于真值 / 行为参数变更（代码与配置已应用，实测数据待复测）；机械臂节拍仅做参数化、默认值与原值一致（ETA 默认值不变）。复测口径见 [metrics](metrics.md) 顶部「真值变更与复测口径」。
