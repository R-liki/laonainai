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
