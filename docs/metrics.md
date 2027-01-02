# 指标表(对外只写实测值)

"后端仿真"= 本仓库仿真执行器 + PostgreSQL,**不能**当作 Gazebo / 实机数据写进申报书。

> **真值变更与复测口径**
> - `docs/evidence/*` 是历史实测记录, **只读、永不覆盖**; 参数变更后的复测结果另存新文件并带日期后缀(如 `gazebo_acceptance_2027-01-05.txt`), 旧证据保留备查。
> - 本分支已应用、待 Ubuntu/Gazebo 复测的真值 / 行为参数变更: 相机分辨率 640×480; `walk.dae` 改由 `start_all.sh` 运行时从 `/usr/share/gazebo-11/media/models/` 的官方源做蒙皮细分并生成到 `models/elder_actor/`(及 install share 同名目录, 不入库); Nav2 `inflation_radius` 0.40→0.30。机械臂节拍仅参数化, 默认值与原值完全一致(不影响既有轨迹口径, 但同样建议复测确认)。
> - 视觉模型精细化已应用：36 个家居/机器人网格共 74,210 三角面，卧床 30,664 三角面，可动老人 62,508 三角面。已通过网格/UV/AABB、逐 link 视觉包围盒、碰撞/关节基线和骨骼/动画静态校验；OGRE 材质、真实光照、动画穿模、相机帧率、导航与取物仍待 Ubuntu/Gazebo 复测。CPU 预览 `visual_models_preview.png` 不是 Gazebo 实测截图。
> - 变更后, 受影响指标在重测完成前一律标「待 Ubuntu/Gazebo 复测」, 表中旧值作为**变更前实测**保留: 相机帧率、ArUco 识别、导航到达 / 到位误差 / 巡检圈时、取物成功率、actor 动画。
> - 不受 Gazebo 参数变更影响的结论(后端引擎/接口测试、紧急联系场景 9/9、家属端页面 8/8、24 h 误拨 0 次等)可继续引用; 自动化测试当前实测数为 **vitest 143/143、pytest 15/15**(见文末「2027-01-02 复审加固实测」)。

| 指标(§8) | 验收线 | 后端仿真结果 | Gazebo(真值, 非实机) | 证据 | 变更后口径 |
|---|---|---|---|---|---|
| 建图 | 墙体完整 | 真值地图已生成 296×216 px | 真值地图(0.025 m/px)可定位; slam_toolbox 建图待测 | `home.pgm` | 可复用 |
| 航点 3 圈 / 10 圈 | 100% / ≥9 | 10 圈 40/40 | 2 圈 8/8 到达; 3 圈 / 10 圈待测 | `vitest.txt:43` + `smoke_10_rounds.txt` | 待 Ubuntu/Gazebo 复测 |
| 到位误差 | 平均 ≤0.15 m | 仿真注入值,无意义 | 平均 **3.4 cm**, 最大 5.4 cm(自报仅 2.4 cm, 偏乐观); P1 1.6–4.4 cm | `gazebo_acceptance.txt` | 待 Ubuntu/Gazebo 复测 |
| 巡检一圈 | ≤150 s | 87.5–89 s(仿真时间) | **117 s** | `gazebo_acceptance.txt` | 待 Ubuntu/Gazebo 复测 |
| 语音取物 / 抓放 | ≥8/10 | 流程与失败分支通过 | 修复后 **6/6**(遥控器 / 水杯 / 手帕纸); 修复前 3/6; 10 轮待测 | `gazebo_acceptance.txt` | 待 Ubuntu/Gazebo 复测 |
| 健康告警 | 3 次且 ≥5 s;0 误报;确认不升级;15 s 升级 1 次 | 通过(H1–H7) | — | `vitest.txt` | 可复用 |
| 吃药提醒 | 确认 / 15 s / 30 s | 通过(M1–M3) | — | `vitest.txt` | 可复用 |
| 异常中断 | ≤1 s 停车收臂 | 同一仿真步内取消导航(步长 0.5 s) | 2 次: 停稳 **0.49 s / 0.69 s**, 均恢复并完成递送; 5 轮待测 | `gazebo_acceptance.txt` | 可复用 |
| 主链路 10 轮 | ≥8 | 10/10 | 待测 | `smoke_10_rounds.txt` | 可复用 |
| 日志完整性 | 100% 入库 | 抽查用例通过 | — | `vitest.txt` | 可复用 |
| 隐私 | 无原图,默认只显示编号 | 接口用例通过 | — | `vitest.txt` | 可复用 |
| 机械臂可达性 | (新增) | 计算:遥控器 / 水杯 / 手帕纸可达 | 可达, 已实际抓取 | `gazebo_acceptance.txt` | 可复用(几何计算) |

