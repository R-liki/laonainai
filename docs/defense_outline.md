# 颐护智伴（laonainai）答辩 / 讲稿提纲

> 口径规则（docs/metrics.md 开头、docs/项目计划.md §8、§10）
> - 只写有出处的实测值，每个数字后面标出处文件；没出处的数字一律不写。
> - "后端仿真"= 后端仿真执行器 + PostgreSQL，不能当作 Gazebo / 实机数据；Gazebo 真值也不是实机。
> - 配置默认值、设计参数不是实测，标"参数"并给文档出处。
> - 没测的写"待测"，统一列在 §5.6；不承诺功能，不评价竞品。

## 1. 问题与目标

**一句话定位**：日常物品能取、吃药能确认、异常能升级、过程可追溯的居家养老协助机器人（docs/项目计划.md §1）。

**要解决的事**（docs/项目计划.md §1、§4）
- 老人一侧：够不着的东西想让人递一下；到点该吃药；手环报警时，先问一句"要不要联系家里人"，而不是系统替老人做决定。
- 家属 / 护理一侧：看得到过程——机器人做了什么、老人答了什么、呼叫有没有被取消。
- 答辩要证明的四件事：能取（第一幕）、能提醒（第二幕）、异常先问老人（第三幕）、过程可追溯（开场巡检 + 记录）。

**边界**（docs/项目计划.md §1"边界"）
- 健康功能只做提醒、确认、通知，不做医疗诊断；阈值是演示参数，不是医学标准（README.md 首页同一句）。
- 第一版形态是纯仿真（Gazebo Classic 11）：机器人 = 移动底盘 + 单机械臂（4 自由度 + 夹爪）+ 固定托盘 + 头部相机 / 屏幕 / 扬声器；场景 = 8.4 m × 6.0 m 一室一厅（客厅 5.4×6.0 m + 卧室 3.0×6.0 m），唯一老人 A01 坐在客厅沙发看电视。
- 仿真验证 ≠ 真机验证；真实手环、真实电话线路、实体机列为后续工作。

**进度与答辩口径**（docs/项目计划.md §0 进度看板，2027-01-01；README.md"现在做到哪一步"同口径）
看板是"计划口径"，`docs/evidence/` 是"实测口径"，两者不一致时按下面的说法：看板写未开始的功能，即使 docs/architecture.md 里已有设计或骨架代码，也只说"进行中 / 设计已留"，不当成已完成来演示。

| 里程碑 | 看板状态 | 答辩时怎么说 |
|---|---|---|
| M0 基线落地 | 完成 | 引擎 + 数据库 + ROS 2 侧桥与 Gazebo 场景跑通；数字见 §5 |
| M1 场景真实化 | 验收通过 | 可动老人（官方 actor）+ 卧床老人模型；巡检 2 圈 8/8（docs/evidence/gazebo_patrol2_m1_vm.txt） |
| M2 语音闭环 | 接口与假后端完成；真模型待测 | 演示用接口注入文本（`POST /api/voice`）或 `ros2 topic pub /home/voice/text`；`home_care_voice` 有唤醒 / ASR / TTS 接口与假后端（单测 63 项），**没在真麦克风 + 真模型上跑过**：识别率、唤醒率、时延都说"待测" |
| M3 LLM 对话与意图 | 完成单测与 mock 集成；真实模型待测 | 可插拔、默认关闭（§3.4）；55 条改写指令的 mock 评测只证明管线（§5.5），真实模型没配密钥没测（§5.6），不说"模型已验证" |
| M4 视觉升级 | 骨架完成；检测准确率待测 | 识别用 ArUco（docs/architecture.md"ROS 节点"）；`home_care_vision` 只是骨架（检测接口 + 假检测器 + YOLO 占位，仓库不含权重），检测准确率"待测"，不说 YOLO 已跑通 |
| M5 手环接入 + 紧急联系 + 隐私 | 后端与接入层完成；真手环待测 | 先问老人的状态机与接口已实现（§3.3）；`home_care_band` 有标准 GATT 适配器与假数据源，**真手环没测**；身份映射 AES-256-GCM 加密 + 角色分级 + 登录失败限速见 docs/privacy.md，63 项测试通过（§5.2） |
| M6 家属端 / 护理端网页 | 四个页面完成 | `/family` 有两份浏览器实测记录（§5.4）；`/screen`、`/login`、`/console` 云端 Chromium 实测 14/14，含配置令牌后的登录与角色放行（§5.5）；真机触屏体验待测 |
| M7 联调 + 指标 + 答辩材料 | 工具与材料就位；Gazebo 连跑待测 | 本提纲与 `tools/collect_metrics.py` 属于 M7；后端仿真三幕冒烟 10/10，连续 20 次 Gazebo 三幕还没跑（§5.6） |

