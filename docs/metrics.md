# 指标表(对外只写实测值)

"后端仿真"= 本仓库仿真执行器 + PostgreSQL,**不能**当作 Gazebo / 实机数据写进申报书。

| 指标(§8) | 验收线 | 后端仿真结果 | Gazebo(真值, 非实机) | 证据 |
|---|---|---|---|---|
| 建图 | 墙体完整 | 真值地图已生成 296×216 px | 真值地图(0.025 m/px)可定位; slam_toolbox 建图待测 | `gazebo_acceptance.txt` |
| 航点 3 圈 / 10 圈 | 100% / ≥9 | 10 圈 40/40 | 2 圈 8/8 到达; 3 圈 / 10 圈待测 | `gazebo_acceptance.txt` |
| 到位误差 | 平均 ≤0.15 m | 仿真注入值,无意义 | 平均 **3.4 cm**, 最大 5.4 cm(自报仅 2.4 cm, 偏乐观); P1 1.6–4.4 cm | `gazebo_acceptance.txt` |
| 巡检一圈 | ≤150 s | 87.5–89 s(仿真时间) | **117 s** | `gazebo_acceptance.txt` |
| 语音取物 / 抓放 | ≥8/10 | 流程与失败分支通过 | 修复后 **6/6**(遥控器 / 水杯 / 手帕纸); 修复前 3/6; 10 轮待测 | `gazebo_acceptance.txt` |
| 健康告警 | 3 次且 ≥5 s;0 误报;确认不升级;15 s 升级 1 次 | 通过(H1–H7) | — | `vitest.txt` |
| 吃药提醒 | 确认 / 15 s / 30 s | 通过(M1–M3) | — | `vitest.txt` |
| 异常中断 | ≤1 s 停车收臂 | 同一仿真步内取消导航(步长 0.5 s) | 2 次: 停稳 **0.49 s / 0.69 s**, 均恢复并完成递送; 5 轮待测 | `gazebo_acceptance.txt` |
| 主链路 10 轮 | ≥8 | 10/10 | 待测 | `gazebo_acceptance.txt` |
| 日志完整性 | 100% 入库 | 抽查用例通过 | — | `vitest.txt` |
| 隐私 | 无原图,默认只显示编号 | 接口用例通过 | — | `vitest.txt` |
| 机械臂可达性 | (新增) | 计算:遥控器 / 水杯 / 手帕纸可达 | 可达, 已实际抓取 | `gazebo_acceptance.txt` |

自动化测试合计 92 项(引擎 83 + HTTP/数据库 8 + 随机压力 1), 另有识别几何 2 项(pytest)。运行中的指标可查 `GET /api/metrics`,无样本时返回"待测"。

样本量还很小(取物不足 10 次), 写进材料前请用 `gazebo_acceptance.py` 补足轮数。

## 本机复测(laonainai, 2027-01-01)

环境: Ubuntu 22.04 虚拟机(VMware, 12 vCPU, 7.7 GB, 无 GPU, 软件渲染) · ROS 2 Humble(apt) · Gazebo Classic 11.10.2 · headless `gzserver`。
上表 "Gazebo" 列来自另一台 RoboStack 机器; 下面是**本机实测**, 证据文件带 `_vm` 后缀。

| 指标 | 验收线 | 本机实测 | 证据 |
|---|---|---|---|
| 自动化测试 | 全部通过 | vitest **92/92**(引擎 83 + HTTP/数据库 8 + 随机压力 1); pytest 2/2 | `vitest_vm.txt` |
| 三幕冒烟 10 轮(后端仿真) | 10/10 | **10/10**, 用时 19 s | `smoke_10_rounds_vm.txt` |
| 户型几何 / 臂展可达性 / 布局导出 | 全部通过 | 全部通过(含新增的老人轨迹、床模型校验) | `geometry_check_vm.txt` `arm_reachability_vm.txt` |
| 巡检 1 圈 | 100% 到达 | **4/4 到达**, **180 s/圈**(另一台机器 117 s, 虚拟机较慢) | `gazebo_acceptance_vm.txt` |
| 到位误差(真值) | 平均 ≤ 0.15 m | 平均 **3.0 cm**, 最大 5.5 cm(P0); P1/P2/P3 = 1.7 / 2.7 / 2.2 cm | `gazebo_acceptance_vm.txt` |
| 语音取物 / 抓放 | ≥ 8/10 | **3/3 成功**(遥控器; 84 / 90 / 109 s; 第 3 次重试 1 次后成功); 抓取时 P1 真值误差 1.7 / 3.3 / 3.4 cm | `gazebo_acceptance_vm.txt` |
| 异常中断 | ≤ 1 s 停车收臂 | 告警后 **0.21 s** 停稳(真值), 恢复后完成递送 | `gazebo_acceptance_vm.txt` |