M0 基线自动化测试合计 92 项(引擎 83 + HTTP/数据库 8 + 随机压力 1), 另有识别几何 2 项(pytest); M5 时(2027-01-01)为 115 项(见下文); 本分支复审后当前实测为 **vitest 143 项 + pytest 15 项**。运行中的指标可查 `GET /api/metrics`,无样本时返回"待测"。

样本量还很小(取物不足 10 次), 写进材料前请用 `gazebo_acceptance.py` 补足轮数。

## 本机复测(laonainai, 2027-01-01)

环境: Ubuntu 22.04 虚拟机(VMware, 12 vCPU, 7.7 GB, 无 GPU, 软件渲染) · ROS 2 Humble(apt) · Gazebo Classic 11.10.2 · headless `gzserver`。
上表 "Gazebo" 列来自另一台 RoboStack 机器; 下面是**本机实测**, 证据文件带 `_vm` 后缀。

| 指标 | 验收线 | 本机实测 | 证据 | 变更后口径 |
|---|---|---|---|---|
| 自动化测试 | 全部通过 | vitest **92/92**(M0 基线; 引擎 83 + HTTP/数据库 8 + 随机压力 1; 当前 **115/115**, 见下文); pytest 2/2 | `vitest.txt` | 可复用 |
| 三幕冒烟 10 轮(后端仿真) | 10/10 | **10/10**, 用时 19 s | `smoke_10_rounds_vm.txt` | 可复用 |
| 户型几何 / 臂展可达性 / 布局导出 | 全部通过 | 全部通过(含新增的老人轨迹、床模型校验) | `geometry_check_vm.txt` `arm_reachability_vm.txt` | 可复用 |
| 巡检 1 圈 | 100% 到达 | **4/4 到达**, **180 s/圈**(另一台机器 117 s, 虚拟机较慢) | `gazebo_acceptance_vm.txt` | 待 Ubuntu/Gazebo 复测 |
| 到位误差(真值) | 平均 ≤ 0.15 m | 平均 **3.0 cm**, 最大 5.5 cm(P0); P1/P2/P3 = 1.7 / 2.7 / 2.2 cm | `gazebo_acceptance_vm.txt` | 待 Ubuntu/Gazebo 复测 |
| 语音取物 / 抓放 | ≥ 8/10 | **3/3 成功**(遥控器; 84 / 90 / 109 s; 第 3 次重试 1 次后成功); 抓取时 P1 真值误差 1.7 / 3.3 / 3.4 cm | `gazebo_acceptance_vm.txt` | 待 Ubuntu/Gazebo 复测 |
| 异常中断 | ≤ 1 s 停车收臂 | 告警后 **0.21 s** 停稳(真值), 恢复后完成递送 | `gazebo_acceptance_vm.txt` | 可复用 |

说明: 全部为 Gazebo Classic 11 仿真真值, 非实机; 样本量小(1 圈 / 3 次取物 / 1 次打断), 不代表统计意义上的成功率。`arm_reachability_vm.txt` 与 `arm_reachability.txt` MD5 相同（e16bfe9dcd4f8496dd364e3252785442），两者复用同一结果，不是两次独立实测。

## M1 复测(新场景: 可动老人 actor + 卧床老人模型, 2027-01-01, 本机 headless)