**开场可能的提问**
- 这是医疗设备吗？不是，只提醒、确认、通知（README.md 首页声明）。
- 和市面产品比如何？不评价竞品，只讲做了什么、测了什么、没做什么。

## 2. 系统架构

**一句话**：确定性引擎（`src/server/core`，无 IO）+ PostgreSQL 落库（`src/server/store.ts`）+ Next.js 接口与页面（`src/app`）+ ROS 2 包（`home_care_bridge`、`home_care_gazebo`）（docs/architecture.md、docs/项目计划.md §6）。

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
（图摘自 docs/architecture.md）

| 层 | 位置 | 做什么 | 出处 |
|---|---|---|---|
| 输入与接口 | `src/app/api/[...path]` → `src/server/api` | 校验、鉴权、查询；所有响应带 `ok`，失败带 `message` 与 `code` | docs/architecture.md、src/server/api/routes.ts |
| 落库 | `src/server/store.ts` | 事务 + 行锁；状态与事件落 PostgreSQL、JSONL | docs/architecture.md |
| 引擎 | `src/server/core` | 健康状态机 / 调度 / 取物 / 吃药 / 巡检 / 导航 / IK，无 IO | docs/architecture.md |
| 执行器 | 仿真执行器（默认）；外部执行器 bridge ⇄ Nav2、arm_server ⇄ ros2_control、item_detector ⇄ 头部相机 | 把 `robot.action` 变成动作并回报结果 | docs/architecture.md |
| 页面 | `src/app/family/page.tsx`（`/family`，纯客户端）；另有 `/screen`、`/login`、`/console` | SSE 事件到达立即刷新 + `GET /api/state` 每 1 s 轮询兜底（参数）；浏览器实测：`/family` 两份记录，其余三页云端 Chromium 14/14（§5.2、§5.4） | docs/architecture.md"页面(M6)"；docs/evidence/family_page_vm.txt |
| ROS 2 包 | `home_care_bridge`（bridge / arm_server / item_detector）、`home_care_gazebo`（户型、Nav2、头部相机、`elder_pose_sim`） | 导航、机械臂、物品位姿、真值位姿 | README.md"基线已具备" |
| 新增的包 | `home_care_voice`（M2）、`home_care_band`（M5）、`home_care_vision`（M4，骨架） | 纯逻辑单测通过（§5.2），但都没在真实 ROS 2 / 真麦克风 / 真手环 / 真模型上跑过；答辩时说"接口与假后端已验证，真机待测" | docs/architecture.md"ROS 节点"；各包 README 3、§0 看板；docs/architecture.md"ROS 节点" |

**运行要点（参数，非实测；docs/architecture.md）**
- 时间：引擎按 0.5 s 步进；实时模式由 `instrumentation.ts` 驱动，手动模式由 `/api/sim/step` 驱动（测试用）。
- 优先级：emergency 0 > med_remind 1 > fetch 2 > return_home 3 > patrol 4；抢占顺序 取消导航 → 停车 → 收臂 → 处理，按断点恢复。
- 告警：每位老人独立监测；`pending_confirm → confirmed / declined / escalated → handled / recovered / closed`。
- 取物：nav_p1 → arrive_check（门限 + IK 可抓性）→ detect → confirm → grasp → place_tray → stow → nav_p2 → handover。
- 布局唯一真源：`tools/home_layout.py` → 后端 JSON / world / 地图 / Nav2 足迹 / 机器人 URDF。
- 数据：业务表在 `public`，只存编号；称呼与家属映射在 `identity` schema；原始读数与事件流保留 24 h。
- 外部执行器协议：`POST /api/robot/mode {"mode":"external"}` → 轮询 `GET /api/robot/action` → `POST /api/robot/action-result`（导航成功必须带 `pose`；过期 id 返回 `stale`）。
- 机械臂用自带的碰撞检查 IK + 关节轨迹，没有用 MoveIt 2。
- 仿真里的人：唯一老人 A01 李爷爷 = `models/elder_sit`（复用医护官方 `MaleVisitorSit`，删手机网格并重上色；静态视觉模型、无碰撞体，雷达看不见；坐客厅沙发朝南看电视）。答辩如实说明这一点。