说明: 全部为 Gazebo Classic 11 仿真真值, 非实机; 样本量小(1 圈 / 3 次取物 / 1 次打断), 不代表统计意义上的成功率。

## M1 复测(新场景: 可动老人 actor + 卧床老人模型, 2027-01-01, 本机 headless)

| 指标 | 验收线 | 本机实测 | 证据 |
|---|---|---|---|
| 巡检 2 圈 | 8/8 到达 | **8/8 到达**, 平均 **120 s/圈**(M0 单圈 180 s, 含首圈预热) | `gazebo_patrol2_m1_vm.txt` |
| 到位误差(真值) | P1 均值 ≤ 5 cm | 两圈平均 **3.0 cm**, 最大 4.9 cm; P1 = 2.4 / 1.8 cm, P2 = 3.3 / 2.3 cm, P3 = 2.3 / 3.2 cm, P0 = 4.9 / 3.5 cm | `gazebo_patrol2_m1_vm.txt` |
| 相机帧率 | 不低于替换前 | 新场景 **1.40 Hz**(另一次 0.88) vs 基线 **0.96 Hz**, 差异在虚拟机噪声范围内, 无可测下降; 标称 2 Hz, 受软件渲染限制 | `camera_rate_m1_vm.txt` |
| 老人真值位姿 | 发布且与航点表一致 | `/home/sim/elder/A01/pose` 约 7 Hz(随仿真时间), 抽样与航点表插值一致 | `camera_rate_m1_vm.txt` |
| 节点单测 | 通过 | `test_actor_path.py` **6/6**(含"y 被当成朝向"的回归用例) | — |

观察: 带 gzclient 时实时率约 0.66–0.69、相机约 1.1 Hz; 无界面时实时率 0.86–0.95。M4 加 YOLO 前建议把头部相机分辨率从 1280×960 降到 640×480 以腾出 CPU。

## M5 紧急联系流程 + M6 家属端页面(2027-01-01, 本机)

| 指标 | 验收线 | 本机实测 | 证据 |
|---|---|---|---|
| 自动化测试(引擎 + HTTP/数据库 + 随机压力) | 全部通过 | vitest **115/115**(M0 时 92; 新增紧急联系 10 项、回声防线、HTTP 用例扩展) | `vitest_vm.txt` |
| 三幕冒烟 10 轮(后端仿真, 第三幕改为先问再升级) | 10/10 | **10/10**, 用时 19 s | `smoke_10_rounds_vm.txt` |
| "需要" → 通知家属 + 呼叫(含 120) | ≤ 2 s | 同一仿真步内完成(0 ms, 手动时钟) | `emergency_scenarios.txt` |
| "不需要" | 零通知、零呼叫 | 紧急通知 0 条、呼叫 0 条, 机器人恢复原任务; 2 分钟后再问 2 次后仍 declined, 不联系 | `emergency_scenarios.txt` |
| 沉默 → 询问 + 倒计时 → 通知 + 拨 120 | 15 s + 10 s | 异常开始 → 倒计时 **20 s**(确认约 5 s + 询问 15 s), 倒计时 → 升级 **10 s**; 倒计时中说"不需要"可取消 | `emergency_scenarios.txt` |
| "我没事" | 不升级 | confirmed, 呼叫 0 条 | `emergency_scenarios.txt` |
| 家属停止呼叫 / 标记已处理 | 生效 | cancelled(告警仍待处理, 重复处理被拒) / handled | `emergency_scenarios.txt` |
| 唯一老人 A01 告警升级 | 同一条告警覆盖升级, 不重复建第二条 | 持续异常升级为 urgent 后仍只有 1 条告警; 语音可直接回答“需要”并生成归属 A01 的 1 条呼叫 | 单老人回归测试 / `emergency_scenarios.txt` |
| 正常数据 24 h 模拟误拨 120 | **0 次** | **0 次**(告警 0、呼叫 0、紧急通知 0) | `emergency_scenarios.txt` |
| 紧急联系场景合计 | 7 个场景 | **9/9** 项断言通过 | `emergency_scenarios.txt` |
| 家属端页面(Firefox 161 headless, 实时时钟) | 三结局 + 停止 / 已处理可点 | **8/8**: 需要 → 红色横幅 + `tel:120`; 不需要 / 我没事 → 无呼叫; 沉默 → 倒计时显示 → 自动呼叫; 停止呼叫 / 标记已处理 / 我已处理 | `family_page_vm.txt` + `shot_family_*.png` |
| 告警产生 → 页面横幅出现 | ≤ 1 s | 5 次: **34–484 ms**(SSE 每 0.8 s 读事件表 + 页面每 1 s 轮询兜底; 同机测量, 不含广域网) | `family_page_vm.txt` |

说明: 后端场景用时延按仿真时钟计, 真实语音出声时延待 M2 语音闭环后实测; "拨打 120"在仿真里是一条 `emergency_calls` 记录 + 页面 `tel:120` 链接, 不接真实线路。