| 指标 | 验收线 | 本机实测 | 证据 | 变更后口径 |
|---|---|---|---|---|
| 巡检 2 圈 | 8/8 到达 | **8/8 到达**, 平均 **120 s/圈**(M0 单圈 180 s, 含首圈预热) | `gazebo_patrol2_m1_vm.txt` | 待 Ubuntu/Gazebo 复测 |
| 到位误差(真值) | P1 均值 ≤ 5 cm | 两圈平均 **3.0 cm**, 最大 4.9 cm; P1 = 2.4 / 1.8 cm, P2 = 3.3 / 2.3 cm, P3 = 2.3 / 3.2 cm, P0 = 4.9 / 3.5 cm | `gazebo_patrol2_m1_vm.txt` | 待 Ubuntu/Gazebo 复测 |
| 相机帧率 | 不低于替换前 | 新场景 **1.40 Hz**(另一次 0.88) vs 基线 **0.96 Hz**, 差异在虚拟机噪声范围内, 无可测下降; 标称 2 Hz, 受软件渲染限制 | `camera_rate_m1_vm.txt` | 待 Ubuntu/Gazebo 复测(相机改 640×480 后) |
| 老人真值位姿 | 发布且与航点表一致 | `/home/sim/elder/A01/pose` 约 7 Hz(随仿真时间), 抽样与航点表插值一致 | `camera_rate_m1_vm.txt` | 可复用 |
| 节点单测 | 通过 | `test_actor_path.py` **6/6**(含"y 被当成朝向"的回归用例) | — | 可复用 |

观察: 带 gzclient 时实时率约 0.66–0.69、相机约 1.1 Hz; 无界面时实时率 0.86–0.95。M4 加 YOLO 前建议把头部相机分辨率从 1280×960 降到 640×480 以腾出 CPU（计划变更之一，改后相机帧率、ArUco 识别须按上口径复测）。

## fix 分支复审加固实测(2027-01-02, Linux x86_64 无 ROS/Gazebo 环境)

本组结果均为本次复审在本地实跑所得(Next.js 16.4.6 生产构建 `next build` + 内嵌 PostgreSQL 17); **未覆盖** ROS 2 / Gazebo 运行时与网页真机渲染, Gazebo 指标仍需在 Ubuntu 机器复测。

| 项目 | 实测结果 | 说明 |
|---|---|---|
| 类型检查 / Lint / 生产构建 | `tsc --noEmit` 0 错误; `eslint .` 通过; `next build` 通过 | 修复了 `store.ts` 漏 `ensureSchema` 导入导致的构建失败 |
| vitest(不设 token 服务, `HOME_CARE_URL` 指向生产服务) | **142 通过 + 1 跳过(HTTP 鉴权块), 共 143** | `engine.test.ts` 124 + `api.test.ts` 18 + `fuzz.test.ts` 1, 真实 HTTP + PostgreSQL |
| vitest(服务设 `HOME_CARE_API_TOKEN`, `HOME_CARE_URL` 指向生产服务) | **143/143 通过, 0 跳过** | 新增鉴权用例含 cookie 直连 SSE(`/api/events/stream` 200)与坏 cookie 401 |
| pytest(`home_care_bridge` + `home_care_gazebo` 测试目录) | **15/15 通过** | 含新增 BridgeLoop `start`/`poll`/`cancel` 异常、非 dict 响应退避恢复用例 |
| Python 桥 ↔ 真实后端端到端 | **通过** | 真实 `BridgeLoop` + `ApiClient`(带 `x-api-key`)对运行中 Next.js + PostgreSQL: 触发服药任务 → 轮询 `robot/action` 取到 `navigate` → 上报 `robot/action-result`(含实测 `pose`) → 后端 `ok:true` 接收并推进任务、更新位姿 |
| 布局导出 / 户型几何 / shell 语法 | `export_layout.py --check` 通过; `check_home_geometry.py` 全部通过; `bash -n` 通过 | — |