## 3. 关键设计决策与理由

| # | 决策 | 做了什么 | 为什么（讲稿） | 出处 |
|---|---|---|---|---|
| 3.1 | 确定性、可回放 | 引擎无 IO、按步推进；状态与事件先落库再推送；`reset` 开新一轮；随机种子随轮次变化；事件 id 保持单调；状态结构带版本号，旧数据自动开新一轮 | 同一输入可以重跑出同一过程；答辩时可以按事件表回放"什么时候问、老人答了什么"；随机压力测试能复现问题 | docs/architecture.md；docs/review_log.md 第 2、3 轮；docs/项目计划.md §4"答辩可回放" |
| 3.2 | 回声防线（三层） | ① 播报文案里不含指令词，`tests/speech_scan.test.ts` 静态审计；② 运行期闸门：`Engine.say` 对含指令片段的文案拒绝播报，只记 `say_blocked`；③ `isEcho`：是近期播报原文子串的输入按回声丢弃。关键意图（需要 / 不需要 / 我没事 / 呼叫帮助 / 取消 / 急停）因此不会被机器人自己的话触发；LLM 开启时回声检查先于模型调用 | 麦克风会把机器人自己的播报收回来：第三幕问"要不要打 120"，播报若含"需要"就会自我确认。先判"不需要"类否定，再判"需要" | docs/architecture.md"意图""回声防线"；docs/review_log.md 第 3 轮 |
| 3.3 | 先问老人，再拨 120 | 手环连续异常 → 停车收臂询问；老人的回答决定走向；沉默先倒计时再升级；家属可随时停止呼叫；全程写 events 表 | 沉默自动拨号有伦理与误报风险；老人说"不需要"就不联系任何人 | docs/项目计划.md §4、§11 风险表；docs/architecture.md"紧急联系先问老人" |
| 3.4 | LLM 可插拔、默认关闭 | `HOME_CARE_LLM_BASE_URL / API_KEY / MODEL` 三项齐全才启用，不配 = 关闭、不发任何网络请求，语音照常走规则 `parseIntent`；LLM 只在 HTTP 层异步调用，引擎保持确定性；调和规则：LLM 不可用或输出不合法 → 规则，**规则认出的关键意图规则说了算，LLM 给出关键意图默认不采纳**；普通意图规则认不出时置信度 ≥ 0.7、规则有结论时 ≥ 0.85 才改判；`POST /api/llm {mode}` 运行期切换 | 没有模型也能把三幕跑完；任何一家 OpenAI 兼容接口都能接；模型不能替老人或规则决定"呼叫 / 取消 / 急停" | docs/architecture.md"LLM 可插拔层"；docs/privacy.md §6；docs/项目计划.md §6 决策 4、§8 M3 |
| 3.5 | 角色分级与身份加密 | 家属 / 护理 / 管理员三级（级别 1 / 2 / 3），令牌走 `x-api-key`，常量时间比较；登录失败限速（60 s 内 20 个不同错令牌 → 60 s 429，成功过的令牌不受连累）；"编号 ↔ 称呼 / 家属联系方式"单独放 `identity` schema，AES-256-GCM 加密（每个值独立随机 12 字节 IV、16 字节校验标签，并绑定行与字段） | 业务表里只有"A01 心率偏快"；数据库或备份外流时泄露的是密文；家属看不到原始读数与联系方式 | docs/privacy.md §3、§4；src/server/api/roles.ts |
| 3.6 | 大脑沿用 Next.js + PostgreSQL，不重写成 ROS 节点 | 已验证、有测试的引擎继续当大脑；ROS 侧只做执行 | 避免"双大脑"；医护那套 Python 引擎只作参考 | docs/项目计划.md §6 决策 1 |
| 3.7 | 布局唯一真源 | 改布局只改 `tools/home_layout.py`，再依次生成后端 JSON / world / 地图 / Nav2 足迹 / URDF | 不出现"地图改了、后端没改" | docs/architecture.md；README.md"改布局" |
| 3.8 | 到位误差用真值评估 | 验收脚本用 Gazebo 真值判定；识别时同时上报机器人位姿，在线解 IK | 机器人自报误差明显偏小：巡检 2 圈真值平均 3.0 cm，机器人自估平均 2.4 cm | docs/review_log.md 第 6 轮；docs/evidence/gazebo_patrol2_m1_vm.txt |