## 云端沙箱复测(M2–M7, 2027-01-01; 后端仿真执行器, 无 Gazebo)

环境: z.ai 云端 Linux 沙箱(无 ROS 2 / Gazebo / 麦克风 / 蓝牙 / GPU) · 内嵌 PostgreSQL · Chromium 无头(agent-browser)。证据文件带 `_cloud` / `_ab` 后缀; **全部为后端仿真执行器结果, 不是 Gazebo 真值, 更不是实机**。

| 指标 | 验收线 | 云端实测 | 证据 |
|---|---|---|---|
| 自动化测试(引擎 + 随机压力 + 回声审计 + LLM 单测 + HTTP/数据库 + 身份/角色) | 全部通过 | vitest **378/378**(9 个文件: 引擎 218 · LLM 68 · 播报审计 4 · 随机压力 1 · 身份 20 · 角色 36 · SSE 连接 7 · HTTP 10 + 14; 不配服务时 354 通过 + 24 跳过); tsc 0 报错、eslint 0、`next build` 成功 | `vitest_cloud.txt` `build_cloud.txt` |
| ROS 包纯逻辑单测 | 通过 | pytest **342/342**(home_care_band 136 · home_care_bringup 66 · home_care_voice 63 · home_care_vision 56 · home_care_bridge 15 · home_care_gazebo 6); 不需要 ROS | — |
| 三幕冒烟 10 轮(后端仿真) | 10/10 | **10/10**, 用时 16 s(2027-01-02 复测 10/10, 16 s; 停车延迟 0 ms) | `smoke_10_rounds_cloud.txt` |
| 三幕自动演示(`tools/demo_autoplay.py`, 实时时钟) | 三结局各 3 幕通过 | **need 3/3**(2 min 26 s) · **declined 1/1**(第三幕) · **silent 1/1**(第三幕, 倒计时 → 升级); 全部为后端仿真 | `demo_autoplay_cloud.txt` |
| 登录失败限速(强制模式, curl 实测) | 20 个不同错令牌 → 429 | 第 20 个 **429**; 封禁期内成功过的令牌 **200**、公开接口 200; 60 s 后恢复 401 | `rate_limit_cloud.txt` |
| 紧急联系场景 | 14 项断言 | **14/14**("不需要"零通知零呼叫、沉默 15 + 10 s、24 h 正常数据误拨 0 次) | `emergency_scenarios_cloud.txt` |
| 家属端页面(Chromium 159 无头) | 8 项 | **8/8**; 告警 → 横幅最大 **259 ms**(同机测量, 2027-01-02 复测) | `family_page_ab.txt` `shot_ab_family_*.png` |
| 老人大屏 / 登录 / 控制台(Chromium 无头) | — | **14/14**: 大字缩放(根字号 16 → 18 px)、急停、健康询问按"不需要"、取物确认到"拿到了"、服药按"我吃了"、6 页签切换、演示模式提示、未登录 → 请先登录、错口令 → 口令无效、家属口令落地 /screen 且称呼可见、家属 403 / 管理员 200(复测 14/14) | `pages_ab.txt` `shot_ab_screen_*.png` `shot_ab_console_*.png` `shot_ab_login_*.png` |
| 改写指令意图评测(55 条) | ≥ 90% | mock **55/55**(只证明评测管线; 规则单独正确 54/55, 2027-01-02 补 10 句口语说法后复测; VM 实测修复后再测同值); **真实模型待测**(未配密钥, `llm_intent_eval.txt`) | `llm_intent_eval_mock.txt` `llm_intent_eval.txt` |
| 播报文案回声风险 | 0 条 | 静态审计 **0 条违规**; 随机压力 150 种子 × 1500 步 `say_blocked` **0 次** | `vitest_cloud.txt` |
| 运行中后端指标(仿真执行器一轮) | — | 巡检到点 **4/4**、取物送达 **1/1**、告警 2(确认 1 / 升级 1)、急停响应最大 0 ms(仿真时钟); 到位误差为仿真注入值, 无意义 | `metrics_cloud.txt` |
| 户型几何 / 臂展可达性 / 布局导出 | 全部通过 | 全部通过 | `geometry_cloud.txt` |
| 固定指令识别率(10 条) | ≥ 9/10 | 规则解析 **10/10** 命中预期意图; **ASR 识别率待测**(无模型) | `home_care_voice/config/fixed_commands.txt` |
| 真机 BLE 手环 / 真麦克风唤醒率 / 语音时延 / 物品与人体检测准确率 / Gazebo 三幕 20 次连跑 | — | **待测**(云端无相关设备与软件) | — |

说明: 页面时延为同机无头浏览器测量, 不含广域网与触屏; "拨打 120"在仿真里是一条 `emergency_calls` 记录 + `tel:120` 链接, 不接真实线路。