本次复审同步修复并回归的关键缺陷:
- `src/server/store.ts` 漏导入 `ensureSchema`(`reset` / 初始化路径运行时必抛 `ReferenceError`, `next build` 失败)。
- `Engine.step()` 每步只调度一次导致任务交接延后一步(恢复 `schedule → progressAction → schedule → tick → schedule` 并复用导航缓存); `tests/engine.test.ts` 两处新增测试自身错误(`hit.firedSchedules` 属性层级错误、`急停恢复` 提前确认告警导致时序不成立)。
- F13 告警 `values.emergencyCallId` 落库快照不一致, 除已知的升级路径外补齐 `raiseHelp`(呼叫帮助)与取消后再次回答"需要"(重拨)共 3 类 4 条路径; 用补发 `alert` 快照 / 先建呼叫再发快照方式落库, 不新增 `alert_events` 时间线条目与 SSE `alert` 帧。
- `scripts/start_all.sh`: `.env` 中的 `HOME_CARE_API_TOKEN` 未 `export` 导致 Python 桥接全部 401; `walk.dae` 仅复制到源码目录在 `--symlink-install` 关闭时无法被 install share 的 world 引用。
- `BridgeLoop`: `start`/`poll`/`cancel` 或非法响应抛异常会直接穿透 ROS timer 回调导致 bridge 节点退出; 现统一收敛到退避重派, `not_found` 也按永久拒绝处理。`Nav2Executor`: Nav2 action server 未就绪时改为挂起到 `poll()` 轮询(上限 30 s 且不超过动作超时), 消除 `start_all.sh` 切 external 与 Nav2 激活之间的启动竞态。
- 资产与文档口径: `docs/CREDITS.md` / `docs/architecture.md` 把已生效的 `walk.dae` 引用与贴图压缩(`ElderFPatient_color.jpg` 1,561,070 B → 663,305 B)误写为"尚未生效"且自相矛盾, 已改正; `arm_server` / `item_detector` 默认 `items_file` 在非 symlink `colcon build` 裸 `ros2 run` 下路径错误, 已优先走包安装 share 解析。

## M5 紧急联系流程 + M6 家属端页面(2027-01-01, 本机)

| 指标 | 验收线 | 本机实测 | 证据 |
|---|---|---|---|
| 自动化测试(引擎 + HTTP/数据库 + 随机压力) | 全部通过 | vitest **115/115**(M0 时 92; 新增 23 项全在 engine.test.ts（83→106），api.test.ts 仍 8 项) | `vitest_vm.txt` |
| 三幕冒烟 10 轮(后端仿真, 第三幕改为先问再升级) | 10/10 | **10/10**, 用时 19 s | `smoke_10_rounds_vm.txt` |
| "需要" → 通知家属 + 呼叫(含 120) | ≤ 2 s | 同一仿真步内完成(0 ms, 手动时钟) | `emergency_scenarios.txt` |
| "不需要" | 零通知、零呼叫 | 紧急通知 0 条、呼叫 0 条, 机器人恢复原任务; 2 分钟后再问 2 次后仍 declined, 不联系 | `emergency_scenarios.txt` |
| 沉默 → 询问 + 倒计时 → 通知 + 拨 120 | 15 s + 10 s | 异常开始 → 倒计时 **20 s**(确认约 5 s + 询问 15 s), 倒计时 → 升级 **10 s**; 倒计时中说"不需要"可取消 | `emergency_scenarios.txt` |
| "我没事" | 不升级 | confirmed, 呼叫 0 条 | `emergency_scenarios.txt` |
| 家属停止呼叫 / 标记已处理 | 生效 | cancelled(告警仍待处理, 重复处理被拒) / handled | `emergency_scenarios.txt` |
| 两位老人同时告警 | 按编号区分 | 语音回答判 ambiguous 不代答; 按编号回答后 A01 declined、A02 escalated + 1 条呼叫 | `emergency_scenarios.txt` |
| 正常数据 24 h 模拟误拨 120 | **0 次** | **0 次**(告警 0、呼叫 0、紧急通知 0) | `emergency_scenarios.txt` |
| 紧急联系场景合计 | 7 组场景 / 9 项断言 | **9/9** 项断言通过 | `emergency_scenarios.txt` |
| 家属端页面(Firefox 161 headless, 实时时钟) | 三结局 + 停止 / 已处理可点 | **8/8**: 需要 → 红色横幅 + `tel:120`; 不需要 / 我没事 → 无呼叫; 沉默 → 倒计时显示 → 自动呼叫; 停止呼叫 / 标记已处理 / 我已处理 | `family_page_vm.txt` + `shot_family_*.png` |
| 告警产生 → 页面横幅出现 | ≤ 1 s | **27–484 ms（5 次：询问横幅 196/484/442/34 ms + 紧急横幅 27 ms）**(SSE 每 0.8 s 读事件表 + 页面每 1 s 轮询兜底; 同机测量, 不含广域网) | `family_page_vm.txt` |

说明: 后端场景用时延按仿真时钟计, 真实语音出声时延待 M2 语音闭环后实测; "拨打 120"在仿真里是一条 `emergency_calls` 记录 + 页面 `tel:120` 链接, 不接真实线路。