**3.2 展开讲（`isEcho` 参数；docs/architecture.md"回声防线"）**
- 触发条件：≥ 6 字，且是 8 s 内播报原文的子串（窗口按字数加长：8 s + 250 ms/字，上限 30 s），命中记 `voice_echo_ignored`。
- 静态审计的范围：源码里所有会播报的文案，整句（不足 6 字）与任意 2–5 字片段都不得命中任何意图。

**3.3 展开讲（状态机与默认参数；docs/architecture.md"紧急联系先问老人"）**
- `pending_confirm`（helpPhase=ask，`ackTimeoutS` 15 s，过半再问一次）
  - 说"需要"或屏幕按需要 → `escalated`，呼叫 trigger=accepted（家属 + 120）。
  - 说"不需要"或屏幕按不需要 → `declined`，不通知不呼叫，机器人继续原任务；仍异常则每 120 s 再问一次（最多 2 次），不回应仍回 `declined`。
  - 说"我没事" → `confirmed`，不升级。
  - 沉默 → helpPhase=countdown，`helpCountdownS` 10 s，屏幕 / 页面显示剩余秒数；倒计时里说"不需要" → `declined`；仍沉默 → `escalated`，trigger=silent（`call120OnSilence` 可关，默认 true）。
- `escalated` → 家属"停止呼叫" → 呼叫 cancelled（告警仍待处理）→ "标记已处理" / 护理端 ack → `handled`。
- 两位老人同时询问时，语音回答判为 `ambiguous`，只能按编号在屏幕 / 页面回答。
- "拨打 120"在仿真里是一条 `emergency_calls` 记录（triggered / cancelled / handled）+ 页面 `tel:120` 链接；真实线路留 `EmergencyCallProvider` 接口，当前为模拟实现（docs/architecture.md、docs/metrics.md M5 说明）。

**3.5 展开讲（两种运行模式；docs/privacy.md §4）**
- 没配置令牌 = 演示模式，匿名即管理员，只适合本机；配置了任意一个令牌 = 强制模式，按角色分级（家属 1 < 护理 2 < 管理员 3）。
- 默认只显示编号，`?show_names=1` 且家属及以上才带称呼；联系方式只给管理员。

## 4. 演示流程（引用 docs/demo_script.md，详细命令以该文件为准）

演示前：`bash scripts/start_all.sh`（数据库 → 后端 → headless Gazebo → external 模式，README.md"运行"）；另开终端 `watch -n1 "curl -s $B/api/state"` 看状态；先打开家属端页面 `http://<主机>:3000/family`（docs/demo_script.md 第三幕说明）。

| 环节 | 操作（`post` 为 demo_script 里的函数） | 口播要点 | 预期现象（时间来自 demo_script.md，不是实测） |
|---|---|---|---|
| 开场 · 定点巡检 | `post task '{"action":"start_patrol"}'`；`curl -s $B/api/patrol/reports` | 它每到一个点停 3 s，读一次手环，记一条日志，走完出一份报告 | 约 1.5 分钟 |
| 第一幕 · 帮我拿遥控器 | `post voice '{"text":"帮我拿遥控器"}'` → 等 `activeTask.phase = confirm`（约 15 s）→ `"是的"` → `"拿到了"` | 只拿固定位置的指定物品，拿之前先问一句 | 抓取 → 托盘 → P2 |
| 第二幕 · 吃药提醒 | `post med/trigger '{"elder_id":"A01"}'` → `"我吃了"`；再来一次不回答 | 只提醒、确认、通知，不判断剂量，不发药 | 15 s 再提醒，30 s 通知（demo_script 注释） |
| 第三幕 · 健康异常 | `post sim/band '{"mode":"mild","device_id":"A01"}'`，建议插在第一幕途中 | 先问老人。说不需要就不联系；说需要马上通知家属并呼叫 120；没回应，倒计时结束才联系。机器人不前往，也不做诊断 | 约 6 s 后停车、收臂、询问；15 s 后进入 10 s 拨号倒计时 |
| 结局 A | `post voice '{"text":"不需要"}'` | 不联系、不拨 120，机器人继续原任务 | — |
| 结局 B | `post voice '{"text":"需要"}'`；`curl -s $B/api/emergency`；家属按"停止呼叫"：`post emergency/<callId>/ack '{"action":"cancel","source":"family"}'` | 一条 trigger=accepted 的呼叫记录；红色横幅：拨打 120 / 停止呼叫 / 我已处理 | — |
| 结局 C | 上面两行都不执行，等 30 s | 沉默 → 通知家属 + 拨 120（trigger=silent） | 倒计时期间说"不需要"仍可取消 |
| 收尾 | `post voice '{"text":"我没事"}'`；`post sim/band '{"mode":"recover","device_id":"A01"}'`；`curl -s "$B/api/notifications?show_names=1"`；`post health/ack`；`curl -s $B/api/summary` | 对比：结局 A 没有紧急通知，B / C 各一条；全程有记录 | — |
| 备用镜头 | 急停 `post robot/estop '{"engaged":true}'`；抓取失败兜底 `post sim/fault '{"grasp_fail":2}'` | 失败有兜底，不硬来 | — |

