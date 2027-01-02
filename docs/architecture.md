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
- **服药提醒的两条守卫**:到点时同一老人已有未完成的服药提醒 → 该计划排队(`deferredSchedules`)并通知护理端,前一个结束后补发(最多等 60 分钟,超时 / 计划被停用则放弃并通知,绝不静默丢弃);老人侧(语音 / 屏幕 / 页面)说"我吃了"只有在提醒已送到老人身边(phase = waiting)时才算确认,途中说的会得到"我还在路上, 到了您身边再说一声"的答复(机器人并不携带药盒, 提醒是到老人身边口头提醒),护理端手动记录不受限。
- **告警**:每位老人独立监测,按 `alert_id` 管理;`pending_confirm → confirmed / declined / escalated → handled / recovered / closed`(见下"紧急联系先问老人")。
- **取物**:nav_p1 → arrive_check(门限 + IK 可抓性)→ detect → confirm → grasp → place_tray → stow → nav_p2 → handover。
- **布局唯一真源**:`tools/home_layout.py` → 后端 JSON / world / 地图 / Nav2 足迹 / 机器人 URDF。
- **数据**:业务表在 `public`,只存编号;称呼与家属联系方式在 `identity` schema,用 **AES-256-GCM** 加密(密钥 = `HOME_CARE_IDENTITY_KEY` 或 `.secrets/identity.key`;AAD 绑定行与字段;老库明文惰性迁移)。原始读数与事件流保留 24 h。
- **鉴权 / 角色**(`src/server/api/roles.ts`、`dispatch.ts`):不配令牌 = 演示模式(匿名即 admin,与旧版一致);配了任意 `HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN`(旧 `HOME_CARE_API_TOKEN` 等价 admin)即强制模式:匿名 401、角色不够 403。家属 = 总览(含称呼)/ 通知 / 告警 / 家属动作;护理 = 另加原始读数 / 事件流 / 导出 / 服药计划;管理员 = 另加仿真 / reset / 参数 / 执行器 / LLM / 身份映射。`GET /api/whoami` 公开,回当前角色与能力。浏览器 `EventSource` 带不了请求头,只有 `events/stream` 认查询参数 `?token=`。强制模式带登录失败限速(`roles.ts` 的 `attemptLimiter`,内存):同一客户端地址 60 s 内出示 20 个不同错令牌 → 之后 60 s 凡带令牌的请求一律 429 `too_many_attempts`(封禁前 10 分钟成功过的令牌除外, 已登录页面与机器人桥不受连累);地址默认一律 `local`(不认 `x-forwarded-for`,直连时该头由客户端决定),只设 `HOME_CARE_TRUST_PROXY=1`(反向代理会覆盖该头)时按第一个地址分桶。

## LLM 可插拔层(默认关闭,M3)

- **位置**:纯函数在 `src/server/core/llm/`(`intent_llm.ts` 调和、`chat.ts` 对话护栏、`speech_safety.ts` 播报安全、`grasp_planner.ts` 抓取策略),IO 在 `src/server/llm/`(`config.ts` 读环境变量、`client.ts` OpenAI 兼容客户端 + mock、`service.ts` 单例)。引擎本身保持确定性:LLM 只在 HTTP 层异步调用,结果经 `handleVoicePlan / applyChat / setGraspStrategy` 交给引擎。
- **开关**:`HOME_CARE_LLM_BASE_URL / API_KEY / MODEL` 三项齐全才启用(`HOME_CARE_LLM_MODE=off|env|mock`);不配 = 关闭,语音照常走规则 `parseIntent`,不发任何网络请求。代码与文档不含密钥。运行期 `POST /api/llm {mode}`(管理员)切换,`GET /api/llm` 看状态(不回显密钥)。
- **调和规则**(`reconcileIntent`):LLM 不可用 / 输出不合法 → 规则;两者一致 → 采用;**规则认出的关键意图(需要 / 不需要 / 不舒服 / 呼叫帮助 / 取消 / 急停 / 吃药 / 拒服 / 我没事 / 是 / 不是; 取走与巡检是普通意图)规则说了算**;LLM 给出关键意图默认不采纳(显式 `HOME_CARE_LLM_ALLOW_CRITICAL=1` 且置信度 ≥ 0.9 才可以);普通意图:规则认不出时置信度 ≥ 0.7、规则有结论时 ≥ 0.85 才改判。引擎侧 `resolvePlan` 再核一遍(意图清单 / 一致标记 / allowCritical / 物品可拿),不合法退回规则并记 `llm_plan_rejected`。
- **陪伴对话**(`POST /api/chat`,可单独关 `HOME_CARE_LLM_CHAT=0`):只在规则与 LLM 都认不出时触发;护栏:不诊断、不给剂量(命中换成固定文案),说症状 → `unwell`,要人帮忙 → `call_help`,提到 120 才带 120;回复逐句过播报安全(`checkSpeakable` / `sanitizeForSpeech`),不合格换兜底文案。决策与回复写 `llm_chat` 事件。
- **抓取策略**:识别到物品后后台请求 LLM 给俯仰角 / 接近距离 / 提升高度 / 夹持 / 速度;`evaluateStrategy` 用在线 IK 复核(无碰撞且能放上托盘)才写入任务,否则用预设(`grasp_plan` 事件记 `llm_invalid_output / ik_… / llm_timeout`)。
- **事件**:`voice_in` 在 LLM 开启时无论谁胜出都带 `via(rule|llm|llm_override)`、LLM 的意见与 `reconcile` 原因,便于回放与评测(`tools/llm_intent_eval.mjs`)。