讲稿提醒
- 家属端页面底部的"演示控制台"可以直接点手环模式和老人回答，不用敲命令（docs/demo_script.md、docs/architecture.md"页面(M6)"）。
- 演示时随口报的数字只用 §5 里的；现场 `curl -s $B/api/metrics` 若显示"待测"，就说"本轮还没有样本"，不要现编。
- 实时语音出声时延还没有测过（docs/metrics.md M5 说明），不要说"几秒内出声"。

## 5. 实测结果（只列有出处的数字）

### 5.1 口径
- 证据文件带 `_vm` 后缀的是本机复测：Ubuntu 22.04 虚拟机、ROS 2 Humble（apt）、Gazebo Classic 11.10.2、headless `gzserver`、无 GPU（docs/metrics.md"本机复测"）。
- 不带 `_vm` 的 `gazebo_acceptance.txt` 来自另一台 RoboStack 机器（§5.5）。
- 样本量小，不代表统计意义上的成功率（docs/metrics.md 两处"说明"）。
- `_cloud` / `_ab` 后缀是云端沙箱里复测的记录（2027-01-01，由对应脚本产出）；这些文件可能随复测更新，答辩引用前先核对当前内容。

### 5.2 自动化测试与批跑（后端仿真口径）

| 项目 | 结果 | 出处 |
|---|---|---|
| 自动化测试（引擎 + HTTP/数据库 + 随机压力） | vitest 115/115：引擎 106、HTTP/数据库 8、随机压力 1 | docs/evidence/vitest_vm.txt |
| 其中 M0 基线时 | vitest 92/92 | docs/evidence/vitest.txt |
| 随机压力 | 150 个种子 × 1500 步，不变量始终成立且最终可收敛 | docs/evidence/vitest_vm.txt；docs/review_log.md 第 4 轮 |
| 三幕冒烟 10 轮 | 10/10；用时 19 s；停车延迟最大 0 ms；巡检一圈 87.5–88 s（仿真时间） | docs/evidence/smoke_10_rounds_vm.txt |
| 紧急联系场景 | 9/9 项断言通过（后端引擎，手动时钟） | docs/evidence/emergency_scenarios.txt |
| 外部执行器协议（假执行器） | 通过：抢占先取消导航 → 恢复 → 抓取 → 递送 | docs/evidence/bridge_fake_executor.txt |

云端沙箱复测（同一后端仿真口径，2027-01-01）：