## 外部执行器协议
1. `POST /api/robot/mode {"mode":"external"}`
2. 轮询 `GET /api/robot/action`(含 `goal` 或在线解出的 `joints`);`actionId` 变化或为空时,先取消旧目标。
3. `POST /api/robot/action-result`。导航成功必须带 `pose=[x,y,yawDeg]`;识别可带 `item_pose=[x,y,z,yawDeg]`(应同时带 `pose`, 保证同一时刻);过期 id 返回 `stale`。

## ROS 节点
| 节点 | 作用 |
|---|---|
| `bridge` | 轮询后端动作, 执行 Nav2 目标 / 机械臂服务, 转发话题; 后端失联 2 s 即停车。HTTP 全部在后台线程里(`worker.py`: 订阅消息的 POST 进 FIFO 由 Poster 线程发送, `robot/action` 由 ActionFeed 线程轮询, `events` 由 EventFeed 线程拉取), rclpy 执行器线程只做订阅 / 定时器 / 发布, 不再被 2 s 的 HTTP 超时阻塞; 单测 10 项 |
| `arm_server` | 执行后端解出的关节角; 力控夹爪; 用**实际开度**判断是否夹住、是否滑落 |
| `item_detector` | ArUco → 物体位姿(已知高度平面求交, 不用 PnP 深度); 图像只在内存, 不落盘 |
| `elder_pose_sim` | 可动老人(Gazebo actor)的真值位姿: 按 `config/elder_path.json`(与 world 同源)做时间插值, 发布 `/home/sim/elder/<id>/pose` 与 TF `map → elder_<id>`; 供人体检测对照、手环运动状态、老人身边减速(P1) |
| `home_care_band`(M5) | 手环数据源 → `SampleMerger`(合并心率 / 血氧 / 电量, 10 s 无数据按离线)→ `/home/bracelet/health`。`source:=bleak` 用标准 GATT(0x2A37 心率 / 0x2A5E 血氧 / 0x2A19 电量, bleak 延迟导入);`source:=fake` 为剧本假手环(与后端 `sim/band` 模式同名)。样本只带唯一设备编号 A01 |
| `home_care_voice`(M2) | `/home/voice/say` → TTS 播报;唤醒(按键 / sherpa-onnx KWS)→ 录音 → ASR(sherpa-onnx 流式 zipformer;未安装时降级为文本注入)→ 回声过滤 → `/home/voice/in` 或直接 `POST /api/voice`。半双工:播报中静音麦克风,看门狗防止永久静音。图像不涉及;模型体积见包内 `scripts/install_models.sh --list` |
| `home_care_vision`(M4, 骨架, 未在 ROS 里运行) | 检测接口 `Detector` + 剧本假检测器 + YOLO 占位(延迟导入 ultralytics,仓库不附带权重与 torch);像素框 + 内参 → 方位 / 距离的纯几何(平面假设, 精度待测);隐私策略 `ImagePolicy`(图像不落盘、人体记录匿名)。默认只发自有话题 `/home/detect/vision/items` 与 `/home/detect/vision/persons`;往 bridge 消费的 `/home/detect/item_pose` 发布默认关闭(`publish_item_pose`, 开启需 TF 与 yaw, 且与 ArUco 节点互斥)。不做跌倒检测、不做人脸识别 |
| `home_care_bringup`(M7) | 只做组合、不含 ROS 逻辑：`home_care_full.launch.py` 一次拉起 Gazebo 场景 + Nav2 + 机械臂 + 后端桥(`home_sim.launch.py`)、手环数据源(`band:=fake|bleak|none`)、语音节点(`voice:=true|false`), 参数原样透传, 手环与语音节点延后 22 s 等 Gazebo 与桥就绪; `FULL=true bash scripts/start_all.sh` 等价。结构单测 17 项(桩模块); **未在 ROS 2 里运行过** |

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
escalated ─ 家属"停止呼叫"──► 呼叫 cancelled(告警仍待处理) ─ "标记已处理"/护理端 ack ──► handled(关联呼叫若仍在拨号, 一并 handled)

不变量: 同一条告警同时只有一条进行中的呼叫 —— 已升级的告警掉线再恢复只补一条提示、绝不重新询问(否则没人回答会再拨一次 120);
再答"需要"时呼叫进行中就不新建(只记时间线 elder_reiterated_need + 通知); 告警上的 emergencyCallId 始终指向最新一条呼叫。
```

- **意图**:`voice.ts` 先判"不需要"类否定(别打 120 / 不用麻烦 / 不用了谢谢)再判"需要"(需要 / 通知家里人 / 我不行了 / 撑不住了);本版只有一个老人 A01，语音回答直接归属 A01；`ambiguous` 分支保留给未来多老人扩展。
- **回声防线**(三层):① 播报文案里不含指令词 —— `tests/speech_scan.test.ts` 静态审计源码里所有会播报的文案(含 `!ok` 时经 `withIntent` 播出的提示):整句(不足 6 字)与任意 2–5 字片段都不得命中任何意图;② 运行期闸门 —— `Engine.say` 对含指令片段的文案拒绝播报,只记 `say_blocked`(fuzz 测试断言正常运行不触发);③ `isEcho`:≥6 字且是 8 s 内(窗口按字数加长:8 s + 250 ms/字,上限 30 s)播报原文子串的输入按回声丢弃(`voice_echo_ignored`)。LLM 开启时回声检查先于 LLM 调用。
- **呼叫记录**:表 `emergency_calls`(迁移 `0001_emergency_calls.sql`),状态 `triggered / cancelled / handled`;真实电话线路走 `EmergencyCallProvider` 接口,当前为模拟实现。页面上的"拨打 120"是 `tel:120` 链接,由手机浏览器发起。
- **参数**(`PATCH /api/config`):`ackTimeoutS` 15 · `helpCountdownS` 10 · `helpReaskAfterDeclineS` 120 · `helpMaxReasks` 2 · `call120OnSilence` true。

## 页面(M6)

| 路由 | 给谁 | 内容 |
|---|---|---|
| `/family` | 家属 / 护理 | `src/app/family/page.tsx`:`GET /api/state` 每 1 s 轮询兜底 + `GET /api/events/stream`(服务端每 0.8 s 读事件表)事件到达立即刷新,告警 → 横幅本机实测 ≤ 0.5 s。红色横幅 = 有 `triggered` 呼叫(拨打 120 / 停止呼叫 / 我已处理);琥珀色横幅 = 机器人正在询问(带拨号倒计时);老人卡片带"标记已处理";底部可折叠演示控制台(手环模式 / 老人回答)。局域网访问时口令填在页面右上角,存浏览器 localStorage |
| `/screen` | 老人(机器人头部屏幕镜像) | 深色高对比大字;按情境出现的大按钮:健康询问(需要 / 不需要 / 我没事)、取物确认(是 / 不是)、托盘取走、服药(我吃了 / 我不吃 / 还没吃)、再说一遍、急停。按钮打到与语音同等效力的接口("再说一遍" / "还没吃"走 `POST /api/elder/reply` 固定枚举, 家属令牌可用; 其它按钮各走自己的接口);页面不判断何时问 / 何时升级 |
| `/login` | 家属 / 护理 | 输入访问令牌,经 `GET /api/whoami` 验证后存 localStorage;演示模式只提示;登录后回 `next` 指定的站内页 |
| `/console` | 家属 / 护理 / 管理 | 分标签:告警与处理记录、紧急呼叫记录、通知、服药记录、任务、巡检报告、手环模式与故障注入、LLM 状态、身份映射(管理员)、导出 |

共用库 `src/app/lib`:`api()`(同源 `/api`,非 GET 一律 JSON,带 HTTP status)、`useLive`(SSE + 轮询,401/403 → `denied` 引导去登录)、`useFontScale`(A−/A+ 整页缩放 1.0–1.6,存 localStorage)、`Nav`。业务表只存编号,称呼只在 `?show_names=1` 且角色 ≥ 家属时附带。

## 仿真场景里的人
| 老人 | 实现 | 碰撞 / 导航 |
|---|---|---|
| A01(客厅, 可动) | Gazebo `<actor>` + 官方骨骼动画 `walk.dae`(`/usr/share/gazebo-11/media/models/`), 航点轨迹在 `tools/home_layout.py` 的 `ACTORS`, 循环行走 | actor **无碰撞体、雷达看不见**, 不进地图与代价地图; 真值靠 `elder_pose_sim` |
| A01(客厅沙发, 坐姿看电视) | `models/elder_sit`(复用医护官方 `MaleVisitorSit`: 删除手机网格、灰白头发/眉毛、蓝灰上衣, 仅视觉) | 碰撞由 world 里的沙发/床等家具 `<box>` 负责; 老人模型无碰撞, 雷达/地图/物理一致 |

`tools/check_home_geometry.py` 会校验老人轨迹不穿墙穿家具、步速 ≤ 0.35 m/s、床模型外接框在房间内。