| 项目 | 结果 | 出处 |
|---|---|---|
| 自动化测试 | vitest 378/378：9 个测试文件全部通过（引擎 218 · LLM 68 · 播报审计 4 · 随机压力 1 · 身份 20 · 角色与限速 36 · SSE 连接 7 · HTTP 10 + 14） | docs/evidence/vitest_cloud.txt |
| 三幕冒烟 10 轮 | 10/10；用时 16 s；停车延迟最大 0 ms；巡检一圈 87–89.5 s（仿真时间） | docs/evidence/smoke_10_rounds_cloud.txt |
| 紧急联系场景 | 14/14 项断言通过（含 VM 实测回归第 8 组） | docs/evidence/emergency_scenarios_cloud.txt |
| ROS 包纯逻辑单测（不需要 ROS） | pytest 342/342（band 136、voice 63、vision 56、bringup 66、bridge 15、gazebo 6） | docs/evidence/pytest_ros_cloud.txt |
| 假手环 → 真实后端链路（`/api/bracelet/ingest`） | 8 项全过：正常读数、未佩戴、低电量通知、urgent 告警、恢复、停报 11 s 后按离线 | docs/evidence/fake_band_cloud.txt |
| 身份加密 / 角色分级与限速 / SSE 重连 | 三个测试文件 63 项全部通过（需第二个测试库） | docs/evidence/identity_roles_cloud.txt |
| `/screen` `/login` `/console`（Chromium 无头，含配置令牌的登录） | 14/14；根字号 16 → 18 px（A+）；家属令牌落地 /screen 且称呼可见；家属 403 / 管理员 200 | docs/evidence/pages_ab.txt |
| LLM 改写指令评测（mock 脚本） | 55/55；规则单独正确 54/55（2027-01-02 补 10 句口语说法）；**只证明评测管线，不代表模型能力**；真实模型待测 | docs/evidence/llm_intent_eval_mock.txt |
| 户型几何 / 臂展可达性 / 布局导出 | 全部通过 | docs/evidence/geometry_cloud.txt |
| 运行中后端采集（仿真执行器一轮） | 巡检到点 4/4、取物送达 1/1、急停响应最大 0 ms（仿真时钟）；到位误差为仿真注入值 | docs/evidence/metrics_cloud.txt |

### 5.3 Gazebo 仿真真值（本机，非实机）

| 指标 | 结果 | 出处 |
|---|---|---|
| 巡检 2 圈（M1 场景） | 到达 8/8；平均 120 s/圈；真值到位误差平均 3.0 cm、最大 4.9 cm；机器人自估平均 2.4 cm | docs/evidence/gazebo_patrol2_m1_vm.txt |
| 巡检 1 圈（M0 场景） | 到达 4/4；平均 180 s/圈；真值到位误差平均 3.0 cm、最大 5.5 cm | docs/evidence/gazebo_acceptance_vm.txt |
| 语音取物（遥控器，真值判定在托盘内） | 3/3 成功；用时 84 / 90 / 109 s；第 3 次重试 1 次后成功 | docs/evidence/gazebo_acceptance_vm.txt |
| 异常中断 | 告警后 0.21 s 停稳（真值），恢复后完成递送 | docs/evidence/gazebo_acceptance_vm.txt |
| 头部相机帧率 | 新场景 1.40 Hz（另一次 0.88 Hz）vs 基线 0.96 Hz；标称 2 Hz；无界面时实时率 0.95 | docs/evidence/camera_rate_m1_vm.txt |
| 整机稳定性（静态计算，非 Gazebo 实测） | 收臂 / 遥控器 / 水杯 / 手帕纸各阶段前倾临界减速度均 ≥ 0.75 m/s²（脚本门限） | docs/evidence/stability_check.txt |
| 臂展可达性 | 遥控器 / 小水杯 / 手帕纸可抓；纸巾盒不可抓（宽 12.0 cm 超过夹爪行程 7.5 cm） | docs/evidence/arm_reachability_vm.txt |

### 5.4 紧急联系与家属端页面

| 场景 | 结果 | 出处 |
|---|---|---|
| 老人说"需要" | 通知 1 条、呼叫 1 条（accepted），响应时延 0 ms（仿真时钟） | docs/evidence/emergency_scenarios.txt |
| 老人说"不需要" | 紧急通知 0 条、呼叫 0 条，恢复原任务；再问 2 次后仍 declined | 同上 |
| 沉默 | 异常开始 → 倒计时 20 s（连续异常确认约 5 s + 询问 15 s）；倒计时 → 升级 10 s；trigger=silent | 同上 |
| 倒计时中说"不需要" | 状态 declined，呼叫 0 条 | 同上 |
| 老人说"我没事" | confirmed，呼叫 0 条 | 同上 |
| 单老人场景编号校验 | 唯一老人 A01；A02 作为非法编号在单测中验证会被拒绝 | 同上 |
| 正常数据 24 h 模拟 | 告警 0、呼叫 0、紧急通知 0（误拨 0 次） | 同上；docs/evidence/vitest_vm.txt 用例 E7 |
| 家属端页面（Firefox 161 headless，实时时钟） | 8/8：三结局 + 停止呼叫 / 标记已处理 / 我已处理 | docs/evidence/family_page_vm.txt + shot_family_*.png |
| 家属端页面（Chromium 无头，云端沙箱；同一组场景） | 8/8 | docs/evidence/family_page_ab.txt |
| 告警产生 → 页面横幅 | 5 次：196 / 484 / 442 / 34 / 27 ms（同机测量，不含广域网） | docs/evidence/family_page_vm.txt |
| 沉默路径的页面实测 | 异常开始 → 升级 30 s（确认 5 + 询问 15 + 倒计时 10） | 同上（场景 D1） |

### 5.5 另一台机器（Gazebo Classic 11.15 / RoboStack / 4 核 4 GB 无 GPU；docs/evidence/gazebo_acceptance.txt 文件头）
- 巡检 2 圈：到达 8/8，平均 117 s/圈；真值到位误差平均 3.4 cm、最大 5.4 cm（同上文件）。
- 取物：修复前 3/6（暴露高物体碰倒等问题）；修复后 6/6（原计划 8 次，人工在 6 次后停止）（同上文件）。
- 异常中断：告警后 0.49 s / 0.69 s 停稳（真值）（同上文件）。

### 5.6 待测项（单列；没有数字的不要口头补）

| 待测项 | 目标 / 现状 | 出处 |
|---|---|---|
| 固定指令识别成功率 | 目标 ≥ 9/10；10 条固定指令规则解析 10/10 命中预期意图（`home_care_voice/config/fixed_commands.txt` 注释），**ASR 识别率未测**（无模型） | docs/项目计划.md §10；docs/metrics.md 云端一节 |
| 唤醒词 10 次实测 | M2 验收项，未开始 | docs/项目计划.md §8 M2 |
| 人体检测准确率 / 物品检测准确率 | M4 固定帧集未建；骨架里只有假检测器 | docs/项目计划.md §10、§8 M4；docs/architecture.md"ROS 节点" |
| 连续 20 次三幕完整成功次数 | M7 批跑未做；云端只有后端仿真冒烟 10/10（docs/evidence/smoke_10_rounds_cloud.txt） | docs/项目计划.md §10、§8 M7 |
| Gazebo：航点 3 圈 / 10 圈、语音取物 10 轮、异常中断 5 轮、主链路 10 轮、slam_toolbox 建图 | 均写"待测" | docs/metrics.md 指标表 |
| 真实语音出声时延 / 唤醒词 10 次实测 / 真手环 BLE | 语音包与手环包只有假后端单测；真麦克风、真模型、真手环都没测 | docs/metrics.md 云端一节；home_care_ws/src/home_care_voice/README.md；home_care_band/README.md |
| LLM 真实模型：20 条改写指令 ≥ 18/20 | 未测；现有记录只有 mock 脚本 55 条，文件自注"只证明管线通畅，不代表任何模型能力"；云端评测文件自注"待测：LLM 未开启" | docs/项目计划.md §8 M3；docs/evidence/llm_intent_eval_mock.txt；docs/evidence/llm_intent_eval.txt |
| Firefox 版家属端页面脚本 | 云端无 geckodriver，`tools/family_page_check.mjs` 未运行（Chromium 版 8/8 已测） | docs/evidence/family_page_ab.txt |
| Gazebo 真值下的新改动（回声防线改写后的播报、LLM 抓取策略、手环外部数据源） | 云端无 Gazebo，未复测；已有的 Gazebo 数字都是改动前在本机虚拟机测的 | docs/metrics.md |

## 6. 限制与边界

**功能边界**（docs/项目计划.md §1"边界"；docs/architecture.md"ROS 节点"）
- 不做跌倒检测、血压、心电（ECG）；不做医疗诊断；阈值是演示参数。
- 不做人脸识别；摄像头只做人体存在 / 位置与目标物品检测；图像只在内存、不落盘（`item_detector`）；`POST /api/person` 只收匿名结构化字段，带图像或身份字段一律拒收。
- 不做自动发药、不做剂量判断；只提醒、确认、通知。
- 超出夹爪行程的物品不抓：纸巾盒宽 12.0 cm，夹爪行程 7.5 cm（docs/evidence/arm_reachability_vm.txt）。
- 仿真里的可动老人 actor 没有碰撞体、雷达看不见；"老人身边减速"是后续项，答辩如实说明（docs/项目计划.md §11 风险表）。

**数据与隐私边界**（docs/privacy.md §1、§2、§7；docs/architecture.md"数据"）
- 原始读数（`vitals`）与事件流（`events`，含语音原话、对话记录）只保留 24 h，服务每 10 分钟清一次过期行（参数）。
- 业务表、事件、通知、日志只出现编号（`A01`）；称呼与家属联系方式加密存放。
- 语音只存识别后的文本（≤ 100 字），音频不进后端；不做声纹识别。
- `logs/notifications.jsonl`、`logs/patrol.jsonl` 不自动清理，需手动删除。
- 演示模式（没配令牌）下匿名即管理员，只适合本机；对外或局域网访问必须配置令牌。

**LLM 与"没有模型时用假后端"**（docs/privacy.md §6；docs/项目计划.md §2 工程原则 3、§6 决策 4）
- LLM 默认关闭：`.env` 没配齐三项时不发任何请求，规则意图照常跑完三幕。
- 没有模型时用假后端：LLM 用 mock 模式（`POST /api/llm {"mode":"mock"}`）；手环在仿真里用 `/api/sim/band` 注入；BLE 适配器本机无蓝牙，只能做代码 + 假后端单测。
- 开启 LLM 后老人的原话会发到所配置的服务商，上下文不含称呼、联系方式、读数值；护栏：不诊断、不给剂量、不问个人信息（docs/privacy.md §6）。
- 关键意图（需要 / 不需要 / 不舒服 / 呼叫 / 取消 / 急停 / 吃药等）只认规则，LLM 默认不能改判；LLM 抓取策略要用在线 IK 复核才写入任务（docs/architecture.md"LLM 可插拔层"）。
- 识别用 ArUco，YOLO 未做；取物失败有兜底分支，但成功率样本量小（§5.3）。

**验证范围**（docs/项目计划.md §1"边界"；docs/metrics.md M5 说明）
- 全部是仿真：后端仿真 + Gazebo Classic 11，非实机；真实手环、真实电话线路、实体机均为后续工作。
- 样本量小：巡检 2 圈、取物 3 次、打断 1 次（docs/evidence/gazebo_acceptance_vm.txt、gazebo_patrol2_m1_vm.txt）；不能说成统计意义上的成功率。
- "拨打 120"= 一条 `emergency_calls` 记录 + 页面 `tel:120` 链接，不接真实线路；`EmergencyCallProvider` 当前为模拟实现。

**已知工程局限**（docs/privacy.md §8）
- 没有 HTTPS，令牌与明文称呼在网络上明文传输，只应在可信局域网使用。
- 令牌有登录失败限速（内存、单进程：60 s 内 20 个不同错令牌 → 60 s 内该客户端地址凡带令牌一律 429；封禁前 10 分钟成功过的令牌照常，所以已登录的页面与机器人桥不受连累；默认所有直连客户端共用一个桶），但没有审计；没有"谁在什么时候改了身份映射"的记录（只有带编号的事件）。
- 密钥与数据库通常在同一台主机：加密保护的是数据库或备份泄露的场景，防不了拿到主机权限的人。
- 浏览器 SSE 带不了请求头，`/api/events/stream` 认 `?token=`，令牌会出现在访问日志里。

**第三方模型许可**（docs/CREDITS.md）
- `models/elder_sit`（A01，复用 `MaleVisitorSit`）的 `model.config` 没有许可字段、作者为空；公开仓库前需先确认许可，或改为脚本从 Fuel 下载（见 `docs/CREDITS.md`）。

**答辩时不要说的话**
- 不说"医疗级 / 能诊断 / 能判断剂量"；不说"已接通 120 / 已接真实手环"。
- 不说"人脸识别 / 认得出老人是谁"；不说"语音识别率多少"（未测）。
- 不说"LLM 准确率"（只有 mock 记录）；不说"实机验证"；不承诺交付时间与未开始的里程碑。

## 附：复测命令与产出文件（docs/项目计划.md §9、README.md"测试"）
- `npx vitest run` → 输出留档 `docs/evidence/vitest_*.txt`
- `python3 tools/smoke_home_core.py --rounds 10` → `docs/evidence/smoke_10_rounds_*.txt`（会清空数据）
- `python3 tools/emergency_scenarios.py --out docs/evidence/emergency_scenarios.txt`（会清空数据）
- `node tools/family_page_check.mjs --out docs/evidence`（Firefox + geckodriver；会清空数据并截图）
- `python3 tools/gazebo_acceptance.py --laps 1 --fetches 3 --interrupts 1`（需先 `start_all`）
- `python3 tools/collect_metrics.py [--label cloud|vm] [--json]` → `docs/evidence/metrics_<label>.txt`（只读 GET，不改数据；连不上服务退出码 2）
